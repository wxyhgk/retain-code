import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm'
import { classifyReplyProjectRef } from '@shared/reply-file-link'
import { terminalPathLinks, wrappedTerminalLine } from '@shared/terminal-links'
import { parseFileRef } from '@renderer/features/files/file-refs'
import { sessionFolder } from '@renderer/lib/session-folder'
import { isMod } from '@renderer/lib/platform'
import { ensureFreshFiles, openFile, useFilesStore } from '@renderer/stores/files'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTerminalsStore } from '@renderer/stores/terminals'

interface FileTarget {
  path: string
  line: number | null
  endLine: number | null
}

const ROOTED = /^(?:[\\/]|~[\\/]|[a-z]:[\\/])/i

/** The project file a printed path names, read from `folder` first and then from the root. */
function resolveFile(reference: string, projectPath: string, folder: string): FileTarget | null {
  const { byProject, folderReads } = useFilesStore.getState()
  const files = byProject[projectPath]
  const written =
    folder && !ROOTED.test(reference) ? [`${folder}/${reference}`, reference] : [reference]
  for (const text of written) {
    const ref = parseFileRef(text, projectPath, /\s/.test(text))
    if (!ref || ref.trailingSlash) continue
    const found = classifyReplyProjectRef(
      // A full path is only taken on trust while the index does not hold every file.
      { ...ref, absolute: ref.absolute && files?.truncated === true },
      files,
      folderReads[projectPath],
      false,
    )
    if (found) return { path: found.path, line: ref.line, endLine: ref.endLine ?? null }
  }
  return null
}

/** Opens the file beside the terminal's session, whose panel may work in another folder. */
function openTarget(terminalId: string, target: FileTarget): void {
  const terminal = useTerminalsStore.getState().byId[terminalId]
  if (!terminal) return
  const sessionId = terminal.sessionId ?? terminal.owner?.sessionId
  const summary = sessionId ? useSessionsStore.getState().byId[sessionId] : undefined
  const shown = summary ? sessionFolder(summary) : terminal.projectPath
  openFile(shown, target.path, target.line, {
    fromPanel: true,
    preview: true,
    endLine: target.endLine,
    ...(shown !== terminal.projectPath && { root: terminal.projectPath }),
  })
}

/** Links the project's files among the paths a terminal printed, opened by a Mod-click. */
export function terminalFileLinks(terminalId: string, term: Terminal): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const terminal = useTerminalsStore.getState().byId[terminalId]
      const buffer = term.buffer.active
      const line = terminal && wrappedTerminalLine(y - 1, (row) => buffer.getLine(row))
      if (!line) return callback(undefined)
      const { projectPath, folder = '' } = terminal
      ensureFreshFiles(projectPath)
      const links = terminalPathLinks(line.text, (ref) => resolveFile(ref, projectPath, folder))
      const shown = links.flatMap(({ target, text, start, end }): ILink[] => {
        const from = line.places[start]
        const to = line.places[end - 1]
        if (!from || !to || from.row > y - 1 || to.row < y - 1) return []
        return [
          {
            text,
            range: {
              start: { x: from.column + 1, y: from.row + 1 },
              end: { x: to.column + to.width, y: to.row + 1 },
            },
            activate: (event) => {
              if (isMod(event)) openTarget(terminalId, target)
            },
          },
        ]
      })
      callback(shown.length > 0 ? shown : undefined)
    },
  }
}
