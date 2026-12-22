import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NotesFolder } from './folder'

let root: string
let notes: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-notes-folder-'))
  notes = path.join(root, 'retain-note')
  await mkdir(path.join(notes, 'src', 'retainnote'), { recursive: true })
  await writeFile(path.join(notes, 'package.json'), JSON.stringify({ name: 'retainnote' }))
  await writeFile(path.join(notes, 'src', 'retainnote', 'serve.mjs'), '')
})
afterEach(() => rm(root, { recursive: true, force: true }))

describe('the folder RetainNote is in', () => {
  it('is kept as the user chose it', async () => {
    const own = new NotesFolder(root)
    expect(await own.get()).toBeNull()
    expect(await own.choose(notes)).toEqual({ folder: notes })
    expect(await new NotesFolder(root).get()).toBe(notes)
  })

  it('stays what it was when the dialog is closed or gives another folder', async () => {
    const own = new NotesFolder(root)
    await own.choose(notes)
    expect(await own.choose(null)).toEqual({ failure: 'cancelled' })
    expect(await own.choose(root)).toEqual({ failure: 'not_retainnote' })
    expect(await own.get()).toBe(notes)
  })

  it('is none when its file is broken', async () => {
    for (const text of ['{', '[]', '{"folder":7}', '{"folder":""}']) {
      await writeFile(path.join(root, 'retainnote.json'), text)
      expect(await new NotesFolder(root).get()).toBeNull()
    }
  })
})
