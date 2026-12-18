// What an open app shows, on its page and in a side panel's tab: the running app, or why it does
// not run and the one thing that gets it going.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { AppSummary } from '@shared/mini-apps'
import { Button } from '@renderer/components/affect/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { WindowHostAway } from '@renderer/features/shell/window-host-away'
import { openApps } from '@renderer/stores/view'
import { useHostAway, useHostName } from '@renderer/stores/window-host'
import type { HostApps } from '@renderer/stores/apps'
import { AppFrame, type AppFrameState } from './app-frame'
import { AppTile } from './app-icon'
import type { AppActions } from './app-menu'
import { needsRun } from './app-state'
import { askPermission } from './consent'
import { openAppDialog } from './dialogs-store'

/** How long a page waits for the user's answer; one given later needs the page loaded again. */
const ANSWER_MS = 8_500

/** Apps whose command question came up by itself already, which then waits for a click. */
const askedOnce = new Set<string>()

function Message({
  app,
  title,
  hint,
  busy,
  children,
}: {
  app: AppSummary | null
  title: string
  hint?: ReactNode
  busy?: boolean
  children?: ReactNode
}) {
  return (
    <div className="k-app-message" role={busy ? 'status' : undefined}>
      {busy ? (
        <Spinner className="size-5" aria-hidden role="presentation" />
      ) : (
        <AppTile app={app} large />
      )}
      <h2>{title}</h2>
      {hint && <div className="k-app-message__hint">{hint}</div>}
      {children && <div className="k-app-message__actions">{children}</div>}
    </div>
  )
}

export function AppBody({
  hostId,
  own,
  app,
  actions,
  reloadSeq,
}: {
  hostId: string | null
  own: HostApps | undefined
  /** Null while the list is read, and once the app is gone from it. */
  app: AppSummary | null
  actions: AppActions
  reloadSeq: number
}) {
  const { t } = useTranslation('apps')
  const away = useHostAway(hostId)
  const host = useHostName()(hostId)
  const [frame, setFrame] = useState<AppFrameState>('loading')
  const [problem, setProblem] = useState<string | undefined>(undefined)
  const [answered, setAnswered] = useState(0)
  const asking = app?.asking?.join() ?? ''
  const allowed = app?.allowed.join() ?? ''
  const askedAt = useRef<{ at: number; allowed: string } | null>(null)
  useEffect(() => {
    if (asking) {
      askedAt.current ??= { at: Date.now(), allowed }
      return
    }
    const asked = askedAt.current
    askedAt.current = null
    if (!asked || asked.allowed === allowed) return
    if (Date.now() - asked.at > ANSWER_MS) setAnswered((n) => n + 1)
  }, [asking, allowed])
  const waitsForRun = app !== null && !app.problem && needsRun(app)
  const key = `${hostId ?? ''}/${app?.id ?? ''}`

  useEffect(() => {
    if (!waitsForRun || away || askedOnce.has(key)) return
    askedOnce.add(key)
    askPermission(hostId, key.slice(key.indexOf('/') + 1), 'run')
  }, [waitsForRun, away, key, hostId])

  if (away) {
    return (
      <div className="k-app-away">
        <WindowHostAway hostId={hostId} read={app !== null} />
      </div>
    )
  }
  if (!app) {
    if (!own || (own.list === null && !own.error)) {
      return <Message app={null} busy title={t('page.loading')} />
    }
    if (own.list === null) return <Message app={null} title={t('page.failed')} hint={own.error} />
    return (
      <Message app={null} title={t('open.gone')} hint={t('open.goneHint')}>
        <Button variant="secondary" onClick={openApps}>
          {t('open.back')}
        </Button>
      </Message>
    )
  }

  const { name, dev } = app.manifest
  const logs = (
    <Button
      variant="secondary"
      onClick={() => openAppDialog({ kind: 'logs', hostId, appId: app.id })}
    >
      {t('menu.logs')}
    </Button>
  )
  const fix = (
    <Button loading={actions.busy} onClick={actions.fix}>
      {t('errors.fix')}
    </Button>
  )
  if (app.problem) {
    return (
      <Message
        app={app}
        title={t('open.problem')}
        hint={t('open.problemHint', { problem: app.problem })}
      >
        <Button variant="secondary" onClick={actions.source}>
          {t('menu.source')}
        </Button>
        {fix}
      </Message>
    )
  }
  if (waitsForRun) {
    return (
      <Message app={app} title={t('open.runTitle', { name })} hint={t('open.runHint', { host })}>
        <Button onClick={() => askPermission(hostId, app.id, 'run')}>{t('open.allow')}</Button>
      </Message>
    )
  }
  if (app.install === 'running') {
    return (
      <Message app={app} busy title={t('open.installing')} hint={t('open.installingHint')}>
        {logs}
      </Message>
    )
  }
  if (app.install === 'failed') {
    return (
      <Message app={app} title={t('open.installFailed')} hint={t('open.installFailedHint')}>
        {logs}
        <Button variant="secondary" loading={actions.busy} onClick={actions.install}>
          {t('page.retry')}
        </Button>
        {fix}
      </Message>
    )
  }
  if (app.install === 'needed') {
    return (
      <Message
        app={app}
        title={t('open.installTitle', { name })}
        hint={
          <>
            {t('open.installHint')}
            {dev?.install && <code className="k-app-command">{dev.install.join(' ')}</code>}
          </>
        }
      >
        <Button loading={actions.busy} onClick={actions.install}>
          {t('open.install')}
        </Button>
      </Message>
    )
  }

  // The frame knows how the app shows here: the web client needs no dev server, for one.
  const failed = frame === 'failed'
  const stopped = frame === 'stopped' && app.run !== 'starting'
  return (
    <div className="k-app-stage">
      <AppFrame
        hostId={hostId}
        appId={app.id}
        title={name}
        className="k-app-frame"
        reloadSeq={reloadSeq + answered}
        onState={(state: AppFrameState, why?: string) => {
          setFrame(state)
          setProblem(why)
        }}
      />
      {(failed || stopped || frame === 'loading') && (
        <div className="k-app-cover">
          {failed ? (
            <Message
              app={app}
              title={t('open.failed', { name })}
              hint={app.failure ?? problem ?? t('open.failedHint')}
            >
              {logs}
              <Button variant="secondary" loading={actions.busy} onClick={actions.start}>
                {t('page.retry')}
              </Button>
              {fix}
            </Message>
          ) : stopped ? (
            <Message app={app} title={t('open.stopped', { name })} hint={t('open.stoppedHint')}>
              <Button loading={actions.busy} onClick={actions.start}>
                {t('open.start')}
              </Button>
            </Message>
          ) : (
            <Message app={app} busy title={t(dev ? 'open.starting' : 'open.loading', { name })} />
          )}
        </div>
      )}
    </div>
  )
}
