// The cards agents leave in sessions: generative UI, visual decisions and the agent inbox.

import {
  defaultAgentInboxAnswerLabel,
  formatAgentInboxFollowUpPrompt,
  shouldNotifySessionOnInboxAnswer,
  type AgentInboxAnswer,
  type AgentInboxItem,
} from '@shared/agent-inbox'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { buildGenUiStandaloneArtifactHtml, type GenUiState } from '@shared/genui'
import type { FromDevice, FromKettuEvent } from '@shared/thread'
import { ArtifactError } from '../artifacts/store'
import { DECISION_WAIT_MS, DecisionTools, type DecisionRenderedPng } from '../decision/tools'
import { GENUI_WAIT_MS, GenUiTools } from '../genui/tools'
import { agentInboxFile, AgentInboxStore } from '../inbox/store'
import { InboxTools, type PostInboxRequest, type PostInboxResult } from '../inbox/tools'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { fromDevice } from './helpers'
import { ReminderService } from '../reminders/service'
import { remindersFile } from '../reminders/store'

export class HostCards {
  /** Pending offscreen PNG renders for decision card previews awaiting main's answer. */
  private readonly decisionRenderCalls = new Map<
    number,
    (png: DecisionRenderedPng | null) => void
  >()
  private nextDecisionRenderCall = 1
  /** In-session Generative Interactive UI (`render_ui`) tool group. */
  private _genuiTools!: GenUiTools
  /** Visual decision (`request_decision`) tool group. */
  private _decisionTools!: DecisionTools
  /** Persistent non-blocking Agent inbox store (`post_inbox` and auto turn reports). */
  private _agentInbox!: AgentInboxStore
  /** Non-blocking Agent inbox (`post_inbox`) tool group. */
  private _inboxTools!: InboxTools

  reminders!: ReminderService

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'artifacts' | 'clients' | 'notices'>,
  ) {}

  get genuiTools(): GenUiTools {
    return this._genuiTools
  }

  get decisionTools(): DecisionTools {
    return this._decisionTools
  }

  get agentInbox(): AgentInboxStore {
    return this._agentInbox
  }

  get inboxTools(): InboxTools {
    return this._inboxTools
  }

  /** Builds `genuiTools`, `decisionTools`, `agentInbox` and `inboxTools`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._genuiTools = new GenUiTools({
      create: (sessionId, request) =>
        this.core.sessions.genuiCreated(sessionId, request, GENUI_WAIT_MS),
      update: (sessionId, entryId, request) =>
        this.core.sessions.genuiUpdated(sessionId, entryId, request, GENUI_WAIT_MS),
    })
    this._decisionTools = new DecisionTools({
      platform: options.platform,
      resolveArtifactFrame: (_sessionId, projectPath, artifactId, frame) =>
        this.resolveDecisionArtifactFrame(projectPath, artifactId, frame),
      renderPreviewPng: (target) => this.renderDecisionPreviewPng(target),
      create: (sessionId, request) =>
        this.core.sessions.decisionCreated(sessionId, request, DECISION_WAIT_MS),
      update: (sessionId, entryId, request) =>
        this.core.sessions.decisionUpdated(sessionId, entryId, request, DECISION_WAIT_MS),
      withdraw: (sessionId, entryId) => this.core.sessions.decisionWithdrawn(sessionId, entryId),
      existingTitleAndContext: (sessionId, entryId) =>
        this.core.sessions.decisionTitleAndContext(sessionId, entryId),
    })
    this._agentInbox = new AgentInboxStore({
      file: agentInboxFile(options.userDataPath, log),
      onChanged: (event) => this.core.hub.broadcast(event),
    })
    this.reminders = new ReminderService({
      file: remindersFile(options.userDataPath, log),
      sessions: {
        has: (id) => this.core.sessions.has(id),
        isUnreadable: (id) => this.core.sessions.isUnreadable(id),
        isSessionArchived: (id) => this.core.sessions.isSessionArchived(id),
        markUnread: (id, unread) => this.core.sessions.markUnread(id, unread),
        lastReply: (id) => this.core.sessions.lastReply(id),
        summary: (id) => this.core.sessions.summary(id),
      },
      changed: (event) => this.core.hub.broadcast(event),
      front: (sessionId) => this.parts.clients.front(sessionId),
      attend: (message) => this.parts.notices.attend(message),
      seen: (sessionId) => options.send({ type: 'host:seen', sessionId }),
      locale: () => this.core.settings.locale,
    })
    this._inboxTools = new InboxTools({
      platform: options.platform,
      resolveArtifactFrame: (_sessionId, projectPath, artifactId, frame) =>
        this.resolveDecisionArtifactFrame(projectPath, artifactId, frame),
      resolveArtifactInfo: (projectPath, artifactId) =>
        this.resolveInboxArtifactInfo(projectPath, artifactId),
      renderPreviewPng: (target) => this.renderDecisionPreviewPng(target),
      post: (sessionId, request) => this.postInboxFromTool(sessionId, request),
    })
  }

  private async resolveDecisionArtifactFrame(
    projectPath: string,
    artifactId: string,
    frame: string,
  ): Promise<{ version: number; width?: number; height?: number } | { error: string }> {
    try {
      const found = await this.parts.artifacts.artifacts.read(
        artifactId,
        projectPath ? { project: projectPath } : {},
      )
      const canvasFile = found.files.find((file) => file.path === CANVAS_FILE)
      if (!canvasFile) {
        return {
          error: `Artifact "${artifactId}" is not a canvas artifact (missing ${CANVAS_FILE}).`,
        }
      }
      const raw = (await this.parts.artifacts.artifacts.bytes(found, canvasFile)).toString('utf8')
      const doc = parseCanvasDoc(raw)
      const page = doc.pages.find((item) => item.id === frame)
      if (!page) {
        const available = doc.pages.map((item) => item.id).join(', ')
        return {
          error: available
            ? `Artifact "${artifactId}" has no frame "${frame}". Available frames: ${available}.`
            : `Artifact "${artifactId}" has no frames in its canvas.`,
        }
      }
      return {
        version: found.version.version,
        width: page.width,
        height: page.height,
      }
    } catch (error) {
      if (error instanceof ArtifactError) return { error: error.english }
      return { error: (error as Error).message || `Could not read artifact "${artifactId}".` }
    }
  }

  private async resolveInboxArtifactInfo(
    projectPath: string,
    artifactId: string,
  ): Promise<{ title: string; version?: number } | null> {
    try {
      const found = await this.parts.artifacts.artifacts.read(
        artifactId,
        projectPath ? { project: projectPath } : {},
      )
      return {
        title: found.artifact.title,
        version: found.version.version,
      }
    } catch {
      return null
    }
  }

  private postInboxFromTool(sessionId: string, req: PostInboxRequest): PostInboxResult | null {
    const meta = this.core.sessions.inboxSessionMeta(sessionId)
    if (!meta) return null
    if (req.blobs.length > 0) {
      this.core.sessions.storeSessionBlobs(sessionId, req.blobs)
    }
    if (req.kind === 'report' || req.kind === 'failed') {
      this._agentInbox.resolveOpenForSessions([sessionId], {
        kinds: ['report', 'failed'],
        autoGeneratedOnly: true,
        ...(meta.turnId !== undefined ? { excludeTurnId: meta.turnId } : {}),
        label: 'Superseded',
        outcome: 'Superseded by a newer turn',
      })
    }
    const created = this._agentInbox.add({
      ...meta,
      kind: req.kind,
      renderKind: req.renderKind,
      title: req.title,
      ...(req.context !== undefined ? { context: req.context } : {}),
      ...(req.options ? { options: req.options } : {}),
      ...(req.facts ? { facts: req.facts } : {}),
      ...(req.suggestions ? { suggestions: req.suggestions } : {}),
      ...(req.link ? { link: req.link } : {}),
      ...(req.artifacts ? { artifacts: req.artifacts } : {}),
      unread: true,
    })
    return { id: created.id, title: created.title, status: 'open' }
  }

  async answerAgentInbox(
    params: { id: string; answer: AgentInboxAnswer; label?: string },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ item: AgentInboxItem }> {
    const open = this._agentInbox.requireAnswerable(params.id, params.answer)
    const notify = shouldNotifySessionOnInboxAnswer(open, params.answer)
    const resolvedLabel = params.label?.trim() || defaultAgentInboxAnswerLabel(open, params.answer)
    const outcome = notify
      ? 'Sent follow-up to session'
      : params.answer === 'archive'
        ? 'Archived'
        : open.kind === 'default_chosen' && params.answer !== 'decline'
          ? 'Kept the default'
          : params.answer === 'decline'
            ? 'Declined'
            : 'Archived'
    const item = this._agentInbox.markAnswered(params.id, params.answer, {
      label: resolvedLabel,
      outcome,
    })
    if (notify) {
      const text = typeof params.answer === 'object' ? params.answer.text?.trim() : undefined
      const prompt = formatAgentInboxFollowUpPrompt(open, params.answer, resolvedLabel)
      const event: FromKettuEvent = {
        kind: 'inbox_answer',
        inboxId: open.id,
        inboxKind: open.kind,
        title: open.title,
        label: resolvedLabel,
        ...(text ? { note: text } : {}),
      }
      await this.core.sessions.deliverInboxAnswer(open.sessionId, prompt, event, portId, device)
    }
    return { item }
  }

  private renderDecisionPreviewPng(
    target:
      | { kind: 'html'; html: string; width: number; height: number }
      | { kind: 'artifact'; artifactId: string; version: number; frame: string },
  ): Promise<DecisionRenderedPng | null> {
    if (this.options.isDesktopApp !== true && this.options.hasMainBrowser !== true) {
      return Promise.resolve(null)
    }
    const callId = this.nextDecisionRenderCall++
    return new Promise<DecisionRenderedPng | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.decisionRenderCalls.delete(callId)) return
        resolve(null)
      }, 15_000)
      timer.unref?.()
      this.decisionRenderCalls.set(callId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      this.options.send({ type: 'host:decision-render', callId, target })
    })
  }

  /** `decision-render-result`: main's offscreen PNG capture for a decision card preview. */
  decisionRenderResult(
    callId: number,
    pngBase64: string | null,
    width?: number,
    height?: number,
  ): void {
    const resolve = this.decisionRenderCalls.get(callId)
    if (!resolve) return
    this.decisionRenderCalls.delete(callId)
    if (!pngBase64) {
      resolve(null)
      return
    }
    const buf = Buffer.from(pngBase64, 'base64')
    resolve({
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    })
  }

  /** Promotes an inline GenUI card into a standalone versioned project Artifact (idempotent). */
  async promoteGenUi(
    sessionId: string,
    entryId: string,
    state?: GenUiState,
  ): Promise<{ artifactId: string; version: number }> {
    const { projectPath, entry } = await this.core.sessions.genuiForPromote(
      sessionId,
      entryId,
      state,
    )
    if (entry.artifactId) {
      try {
        const existing = await this.parts.artifacts.artifacts.get(entry.artifactId)
        if (existing) {
          return { artifactId: existing.artifact.id, version: existing.artifact.head }
        }
      } catch {
        // Re-create below if the previously promoted artifact was deleted.
      }
    }
    const html = buildGenUiStandaloneArtifactHtml(
      entry.title,
      entry.html,
      entry.state,
      entry.fallbackMarkdown,
    )
    const { id, version } = await this.parts.artifacts.artifacts.create({
      project: projectPath,
      sessionId,
      title: entry.title,
      files: [{ path: 'index.html', data: new TextEncoder().encode(html) }],
      pages: 1,
      note: 'Promoted from in-session GenUI',
    })
    await this.core.sessions.genuiPromoted(sessionId, entryId, id)
    return { artifactId: id, version }
  }

  handlers(): HandlersOf<
    `agentInbox.${string}` | `decisions.${string}` | `genui.${string}` | `reminders.${string}`
  > {
    return {
      'genui.saveState': ({ sessionId, entryId, state }) =>
        this.core.sessions.saveGenUiState(sessionId, entryId, state),
      'genui.submit': (params, { portId, device }) =>
        this.core.sessions.submitGenUi(params, portId, fromDevice(device)),
      'genui.dismiss': ({ sessionId, entryId }, { device }) =>
        this.core.sessions.dismissGenUi(sessionId, entryId, fromDevice(device)),
      'genui.promote': ({ sessionId, entryId, state }) =>
        this.promoteGenUi(sessionId, entryId, state),
      'decisions.answer': (params, { portId, device }) =>
        this.core.sessions.answerDecision(params, portId, fromDevice(device)),
      'decisions.undo': ({ sessionId, entryId }, { portId, device }) =>
        this.core.sessions.undoDecision(sessionId, entryId, portId, fromDevice(device)),
      'agentInbox.list': (params) => this.agentInbox.read(params),
      'agentInbox.answer': (params, { portId, device }) =>
        this.answerAgentInbox(params, portId, fromDevice(device)),
      'agentInbox.markRead': ({ id, unread }) => ({
        item: this._agentInbox.markRead(id, unread ?? false),
      }),
      'agentInbox.markAllRead': () => ({ count: this._agentInbox.markAllRead() }),
      'agentInbox.later': ({ id, until }) => ({ item: this._agentInbox.later(id, until) }),
      'agentInbox.reopen': ({ id }) => ({ item: this._agentInbox.reopen(id) }),
      'agentInbox.archive': ({ id }) => ({ item: this._agentInbox.archive(id) }),
      'agentInbox.archiveReports': (params) => ({
        count: this._agentInbox.archiveReports(params),
      }),
      'reminders.list': (_, { device }) => this.reminders.list(device?.id ?? null),
      'reminders.set': (params) => this.reminders.set(params),
      'reminders.cancel': (params) => this.reminders.cancel(params),
      'reminders.complete': (params) => this.reminders.complete(params),
      'reminders.lastReply': (params) => this.reminders.lastReply(params),
      'reminders.undo': (params) => this.reminders.undo(params),
    }
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.decisionRenderCalls.values()) resolve(null)
    this.decisionRenderCalls.clear()
  }
}
