import { openPluginPage } from '@renderer/features/marketplace'
import type { SlotPlugin } from './entry'

export function openPluginHome({ surface, hostId }: SlotPlugin): void {
  openPluginPage(surface.pluginId, { hostId })
}
