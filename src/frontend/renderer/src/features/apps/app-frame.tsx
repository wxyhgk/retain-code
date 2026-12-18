// The running app: its page in an isolated frame, wherever the app's computer and this client are.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Cancel01Icon } from '@hugeicons/core-free-icons'
import { cn } from 'cn'
import { useTranslation } from 'react-i18next'
import type { AppError } from '@shared/mini-apps'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  releaseSession,
  takeSession,
  type AppFrameState,
  type AppSession,
  type AppView,
} from './app-session'

export type { AppFrameState } from './app-session'

export interface AppFrameProps {
  /** The other computer the app is on, or null for this client's own host. */
  hostId: string | null
  appId: string
  /** The app's name, which names the frame to assistive technology. */
  title: string
  className?: string
  /** Increment to load the app's page again. */
  reloadSeq?: number
  /** `stopped`: its server ended and waits for a start. `problem` says why one failed, if known. */
  onState?(state: AppFrameState, problem?: string): void
  /** An error of the page or of its build; a page's also reaches the host's error list. */
  onError?(error: AppError): void
}

const LOADING: AppView = { state: 'loading', failure: null, blocked: null }
const nothing = (): (() => void) => () => {}

/**
 * Shows the app, filling its parent, which must be positioned. Mounting it starts a project app
 * the user allowed `run`; ask before mounting. Unmounting keeps the page alive for a few minutes,
 * so the app goes on where it was when another place mounts it.
 */
export function AppFrame(props: AppFrameProps) {
  // Another app is another frame.
  return <Frame key={`${props.hostId ?? ''}/${props.appId}`} {...props} />
}

function Frame({
  hostId,
  appId,
  title,
  className,
  reloadSeq = 0,
  onState,
  onError,
}: AppFrameProps) {
  const { t } = useTranslation('artifacts')
  const place = useRef<HTMLDivElement>(null)
  const [session, setSession] = useState<AppSession | null>(null)
  const view = useSyncExternalStore(
    session?.subscribe ?? nothing,
    useCallback(() => session?.getView() ?? LOADING, [session]),
  )
  const { state, failure, blocked } = view
  const problem = failure?.message || (failure?.reason === 'page' ? t('viewer.stoppedTitle') : '')

  const titled = useRef(title)
  useLayoutEffect(() => {
    const taken = takeSession(hostId, appId, titled.current)
    taken.place(place.current!)
    // The session is made with the place it fills, which only an effect can do.
    setSession(taken)
    return () => releaseSession(taken)
  }, [hostId, appId])

  useEffect(() => {
    titled.current = title
    session?.rename(title)
  }, [session, title])

  const told = useRef({ onState, onError })
  useEffect(() => {
    told.current = { onState, onError }
  })
  useEffect(() => {
    session?.report((error) => told.current.onError?.(error))
  }, [session])
  useEffect(() => {
    if (session) told.current.onState?.(state, problem || undefined)
  }, [session, state, problem])

  const loaded = useRef(reloadSeq)
  useEffect(() => {
    if (!session || loaded.current === reloadSeq) return
    loaded.current = reloadSeq
    void session.open()
  }, [session, reloadSeq])

  const host = blocked ? URL.parse(blocked)?.host : null
  const down = state === 'failed' || state === 'stopped'
  return (
    <div className={cn('absolute inset-0', className)}>
      <div
        ref={place}
        inert={down}
        className={cn(
          'absolute inset-0 opacity-0 transition-opacity duration-(--duration-fast) *:size-full *:border-0',
          state === 'ready' && 'opacity-100',
        )}
      />
      {state === 'loading' && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center text-secondary">
          <Spinner />
        </div>
      )}
      {down && (
        <div
          role="status"
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center"
        >
          <p className="font-medium text-ink">
            {t(state === 'stopped' ? 'appFrame.stopped' : 'appFrame.failed')}
          </p>
          {problem && <p className="max-w-md text-secondary">{problem}</p>}
          <Button variant="secondary" onClick={() => void session?.open()}>
            {t(state === 'stopped' ? 'appFrame.start' : 'viewer.retry')}
          </Button>
        </div>
      )}
      {blocked && host && (
        <div
          role="status"
          className="absolute inset-x-3 top-2.5 z-10 flex items-center gap-2 rounded-xl bg-card p-1.5 pl-3.5 shadow-card"
        >
          <span className="min-w-0 flex-1 truncate text-secondary" title={host}>
            {t('appFrame.blocked', { host })}
          </span>
          <a
            href={blocked}
            target="_blank"
            rel="noreferrer"
            onClick={() => session?.dismissBlocked()}
            className="ui-as-tool ui-as-tool--label flex-none"
          >
            {t('viewer.openInBrowser')}
          </a>
          <button
            type="button"
            aria-label={t('viewer.dismiss')}
            title={t('viewer.dismiss')}
            onClick={() => session?.dismissBlocked()}
            className="ui-as-icon-btn"
          >
            <Icon icon={Cancel01Icon} size={15} />
          </button>
        </div>
      )}
    </div>
  )
}
