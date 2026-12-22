import http from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppRunInfo, RunnableApp } from '../mini-apps/runner'
import { NotesServer } from './server'

let folder: string
let server: http.Server
let base: string
let ready: boolean
let started: RunnableApp[]
let start: () => Promise<AppRunInfo>
let alive: boolean

const RUNNING: AppRunInfo = { run: 'running', backend: 'stopped' }

async function says(url: string, pid: unknown = 4242): Promise<void> {
  await mkdir(path.join(folder, '.retainnote-cache'), { recursive: true })
  await writeFile(
    path.join(folder, '.retainnote-cache', 'server.json'),
    JSON.stringify({ pid, url }),
  )
}

function notes(): NotesServer {
  return new NotesServer({
    runner: {
      start: (app) => {
        started.push(app)
        return start()
      },
      stop: async () => {},
      stopAll: async () => {},
      logs: () => ['last words'],
    },
    alive: () => alive,
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timings: { runningMs: 60, startedMs: 2_000, pollMs: 5 },
  })
}

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'kettu-notes-'))
  await writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: 'retainnote' }))
  await mkdir(path.join(folder, 'src', 'retainnote'), { recursive: true })
  await writeFile(path.join(folder, 'src', 'retainnote', 'serve.mjs'), '')
  ready = true
  alive = true
  started = []
  start = async () => {
    await says(base)
    return RUNNING
  }
  server = http.createServer((request, response) => {
    response.writeHead(ready && request.url === '/api/retainnote/started' ? 200 : 503).end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
})

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve))
  await rm(folder, { recursive: true, force: true })
})

describe('RetainNote’s server for the Notes page', () => {
  it('is the one that runs already, with none started beside it', async () => {
    await says(base)
    expect(await notes().open(folder)).toEqual({ url: `${base}retainnote` })
    expect(started).toEqual([])
  })

  it('is started once when none runs, and waited for until it answers', async () => {
    ready = false
    setTimeout(() => (ready = true), 80)
    const own = notes()
    const both = await Promise.all([own.open(folder), own.open(folder)])
    expect(both).toEqual([{ url: `${base}retainnote` }, { url: `${base}retainnote` }])
    expect(started).toHaveLength(1)
    expect(started[0]).toMatchObject({
      folder,
      dev: { command: ['node', 'src/retainnote/serve.mjs', '--port', '{port}'] },
    })
  })

  it('is started where the last one ended or no longer answers', async () => {
    alive = false
    await says(base)
    start = () => {
      alive = true
      return Promise.resolve(RUNNING)
    }
    expect(await notes().open(folder)).toEqual({ url: `${base}retainnote` })
    expect(started).toHaveLength(1)
  })

  it('says why it did not start, with its last words', async () => {
    start = () => Promise.resolve({ run: 'failed', backend: 'stopped', problem: 'no node' })
    expect(await notes().open(folder)).toEqual({
      failure: 'failed',
      message: 'no node\nlast words',
    })
  })

  it('never opens an address that is not this computer’s, whatever the folder says', async () => {
    start = () => Promise.resolve(RUNNING)
    for (const url of ['http://192.0.2.7:4321/', 'https://example.com/', 'file:///etc/passwd', 7]) {
      await says(url as string)
      expect(await notes().open(folder)).toMatchObject({ failure: 'failed' })
    }
    await says(base, 'one')
    expect(await notes().open(folder)).toMatchObject({ failure: 'failed' })
  })

  it('runs nothing from a folder that is not RetainNote’s', async () => {
    await writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: 'other' }))
    expect(await notes().open(folder)).toEqual({ failure: 'not_retainnote' })
    expect(await notes().open(path.join(folder, 'gone'))).toEqual({ failure: 'not_retainnote' })
    expect(started).toEqual([])
  })
})
