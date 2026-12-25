import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { inUsageWorker } from '../testing/usage-worker'
import type { UsageRow } from './model'
import { UsageStore } from './store'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const row = (key: string, project: string): UsageRow => ({
  key,
  source: 'kettu',
  agentId: 'claude-code',
  sessionId: 'sess-1',
  project,
  model: 'claude-sonnet-4-6',
  at: Date.UTC(2026, 11, 18, 12, 0, 0),
  input: 1000,
  output: 200,
  reasoning: null,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  turn: 1,
})

it('loses no write around the rest of an idle worker', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-usage-store-'))
  dirs.push(dir)
  let started = 0
  const stopped: (() => void)[] = []
  const rested = new Promise<void>((resolve) => stopped.push(resolve))
  const lost: unknown[] = []
  const store = new UsageStore({
    file: path.join(dir, 'usage.db'),
    createWorker: (file) => {
      started += 1
      const worker = inUsageWorker(file)
      return {
        ...worker,
        terminate: async () => {
          await worker.terminate()
          stopped.shift()?.()
        },
      }
    },
    log: () => {},
    onChanged: () => {},
    onProgress: () => {},
    onStatus: (status) => lost.push(status),
    restAfterMs: 20,
  })

  expect(await store.write([row('a', '/repo/a')])).toBe(1)
  await rested
  // Asked for the moment the worker went, and again while the next one starts.
  const writes = [store.write([row('b', '/repo/b')]), store.write([row('c', '/repo/c')])]
  expect(await Promise.all(writes)).toEqual([1, 1])
  expect((await store.projects()).sort()).toEqual(['/repo/a', '/repo/b', '/repo/c'])
  expect(started).toBe(2)
  expect(lost).toEqual([])

  await store.close()
  await expect(store.projects()).rejects.toThrow()
})
