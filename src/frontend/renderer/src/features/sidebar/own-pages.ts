// Kettu's own pages of the sidebar, as entries of the slot plugins add theirs to.

import {
  KanbanIcon,
  PieChartIcon,
  StackStarIcon,
  Store01Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import { APPS_ICON } from '@renderer/features/apps/icon'
import { NOTES_ICON } from '@renderer/features/notes'
import { type OwnPage } from '@renderer/features/slots'
import { i18n } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import {
  openApps,
  openArtifacts,
  openMarketplace,
  openNotes,
  openOverview,
  openRoutines,
  openUsage,
} from '@renderer/stores/view'

export const KETTU_PAGES: readonly OwnPage[] = [
  {
    key: 'overview',
    icon: KanbanIcon,
    label: () => i18n.t('sidebar:nav.overview'),
    open: openOverview,
    shows: (main) => main.kind === 'overview',
  },
  {
    key: 'notes',
    icon: NOTES_ICON,
    label: () => i18n.t('sidebar:nav.notes'),
    open: openNotes,
    shows: (main) => main.kind === 'notes',
    // RetainNote's page is drawn by the desktop app, over its own window.
    useAvailable: () => !isWeb,
  },
  {
    key: 'artifacts',
    icon: StackStarIcon,
    label: () => i18n.t('sidebar:nav.artifacts'),
    open: openArtifacts,
    shows: (main) =>
      main.kind === 'artifacts' || (main.kind === 'artifact' && main.back.kind === 'artifacts'),
  },
  {
    key: 'apps',
    icon: APPS_ICON,
    label: () => i18n.t('sidebar:nav.apps'),
    open: openApps,
    shows: (main) => main.kind === 'apps' || main.kind === 'app',
  },
  {
    key: 'routines',
    icon: TimeScheduleIcon,
    label: () => i18n.t('sidebar:nav.routines'),
    open: openRoutines,
    shows: (main) => main.kind === 'routines' || main.kind === 'routine',
  },
  {
    key: 'marketplace',
    icon: Store01Icon,
    label: () => i18n.t('sidebar:nav.marketplace'),
    open: () => openMarketplace(),
    shows: (main) => main.kind === 'marketplace',
  },
  {
    key: 'usage',
    icon: PieChartIcon,
    label: () => i18n.t('usage:nav.usage'),
    open: openUsage,
    shows: (main) => main.kind === 'usage',
  },
]
