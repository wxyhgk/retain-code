import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  capabilityNamespace,
  type CapabilityTransport,
} from '@shared/artifact-runtime/capabilities'
import { testApps, type TestApps } from './testing'

let made: TestApps

beforeEach(async () => {
  made = await testApps()
  await made.write('a', {
    'app.json': { name: 'A', permissions: ['files.read', 'files.write', 'run'] },
    'index.html': '',
  })
  for (const permission of ['files.read', 'files.write', 'run'] as const) {
    await made.apps.allow('a', permission, true)
  }
})

afterEach(() => made.apps.stop())

type Calls = Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>

/** What one window's page gets from `kettu.use`, with the client's relaying left out. */
async function window(): Promise<Calls> {
  let n = 0
  const id = `w${Math.random().toString(36).slice(2)}`
  const send = async (
    kind: string,
    cap: string,
    op: string | undefined,
    args: unknown,
    onEvent: (event: unknown) => void,
  ): Promise<unknown> => {
    const m = `${id}-${++n}`
    const message = { v: 1, id: m, kind, cap, ...(op ? { op, args } : {}) }
    const answer = await made.apps.message('p', 'a', message, m, (event) => {
      if ('event' in event) onEvent(event.event)
    })
    if ('ok' in answer && !answer.ok) throw answer.error
    return 'ok' in answer ? answer.value : undefined
  }
  const transport: CapabilityTransport = {
    call: (cap, op, args) => send('call', cap, op, args, () => {}),
    stream: (cap, op, args, onEvent, onEnd) => {
      void send('stream', cap, op, args, onEvent).then(
        () => onEnd?.(null),
        (error) => onEnd?.(error),
      )
      return () => {}
    },
  }
  const out: Calls = {}
  for (const cap of ['data', 'files', 'files_write', 'run']) {
    const { ops } = (await send('use', cap, undefined, null, () => {})) as { ops: string[] }
    out[cap] = capabilityNamespace(cap, ops, transport) as Calls[string]
  }
  return out
}

it('lets a page keep data, use files and run a program, and tells two windows apart', async () => {
  const one = await window()
  const two = await window()
  expect(await one.data!.get!('doc')).toBeNull()
  expect(await two.data!.get!('doc')).toBeNull()
  await one.data!.set!('doc', { n: 1 })
  await one.data!.set!('doc', { n: 2 })
  await expect(two.data!.set!('doc', { n: 9 })).rejects.toMatchObject({ code: 'conflict' })
  expect(await two.data!.get!('doc')).toEqual({ n: 2 })
  await two.data!.set!('doc', { n: 3 })
  expect(await one.data!.get!('doc')).toEqual({ n: 3 })

  const bytes = new Uint8Array([0, 255, 7])
  await one.files_write!.write!('out/x.bin', bytes)
  expect(await one.files!.read!('out/x.bin', { as: 'bytes' })).toEqual(bytes)

  const command = [process.execPath, '-e', 'process.stdin.pipe(process.stdout)']
  expect(await one.run!.exec!(command, { input: 'hello' })).toEqual({
    code: 0,
    signal: null,
    stopped: null,
    stdout: 'hello',
    stderr: '',
  })
})

it('saves a page’s quick writes one after another, without a conflict with itself', async () => {
  const page = await window()
  expect(await page.data!.get!('doc')).toBeNull()
  const doc = { n: 1 }
  const first = page.data!.set!('doc', doc)
  doc.n = 2
  await Promise.all([first, page.data!.set!('doc', doc), page.data!.set!('doc', { n: 3 })])
  expect(await page.data!.get!('doc')).toEqual({ n: 3 })
})

it('tells the files its pages wrote from the app’s source', async () => {
  const page = await window()
  await page.files_write!.write!('notes/a.txt', 'text')
  expect(made.apps.written('a')).toEqual(['notes/a.txt'])
  await expect(page.files_write!.write!('app.json', '{}')).rejects.toMatchObject({
    code: 'not_allowed',
  })
  expect(made.apps.written('a')).toEqual(['notes/a.txt'])
})

it('counts a failed build among the errors until the page loads again', async () => {
  made.apps.buildFailed('a', 'first')
  made.apps.buildFailed('a', 'second')
  expect((await made.apps.logs('a')).errors).toMatchObject([{ message: 'second', source: 'build' }])
  await made.apps.loaded('a')
  expect((await made.apps.logs('a')).errors).toEqual([])
})
