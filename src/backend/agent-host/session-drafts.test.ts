import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SESSION_DRAFT_CHARS } from '@shared/session-drafts'
import { SessionDraftStore, WINDOWS } from './session-drafts'

const PHONE = 'phone'
const all = (): boolean => true

describe('SessionDraftStore', () => {
  let folder: string
  let now: number
  let logged: string[]

  const open = (): SessionDraftStore =>
    new SessionDraftStore(
      folder,
      (_level, message) => logged.push(message),
      () => now,
    )
  const file = (): string => path.join(folder, 'state', 'session-drafts.json')

  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-drafts-'))
    now = 1_000_000
    logged = []
  })

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true })
  })

  it('keeps a draft across a restart', async () => {
    const store = open()
    await store.set('a', 'hello', 100, WINDOWS)
    await store.flush()
    expect(await open().list(all)).toEqual([{ sessionId: 'a', text: 'hello', at: 999_900 }])
  })

  it('keeps the later edit of two devices, whichever arrives first', async () => {
    const store = open()
    await store.set('a', 'desktop', 100, WINDOWS)
    const stale = await store.set('a', 'phone, earlier', 5_000, PHONE)
    expect(stale).toEqual({
      draft: { sessionId: 'a', text: 'desktop', at: 999_900 },
      changed: false,
    })
    const later = await store.set('a', 'phone, later', 0, PHONE)
    expect(later.changed).toBe(true)
    expect(later.draft.text).toBe('phone, later')
  })

  it('always takes the next text of the same writer, at a later time', async () => {
    const store = open()
    const first = await store.set('a', 'one', 0, PHONE)
    const second = await store.set('a', 'one two', 50, PHONE)
    expect(second.draft.text).toBe('one two')
    expect(second.draft.at).toBeGreaterThan(first.draft.at)
  })

  it('remembers that a draft was cleared, so an older edit does not bring it back', async () => {
    const store = open()
    await store.set('a', 'hello', 100, WINDOWS)
    expect((await store.set('a', '  \n', 0, WINDOWS)).changed).toBe(true)
    expect((await store.set('a', 'hello', 5_000, PHONE)).draft.text).toBe('')
    expect((await store.list(all)).map(({ text }) => text)).toEqual([''])
  })

  it('keeps nothing for a session cleared before it had a draft', async () => {
    const store = open()
    expect((await store.set('a', '', 0, WINDOWS)).changed).toBe(false)
    expect(await store.list(all)).toEqual([])
  })

  it('removes the text of removed sessions from the file', async () => {
    const store = open()
    await store.set('a', 'secret one', 0, WINDOWS)
    await store.set('b', 'secret two', 0, WINDOWS)
    await store.set('c', 'kept', 0, WINDOWS)
    store.remove(['a'])
    expect((await store.list((id) => id !== 'b')).map(({ sessionId }) => sessionId)).toEqual(['c'])
    await store.flush()
    expect(await readFile(file(), 'utf8')).not.toContain('secret')
  })

  it('removes a session that went before the file was read', async () => {
    const before = open()
    await before.set('a', 'hello', 0, WINDOWS)
    await before.flush()
    const store = open()
    store.remove(['a'])
    expect(await store.list(all)).toEqual([])
  })

  it('keeps the drafts when no session is known', async () => {
    const store = open()
    await store.set('a', 'hello', 0, WINDOWS)
    expect(await store.list(() => false)).toEqual([])
    expect(await store.list(all)).toHaveLength(1)
  })

  it('drops the oldest drafts past the limit', async () => {
    const store = open()
    for (let i = 0; i < 201; i++) {
      now += 1
      await store.set(`s${i}`, 'text', 0, WINDOWS)
    }
    const ids = (await store.list(all)).map(({ sessionId }) => sessionId)
    expect(ids).toHaveLength(200)
    expect(ids).not.toContain('s0')
  })

  it('reads only the valid records of a file, and logs no text', async () => {
    await mkdir(path.dirname(file()), { recursive: true })
    const good = { text: 'secret', at: 5, by: WINDOWS }
    const drafts = {
      good,
      long: { ...good, text: 'x'.repeat(SESSION_DRAFT_CHARS + 1) },
      text: { ...good, text: 1 },
      time: { ...good, at: -1 },
      writer: { text: 'secret', at: 5 },
      nothing: null,
    }
    await writeFile(file(), JSON.stringify({ version: 1, drafts }))
    expect(await open().list(all)).toEqual([{ sessionId: 'good', text: 'secret', at: 5 }])

    await writeFile(file(), '{"version":1,"drafts":{"a":{"text":"secret')
    expect(await open().list(all)).toEqual([])
    expect(logged.length).toBeGreaterThan(0)
    expect(logged.join('\n')).not.toContain('secret')
  })
})
