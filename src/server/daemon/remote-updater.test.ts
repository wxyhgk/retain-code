import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PRODUCT_RELEASES_API_URL,
  RELEASES_URL,
  type UpdateChannel,
  type UpdateStatus,
} from '@shared/updates'
import type { SettingsSection } from '../../backend/main/settings-schema'
import { DaemonUpdater, type DaemonBusyWork } from './remote-updater'
import { keyPair, releasesFetch, signedFiles } from './testing/releases'
import { daemonPackageFile, RELEASES_ENV } from './update'

const BASE = 'https://releases.test'
const cleanupDirs: string[] = []
const activeUpdaters: DaemonUpdater[] = []

afterEach(async () => {
  for (const updater of activeUpdaters.splice(0)) {
    updater.stop()
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

async function makeInstalledBundle(version: string): Promise<string> {
  const root = await makeTempDir('kettu-daemon-updater-bundle-')
  const bundleDir = path.join(root, 'versions', version, 'daemon')
  await mkdir(bundleDir, { recursive: true })
  return bundleDir
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for condition')
}

describe('DaemonUpdater channel switching and staged artifact cleanup (#6411)', () => {
  it('broadcasts updates.changed and checks immediately on stable -> beta, and broadcasts without downgrading on beta -> stable', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-tmp-')
    let channel: UpdateChannel = 'stable'
    const changes: UpdateStatus[] = []
    const { fetch, requests } = releasesFetch({
      [BASE]: {
        latest: '0.1.77',
        betaLatest: '0.1.78',
        files: {},
      },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    expect(updater.supported).toBe(true)
    expect(updater.getStatus().channel).toBe('stable')

    // Unrelated section or unchanged channel triggers neither broadcast nor check.
    updater.settingsChanged(new Set<SettingsSection>(['general']))
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(changes).toHaveLength(0)
    expect(requests).toHaveLength(0)

    // Switching stable -> beta triggers an immediate background check and broadcasts channel: 'beta'.
    channel = 'beta'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(changes[0]).toMatchObject({
      channel: 'beta',
      state: { kind: 'checking', manual: true },
      phase: 'checking',
    })

    await waitFor(() => updater.getStatus().state.kind === 'available')
    expect(requests).toEqual([`${BASE}/beta/latest`])
    expect(updater.getStatus()).toMatchObject({
      channel: 'beta',
      state: { kind: 'available', version: '0.1.78', mode: 'install' },
      phase: 'available',
    })

    // Switching beta -> stable broadcasts updated channel immediately without running a downgrade check.
    const countBeforeStable = changes.length
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))

    expect(changes.length).toBe(countBeforeStable + 1)
    expect(changes.at(-1)?.channel).toBe('stable')
    expect(requests).toEqual([`${BASE}/beta/latest`])
  })

  it('queues a beta re-check when switching stable -> beta while a stable check is already in flight', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-tmp-')
    let channel: UpdateChannel = 'stable'
    const changes: UpdateStatus[] = []
    const requests: string[] = []
    let releaseStableCheck!: () => void
    const stableGate = new Promise<void>((resolve) => {
      releaseStableCheck = resolve
    })

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      requests.push(url)
      if (url === `${BASE}/latest`) {
        await stableGate
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/tag/v0.1.77` },
        })
      }
      if (url === `${BASE}/beta/latest`) {
        return new Response(null, {
          status: 302,
          headers: { location: `${BASE}/tag/v0.1.79` },
        })
      }
      throw new TypeError(`Unexpected URL: ${url}`)
    }) as typeof fetch

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch: mockFetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    const stableCheck = updater.check()
    await waitFor(() => requests.includes(`${BASE}/latest`))

    // Switch channel to beta while the stable check is still waiting.
    channel = 'beta'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(changes.at(-1)?.channel).toBe('beta')

    releaseStableCheck()
    await stableCheck

    await waitFor(() => updater.getStatus().state.kind === 'available')
    expect(requests).toEqual([`${BASE}/latest`, `${BASE}/beta/latest`])
    expect(updater.getStatus()).toMatchObject({
      channel: 'beta',
      state: { kind: 'available', version: '0.1.79', mode: 'install' },
    })
  })

  it('transitions cleanly from ready to idle when a re-check finds no newer version and discards the staged package', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-tmp-')
    const key = keyPair()
    const pkgName = daemonPackageFile('linux', 'x64')
    const pkgBytes = Buffer.from('verified-beta-daemon-archive-payload')
    const pkgSha = createHash('sha256').update(pkgBytes).digest('hex')
    const checksums = `${pkgSha}  ${pkgName}\n`
    const betaVersion = '0.1.78'

    let channel: UpdateChannel = 'beta'
    let nowMs = 1_700_000_000_000
    const { fetch } = releasesFetch({
      [BASE]: {
        latest: '0.1.77',
        betaLatest: betaVersion,
        files: {
          ...signedFiles(
            betaVersion,
            {
              'install.sh': '#!/bin/sh\nexit 0\n',
              'kettu-daemon-sha256sums.txt': checksums,
            },
            key.privateKey,
          ),
          [`${betaVersion}/${pkgName}`]: pkgBytes,
        },
      },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      platform: 'linux',
      arch: 'x64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch,
      busyWork: async () => ({
        sessions: [
          {
            sessionId: 'sess-1',
            agentId: 'codex',
            title: 'Active task',
            turnStartedAt: nowMs,
            background: null,
          },
        ],
        terminals: [],
      }),
      onChanged: () => {},
      now: () => nowMs,
    })
    activeUpdaters.push(updater)

    // Stage and verify the beta update, then cancel confirmation so it rests in ready/cancelled.
    updater.startRemoteDownload({ kind: 'remote', deviceId: 'dev-1', deviceName: 'Web' })
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')
    const requestId = updater.getStatus().confirmation!.requestId
    updater.confirm(requestId, 'cancel', { kind: 'remote', deviceId: 'dev-1', deviceName: 'Web' })

    expect(updater.getStatus()).toMatchObject({
      channel: 'beta',
      state: { kind: 'ready', version: betaVersion },
      phase: 'cancelled',
    })

    // Confirm a staged package directory actually exists under tmpDir before switching back.
    const stagedBefore = readdirSync(tmpDir).filter((name) =>
      name.startsWith('kettu-daemon-stage-'),
    )
    expect(stagedBefore).toHaveLength(1)
    const stagedDirPath = path.join(tmpDir, stagedBefore[0]!)
    expect(existsSync(stagedDirPath)).toBe(true)

    // Switch back to stable (whose latest equals current 0.1.77) and manually check.
    channel = 'stable'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    nowMs += 5_000
    const status = await updater.check()

    expect(status).toMatchObject({
      channel: 'stable',
      state: { kind: 'idle', checkedAt: nowMs },
      phase: 'idle',
      outcome: null,
      progress: null,
    })
    await waitFor(() => !existsSync(stagedDirPath))
  })

  it('ignores channel changes when daemon self-update is unsupported', () => {
    const changes: UpdateStatus[] = []
    let channel: UpdateChannel = 'stable'
    const { fetch, requests } = releasesFetch({
      [BASE]: { latest: '0.1.77', betaLatest: '0.1.78-beta.1', files: {} },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir: '/not/installed/daemon',
      service: false,
      env: { [RELEASES_ENV]: BASE },
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel }),
      fetch,
      busyWork: async () => ({ sessions: [], terminals: [] }),
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    expect(updater.supported).toBe(false)
    channel = 'beta'
    updater.settingsChanged(new Set<SettingsSection>(['updates']))
    expect(changes).toHaveLength(0)
    expect(requests).toHaveLength(0)
  })
})

describe("DaemonUpdater on this app's own releases", () => {
  const VERSION = '2026.12.24'
  const FILE = daemonPackageFile('linux', 'x64')

  async function packageBytes(): Promise<Buffer> {
    const dir = await makeTempDir('kettu-daemon-updater-package-')
    const bin = path.join(dir, 'kettu-daemon-linux-x64', 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(path.join(bin, 'kettu'), '#!/bin/sh\necho 0.1.83\n', { mode: 0o755 })
    const archive = path.join(dir, FILE)
    execFileSync('tar', ['-czf', archive, '-C', dir, 'kettu-daemon-linux-x64'])
    return readFileSync(archive)
  }

  async function start(options: { sha256?: string; busyWork: () => Promise<DaemonBusyWork> }) {
    const bundleDir = await makeInstalledBundle('0.1.75')
    const bytes = await packageBytes()
    const sha256 = options.sha256 ?? createHash('sha256').update(bytes).digest('hex')
    const url = `${RELEASES_URL}/download/${VERSION}/${FILE}`
    const requests: string[] = []
    const installs: { script: string; args: string[] }[] = []
    const updater = new DaemonUpdater({
      version: '2026.12.23',
      bundleDir,
      service: false,
      product: { arguments: ['run'] },
      env: {},
      platform: 'linux',
      arch: 'x64',
      tmpDir: await makeTempDir('kettu-daemon-updater-tmp-'),
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto' }),
      fetch: (async (input: string | URL | Request) => {
        requests.push(String(input))
        if (String(input).startsWith(PRODUCT_RELEASES_API_URL)) {
          const assets = [{ name: FILE, browser_download_url: url, digest: `sha256:${sha256}` }]
          return Response.json([{ tag_name: VERSION, assets }])
        }
        return String(input) === url
          ? new Response(new Uint8Array(bytes))
          : new Response('', { status: 404 })
      }) as typeof fetch,
      busyWork: options.busyWork,
      runInstall: async (script, args) => void installs.push({ script, args }),
      idlePollMs: 5,
      installFlushMs: 0,
      onChanged: () => {},
    })
    activeUpdaters.push(updater)
    return { updater, bundleDir, installs, requests }
  }

  const idle = (): Promise<DaemonBusyWork> => Promise.resolve({ sessions: [], terminals: [] })

  it('puts the unpacked package in place of the one installed, asking only our repository', async () => {
    const t = await start({ busyWork: idle })
    t.updater.updateWhenIdle()
    await waitFor(() => t.installs.length > 0, 10_000)
    const [target, unpacked, ...rest] = t.installs[0]!.args
    expect(target).toBe(path.dirname(t.bundleDir))
    expect(existsSync(path.join(unpacked!, 'bin', 'kettu'))).toBe(true)
    expect(rest).toEqual([VERSION, String(process.pid), 'foreground', 'run'])
    expect(t.requests.every((url) => url.includes('/wxyhgk/retain-code/'))).toBe(true)
  })

  it('refuses a package whose bytes are not those GitHub lists', async () => {
    const t = await start({ busyWork: idle, sha256: 'a'.repeat(64) })
    t.updater.updateWhenIdle()
    await waitFor(() => t.updater.getStatus().phase === 'failed', 10_000)
    expect(t.installs).toHaveLength(0)
    expect(readdirSync(path.dirname(path.dirname(t.bundleDir)))).toEqual(['0.1.75'])
  })

  it('ends no work by itself, nor while it cannot tell what runs', async () => {
    const pid = 4242
    let work = (): Promise<DaemonBusyWork> =>
      Promise.resolve({
        sessions: [],
        terminals: [{ id: 't', title: 'job', command: 'job', background: true, pid }],
      } as unknown as DaemonBusyWork)
    const t = await start({ busyWork: () => work() })
    t.updater.updateWhenIdle()
    await waitFor(() => t.updater.getStatus().restartWhenIdle?.terminals === 1, 10_000)
    const answers = [
      () => Promise.reject(new Error('timed out')),
      () => Promise.resolve({ sessions: [], terminals: [], unknown: true }),
    ]
    for (work of answers) {
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(t.installs).toHaveLength(0)
    }
    // It only shares the service's group, and the script leaves it running.
    const detached = {
      id: `cgroup:${pid}`,
      title: 'server',
      projectPath: '',
      background: true,
      pid,
    }
    work = () => Promise.resolve({ sessions: [], terminals: [detached] })
    await waitFor(() => t.installs.length > 0, 10_000)
  })
})

describe('DaemonUpdater Linux systemd cgroup background-process confirmation (#6719)', () => {
  it('enters awaiting_confirmation with now/cancel choices, rejects disallowed actions, and launches install on confirm(now)', async () => {
    const bundleDir = await makeInstalledBundle('0.1.77')
    const tmpDir = await makeTempDir('kettu-daemon-updater-cgroup-tmp-')
    const key = keyPair()
    const pkgName = daemonPackageFile('linux', 'x64')
    const pkgBytes = Buffer.from('verified-linux-daemon-0.1.80-payload')
    const pkgSha = createHash('sha256').update(pkgBytes).digest('hex')
    const checksums = `${pkgSha}  ${pkgName}\n`
    const targetVersion = '0.1.80'
    const runInstall = vi.fn(async () => ({}))
    const changes: UpdateStatus[] = []
    const initiator = { kind: 'remote' as const, deviceId: 'dev-mac-1', deviceName: 'Mac' }

    const { fetch } = releasesFetch({
      [BASE]: {
        latest: targetVersion,
        files: {
          ...signedFiles(
            targetVersion,
            {
              'install.sh': '#!/bin/sh\nexit 0\n',
              'kettu-daemon-sha256sums.txt': checksums,
            },
            key.privateKey,
          ),
          [`${targetVersion}/${pkgName}`]: pkgBytes,
        },
      },
    })

    const updater = new DaemonUpdater({
      version: '0.1.77',
      bundleDir,
      service: true,
      platform: 'linux',
      arch: 'x64',
      env: { [RELEASES_ENV]: BASE },
      tmpDir,
      keys: [key.raw],
      releaseOptions: () => ({ cloudEnabled: true, source: 'auto', channel: 'stable' }),
      fetch,
      busyWork: async () => ({
        sessions: [],
        terminals: [
          { id: 'cgroup:101', projectPath: '', title: 'ssh-agent', pid: 101, background: true },
          { id: 'cgroup:202', projectPath: '', title: 'java', pid: 202, background: true },
        ],
        systemdCgroupKill: true,
      }),
      runInstall,
      installFlushMs: 0,
      onChanged: (status) => changes.push(status),
    })
    activeUpdaters.push(updater)

    updater.startRemoteDownload(initiator)
    await waitFor(() => updater.getStatus().phase === 'awaiting_confirmation')

    const awaiting = updater.getStatus()
    expect(awaiting.confirmation).toMatchObject({
      version: targetVersion,
      initiator,
      choices: ['now', 'cancel'],
      busy: {
        sessions: 0,
        terminals: 2,
        backgroundTerminals: 2,
        systemdCgroupKill: true,
      },
    })
    const requestId = awaiting.confirmation!.requestId

    // Stale requestId and disallowed whenIdle must not clear awaiting_confirmation or launch install.
    const staleRes = updater.confirm('stale-req', 'now', initiator)
    expect(staleRes.phase).toBe('awaiting_confirmation')
    expect(staleRes.confirmation?.requestId).toBe(requestId)

    const disallowedRes = updater.confirm(requestId, 'whenIdle', initiator)
    expect(disallowedRes.phase).toBe('awaiting_confirmation')
    expect(disallowedRes.confirmation?.requestId).toBe(requestId)
    expect(runInstall).not.toHaveBeenCalled()

    // Confirming 'now' synchronously enters restarting, clears confirmation, and invokes runInstall.
    const confirmed = updater.confirm(requestId, 'now', initiator)
    expect(confirmed.phase).toBe('restarting')
    expect(confirmed.confirmation).toBeNull()
    expect(confirmed.requestId).toBe(requestId)
    expect(changes.at(-1)?.phase).toBe('restarting')

    await waitFor(() => runInstall.mock.calls.length === 1)
    expect(runInstall).toHaveBeenCalledWith(
      '#!/bin/sh\nexit 0\n',
      ['--version', targetVersion],
      expect.objectContaining({
        KETTU_CHECKSUMS: checksums,
        KETTU_PACKAGE_FILE: expect.stringContaining(pkgName),
      }),
    )
  })
})
