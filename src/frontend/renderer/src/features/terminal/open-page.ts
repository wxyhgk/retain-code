import { openHostPage } from '@renderer/features/session/open-link'
import { useTerminalsStore } from '@renderer/stores/terminals'
import { newSessionPanel } from '@renderer/stores/view'

/** Opens a page a program in another computer's terminal asked for. */
export function openTerminalPage(terminalId: string, url: string): void {
  const terminal = useTerminalsStore.getState().byId[terminalId]
  if (!terminal) return
  const sessionId = terminal.sessionId ?? terminal.owner?.sessionId ?? null
  openHostPage(url, sessionId ?? newSessionPanel(terminal.projectPath))
}
