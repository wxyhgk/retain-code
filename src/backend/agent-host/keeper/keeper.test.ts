import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PortChannel } from '@shared/port-channel'
import { listenPorts } from '@shared/socket-port'
import { KeeperClient, REPLAY_DONE, type KeptChild } from './client'
import { AWAY_MS, Keeper, QUIET_MS } from './keeper'
import type { FromKeeper } from './protocol'

type Json = Record<string, unknown>

/** Says what it is told to, and tells what it hears. */
const AGENT = `
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { pid: process.pid } } })
  } else if (m.type === 'user') {
    for (const step of m.say) setTimeout(() => out(step.m), step.ms ?? 0)
  } else out({ type: 'heard', m })
}).on('close', () => process.exit(0))
`

const NOTE = { mode: 'default', plugins: false, hosted: [] }
const HOOKS = { Stop: [{ hookCallbackIds: ['stop'] }] }
const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' }
const stopHook = {
  type: 'control_request',
  request_id: 'q1',
  request: { subtype: 'hook_callback', callback_id: 'stop', input: {} },
}
const mayI = {
  type: 'control_request',
  request_id: 'q2',
  request: { subtype: 'can_use_tool', tool_name: 'Bash' },
}

let dir: string
let clock = 0
let keeper: Keeper
let done: ReturnType<typeof vi.fn<() => void>>
let closeServer: () => void
const clients: KeeperClient[] = []

function client(): KeeperClient {
  const made = new KeeperClient({
    userDataPath: dir,
    nodeRuntime: { command: process.execPath, env: {} } as never,
    hostPath: '',
    log: () => {},
  })
  clients.push(made)
  return made
}

function lines(child: KeptChild): Json[] {
  const seen: Json[] = []
  let rest = ''
  child.stdout.on('data', (chunk: Buffer) => {
    const parts = (rest + chunk.toString()).split('\n')
    rest = parts.pop()!
    for (const part of parts) seen.push(JSON.parse(part) as Json)
  })
  return seen
}

const say = (child: KeptChild, message: unknown): void =>
  void child.stdin.write(`${JSON.stringify(message)}\n`)

const init = (child: KeptChild, id: string, hooks: unknown = HOOKS): void =>
  say(child, {
    type: 'control_request',
    request_id: id,
    request: { subtype: 'initialize', hooks },
  })

async function start(host: KeeperClient, files: string[] = []) {
  expect(await host.ready()).toBe(true)
  const child = host.start({
    session: 's1',
    command: process.execPath,
    args: ['-e', AGENT],
    cwd: dir,
    env: { PATH: process.env.PATH },
    files,
  })
  const seen = lines(child)
  init(child, 'i1')
  await vi.waitFor(() => expect(seen).toHaveLength(1))
  child.note({ kept: true }, NOTE)
  return { child, seen }
}

beforeEach(async () => {
  // Short, since a socket's path has a limit.
  dir = await mkdtemp(path.join(os.tmpdir(), 'kk-'))
  clock = Date.now()
  done = vi.fn<() => void>()
  keeper = new Keeper({ now: () => clock, done })
  const server = await listenPorts(path.join(dir, 'keeper.sock'), (port) =>
    keeper.connect(port as PortChannel<FromKeeper>),
  )
  closeServer = () => void server.close()
})

afterEach(async () => {
  for (const made of clients.splice(0)) {
    for (const agent of made.waiting) made.drop(agent.id)
    made.close()
  }
  clock += AWAY_MS * 2
  keeper.check()
  closeServer()
  await rm(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('an agent that goes on without the app', () => {
  it('gives the next host what it wrote, told apart by whether a host had it', async () => {
    const first = client()
    const { child, seen } = await start(first)
    say(child, {
      type: 'user',
      say: [{ m: { type: 'assistant', n: 1 } }, { m: { type: 'assistant', n: 2 }, ms: 250 }],
    })
    await vi.waitFor(() => expect(seen).toContainEqual({ type: 'assistant', n: 1 }))
    first.leave(new Set(['s1']))
    first.close()
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(child.exitCode).toBe(0)

    const second = client()
    const [left] = await second.probe()
    expect(left).toMatchObject({ session: 's1', busy: true, owes: true, note: { kept: true } })
    const again = second.take(left!)
    const back = lines(again)
    init(again, 'i2')
    // The first answer, under the new request's id.
    await vi.waitFor(() =>
      expect(back[0]).toMatchObject({
        response: { request_id: 'i2', response: { pid: left!.pid } },
      }),
    )
    again.replay()
    await vi.waitFor(() => expect(back.at(-1)).toMatchObject({ subtype: REPLAY_DONE }))
    expect(back.slice(1, -1)).toEqual([
      { type: 'assistant', n: 1, _kept: 1, _at: clock },
      { type: 'assistant', n: 2, _kept: 2, _at: clock },
    ])
    say(again, { type: 'hi' })
    await vi.waitFor(() => expect(back.at(-1)).toEqual({ type: 'heard', m: { type: 'hi' } }))
  })

  it('has the user answer what was asked while no app was there', async () => {
    const first = client()
    const { child } = await start(first)
    say(child, {
      type: 'user',
      say: [
        { m: stopHook, ms: 150 },
        { m: mayI, ms: 150 },
      ],
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    // As a crash does: the host goes without a word.
    first.close()
    await new Promise((resolve) => setTimeout(resolve, 400))

    const second = client()
    const [left] = await second.probe()
    const again = second.take(left!)
    const back = lines(again)
    again.replay()
    await vi.waitFor(() => expect(back.at(-1)).toMatchObject({ subtype: REPLAY_DONE }))
    // Its end-of-turn hook got its answer, or the question after it would never come.
    expect(back).toContainEqual(
      expect.objectContaining({
        type: 'heard',
        m: expect.objectContaining({ type: 'control_response' }) as unknown,
      }),
    )
    expect(back).not.toContainEqual(mayI)
    again.release()
    await vi.waitFor(() => expect(back).toContainEqual(mayI))
    const heard = back.length
    say(again, { type: 'control_response', response: { request_id: 'q1' } })
    say(again, { type: 'control_response', response: { request_id: 'q2' } })
    await vi.waitFor(() => expect(back.length).toBeGreaterThan(heard))
    await new Promise((resolve) => setTimeout(resolve, 50))
    // The hook's second answer went no further.
    expect(back.slice(heard)).toEqual([
      { type: 'heard', m: { type: 'control_response', response: { request_id: 'q2' } } },
    ])
  })

  it('ends an agent whose hooks an update changed', async () => {
    const first = client()
    await start(first)
    first.leave(new Set(['s1']))
    first.close()
    const second = client()
    const [left] = await second.probe()
    const again = second.take(left!)
    const back = lines(again)
    const exit = new Promise((resolve) => again.once('exit', resolve))
    init(again, 'i2', { Stop: [], PreToolUse: [] })
    await vi.waitFor(() => expect(back[0]).toMatchObject({ response: { subtype: 'error' } }))
    await exit
    expect(second.holds('s1')).toBe(false)
  })

  it('ends with the host when it is not told to go on, and takes its files along', async () => {
    const file = path.join(dir, 'settings.json')
    await writeFile(file, '{}')
    const { child } = await start(client(), [file])
    child.stdin.end()
    await new Promise((resolve) => child.once('exit', resolve))
    expect(child.exitCode).toBe(0)
    await vi.waitFor(() => expect(existsSync(file)).toBe(false))
  })

  it('ends an agent with nothing to do after a while, and itself after the last one', async () => {
    const first = client()
    const { child, seen } = await start(first)
    say(child, { type: 'user', say: [{ m: idle }] })
    await vi.waitFor(() => expect(seen).toContainEqual(idle))
    clock += 10_000
    child.shown()
    await new Promise((resolve) => setTimeout(resolve, 50))
    first.leave(new Set(['s1']))
    first.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    keeper.check()
    expect(done).not.toHaveBeenCalled()
    clock += QUIET_MS + 1
    keeper.check()
    await vi.waitFor(() => expect(done).toHaveBeenCalled())
  })

  it('says why an agent did not start', async () => {
    const host = client()
    await host.ready()
    const child = host.start({
      session: 's2',
      command: path.join(dir, 'missing'),
      args: [],
      cwd: dir,
      env: {},
      files: [],
    })
    const error = await new Promise<NodeJS.ErrnoException>((resolve) =>
      child.once('error', resolve),
    )
    expect(error.code).toBe('ENOENT')
  })
})
