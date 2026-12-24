// What other features use of slots.

export { useArtifactFormats, type Exported } from './export-slot'
export {
  useSlotActions,
  type SlotAction,
  type SlotPlace,
  siteOf,
  textSubject,
  useActions,
} from './slot-actions'
export { SlotButtons } from './slot-buttons'

export { usePluginLines, openLead } from './slot-items'

export {
  setEntryShown,
  useEntryShown,
  entryShown,
  showEntryPatch,
  sourceKey,
  type ChosenEntry,
} from './choices'
export { slotIcon, pluginIcon } from './plugin-icon'

export { answerClick, type ClickedAction } from './answer'
export { type OwnSlots, type OwnPage } from './own-types'
export { type PluginEntry } from './entry'
export { openPluginHome } from './plugin-home'
export { useShownWindowEntries } from './use-entries'
export { useMissingSearchActions, OWN_SLOTS } from './own-slots'
export { useSlotHosts } from './use-slot-hosts'
export { useComposerItems } from './composer-items'
export { StatusSlot } from './status-slot'
export { ComposerSlot } from './composer-slot'
export { MessageSlot } from './message-slot'
export { useToolCard } from './tool-card'
export { ToolCard } from './tool-slot'

export { useSidebarPages, type SidebarPageEntry } from './sidebar-slot'
export { useToolbarEntries, withOffered, TOOLBAR_PLACE } from './toolbar-slot'
export { PluginHomeButton, PluginHomeItem } from './slot-menu'
export { pluginPlace } from './place'
export { SlotSpot } from './slot-spot'
export { MenuSlot, ExportFormats } from './menu-slot'
