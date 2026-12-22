// The folder of the user's RetainNote, whose server the agent host starts. Only the system's
// dialog sets it: whoever names the folder names a program to run, so neither a page nor an agent
// may, and it is kept apart from the settings, which both can change.

import { join } from 'node:path'
import type { NotesFolderChoice } from '@shared/notes'
import { readJsonFile, writeFileAtomic } from '../../../common/node/json-file'
import { isRetainNote } from '../../../common/node/retain-note'

export class NotesFolder {
  private readonly file: string

  constructor(userDataPath: string) {
    this.file = join(userDataPath, 'retainnote.json')
  }

  async get(): Promise<string | null> {
    const read = await readJsonFile(this.file)
    if (read.kind !== 'ok' || typeof read.value !== 'object' || read.value === null) return null
    const { folder } = read.value as { folder?: unknown }
    return typeof folder === 'string' && folder !== '' ? folder : null
  }

  /** Keeps what the dialog gave, when it is RetainNote's folder; null when it was closed. */
  async choose(chosen: string | null): Promise<NotesFolderChoice> {
    if (chosen === null) return { failure: 'cancelled' }
    if (!(await isRetainNote(chosen))) return { failure: 'not_retainnote' }
    await writeFileAtomic(this.file, `${JSON.stringify({ folder: chosen }, null, 2)}\n`)
    return { folder: chosen }
  }
}
