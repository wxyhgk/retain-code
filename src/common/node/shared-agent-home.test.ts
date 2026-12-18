import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  detachSharedHome,
  ensureSharedHome,
  isSharedEntry,
  isSharedHomeLinked,
} from './shared-agent-home'

const posixOnly = process.platform === 'win32' ? it.skip : it

let home: string
let account: string

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'kettu-shared-home-'))
  account = path.join(home, '.kettu', 'agents', 'claude-code~work')
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const isLink = async (target: string): Promise<boolean> =>
  (await lstat(target).catch(() => null))?.isSymbolicLink() ?? false

describe('isSharedEntry', () => {
  it('never shares where Claude Code keeps a sign-in', () => {
    expect(isSharedEntry('claude-code', '.credentials.json')).toBe(false)
    expect(isSharedEntry('claude-code', '.claude.json')).toBe(false)
    expect(isSharedEntry('claude-code', 'settings.json')).toBe(false)
    expect(isSharedEntry('claude-code', 'projects')).toBe(true)
    expect(isSharedEntry('claude-code', 'skills')).toBe(true)
  })

  it('never shares where Codex keeps a sign-in or the models it fetched with it', () => {
    expect(isSharedEntry('codex', 'auth.json')).toBe(false)
    expect(isSharedEntry('codex', 'auth.lock')).toBe(false)
    expect(isSharedEntry('codex', 'models_cache.json')).toBe(false)
    expect(isSharedEntry('codex', 'models_cache.codex_cli_rs.json')).toBe(false)
    expect(isSharedEntry('codex', 'sessions')).toBe(true)
    expect(isSharedEntry('codex', 'config.toml')).toBe(true)
    expect(isSharedEntry('codex', 'sessions.isolated-backup-1')).toBe(false)
  })
})

describe('ensureSharedHome', () => {
  posixOnly('links the shared Claude Code entries and leaves the sign-in alone', async () => {
    const source = path.join(home, '.claude')
    await mkdir(path.join(source, 'skills', 'mine'), { recursive: true })
    await writeFile(path.join(source, '.credentials.json'), '{"main":true}')
    await writeFile(path.join(source, '.claude.json'), '{"oauthAccount":{}}')
    await writeFile(path.join(source, 'CLAUDE.md'), 'rules')
    await mkdir(account, { recursive: true })
    await writeFile(path.join(account, '.credentials.json'), '{"work":true}')

    await ensureSharedHome('claude-code', account, { homeDir: home })

    expect(await isLink(path.join(account, 'skills'))).toBe(true)
    expect(await isLink(path.join(account, 'projects'))).toBe(true)
    expect(await isLink(path.join(account, 'CLAUDE.md'))).toBe(true)
    expect(await isLink(path.join(account, '.credentials.json'))).toBe(false)
    expect(await isLink(path.join(account, '.claude.json'))).toBe(false)
    expect(await readFile(path.join(account, '.credentials.json'), 'utf8')).toBe('{"work":true}')
    expect(await isSharedHomeLinked('claude-code', account, { homeDir: home })).toBe(true)
  })

  posixOnly('never links a Codex sign-in, and shares the rest', async () => {
    const source = path.join(home, '.codex')
    await mkdir(source, { recursive: true })
    await writeFile(path.join(source, 'auth.json'), '{"main":true}')
    await writeFile(path.join(source, 'models_cache.json'), '[]')
    await writeFile(path.join(source, 'config.toml'), 'model = "x"')
    const codexAccount = path.join(home, 'codex-work')

    await ensureSharedHome('codex', codexAccount, { homeDir: home })

    const names = await readdir(codexAccount)
    expect(names).not.toContain('auth.json')
    expect(names).not.toContain('models_cache.json')
    expect(await isLink(path.join(codexAccount, 'config.toml'))).toBe(true)
    expect(await isLink(path.join(codexAccount, 'sessions'))).toBe(true)
  })

  posixOnly('moves the sessions an account made on its own into the shared folder', async () => {
    const source = path.join(home, '.claude')
    await mkdir(path.join(source, 'projects', 'repo'), { recursive: true })
    await writeFile(path.join(source, 'projects', 'repo', 'a.jsonl'), 'main')
    await mkdir(path.join(account, 'projects', 'repo'), { recursive: true })
    await writeFile(path.join(account, 'projects', 'repo', 'b.jsonl'), 'work')

    await ensureSharedHome('claude-code', account, { homeDir: home })

    expect(await readFile(path.join(source, 'projects', 'repo', 'b.jsonl'), 'utf8')).toBe('work')
    expect(await readFile(path.join(account, 'projects', 'repo', 'a.jsonl'), 'utf8')).toBe('main')
  })

  posixOnly(
    'keeps what both folders hold under one name as a backup, never deleting it',
    async () => {
      const source = path.join(home, '.claude')
      await mkdir(path.join(source, 'projects', 'repo'), { recursive: true })
      await writeFile(path.join(source, 'projects', 'repo', 'same.jsonl'), 'main')
      await mkdir(path.join(account, 'projects', 'repo'), { recursive: true })
      await writeFile(path.join(account, 'projects', 'repo', 'same.jsonl'), 'work')

      await ensureSharedHome('claude-code', account, { homeDir: home })

      const backup = (await readdir(account)).find((name) => name.startsWith('projects.isolated-'))
      expect(backup).toBeDefined()
      expect(await readFile(path.join(account, backup!, 'repo', 'same.jsonl'), 'utf8')).toBe('work')
      expect(await readFile(path.join(source, 'projects', 'repo', 'same.jsonl'), 'utf8')).toBe(
        'main',
      )
    },
  )

  posixOnly('does nothing for the default folder itself', async () => {
    const source = path.join(home, '.claude')
    await mkdir(source, { recursive: true })
    await ensureSharedHome('claude-code', source, { homeDir: home })
    expect(await isLink(path.join(source, 'projects'))).toBe(false)
  })

  posixOnly('runs again without changing what it linked', async () => {
    await ensureSharedHome('claude-code', account, { homeDir: home })
    const first = await readlink(path.join(account, 'projects'))
    await ensureSharedHome('claude-code', account, { homeDir: home })
    expect(await readlink(path.join(account, 'projects'))).toBe(first)
  })
})

describe('detachSharedHome', () => {
  posixOnly('removes only the links, leaving the shared sessions and the sign-in', async () => {
    const source = path.join(home, '.claude')
    await mkdir(path.join(source, 'projects', 'repo'), { recursive: true })
    await writeFile(path.join(source, 'projects', 'repo', 'a.jsonl'), 'main')
    await mkdir(account, { recursive: true })
    await writeFile(path.join(account, '.credentials.json'), '{"work":true}')
    await ensureSharedHome('claude-code', account, { homeDir: home })

    await detachSharedHome('claude-code', account, { homeDir: home })

    expect(await isLink(path.join(account, 'projects'))).toBe(false)
    expect(await readFile(path.join(source, 'projects', 'repo', 'a.jsonl'), 'utf8')).toBe('main')
    expect(await readFile(path.join(account, '.credentials.json'), 'utf8')).toBe('{"work":true}')
    expect(await isSharedHomeLinked('claude-code', account, { homeDir: home })).toBe(false)
  })
})
