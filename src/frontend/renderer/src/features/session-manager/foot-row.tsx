// The sidebar's way to the Sessions page, under its list.

import { Folder02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Glyph } from '@renderer/features/shell'
import { isGuest } from '@renderer/lib/guest'
import { openSessionManager, useViewStore } from '@renderer/stores/view'
import { useManagedCount } from './model'
import './session-manager.css'

export function SessionManagerRow() {
  // A guest reaches only what was shared with them.
  return isGuest() ? null : <Row />
}

function Row() {
  const { t } = useTranslation('sidebar')
  const count = useManagedCount()
  const active = useViewStore((s) => s.main.kind === 'sessions' && !s.settings.open)
  return (
    <div className="kettu-sm-foot">
      <button
        type="button"
        className="ui-as-side__item"
        aria-current={active ? 'page' : undefined}
        onClick={openSessionManager}
      >
        <Glyph icon={Folder02Icon} />
        <span className="ui-as-side__text">{t('manager.title')}</span>
        <span className="kettu-sm-count">{count}</span>
      </button>
    </div>
  )
}
