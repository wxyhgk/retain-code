// Settings > Agents > Sessions agents start: optional host-wide limits on concurrent working
// child sessions, reports per user message, unarchived child sessions and tokens per child session
// (empty = unlimited), and whether a repeated task is refused.

import { useTranslation } from 'react-i18next'
import type { StartedLimitKey } from '@shared/started-sessions'
import type { SettingId } from '@shared/settings-catalog'
import type { GroupDef, RowDef } from './model'
import { GroupNote } from './rows'
import { LimitField, RefuseRepeatsSwitch } from './started-rows'

const ROWS: readonly { key: StartedLimitKey; setting: SettingId }[] = [
  { key: 'working', setting: 'agents.started-working' },
  { key: 'reports', setting: 'agents.started-reports' },
  { key: 'unarchived', setting: 'agents.started-unarchived' },
  { key: 'tokens', setting: 'agents.started-tokens' },
]

/** The group of limits, under Idle sessions. */
export function useStartedSessionRows(): RowDef[] {
  const { t } = useTranslation('settings')
  const group: GroupDef = {
    id: 'started-sessions',
    label: t('agents.started.group'),
    note: <GroupNote>{t('agents.started.note')}</GroupNote>,
  }
  return [
    ...ROWS.map(({ key, setting }) => ({
      id: `started-${key}`,
      setting,
      group,
      render: () => <LimitField limit={key} label={t(`agents.started.${key}.name`)} />,
    })),
    {
      id: 'started-refuse-repeats',
      setting: 'agents.started-refuse-repeats',
      group,
      render: () => <RefuseRepeatsSwitch label={t('agents.started.refuseRepeats.name')} />,
    },
  ]
}
