// Handing a wish about the settings to an agent: it goes into a new session's composer for the user
// to send, as a small app's description does. Agents find and change settings with Kettu's own tools.

import { startingAgent } from '@shared/agent-availability'
import { isBuiltinToolDisabled } from '@shared/kettu-builtin'
import type { SettingsFile } from '@shared/settings'
import { emitAppEvent } from '@renderer/app/events'
import {
  flushDraft,
  newSessionDraftId,
  readDraft,
  writeDraft,
} from '@renderer/features/session/composer/drafts'
import { i18n } from '@renderer/lib/i18n'
import { errorMessage } from '@renderer/lib/host'
import type { HostScope } from '@renderer/stores/host-scope'
import { toast } from '@renderer/components/ui/toast'
import { openNewSession } from '@renderer/stores/view'

/** The tools of the `settings` group an agent cannot change a setting without. */
const NEEDED_TOOLS = ['find_settings', 'change_settings']

/** Whether the agent a new session starts with would lack the tools that change settings. */
export function lacksSettingsTools({ mcp, general }: SettingsFile): boolean {
  const agent = startingAgent(general)
  return (
    NEEDED_TOOLS.some((tool) => isBuiltinToolDisabled(mcp.kettu, 'settings', tool)) ||
    (agent !== null && mcp.kettu.off.includes(agent))
  )
}

/** Turns on what `lacksSettingsTools` misses and nothing else. */
async function allowSettingsTools({ useSettingsStore }: HostScope): Promise<void> {
  const { settings, update } = useSettingsStore.getState()
  if (!lacksSettingsTools(settings)) return
  const { off, disabledGroups = [], disabledTools = [] } = settings.mcp.kettu
  const agent = startingAgent(settings.general)
  await update({
    mcp: {
      kettu: {
        off: off.filter((id) => id !== agent),
        disabledGroups: disabledGroups.filter((group) => group !== 'settings'),
        disabledTools: disabledTools.filter((tool) => !NEEDED_TOOLS.includes(tool)),
      },
    },
  })
}

/**
 * Closes Settings and opens New session on the host whose settings the agent will change. A session
 * gets its tools when it starts, so those that are off are turned on first.
 */
export async function askAgent(wish: string, scope: HostScope): Promise<void> {
  const { hostId } = scope
  try {
    await allowSettingsTools(scope)
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
    return
  }
  const text = i18n.t('settings:ask.prompt', {
    wish: wish.trim(),
    interpolation: { escapeValue: false },
  })
  openNewSession(null, null, true, hostId)
  const draft = newSessionDraftId({ noProject: true, hostId, projectPath: null })
  const held = readDraft(draft)
  if (!held.includes(text)) writeDraft(draft, held.trim() ? `${held}\n\n${text}` : text)
  flushDraft(draft)
  emitAppEvent({ kind: 'draft-written', draft, focus: true })
}
