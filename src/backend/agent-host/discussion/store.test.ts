import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { MAX_NOTES } from '@shared/discussion'
import { DiscussionStore, parseDiscussionsFile } from './store'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

const note = (id: string, sessionId = 's1') => ({
  id,
  sessionId,
  guest: null,
  text: id,
  anchor: null,
})

it('keeps what people said over a restart, until the session goes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discussion-'))
  dirs.push(dir)
  const first = new DiscussionStore(dir, () => {})
  await first.add(note('a'))
  expect(await first.add(note('a'))).toMatchObject({ added: false })
  const codex = { id: 'g', name: 'Codex', agent: true as const }
  await first.add({ ...note('b', 's2'), guest: codex })
  await first.settle('s1', 'a', true)
  await first.flush()

  const second = new DiscussionStore(dir, () => {})
  expect(await second.list('s1')).toMatchObject([{ id: 'a', settled: true }])
  await second.sessionRemoved('s1')
  await second.flush()
  expect(await readFile(path.join(dir, 'state', 'discussions.json'), 'utf8')).not.toContain('"s1"')
  expect(await second.list('s2')).toMatchObject([{ guest: codex }])
})

it('drops a settled comment before anything else, once a session has too many', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'discussion-'))
  dirs.push(dir)
  const store = new DiscussionStore(
    dir,
    () => {},
    () => 1,
  )
  for (let i = 0; i < MAX_NOTES; i++) await store.add(note(`n${i}`))
  await store.settle('s1', 'n7', true)
  expect(await store.add(note('new'))).toMatchObject({ dropped: [{ id: 'n7' }] })
  expect(await store.add(note('newer'))).toMatchObject({ dropped: [{ id: 'n0' }] })
  const times = (await store.list('s1')).map(({ at }) => at)
  expect(times).toEqual([...times].sort((a, b) => a - b))
  await store.flush()
})

it('reads each note on its own, and keeps the words of one whose place does not read', () => {
  const kept = { ...note('a'), settled: false, at: 1 }
  expect(
    parseDiscussionsFile({
      notes: [
        kept,
        { ...kept, text: '' },
        { ...kept, guest: {} },
        { ...kept, anchor: { kind: 'x' } },
        3,
      ],
    }),
  ).toEqual({ version: 1, notes: [kept, kept] })
  expect(parseDiscussionsFile({ notes: {} })).toEqual(expect.any(String))
})
