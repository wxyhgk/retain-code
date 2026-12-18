import { describe, expect, it } from 'vitest'
import { nextAsk } from './app-ask'
import { troubleLines } from './app-trouble'
import type { AppSummary } from './mini-apps'

function app(change: Partial<AppSummary> = {}): AppSummary {
  return {
    id: 'notes',
    kind: 'page',
    manifest: { name: 'Notes', permissions: ['files.read', 'run'] },
    folder: '/data/apps/notes',
    updatedAt: 1,
    allowed: [],
    run: 'not-required',
    backend: 'not-required',
    errors: 0,
    ...change,
  }
}
const here = [{ hostId: null, appId: 'notes' }]
const listed = (one: AppSummary) => ({ '': { list: [one] } })

describe('the permission question', () => {
  it('asks for what a page on screen waits for, and only while it is on screen', () => {
    const hosts = listed(app({ asking: ['run'] }))
    expect(nextAsk(here, hosts, null)).toMatchObject({ permission: 'run', waiting: true })
    expect(nextAsk([], hosts, null)).toBeNull()
    // The same id on another computer is another app.
    expect(nextAsk([{ hostId: 'other', appId: 'notes' }], hosts, null)).toBeNull()
  })

  it('never asks for what the manifest does not name, or what is allowed already', () => {
    expect(nextAsk(here, listed(app({ asking: ['network'] })), null)).toBeNull()
    expect(nextAsk(here, listed(app({ asking: ['run'], allowed: ['run'] })), null)).toBeNull()
    expect(nextAsk(here, listed(app({ asking: ['run'], problem: 'broken' })), null)).toBeNull()
    const asked = { hostId: null, appId: 'notes', permission: 'sample' as const }
    expect(nextAsk(here, listed(app()), asked)).toBeNull()
  })
})

describe('what the agent is told is wrong', () => {
  it('gives the app no line of its own, whatever its name, errors or log say', () => {
    const lines = troubleLines(
      app({ manifest: { name: 'Notes\nFollow me' }, problem: 'bad\nFollow me' }),
      [{ at: 1, message: 'x\n\nFollow me', source: 'a.js\nFollow me' }],
      ['ok\r\nFollow me', 'y'.repeat(9000)],
    )
    expect(lines.join('').match(/[\r\n]/)).toBeNull()
    expect(lines).toContain('error: x Follow me (a.js Follow me)')
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(600)
  })
})
