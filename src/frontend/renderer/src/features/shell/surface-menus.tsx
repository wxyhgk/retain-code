import { ArrowDown01Icon, PlusSignIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { SESSION_DEVICE_LIMIT, type DeviceInfo } from '@shared/device-host'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { rowOf, useAddable } from '@renderer/features/devices/device-marks'
import { DeviceRow } from '@renderer/features/devices/device-row'
import { runSessionMenuAccelerator } from '@renderer/features/sidebar/session-menu-model'
import { TerminalFolderSubmenu } from '@renderer/features/terminal/terminal-folder-menu'
import {
  openTerminalForFolder,
  type TerminalFolderOption,
} from '@renderer/features/terminal/terminal-folders'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { devicesOf, useDevicePolling, useDevicesStore } from '@renderer/stores/devices'
import { panelSession, toggleSidePane } from '@renderer/stores/view'
import { PaneIcon } from './panel-button'
import type { SurfaceItem } from './surface-item'
import { SurfaceMenuItems } from './surface-list'
import {
  focusSurfaceList,
  startArtifact,
  startPluginPane,
  startSurface,
  useArtifactChoices,
  usePluginPaneChoices,
  useSurfaceRows,
  type SurfaceRowId,
} from './surface-rows'

// The menus of the side panel's head: what else can open there, and the tabs of a crowded row.

/** 侧边面板 + 菜单项列表，含本机移动设备子菜单。 */
function SurfaceMenu({
  panel,
  projectPath,
  onTerminal,
  onTerminalFolder,
}: {
  panel: string
  projectPath: string | null
  /** Starts a terminal in the list's place, where the row shows one that takes a while. */
  onTerminal?: () => void
  onTerminalFolder?: (option: TerminalFolderOption) => void
}) {
  const sessionId = panelSession(panel)
  // The bar has Files and Git at all times, and what cannot open here only takes room.
  const rows = useSurfaceRows(panel, projectPath).filter(
    (row) => !row.off && row.id !== 'files' && row.id !== 'git',
  )
  const artifacts = useArtifactChoices(panel)
  const panes = usePluginPaneChoices(panel, projectPath)
  const open = useDevicesStore((s) => devicesOf(s.devices, sessionId).length)
  const full = open >= SESSION_DEVICE_LIMIT
  const devicesOn = rows.some((row) => row.id === 'devices')
  // 菜单打开并展示移动设备入口时按需开启设备轮询，菜单关闭即停止。
  useDevicePolling(devicesOn)
  return (
    <SurfaceMenuItems
      rows={rows}
      artifacts={artifacts}
      panes={panes}
      onPick={(id: SurfaceRowId) =>
        id === 'terminal' && onTerminal ? onTerminal() : startSurface(panel, projectPath, id)
      }
      onArtifact={(id) => startArtifact(panel, id)}
      onPane={(pane) => startPluginPane(panel, pane)}
      afterTerminal={
        projectPath ? (
          <TerminalFolderSubmenu
            projectPath={projectPath}
            onPick={(option) =>
              onTerminalFolder
                ? onTerminalFolder(option)
                : void openTerminalForFolder(option, projectPath, panel)
            }
          />
        ) : null
      }
      devices={(row) =>
        sessionId && (
          <DropdownMenuSub key={row.id}>
            <DropdownMenuSubTrigger data-accelerator={row.key ?? undefined}>
              <PaneIcon icon={row.icon} size={16} />
              {row.label}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-64">
              <DeviceItems sessionId={sessionId} open={open} full={full} panel={panel} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )
      }
    />
  )
}

/** **+**: the side panel's list. While the panel shows the list, **+** only takes the focus to it. */
export function AddMenu({
  panel,
  projectPath,
  listShown,
  onTerminal,
  onTerminalFolder,
}: {
  panel: string
  projectPath: string | null
  /** The panel shows the list itself, with the same rows. */
  listShown: boolean
  onTerminal: () => void
  onTerminalFolder: (option: TerminalFolderOption) => void
}) {
  const { t } = useTranslation('shell')
  const trigger = (
    <button
      type="button"
      aria-label={t('surfaces.add')}
      className="kp-tool kp-tool--sm app-region-no-drag"
      onClick={listShown ? () => focusSurfaceList(panel) : undefined}
    />
  )
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger render={listShown ? trigger : <DropdownMenuTrigger render={trigger} />}>
          <PaneIcon icon={PlusSignIcon} size={14} />
        </TooltipTrigger>
        <TooltipContent>{t('surfaces.add')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        className="w-68"
        onKeyDown={(event) => runSessionMenuAccelerator(event, isMac)}
      >
        <SurfaceMenu
          panel={panel}
          projectPath={projectPath}
          onTerminal={onTerminal}
          onTerminalFolder={onTerminalFolder}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function DeviceItems({
  panel,
  sessionId,
  open,
  full,
}: {
  panel: string
  sessionId: string
  open: number
  full: boolean
}) {
  const { t } = useTranslation('devices')
  const groups = useAddable(sessionId)
  const pick = (device: DeviceInfo) => {
    toggleSidePane(panel, 'devices', true)
    void rowOf(device).act(sessionId)
  }
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel>
          {t('add.title', { open, limit: SESSION_DEVICE_LIMIT })}
        </DropdownMenuLabel>
      </DropdownMenuGroup>
      {groups.length === 0 && (
        <div className="px-2 py-1.5 text-hint text-secondary">{t('picker.none')}</div>
      )}
      {groups.map((group) => (
        <DropdownMenuGroup key={group.title}>
          <DropdownMenuLabel>{group.title}</DropdownMenuLabel>
          {group.devices.map((device) => (
            <DropdownMenuItem
              key={device.id}
              disabled={full}
              className={cn(device.sessionId !== null && 'h-auto items-start py-1.5')}
              onClick={() => pick(device)}
            >
              <DeviceRow device={device} />
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      ))}
    </>
  )
}

/** The count at the row's end while only icons fit: every tab of the tool, the shown one checked. */
export function CountMenu({
  items,
  onSelect,
}: {
  items: SurfaceItem[]
  onSelect: (item: SurfaceItem) => void
}) {
  const { t } = useTranslation('browser')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t('tabs.all')}
            title={t('tabs.all')}
            className="kp-tool kp-tabcount app-region-no-drag"
          />
        }
      >
        <span>{items.length}</span>
        <PaneIcon icon={ArrowDown01Icon} size={12} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="kp-tablist">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('tabs.count', { count: items.length })}</DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        {items.map((item) => (
          <DropdownMenuItem key={item.key} onClick={() => onSelect(item)}>
            <span className="kp-tablist__mark">{item.icon}</span>
            <span className="kp-tablist__text">
              <span className="kp-tablist__name">{item.name}</span>
            </span>
            {item.selected && (
              <PaneIcon icon={Tick02Icon} size={14} className="kp-tablist__check" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
