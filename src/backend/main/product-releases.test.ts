import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareReleaseVersions, RELEASES_URL, releaseUrl } from '@shared/updates'
import { cleanUpdates, replaceApp, updateFileOf } from './product-install'
import { newestRelease } from '../../common/node/product-releases'
import { downloadReleaseFile } from './product-releases'

const BYTES = Buffer.from('a disk image')
const SHA = createHash('sha256').update(BYTES).digest('hex')
const NAME = 'RetainCode-2026.12.23-arm64.dmg'

const release = (tag: string, asset: Record<string, unknown> = {}, more = {}) => ({
  tag_name: tag,
  body: '',
  published_at: null,
  assets: [
    {
      name: NAME,
      browser_download_url: `${RELEASES_URL}/download/${tag}/${NAME}`,
      digest: `sha256:${SHA}`,
      ...asset,
    },
  ],
  ...more,
})

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

describe('releases named by their day', () => {
  it('orders a second release of a day after the first and before the next day', () => {
    const names = ['2026.12.23', '2026.12.22.10', '2026.9.30', '2026.12.22', '2026.12.22.2']
    expect(names.sort(compareReleaseVersions)).toEqual([
      '2026.9.30',
      '2026.12.22',
      '2026.12.22.2',
      '2026.12.22.10',
      '2026.12.23',
    ])
    expect(compareReleaseVersions('0.1.99', '2026.12.22')).toBeLessThan(0)
    expect(releaseUrl('2026.12.22.2')).toBe(`${RELEASES_URL}/tag/2026.12.22.2`)
    expect(releaseUrl('0.1.83')).toBe('https://github.com/KettuAI/Kettu/releases/tag/v0.1.83')
  })

  it('takes the newest day, never a draft, a preview or a version of Kettu', () => {
    const newest = newestRelease([
      release('2026.12.22'),
      release('2026.12.25', {}, { draft: true }),
      release('2026.12.24', {}, { prerelease: true }),
      release('v9.0.0'),
      release('2026.12.23'),
    ])
    expect(newest?.version).toBe('2026.12.23')
    expect(newestRelease([])).toBeNull()
    expect(() => newestRelease({ message: 'no' })).toThrow()
  })

  it('offers no file from another address, with another name or without a checksum', () => {
    for (const asset of [
      { browser_download_url: `https://example.com/${NAME}` },
      { name: `../${NAME}` },
      { digest: null },
    ]) {
      expect(
        updateFileOf(newestRelease([release('2026.12.23', asset)])!, 'darwin', 'arm64'),
      ).toBeNull()
    }
    expect(updateFileOf(newestRelease([release('2026.12.23')])!, 'darwin', 'x64')).toBeNull()
  })

  it('keeps only a download that matches its checksum', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'product-releases-'))
    folders.push(folder)
    const file = updateFileOf(newestRelease([release('2026.12.23')])!, 'darwin', 'arm64')!
    const get = (body: Buffer) =>
      downloadReleaseFile({
        file,
        folder,
        fetch: async () => new Response(new Uint8Array(body)),
        userAgent: 'test',
        signal: new AbortController().signal,
        progress: () => {},
      })
    await expect(get(Buffer.from('something else'))).rejects.toThrow()
    expect(await readdir(folder)).toEqual([])
    const path = await get(BYTES)
    expect(await readFile(path)).toEqual(BYTES)
    // The one kept is used again, whatever the network would give.
    expect(await get(Buffer.from('something else'))).toBe(path)
  })

  it('goes on with a download that was cut off, and drops one that does not match', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'product-releases-'))
    folders.push(folder)
    const file = updateFileOf(newestRelease([release('2026.12.23')])!, 'darwin', 'arm64')!
    const partial = join(folder, `${NAME}.part`)
    const asked: (string | null)[] = []
    const get = () =>
      downloadReleaseFile({
        file,
        folder,
        fetch: async (_url, init) => {
          const range = new Headers(init.headers).get('range')
          asked.push(range)
          const from = Number(/\d+/.exec(range ?? '')?.[0] ?? 0)
          return new Response(new Uint8Array(BYTES.subarray(from)), {
            status: range ? 206 : 200,
            headers: range
              ? { 'Content-Range': `bytes ${from}-${BYTES.length - 1}/${BYTES.length}` }
              : {},
          })
        },
        userAgent: 'test',
        signal: new AbortController().signal,
        progress: () => {},
      })
    await writeFile(partial, 'broken')
    await expect(get()).rejects.toThrow()
    expect(await readdir(folder)).toEqual([])

    await writeFile(partial, BYTES.subarray(0, 6))
    await cleanUpdates(folder, '2026.12.22')
    expect(await readFile(await get())).toEqual(BYTES)
    expect(asked).toEqual(['bytes=6-', 'bytes=6-'])

    await writeFile(partial, BYTES.subarray(0, 6))
    await cleanUpdates(folder, '2026.12.23')
    expect(await readdir(folder)).toEqual([])
  })

  it('puts the app back when the new one cannot take its place', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'product-releases-'))
    folders.push(folder)
    const target = join(folder, 'App.app')
    const staged = join(folder, 'staged', 'App.app')
    await mkdir(target)
    await writeFile(join(target, 'version'), 'old')
    const update = { version: '2026.12.23', file: join(folder, NAME), staged, target }
    expect(() => replaceApp(update, folder)).toThrow()
    expect(await readFile(join(target, 'version'), 'utf8')).toBe('old')

    await mkdir(staged, { recursive: true })
    await writeFile(join(staged, 'version'), 'new')
    replaceApp(update, folder)
    expect(await readFile(join(target, 'version'), 'utf8')).toBe('new')
    // Only a file of a version not yet installed outlives the next start.
    await writeFile(join(folder, NAME), '')
    await writeFile(join(folder, 'RetainCode-2026.12.22.4-x64-setup.exe'), '')
    await cleanUpdates(folder, '2026.12.22.4')
    expect((await readdir(folder)).sort()).toEqual(['App.app', NAME])
  })
})
