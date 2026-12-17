// A suggestion to tidy Kettu's own memory, in Settings > Memory. It only opens the entries' pages,
// where the user edits or deletes them; nothing changes by itself.

import { useTranslation } from 'react-i18next'
import type { MemoryUpkeepEntry } from '@shared/memory-upkeep'
import { useClock } from '@renderer/lib/use-now'
import { openSettingsItem } from '@renderer/stores/view'
import { SetButton } from './controls'
import { dismissSuggestion, suggestedItem, type MemorySuggestion } from './memory-suggestions'

const MONTH = 30 * 86_400_000

export function MemorySuggestionRow({
  suggestion,
  onOpen,
}: {
  suggestion: MemorySuggestion
  onOpen?: () => void
}) {
  const { t } = useTranslation('settings')
  const months = useClock((now) =>
    Math.floor((now - suggestion.entries[0].entry.updatedAt) / MONTH),
  )
  const [older, newer] = suggestion.entries
  const open = (item: MemoryUpkeepEntry): void => {
    onOpen?.()
    openSettingsItem('memory', suggestedItem(item))
  }
  return (
    <div className="ui-sg-row">
      <span className="ui-sg-label">
        <b>
          {newer && newer.entry.title !== older.entry.title
            ? t('memory.upkeep.pair', { first: older.entry.title, second: newer.entry.title })
            : older.entry.title}
        </b>
        <small>
          {suggestion.kind === 'stale'
            ? t('memory.upkeep.stale', { count: months })
            : t(`memory.upkeep.${suggestion.kind}`)}
        </small>
      </span>
      <span className="ui-sg-control">
        <span className="ks-inline-actions ks-inline-actions--wrap">
          {newer ? (
            <>
              <SetButton onClick={() => open(older)}>{t('memory.upkeep.openOlder')}</SetButton>
              <SetButton onClick={() => open(newer)}>{t('memory.upkeep.openNewer')}</SetButton>
            </>
          ) : (
            <SetButton onClick={() => open(older)}>{t('memory.upkeep.open')}</SetButton>
          )}
          <SetButton variant="ghost" onClick={() => dismissSuggestion(suggestion.id)}>
            {t('memory.upkeep.dismiss')}
          </SetButton>
        </span>
      </span>
    </div>
  )
}
