import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compareReleaseVersions, RELEASES_URL, releaseUrl } from '@shared/updates'
import { diskImageOf, downloadReleaseFile, newestRelease } from './product-releases'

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
      expect(diskImageOf(newestRelease([release('2026.12.23', asset)])!, 'arm64')).toBeNull()
    }
    expect(diskImageOf(newestRelease([release('2026.12.23')])!, 'x64')).toBeNull()
  })

  it('keeps only a download that matches its checksum', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'product-releases-'))
    folders.push(folder)
    const file = diskImageOf(newestRelease([release('2026.12.23')])!, 'arm64')!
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
})
