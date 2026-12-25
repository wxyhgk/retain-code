// Where a handoff file is saved, and which one is opened. The agent host writes and reads it.

import { join } from 'node:path'
import { app, type BrowserWindow, dialog } from 'electron'
import { HANDOFF_EXTENSION, HANDOFF_LIMITS, handoffFileName } from '@shared/handoff'
import { t } from './i18n'

const filters = (): Electron.FileFilter[] => [
  { name: t('dialogs.handoffFile'), extensions: [HANDOFF_EXTENSION] },
]

export async function chooseHandoffTarget(
  window: BrowserWindow | null,
  title: unknown,
): Promise<string | null> {
  if (typeof title !== 'string' || title.length > HANDOFF_LIMITS.title) {
    throw new Error('A title must be a short string')
  }
  const options: Electron.SaveDialogOptions = {
    title: t('dialogs.saveHandoff'),
    defaultPath: join(app.getPath('downloads'), handoffFileName(title)),
    filters: filters(),
  }
  const result = window
    ? await dialog.showSaveDialog(window, options)
    : await dialog.showSaveDialog(options)
  return result.canceled || !result.filePath ? null : result.filePath
}

export async function chooseHandoffFile(window: BrowserWindow | null): Promise<string | null> {
  const options: Electron.OpenDialogOptions = {
    title: t('dialogs.openHandoff'),
    filters: filters(),
    properties: ['openFile', 'dontAddToRecent'],
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}
