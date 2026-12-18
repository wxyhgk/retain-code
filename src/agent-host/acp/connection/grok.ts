// Grok's permission modes as Kettu manages them, through `_x.ai/yolo_mode_changed` and
// `session/set_mode`.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { ConfigOption } from '@shared/thread'
import type { SessionOptions } from '../../connection'
import type { MapperOutput } from '../../session-updates'
import {
  GROK_AUTO_MODE,
  GROK_DEFAULT_MODE,
  GROK_FULL_ACCESS_MODE,
  GROK_PLAN_MODE,
  GROK_YOLO_NOTIFY_METHOD,
  type GrokMode,
  grokYoloNotification,
  hasNativeGrokFullMode,
  withGrokMode,
} from '../grok-access'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** Grok 会话的托管权限模式状态（按 sessionId 隔离）。 */
interface GrokAccess {
  /** 当前生效的托管权限模式。 */
  mode: GrokMode
  /** 进入 Plan 模式前所处的权限模式，供模型主动退出 Plan 模式时还原。 */
  beforePlan: GrokMode
  /** 正在经 `session/set_mode` 进出 Plan 模式时的目标模式，屏蔽中间态通知抖动。 */
  switchingTo: GrokMode | null
  /** 上游是否已原生提供包含完全访问的 mode 选项（为 true 时直接透传上游）。 */
  nativeMode: boolean
  /** 展示给界面的最新配置列表。 */
  config: ConfigOption[]
}

export class GrokModes {
  /** Grok 会话的托管权限模式状态（按 sessionId 索引）。 */
  private readonly grokAccess = new Map<string, GrokAccess>()

  constructor(
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'config'>,
  ) {}

  // Grok 的托管权限模式（经 `_x.ai/yolo_mode_changed` 与 `session/set_mode` 驱动）。

  /** 向 Grok 发送按会话隔离的权限模式扩展通知。 */
  private async notifyGrokPermissionMode(sessionId: string, mode: GrokMode): Promise<void> {
    await this.core.call(() =>
      this.core.connection.agent.notify(
        GROK_YOLO_NOTIFY_METHOD,
        grokYoloNotification(sessionId, mode),
      ),
    )
  }

  /** 记录刚打开的 Grok 会话权限状态，补齐托管 `mode` 选项并同步服务端初始权限。 */
  async openedGrok(
    sessionId: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    if (!this.core.grok) return config
    if (hasNativeGrokFullMode(config)) {
      this.grokAccess.set(sessionId, {
        mode: GROK_DEFAULT_MODE,
        beforePlan: GROK_DEFAULT_MODE,
        switchingTo: null,
        nativeMode: true,
        config,
      })
      return config
    }
    const initialMode: GrokMode =
      options.fullAccess === true && !options.hidden ? GROK_FULL_ACCESS_MODE : GROK_DEFAULT_MODE
    const shown = withGrokMode(config, initialMode)
    this.grokAccess.set(sessionId, {
      mode: initialMode,
      beforePlan: initialMode,
      switchingTo: null,
      nativeMode: false,
      config: shown,
    })
    if (!options.hidden) {
      await this.notifyGrokPermissionMode(sessionId, initialMode)
    }
    return shown
  }

  /** 切换单个 Grok 会话的权限模式：无需重启，按会话精准联动 `session/set_mode` 与 `_x.ai/yolo_mode_changed`。 */
  async switchGrokMode(
    sessionId: string,
    access: GrokAccess,
    target: GrokMode,
  ): Promise<ConfigOption[]> {
    const previous = access.mode
    if (target === GROK_PLAN_MODE) {
      if (previous !== GROK_PLAN_MODE) access.beforePlan = previous
      access.switchingTo = GROK_PLAN_MODE
      try {
        await this.notifyGrokPermissionMode(sessionId, GROK_PLAN_MODE)
        if (previous !== GROK_PLAN_MODE) {
          await this.parts.config.setMode(sessionId, GROK_PLAN_MODE)
        }
        access.mode = GROK_PLAN_MODE
      } catch (error) {
        // 进入计划模式失败时回滚先前权限状态，避免服务端残留降权态。
        if (previous !== GROK_PLAN_MODE) {
          await this.notifyGrokPermissionMode(sessionId, previous).catch(() => {})
        }
        throw error
      } finally {
        access.switchingTo = null
      }
    } else if (previous === GROK_PLAN_MODE) {
      access.switchingTo = target
      try {
        await this.parts.config.setMode(sessionId, GROK_DEFAULT_MODE)
        await this.notifyGrokPermissionMode(sessionId, target)
        access.mode = target
        access.beforePlan = target
      } finally {
        access.switchingTo = null
      }
    } else {
      await this.notifyGrokPermissionMode(sessionId, target)
      access.mode = target
      access.beforePlan = target
    }
    const base = this.core.targets.get(sessionId)?.context().thread.session.config ?? access.config
    access.config = withGrokMode(base.length > 0 ? base : access.config, access.mode)
    return access.config
  }

  /** 合并 Grok 推送的配置与模式更新：保留托管 `mode` 项并协调模型主动进出 Plan 模式。 */
  withGrokAccess(
    sessionId: string,
    access: GrokAccess,
    out: MapperOutput,
    update?: SessionUpdate,
  ): MapperOutput {
    if (update?.sessionUpdate === 'current_mode_update' && access.switchingTo === null) {
      if (update.currentModeId === GROK_PLAN_MODE) {
        if (access.mode !== GROK_PLAN_MODE) access.beforePlan = access.mode
        access.mode = GROK_PLAN_MODE
      } else if (access.mode === GROK_PLAN_MODE) {
        access.mode = access.beforePlan
        if (access.mode === GROK_FULL_ACCESS_MODE || access.mode === GROK_AUTO_MODE) {
          void this.notifyGrokPermissionMode(sessionId, access.mode).catch(() => {})
        }
      }
    }
    const activeMode = access.switchingTo ?? access.mode
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      access.config = withGrokMode(patch.changes.config, activeMode)
      patch.changes.config = access.config
    }
    return out
  }

  /** The mode Kettu manages for Grok session `sessionId`, if it does. */
  grokAccessOf(sessionId: string): GrokAccess | undefined {
    return this.grokAccess.get(sessionId)
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.grokAccess.delete(sessionId)
  }

  close(): void {
    this.grokAccess.clear()
  }
}
