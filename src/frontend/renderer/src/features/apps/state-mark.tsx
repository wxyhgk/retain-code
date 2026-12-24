import { useTranslation } from 'react-i18next'
import type { AppSummary } from '@shared/mini-apps'
import { stateOf, type AppStateWord } from './app-state'

const TONE: Record<AppStateWord, 'good' | 'busy' | 'idle' | 'bad' | 'ask'> = {
  running: 'good',
  starting: 'busy',
  installing: 'busy',
  stopped: 'idle',
  install: 'ask',
  asks: 'ask',
  failed: 'bad',
  broken: 'bad',
}

/** A dot and a word for what the app is doing; nothing for a plain page. */
export function StateMark({ app }: { app: AppSummary }) {
  const { t } = useTranslation('apps')
  const state = stateOf(app)
  if (!state) return null
  return (
    <span className="k-app-state" data-tone={TONE[state]}>
      <i aria-hidden />
      <span className="truncate">{t(`state.${state}`)}</span>
    </span>
  )
}

/** The count of errors its pages reported, which opens them. */
export function ErrorBadge({ app, onOpen }: { app: AppSummary; onOpen: () => void }) {
  const { t } = useTranslation('apps')
  if (app.errors === 0) return null
  return (
    <button type="button" className="k-app-errors app-region-no-drag" onClick={onOpen}>
      {t('errors.badge', { count: app.errors })}
    </button>
  )
}
