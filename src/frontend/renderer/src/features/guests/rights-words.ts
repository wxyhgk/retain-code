import { useTranslation } from 'react-i18next'
import type { GuestRights } from '@shared/remote/share'

/** What a guest may do, in a few words. */
export function useRightsWords({ send, direct, approve, take }: GuestRights): string {
  const { t } = useTranslation('share')
  const sends = direct ? 'direct' : send ? 'send' : null
  const may = sends
    ? approve
      ? (`${sends}Approve` as const)
      : sends
    : approve
      ? 'approve'
      : take
        ? null
        : 'watch'
  return [may && t(`may.${may}`), take && t('may.take')].filter(Boolean).join(' · ')
}
