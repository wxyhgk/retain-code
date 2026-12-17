import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { APP_START_PATH } from '@shared/app-pages'
import type { AppFrameRequest } from '@shared/ipc'
import { artifactHost } from '../artifacts/origins'
import { mayRequest } from '../artifacts/policy'
import { AppFrames } from './frames'

vi.mock('electron', () => ({}))

interface Window {
  contents: WebContents
  emit(event: 'did-navigate' | 'destroyed'): void
}

function window(): Window {
  const listeners = new Map<string, (() => void)[]>()
  const on = (event: string, listener: () => void): void =>
    void listeners.set(event, [...(listeners.get(event) ?? []), listener])
  return {
    contents: { on, once: on, isDestroyed: () => false } as unknown as WebContents,
    emit: (event) => listeners.get(event)?.forEach((listener) => listener()),
  }
}

function frames(): { frames: AppFrames; asked: [WebContents, AppFrameRequest][]; gone: string[] } {
  const asked: [WebContents, AppFrameRequest][] = []
  const gone: string[] = []
  return {
    asked,
    gone,
    frames: new AppFrames({
      request: (contents, request) => asked.push([contents, request]),
      cancelled: (_, id) => gone.push(id),
      answerMs: 50,
    }),
  }
}

const HOST = 'b'.repeat(32)

describe('the desktop’s frames of mini apps', () => {
  it('give each app of each computer an origin of its own, by its window alone', () => {
    const { frames: apps } = frames()
    const one = window()
    const url = apps.open(one.contents, null, 'notes', false)
    const other = apps.open(one.contents, HOST, 'notes', false)
    expect(new Set([url, other, apps.open(one.contents, null, 'todo', false)]).size).toBe(3)
    expect(apps.isOpenedIn(one.contents, url)).toBe(true)
    expect(apps.isOpenedIn(window().contents, url)).toBe(false)
    apps.close(one.contents, url)
    expect(apps.isOpenedIn(one.contents, url)).toBe(false)
    one.emit('did-navigate')
    expect(apps.isOpenedIn(one.contents, other)).toBe(false)
    for (const id of ['../x', 'A', '', 1]) {
      expect(() => apps.open(one.contents, null, id, false)).toThrow()
    }
    expect(() => apps.open(one.contents, 'x', 'notes', false)).toThrow()
  })

  it('reach the CDNs only with the network permission, and nothing else ever', () => {
    const { frames: apps } = frames()
    const { contents } = window()
    const host = artifactHost(apps.open(contents, null, 'notes', false))!
    const may = (url: string): boolean => mayRequest(host, url, apps.isStrict(host))
    expect(may('https://unpkg.com/x.js')).toBe(false)
    expect(may('http://127.0.0.1:8080/')).toBe(false)
    expect(may('ws://127.0.0.1:8080/')).toBe(false)
    expect(may(`kettu-artifact://${host}/a`)).toBe(true)
    apps.open(contents, null, 'notes', true)
    expect(may('https://unpkg.com/x.js')).toBe(true)
    expect(may('https://example.com/')).toBe(false)
  })

  it('answer their pages through the window that opened them, with the policy here', async () => {
    const { frames: apps, asked } = frames()
    const { contents } = window()
    const url = apps.open(contents, null, 'notes', false)
    const response = apps.respond(
      new Request(`${url}a/b?c=1`, { headers: { accept: 'text/html' } }),
    )
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    const { id, ...request } = asked[0]![1]
    expect(request).toMatchObject({ url: '/a/b?c=1', method: 'GET', body: null })
    const other = window().contents
    expect(await apps.answer(other, id, { status: 200, done: true })).toBe(false)
    const bytes = new TextEncoder().encode('hello').buffer
    const headers = { 'content-type': 'text/html', 'content-security-policy': 'default-src *' }
    expect(await apps.answer(contents, id, { status: 201, headers, bytes })).toBe(true)
    expect(await apps.answer(contents, id, { done: true })).toBe(true)
    const answer = await response
    expect(answer.status).toBe(201)
    expect(answer.headers.get('content-type')).toBe('text/html')
    expect(answer.headers.get('content-security-policy')).not.toContain('*')
    expect(await answer.text()).toBe('hello')
    expect(await apps.answer(contents, id, { done: true })).toBe(false)
  })

  it('begin with a page main gives itself, which waits for no answer of the window', async () => {
    const { frames: apps, asked } = frames()
    const { contents } = window()
    const url = apps.open(contents, null, 'notes', false)
    const start = await apps.respond(new Request(`${url}${APP_START_PATH.slice(1)}?%2Fa`))
    expect(start.status).toBe(200)
    expect(start.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(await start.text()).toContain('location.replace(location.origin+')
    expect(asked).toHaveLength(0)
  })

  it('answer no other origin and no app that is closed, and do not wait for ever', async () => {
    const { frames: apps, asked, gone } = frames()
    const one = window()
    const url = apps.open(one.contents, null, 'notes', false)
    const foreign = new Request(url, { headers: { 'x-a': '1' } })
    Object.defineProperty(foreign, 'headers', {
      value: new Map([['origin', `kettu-artifact://${'0'.repeat(26)}`]]),
    })
    expect((await apps.respond(foreign)).status).toBe(404)
    expect(asked).toHaveLength(0)
    expect((await apps.respond(new Request(url))).status).toBe(504)
    expect(gone).toHaveLength(1)
    const left = apps.respond(new Request(url))
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    one.emit('did-navigate')
    expect((await left).status).toBe(503)
    expect((await apps.respond(new Request(url))).status).toBe(404)
  })
})
