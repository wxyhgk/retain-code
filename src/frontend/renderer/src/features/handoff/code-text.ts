import { useTranslation } from 'react-i18next'
import type { HandoffCodeSummary } from '@shared/handoff'

/** What code goes along, in a line. */
export function useCodeText(): (code: HandoffCodeSummary) => string {
  const { t } = useTranslation('share')
  return (code) => {
    if (code.kind === 'files') return t('handoff.code.files', { count: code.changed })
    const parts = [
      code.branch && t('handoff.code.branch', { name: code.branch }),
      code.history === 'whole' && t('handoff.code.commits', { count: code.commits }),
      code.changed > 0 && t('handoff.code.changed', { count: code.changed }),
    ].filter(Boolean)
    return parts.join(t('handoff.comma'))
  }
}
