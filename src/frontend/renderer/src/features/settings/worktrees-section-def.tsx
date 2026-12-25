// Settings, Worktrees as data.

import { GitBranchIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { SectionDef } from './model'
import { WorktreesSection } from './worktrees-section'

export function useWorktreesSection(): SectionDef {
  const { t } = useTranslation('settings')
  return {
    id: 'worktrees',
    title: t('sections.worktrees'),
    description: t('pages.worktrees'),
    icon: GitBranchIcon,
    rows: [
      {
        id: 'worktrees',
        setting: 'worktrees.folders',
        searchOnly: true,
        render: () => null,
      },
    ],
    footer: <WorktreesSection />,
  }
}
