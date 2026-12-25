import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ThreadEntry } from '@shared/thread'
import { IncomingEntries, OutgoingEntries } from './entries'
import { HandoffError } from './errors'

const KEY = 'my-own-provider-key-123'
const out = (): OutgoingEntries =>
  new OutgoingEntries({
    secrets: [KEY],
    folders: ['/Users/ann/Code/app', '/Users/ann/Code/app-worktrees/x-1a2b'],
    home: '/Users/ann',
  })
const incoming = (blobs: (string | null)[] = []): IncomingEntries =>
  new IncomingEntries({ folder: path.resolve('/here/app'), blobs, now: 5000 })
const there = (...entries: ThreadEntry[]): unknown[] => {
  const way = out()
  return entries.map((entry) => way.entry(entry))
}

const tool: ThreadEntry = {
  kind: 'tool',
  id: 'e:3',
  title: 'Edit /Users/ann/Code/app/src/a.ts',
  toolKind: 'edit',
  status: 'in_progress',
  content: [
    { type: 'diff', path: '/Users/ann/Code/app/src/a.ts', oldText: null, newText: 'x' },
    { type: 'markdown', markdown: `API said ${KEY} in /Users/ann/notes.txt` },
    { type: 'ref', ref: { kind: 'terminal', terminalId: 't1', name: 'zsh' } },
  ],
  locations: [{ path: '/Users/ann/Code/app-worktrees/x-1a2b/src/b.ts', line: 3 }],
  permission: {
    requestId: 'r1',
    options: [{ id: 'allow', name: 'Allow', kind: 'allow_always' }],
  },
  permissionResult: null,
  rawInput: '{"cwd":"/Users/ann/Code/app","password":"hunter2hunter2"}',
  structured: { card: true },
}

describe('entries that leave', () => {
  it('carry neither secrets, nor the home folder, nor anything that asks', () => {
    const way = out()
    const entry = way.entry(tool)
    const text = JSON.stringify(entry)
    expect(text).not.toMatch(/ann|hunter2|my-own|requestId|terminalId|structured/)
    expect(way.hidden).toBe(2)
    expect(entry).toMatchObject({
      title: 'Edit src/a.ts',
      status: 'cancelled',
      permission: null,
      locations: [{ path: 'src/b.ts', line: 3 }],
      content: [
        { path: 'src/a.ts' },
        { markdown: 'API said [secret hidden] in ~/notes.txt' },
        { type: 'ref', ref: { kind: 'unsupported', label: 'zsh' } },
      ],
    })
  })

  it('tell Windows paths from the project on too', () => {
    const way = new OutgoingEntries({
      secrets: [],
      folders: ['C:\\Users\\ann\\app'],
      home: 'C:\\Users\\ann',
    })
    expect(way.text('open C:\\Users\\ann\\app\\src\\a.ts')).toBe('open src\\a.ts')
    expect(way.text('{"p":"c:\\\\Users\\\\ann\\\\app\\\\a.ts"}')).toBe('{"p":"a.ts"}')
    expect(way.text('file:///C:/Users/ann/app/a.ts C:\\Users\\annabel')).toBe(
      'a.ts C:\\Users\\annabel',
    )
  })

  it('drop who sent a message, commands, and the cards that act', () => {
    const [user, ...others] = there(
      {
        kind: 'user',
        id: 'e:1',
        content: [
          { type: 'text', text: 'hi', asWritten: true },
          {
            type: 'ref',
            ref: { kind: 'link', uri: 'file:///Users/ann/Code/app/a%20b.md', name: 'a b' },
          },
          { type: 'ref', ref: { kind: 'link', uri: 'file:///Users/ann/other', name: 'other' } },
          { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'AAAA' } },
        ],
        agentRef: 'native-1',
        at: 1,
      },
      { kind: 'subagent', id: 'e:4', sessionId: 's' },
      { kind: 'session_started', id: 'e:5', sessionId: 's', after: null },
      {
        kind: 'artifact',
        id: 'e:6',
        artifactId: 'a',
        title: 't',
        action: 'create',
        version: 1,
        writes: 1,
        after: null,
      },
    )
    expect(others).toEqual([null, null, null])
    expect(user).toEqual({
      kind: 'user',
      at: 1,
      content: [
        { type: 'text', text: 'hi' },
        { type: 'ref', ref: { kind: 'link', uri: 'project:a b.md', name: 'a b' } },
        { type: 'ref', ref: { kind: 'unsupported', label: 'other' } },
        { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', blob: 'b0' } },
      ],
    })
  })
})

describe('entries that come in', () => {
  it('get new ids and paths of this computer', () => {
    const way = incoming(['f'.repeat(64)])
    const [entry] = there(tool)
    expect(way.entry(entry)).toMatchObject({
      id: 'e:1',
      permission: null,
      locations: [{ path: path.resolve('/here/app/src/b.ts') }],
    })
    const image = { kind: 'image', mimeType: 'image/png', blob: 'b0' }
    expect(way.entry({ kind: 'agent', markdown: '', attachments: [image], at: 9e9 })).toEqual({
      kind: 'agent',
      id: 'e:2',
      markdown: '',
      attachments: [{ ...image, blob: 'f'.repeat(64) }],
      streaming: false,
      at: 5000,
    })
  })

  it('lose whatever a stranger added to them', () => {
    const made = incoming().entry({
      ...(there(tool)[0] as object),
      id: 'e:99',
      permission: { requestId: 'x', options: [] },
      permissionResult: { optionId: 'x', kind: 'allow_always', by: 'task' },
      structured: { x: 1 },
      elicitation: { server: 's', kind: 'url', url: 'https://example.com' },
      planVersion: 1,
    })
    expect(made).toMatchObject({
      id: 'e:1',
      permission: null,
      permissionResult: { optionId: 'handoff', kind: 'allow_once' },
    })
    expect(Object.keys(made)).not.toContain('structured')
    expect(Object.keys(made)).not.toContain('elicitation')
    expect(Object.keys(made)).not.toContain('planVersion')
    const link = (uri: string): unknown =>
      incoming().entry({
        kind: 'user',
        content: [{ type: 'ref', ref: { kind: 'link', uri, name: 'n' } }],
      })
    for (const uri of [
      'file:///etc/passwd',
      'project:../../etc/passwd',
      'project:/etc/passwd',
      'javascript:alert(1)',
      'kettu://run',
    ]) {
      expect(link(uri)).toMatchObject({ content: [{ ref: { kind: 'unsupported' } }] })
    }
    // A path that leaves the project stays text that leads nowhere.
    expect(
      incoming().entry({
        ...(there(tool)[0] as object),
        locations: [{ path: '../../x' }, { path: '~/x' }],
      }),
    ).toMatchObject({ locations: [{ path: '../../x' }, { path: '~/x' }] })
    expect(
      incoming([null]).entry({
        kind: 'agent',
        markdown: '',
        attachments: [
          { kind: 'image', mimeType: 'image/svg+xml', blob: 'b0' },
          { kind: 'image', mimeType: 'image/png', blob: 'a'.repeat(64) },
          { kind: 'image', mimeType: 'image/png', blob: 'b7' },
        ],
      }),
    ).toMatchObject({ attachments: Array(3).fill({ kind: 'unsupported' }) })
  })

  it('are refused when they ask, schedule or start something, or are malformed', () => {
    for (const odd of [
      null,
      'user',
      [],
      { kind: 'routine_change', action: 'create' },
      { kind: 'settings_change' },
      { kind: 'decision' },
      { kind: 'genui' },
      { kind: 'subagent', sessionId: 's' },
      { kind: 'session_started', sessionId: 's', after: null },
      { kind: 'takeover', agentId: 'codex', turns: 0, omitted: 0, carried: '', after: null },
      { kind: 'user', content: 'hi' },
      { kind: 'user', content: [{ type: 'text', text: 1 }] },
      { kind: 'agent', markdown: 'x', attachments: [{ kind: 'odd' }] },
      { ...(there(tool)[0] as object), status: 'in_progress' },
      { ...(there(tool)[0] as object), content: [{ type: 'diff', path: 'a' }] },
      { kind: 'turn_end', stopReason: 'end_turn', durationMs: 'long' },
      { kind: 'plan', items: [{ content: 'x', priority: 'high', status: 'running' }] },
    ]) {
      expect(() => incoming().entry(odd)).toThrow(HandoffError)
    }
  })
})
