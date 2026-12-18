import { describe, expect, it } from 'vitest'
import type { AppManifest } from '@shared/mini-apps'
import { grantScope, parseManifest } from './manifest'

const problem = (value: unknown): string | undefined =>
  parseManifest('todo', JSON.stringify(value)).problem

const control = {
  path: 'items',
  description: 'The items.',
  kind: 'value',
  schema: { type: 'array' },
  source: { type: 'data', document: 'items' },
}

describe('parseManifest', () => {
  it('gives defaults and says what is wrong for a file that is no manifest', () => {
    for (const text of ['', '{', '[]', 'null', '{}', '{"name": 3}']) {
      const read = parseManifest('todo', text)
      expect(read.manifest).toEqual({ name: 'todo' })
      expect(read.problem).toMatch(/app\.json/)
    }
  })

  it('keeps what it knows and leaves unknown fields out', () => {
    const read = parseManifest(
      'todo',
      JSON.stringify({ name: ' To do ', permissions: ['run', 'files.read'], future: 1 }),
    )
    expect(read).toEqual({ manifest: { name: 'To do', permissions: ['files.read', 'run'] } })
  })

  it.each([
    ['an entry outside the app', { entry: '../x.html' }],
    ['an absolute entry', { entry: '/etc/x.html' }],
    ['an entry that is no page', { entry: 'app.js' }],
    ['an unknown permission', { permissions: ['everything'] }],
    ['a command as a shell line', { dev: { command: 'npm run dev' } }],
    ['an empty command', { dev: { command: [] } }],
    [
      'a build folder outside',
      { dev: { command: ['x'], build: { command: ['x'], output: '..' } } },
    ],
    [
      'a health address elsewhere',
      { dev: { command: ['x'], backend: { command: ['x'], health: '//x' } } },
    ],
    ['a control path that climbs', { controls: [{ ...control, path: '../x' }] }],
    [
      'a document that is a path',
      { controls: [{ ...control, source: { type: 'data', document: 'a/b' } }] },
    ],
    ['two controls at one path', { controls: [control, control] }],
    ['a control below another', { controls: [control, { ...control, path: 'items/one' }] }],
    [
      'a backend control without one',
      { controls: [{ ...control, source: { type: 'backend', path: '/api/x' } }] },
    ],
    ['an action on a document', { controls: [{ ...control, kind: 'action' }] }],
  ])('refuses %s', (_, fields) => {
    expect(problem({ name: 'To do', ...fields })).toBeTruthy()
  })

  it('lets a backend control reach nothing but plain paths under /api/', () => {
    const at = (path: string): string | undefined =>
      problem({
        name: 'x',
        dev: { command: ['x'], backend: { command: ['x'] } },
        controls: [{ ...control, source: { type: 'backend', path } }],
      })
    expect(at('/api/items')).toBeUndefined()
    for (const path of [
      '/admin',
      '/api/../admin',
      '/api//x',
      '/api/%2e%2e/x',
      '/api/x?y',
      '/api/',
    ]) {
      expect(at(path), path).toBeTruthy()
    }
  })
})

it('ties a yes to the commands the user was shown', () => {
  const base: AppManifest = { name: 'x', dev: { command: ['npm', 'run', 'dev'] } }
  const scope = grantScope(base, 'run')
  expect(grantScope({ ...base, name: 'other' }, 'run')).toBe(scope)
  for (const changed of [
    { ...base, dev: { command: ['npm run', 'dev'] } },
    { ...base, dev: { ...base.dev!, install: ['npm', 'install'] } },
    { ...base, dev: { ...base.dev!, build: { command: ['x'] } } },
    { ...base, dev: { ...base.dev!, backend: { command: ['x'] } } },
    { ...base, permissions: ['run' as const] },
  ]) {
    expect(grantScope(changed, 'run')).not.toBe(scope)
  }
})
