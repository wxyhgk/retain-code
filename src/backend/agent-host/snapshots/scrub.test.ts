import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { envSecrets, secretsInFolders, SnapshotScrub } from './scrub'

const mac = new SnapshotScrub({
  folders: ['/Users/ada/work/app', '/Users/ada/.kettu/worktrees/app-1'],
  homes: ['/Users/ada'],
  secrets: ['the-host-knows-this'],
})
const windows = new SnapshotScrub({
  folders: ['C:\\Users\\Ada\\app'],
  homes: ['C:\\Users\\Ada'],
  secrets: [],
})

describe('what leaves with a snapshot', () => {
  it.each([
    ['/Users/ada/work/app/src/a.ts:3', 'src/a.ts:3'],
    ['cd /Users/ada/work/app && ls', 'cd . && ls'],
    ['cd "/Users/ada/work/app"', 'cd "."'],
    ['[a](file:///Users/ada/work/app/src/a.ts)', '[a](src/a.ts)'],
    ['/Users/ada/.kettu/worktrees/app-1/b.ts', 'b.ts'],
    // Another folder whose name begins the same is not the project.
    ['/Users/ada/work/app-old/a.ts', '~/work/app-old/a.ts'],
    ['/Users/ada/work/app.', '.'.repeat(2)],
    ['/Users/ada/notes.md', '~/notes.md'],
    ['ls /Users/ada', 'ls ~'],
    ['~/.claude/projects/-Users-ada-work-app/x.jsonl', '~/.claude/projects/~-work-app/x.jsonl'],
    ['/Users/grace/other/a.ts', '~/other/a.ts'],
    ['C:\\Users\\Grace\\a.ts', '~\\a.ts'],
    ['/usr/local/bin/node', '/usr/local/bin/node'],
  ])('writes %s as %s', (before, after) => {
    expect(mac.text(before)).toBe(after)
  })

  it.each([
    ['C:\\Users\\Ada\\app\\src\\a.ts', 'src\\a.ts'],
    ['c:/users/ada/app/src/a.ts', 'src/a.ts'],
    ['{"path":"C:\\\\Users\\\\Ada\\\\app\\\\a.ts"}', '{"path":"a.ts"}'],
    ['file:///C:/Users/Ada/app/a.ts', 'a.ts'],
    ['C:\\Users\\Ada\\Desktop', '~\\Desktop'],
  ])('writes %s as %s on Windows', (before, after) => {
    expect(windows.text(before)).toBe(after)
  })

  it('finds the home of a project on another computer', () => {
    const linux = new SnapshotScrub({
      folders: ['/home/grace/app'],
      homes: ['/Users/ada'],
      secrets: [],
    })
    expect(linux.text('/home/grace/app/a.ts /home/grace/.ssh /home/page')).toBe(
      'a.ts ~/.ssh /home/page',
    )
  })

  it('hides what the host knows and what looks like a key', () => {
    const text = mac.text('the-host-knows-this and ghp_abcdefghijklmnopqrstuvwxyz0123456789')
    expect(text).toBe('[secret hidden] and [secret hidden]')
    const cleaned = mac.all(
      { kind: 'the-host-knows-this', a: ['the-host-knows-this'] },
      new Set(['kind']),
    )
    expect(cleaned).toEqual({ kind: 'the-host-knows-this', a: ['[secret hidden]'] })
  })

  it('is done soon with megabytes of one word', () => {
    const start = Date.now()
    expect(mac.text(`a ${'ab-'.repeat(1_000_000)} z`)).toBe('a \u2026 z')
    expect(Date.now() - start).toBeLessThan(5_000)
  })
})

describe('the secrets in env files', () => {
  let folder: string
  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'kettu-scrub-'))
  })
  afterEach(() => rm(folder, { recursive: true, force: true }))

  it('takes the values whose names say so', () => {
    const text = [
      'PORT=3000 # port',
      'SECRET_TOKEN=correct-horse-battery # do not share',
      "export DB_PASSWORD='with space inside'",
      'API_KEY=short',
      'NAME=an ordinary name',
    ].join('\n')
    expect(envSecrets(text)).toEqual(['correct-horse-battery', 'with space inside'])
  })

  it('reads those of a folder, but not its example', async () => {
    await writeFile(path.join(folder, '.env.local'), 'TOKEN=value-of-local\n')
    await writeFile(path.join(folder, '.env.example'), 'TOKEN=your-token-here\n')
    expect(await secretsInFolders([folder, path.join(folder, 'gone')])).toEqual(['value-of-local'])
  })
})
