// An app's dialogs: its errors, logs, checkpoints and permissions, removing it, and an empty one.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Cancel01Icon, FolderAddIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  APP_LABEL_CHARS,
  APP_NAME_CHARS,
  wantedPermissions,
  type AppCheckpoint,
  type AppError,
  type AppPermission,
  type AppRequests,
  type AppSummary,
} from '@shared/mini-apps'
import { Button } from '@renderer/components/affect/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { PanelButton } from '@renderer/features/shell/panel-button'
import { clockTime, longAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import {
  appRequest,
  forgetApp,
  receiveApp,
  useAppsStore,
  useWindowApps,
} from '@renderer/stores/apps'
import { useOtherHosts } from '@renderer/stores/hosts'
import { openApp, openApps, useViewStore } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { askHostPath } from '@renderer/web/host-path-request'
import { PERMISSION_ICON } from './consent-dialog'
import { askPermission } from './consent'
import { openAppDialog, useAppDialog, type AppDialog } from './dialogs-store'
import { dropProject } from './hand-off'
import { HostChoice } from './maker'
import { useAppActions } from './app-menu'
import './apps.css'

const LOG_EVERY_MS = 2_000

const close = (): void => openAppDialog(null)

/** The window's open app dialog. A closing one keeps what it showed until it has left. */
export function AppDialogs() {
  const dialog = useAppDialog((s) => s.dialog)
  const [last, setLast] = useState<AppDialog | null>(dialog)
  if (dialog && dialog !== last) setLast(dialog)
  const list = useAppsStore((s) =>
    last && last.kind !== 'create' ? s.byHost[last.hostId ?? '']?.list : undefined,
  )
  const open = dialog !== null
  if (!last) return null
  if (last.kind === 'create') return <CreateDialog open={open} hostId={last.hostId} />
  const app = list?.find((other) => other.id === last.appId)
  if (!app) return null
  const props = { open, hostId: last.hostId, app }
  switch (last.kind) {
    case 'errors':
      return <ErrorsDialog {...props} />
    case 'logs':
      return <LogsDialog {...props} />
    case 'checkpoints':
      return <CheckpointsDialog {...props} />
    case 'permissions':
      return <PermissionsDialog {...props} />
    case 'remove':
      return <RemoveDialog {...props} />
  }
}

interface Props {
  open: boolean
  hostId: string | null
  app: AppSummary
}

function Frame({
  open,
  title,
  description,
  children,
}: {
  open: boolean
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="k-app-dialog sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="truncate pr-7">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/** The app's log and errors, read again while the dialog is open. */
function useLogs({ open, hostId, app }: Props): {
  logs: AppRequests['apps.logs']['result'] | null
  error: string | null
} {
  const [logs, setLogs] = useState<AppRequests['apps.logs']['result'] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { id } = app
  useEffect(() => {
    if (!open) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let live = true
    const read = (): void => {
      appRequest(hostId, 'apps.logs', { id })
        .then(
          (next) => {
            if (!live) return
            setLogs(next)
            setError(null)
          },
          (reason: unknown) => live && setError(errorMessage(reason)),
        )
        .finally(() => {
          if (live) timer = setTimeout(read, LOG_EVERY_MS)
        })
    }
    read()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [open, hostId, id])
  return { logs, error }
}

function Failure({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-xs text-danger">
      {children}
    </p>
  )
}

function Waiting() {
  return (
    <div className="k-app-dialog__wait">
      <Spinner />
    </div>
  )
}

function ErrorsDialog(props: Props) {
  const { t } = useTranslation('apps')
  const { open, hostId, app } = props
  const { logs, error } = useLogs(props)
  const actions = useAppActions(hostId, app)
  return (
    <Frame
      open={open}
      title={t('errors.title', { name: app.manifest.name })}
      description={t('errors.description')}
    >
      {error && <Failure>{t('logs.failed', { error })}</Failure>}
      {!logs && !error && <Waiting />}
      {logs && logs.errors.length === 0 && (
        <p className="k-app-dialog__none">{t('errors.empty')}</p>
      )}
      {logs && logs.errors.length > 0 && <ErrorList errors={logs.errors} />}
      {logs && logs.errors.length > 0 && (
        <div className="k-app-dialog__end">
          <small>{t('errors.fixHint')}</small>
          <Button
            loading={actions.busy}
            onClick={() => {
              close()
              actions.fix()
            }}
          >
            {t('errors.fix')}
          </Button>
        </div>
      )}
    </Frame>
  )
}

function ErrorList({ errors }: { errors: readonly AppError[] }) {
  return (
    <ul className="k-app-list">
      {errors.map((error, i) => (
        <li key={i} className="k-app-error">
          <code>{error.message}</code>
          <small>{[clockTime(error.at), error.source].filter(Boolean).join(' · ')}</small>
        </li>
      ))}
    </ul>
  )
}

function LogsDialog(props: Props) {
  const { t } = useTranslation('apps')
  const { open, app } = props
  const { logs, error } = useLogs(props)
  const view = useRef<HTMLPreElement>(null)
  const atEnd = useRef(true)
  const text = logs?.lines.join('\n') ?? ''
  // Follows the newest line until the user scrolls up to read.
  useEffect(() => {
    if (atEnd.current && view.current) view.current.scrollTop = view.current.scrollHeight
  }, [text])
  return (
    <Frame
      open={open}
      title={t('logs.title', { name: app.manifest.name })}
      description={t('logs.description')}
    >
      {error && <Failure>{t('logs.failed', { error })}</Failure>}
      {!logs && !error && <Waiting />}
      {logs && text === '' && <p className="k-app-dialog__none">{t('logs.empty')}</p>}
      {text !== '' && (
        <>
          <pre
            ref={view}
            tabIndex={0}
            className="k-app-log"
            onScroll={({ currentTarget: el }) => {
              atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
            }}
          >
            {text}
          </pre>
          <DialogFooter>
            <Button
              variant="secondary"
              onClick={() => {
                void navigator.clipboard.writeText(text).then(() => toast(t('logs.copied')))
              }}
            >
              {t('logs.copy')}
            </Button>
          </DialogFooter>
        </>
      )}
    </Frame>
  )
}

function CheckpointsDialog({ open, hostId, app }: Props) {
  const { t } = useTranslation('apps')
  const [list, setList] = useState<AppCheckpoint[] | null>(null)
  const [label, setLabel] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { id, updatedAt } = app

  useEffect(() => {
    if (!open) return
    let live = true
    appRequest(hostId, 'apps.checkpoints', { id }).then(
      (next) => live && setList(next),
      (reason: unknown) => live && setError(errorMessage(reason)),
    )
    return () => {
      live = false
    }
  }, [open, hostId, id, updatedAt])

  const run = (work: () => Promise<void>): void => {
    if (busy) return
    setBusy(true)
    setError(null)
    work()
      .then(async () => setList(await appRequest(hostId, 'apps.checkpoints', { id })))
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setBusy(false))
  }
  const save = () =>
    run(async () => {
      await appRequest(hostId, 'apps.checkpoint', {
        id,
        label: label.trim() || t('checkpoints.unnamed'),
      })
      setLabel('')
      toast(t('checkpoints.saved'))
    })
  const restore = (checkpoint: AppCheckpoint) =>
    run(async () => {
      receiveApp(
        hostId,
        await appRequest(hostId, 'apps.restore', { id, checkpoint: checkpoint.id }),
      )
      setPicked(null)
      toast(t('checkpoints.restored', { label: checkpoint.label }))
    })

  return (
    <Frame
      open={open}
      title={t('checkpoints.title', { name: app.manifest.name })}
      description={t('checkpoints.description')}
    >
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        <Input
          value={label}
          maxLength={APP_LABEL_CHARS}
          aria-label={t('checkpoints.label')}
          placeholder={t('checkpoints.label')}
          onChange={(event) => setLabel(event.target.value)}
        />
        <Button type="submit" variant="secondary" className="flex-none" disabled={busy}>
          {t('checkpoints.save')}
        </Button>
      </form>
      {error && <Failure>{t('checkpoints.failed', { error })}</Failure>}
      {!list && !error && <Waiting />}
      {list?.length === 0 && <p className="k-app-dialog__none">{t('checkpoints.empty')}</p>}
      {list && list.length > 0 && (
        <ul className="k-app-list">
          {[...list]
            .sort((a, b) => b.at - a.at)
            .map((checkpoint) => (
              <li key={checkpoint.id} className="k-app-item">
                <span>
                  <b>{checkpoint.label}</b>
                  <small>
                    {picked === checkpoint.id
                      ? t('checkpoints.restoreHint', { label: checkpoint.label })
                      : longAgo(checkpoint.at)}
                  </small>
                </span>
                {picked === checkpoint.id ? (
                  <span className="k-app-item__ends">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setPicked(null)}
                    >
                      {t('checkpoints.cancel')}
                    </Button>
                    <Button size="sm" loading={busy} onClick={() => restore(checkpoint)}>
                      {t('checkpoints.restoreConfirm')}
                    </Button>
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setPicked(checkpoint.id)}
                  >
                    {t('checkpoints.restore')}
                  </Button>
                )}
              </li>
            ))}
        </ul>
      )}
    </Frame>
  )
}

function PermissionsDialog({ open, hostId, app }: Props) {
  const { t } = useTranslation('apps')
  const host = useHostName()(hostId)
  const others = useOtherHosts()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const wanted = wantedPermissions(app.manifest)
  const { id } = app

  const run = (work: () => Promise<AppSummary | null>): void => {
    if (busy) return
    setBusy(true)
    setError(null)
    work()
      .then((next) => next && receiveApp(hostId, next))
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setBusy(false))
  }
  const set = (permission: AppPermission, allowed: boolean) => {
    // Giving one goes through the same question the app's own request does.
    if (allowed) askPermission(hostId, id, permission)
    else run(() => appRequest(hostId, 'apps.allow', { id, permission, allowed }))
  }
  const addFolder = () =>
    run(async () => {
      const other = others.find((one) => one.id === hostId)
      const path = other
        ? await askHostPath({
            purpose: 'project',
            initial: '',
            on: { hostId: other.id, name: other.name, platform: other.platform },
          })
        : await window.kettu.dialogs.openProject()
      return path ? appRequest(hostId, 'apps.addFolder', { id, path }) : null
    })

  return (
    <Frame
      open={open}
      title={t('permissions.title', { name: app.manifest.name })}
      description={t('permissions.description')}
    >
      {error && <Failure>{t('permissions.failed', { error })}</Failure>}
      {wanted.length === 0 ? (
        <p className="k-app-dialog__none">{t('permissions.empty')}</p>
      ) : (
        <ul className="k-app-list">
          {wanted.map((permission) => (
            <li key={permission} className="k-app-item">
              <Glyph icon={PERMISSION_ICON[permission]} className="text-icon" />
              <span>
                <b>{t(`permissions.names.${permission}`)}</b>
                <small>{t(`permissions.hints.${permission}`, { host })}</small>
              </span>
              <Switch
                aria-label={t(`permissions.names.${permission}`)}
                checked={app.allowed.includes(permission)}
                disabled={busy}
                onCheckedChange={(on) => set(permission, on)}
              />
            </li>
          ))}
        </ul>
      )}
      {wanted.some((permission) => permission.startsWith('files.')) && (
        <section className="grid gap-2">
          <header className="k-app-folders">
            <span>
              <b>{t('permissions.folders')}</b>
              <small>
                {t(app.folders?.length ? 'permissions.foldersHint' : 'permissions.noFolders')}
              </small>
            </span>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              icon={<Glyph icon={FolderAddIcon} size={14} />}
              onClick={addFolder}
            >
              {t('permissions.addFolder')}
            </Button>
          </header>
          {app.folders?.length ? (
            <ul className="k-app-list">
              {app.folders.map((folder) => (
                <li key={folder.id} className="k-app-item">
                  <code>{folder.path}</code>
                  <PanelButton
                    label={t('permissions.removeFolder', { folder: folder.path })}
                    disabled={busy}
                    onClick={() =>
                      run(() => appRequest(hostId, 'apps.removeFolder', { id, folder: folder.id }))
                    }
                  >
                    <Glyph icon={Cancel01Icon} size={14} />
                  </PanelButton>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      )}
    </Frame>
  )
}

function RemoveDialog({ open, hostId, app }: Props) {
  const { t } = useTranslation('apps')
  const host = useHostName()(hostId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { name } = app.manifest

  const remove = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await appRequest(hostId, 'apps.remove', { id: app.id })
      close()
      const { main } = useViewStore.getState()
      if (main.kind === 'app' && main.appId === app.id && main.hostId === hostId) openApps()
      forgetApp(hostId, app.id)
      toast(t('remove.done', { name }))
      // Its folder is gone with it; a project left behind only shows as missing.
      await dropProject(hostId, app).catch(() => {})
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && !busy && close()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('remove.title', { name })}</AlertDialogTitle>
          <AlertDialogDescription>{t('remove.body', { host })}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <Failure>{t('remove.failed', { error })}</Failure>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('remove.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void remove()}>
            {t('remove.confirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const TEMPLATES = ['page', 'react'] as const

function CreateDialog({ open, hostId: start }: { open: boolean; hostId: string | null }) {
  const { t } = useTranslation('apps')
  const { hosts, old } = useWindowApps()
  const [name, setName] = useState('')
  const [template, setTemplate] = useState<(typeof TEMPLATES)[number]>('page')
  const [hostId, setHostId] = useState(start)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const usable = hosts.filter((id) => !old.includes(id))

  const create = async (): Promise<void> => {
    if (busy || !name.trim()) return
    setBusy(true)
    setError(null)
    try {
      const app = await appRequest(hostId, 'apps.create', { name: name.trim(), template })
      receiveApp(hostId, app)
      close()
      setName('')
      openApp(hostId, app.id)
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Frame open={open} title={t('create.title')} description={t('create.description')}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          void create()
        }}
      >
        <label className="grid gap-1.5">
          <span className="k-app-label">{t('create.name')}</span>
          <Input
            autoFocus
            value={name}
            maxLength={APP_NAME_CHARS}
            placeholder={t('create.namePlaceholder')}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <fieldset className="grid gap-1.5">
          <legend className="k-app-label mb-1.5">{t('create.template')}</legend>
          <div className="k-app-templates">
            {TEMPLATES.map((id) => (
              <label key={id} className="k-app-template">
                <input
                  type="radio"
                  name="app-template"
                  value={id}
                  checked={template === id}
                  onChange={() => setTemplate(id)}
                />
                <b>{t(`create.${id}`)}</b>
                <small>{t(`create.${id}Hint`)}</small>
              </label>
            ))}
          </div>
        </fieldset>
        {usable.length > 1 && (
          <div className="flex items-center justify-between gap-3">
            <span className="k-app-label">{t('create.computer')}</span>
            <HostChoice hosts={usable} value={hostId} onChange={setHostId} />
          </div>
        )}
        {error && <Failure>{t('make.failed', { error })}</Failure>}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={close}>
            {t('create.cancel')}
          </Button>
          <Button type="submit" disabled={!name.trim()} loading={busy}>
            {t('create.go')}
          </Button>
        </DialogFooter>
      </form>
    </Frame>
  )
}
