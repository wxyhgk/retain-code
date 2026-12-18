import { useCallback, useState } from 'react'
import {
  AiMagicIcon,
  Delete02Icon,
  File01Icon,
  PlayIcon,
  RefreshIcon,
  ShieldKeyIcon,
  SourceCodeIcon,
  StopCircleIcon,
  Time04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { wantedPermissions, type AppSummary } from '@shared/mini-apps'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { appRequest, receiveApp } from '@renderer/stores/apps'
import { needsRun } from './app-state'
import { openAppDialog } from './dialogs-store'
import { changeApp, fixApp, showSource } from './hand-off'

export interface AppActions {
  busy: boolean
  change: () => void
  fix: () => void
  source: () => void
  start: () => void
  stop: () => void
  restart: () => void
  install: () => void
}

/** What the user can do with an app, one at a time; a failure says so in a toast. */
export function useAppActions(
  hostId: string | null,
  app: AppSummary | null,
  onReload?: () => void,
): AppActions {
  const { t } = useTranslation('apps')
  const [busy, setBusy] = useState(false)
  const act = useCallback(
    (work: (app: AppSummary) => Promise<void>) => () => {
      if (!app || busy) return
      setBusy(true)
      work(app)
        .catch((error: unknown) =>
          toast(t('open.actionFailed', { error: errorMessage(error) }), undefined, {
            tone: 'warning',
          }),
        )
        .finally(() => setBusy(false))
    },
    [app, busy, t],
  )
  const send = async (
    method: 'apps.start' | 'apps.stop' | 'apps.install',
    id: string,
  ): Promise<void> => receiveApp(hostId, await appRequest(hostId, method, { id }))
  return {
    busy,
    change: act((own) => changeApp(hostId, own)),
    fix: act((own) => fixApp(hostId, own)),
    source: act((own) => showSource(hostId, own)),
    start: act(async (own) => {
      await send('apps.start', own.id)
      onReload?.()
    }),
    stop: act((own) => send('apps.stop', own.id)),
    restart: act(async (own) => {
      await send('apps.stop', own.id)
      await send('apps.start', own.id)
      onReload?.()
    }),
    install: act((own) => send('apps.install', own.id)),
  }
}

/** The app's menu, the same on its card, its page and its tab. */
export function useAppMenu(
  hostId: string | null,
  app: AppSummary,
  actions: AppActions,
): MenuItem[] {
  const { t } = useTranslation('apps')
  const dialog = (kind: 'logs' | 'checkpoints' | 'permissions' | 'remove') => () =>
    openAppDialog({ kind, hostId, appId: app.id })
  const serves = app.manifest.dev !== undefined && !app.problem && !needsRun(app) && !app.install
  const up = app.run === 'running' || app.run === 'starting'
  return [
    {
      label: t('menu.change'),
      icon: AiMagicIcon,
      disabled: actions.busy,
      onSelect: actions.change,
    },
    { label: t('menu.source'), icon: SourceCodeIcon, onSelect: actions.source },
    {
      label: t('menu.checkpoints'),
      icon: Time04Icon,
      divider: true,
      onSelect: dialog('checkpoints'),
    },
    { label: t('menu.logs'), icon: File01Icon, onSelect: dialog('logs') },
    ...(wantedPermissions(app.manifest).length > 0
      ? [{ label: t('menu.permissions'), icon: ShieldKeyIcon, onSelect: dialog('permissions') }]
      : []),
    ...(serves && up
      ? [
          { label: t('menu.restart'), icon: RefreshIcon, divider: true, onSelect: actions.restart },
          { label: t('menu.stop'), icon: StopCircleIcon, onSelect: actions.stop },
        ]
      : serves
        ? [{ label: t('menu.start'), icon: PlayIcon, divider: true, onSelect: actions.start }]
        : []),
    {
      label: t('menu.remove'),
      icon: Delete02Icon,
      danger: true,
      divider: true,
      onSelect: dialog('remove'),
    },
  ]
}
