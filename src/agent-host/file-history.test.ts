import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileHistory } from './file-history'

const FILE = '/project/a.ts'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

describe('FileHistory', () => {
  let folder: string
  let now: number
  let history: FileHistory
  beforeEach(async () => {
    folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-history-'))
    now = 1_790_000_000_000
    history = new FileHistory(folder, () => now)
  })
  afterEach(() => rm(folder, { recursive: true, force: true }))

  const save = (before: string, after: string, file = FILE) =>
    history.keep(file, Buffer.from(before), Buffer.from(after))
  const texts = async (file = FILE) =>
    Promise.all((await history.list(file)).map(async ({ at }) => `${await history.read(file, at)}`))

  it('keeps the start of a burst of saves, and what another program wrote between them', async () => {
    await save('one', 'two')
    now += MINUTE
    await save('two', 'three')
    expect(await texts()).toEqual(['one'])
    now += MINUTE
    await save('by an agent', 'four')
    expect(await texts()).toEqual(['by an agent', 'one'])
    now += 10 * MINUTE
    await save('four', 'five')
    expect(await texts()).toEqual(['four', 'by an agent', 'one'])
    await history.keep(FILE, Buffer.from('five'), Buffer.from('six'), true)
    expect(await texts()).toEqual(['five', 'four', 'by an agent', 'one'])
  })

  it('drops the oldest past the most kept, and those past their age', async () => {
    for (let i = 0; i < 25; i++) {
      await save(`v${i}`, `v${i + 1}`)
      now += 10 * MINUTE
    }
    const kept = await texts()
    expect(kept).toHaveLength(20)
    expect(kept[0]).toBe('v24')
    expect(kept.at(-1)).toBe('v5')
    now += 31 * DAY
    expect(await texts()).toEqual([])
    await new FileHistory(folder, () => now).keep('/b', Buffer.from('x'), Buffer.from('y'))
    expect(await readdir(folder)).toHaveLength(1)
  })

  it('keeps no copy of files that hold secrets', async () => {
    for (const name of ['.env', '.env.local', 'id_ed25519', 'server.key', 'credentials.json']) {
      await save('token=1', 'token=2', `/project/${name}`)
    }
    expect(await readdir(folder)).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('is readable by its owner alone', async () => {
    await save('one', 'two')
    const [name] = await readdir(folder)
    const [version] = await readdir(path.join(folder, name!))
    expect((await stat(path.join(folder, name!))).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(folder, name!, version!))).mode & 0o777).toBe(0o600)
  })
})
