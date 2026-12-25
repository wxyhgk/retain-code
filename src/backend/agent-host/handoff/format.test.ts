import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HandoffError } from './errors'
import { isLocked, readHandoff, writeHandoff } from './format'

let folder: string
let file: string
const quiet = { signal: new AbortController().signal }

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'handoff-format-'))
  file = path.join(folder, 'a.rchandoff')
})
afterEach(() => rm(folder, { recursive: true, force: true }))

const manifest = Buffer.from('{"title":"x"}')
const code = randomBytes(700 * 1024)

async function make(password: string | null): Promise<Buffer> {
  await writeFile(path.join(folder, 'm'), manifest)
  await writeFile(path.join(folder, 'c'), code)
  await writeHandoff(
    file,
    [
      { name: 'manifest', file: path.join(folder, 'm'), pack: true },
      { name: 'code', file: path.join(folder, 'c'), pack: false },
    ],
    password,
    quiet,
  )
  return readFile(file)
}

const read = (password: string | null = null) =>
  readHandoff(file, password, path.join(folder, 'out'), quiet)

async function fault(password: string | null = null): Promise<string> {
  const error = await read(password).then(
    () => null,
    (reason: unknown) => reason,
  )
  // Nothing of a refused file stays behind.
  expect(existsSync(path.join(folder, 'out'))).toBe(false)
  return error instanceof HandoffError ? error.fault : String(error)
}

/** A plain file with the sections given, its hash right: what someone who knows the format makes. */
function crafted(
  sections: { type: number; packed?: number; stored: Buffer; raw?: number; claim?: bigint }[],
  after = Buffer.alloc(0),
): Buffer {
  const header = Buffer.alloc(44)
  header.write('RCHANDOF', 'latin1')
  header.writeUInt16BE(1, 8)
  const head = (type: number, packed: number, stored: bigint, raw: bigint): Buffer => {
    const out = Buffer.alloc(20)
    out.writeUInt8(type, 0)
    out.writeUInt8(packed, 1)
    out.writeBigUInt64BE(stored, 4)
    out.writeBigUInt64BE(raw, 12)
    return out
  }
  const parts: Buffer[] = [header]
  for (const { type, packed = 0, stored, raw = stored.length, claim } of sections) {
    parts.push(head(type, packed, claim ?? BigInt(stored.length), BigInt(raw)), stored)
  }
  parts.push(head(255, 0, 32n, 32n))
  const body = Buffer.concat(parts)
  return Buffer.concat([body, createHash('sha256').update(body).digest(), after])
}

describe('handoff file', () => {
  it.each([null, 'a good password'])('comes back as it went (password %s)', async (password) => {
    await make(password)
    expect(await isLocked(file)).toBe(password !== null)
    const files = await read(password)
    expect(await readFile(files.manifest!)).toEqual(manifest)
    expect(await readFile(files.code!)).toEqual(code)
    expect(await readdir(path.join(folder, 'out'))).toEqual(['code', 'manifest'])
  })

  it('does not write over a file', async () => {
    await writeFile(file, 'mine')
    await expect(make(null)).rejects.toThrow(/EEXIST/)
    expect(await readFile(file, 'utf8')).toBe('mine')
  })

  it('asks for the password and tells a wrong one apart', async () => {
    const bytes = await make('a good password')
    expect(bytes.includes(code.subarray(0, 64))).toBe(false)
    expect(await fault()).toBe('password')
    expect(await fault('another password')).toBe('password')
  })

  it('refuses what is no handoff file, and one of a newer version', async () => {
    await writeFile(file, 'PK\u0003\u0004 something else entirely, long enough to hold a header')
    expect(await fault()).toBe('not_handoff')
    await writeFile(file, '')
    expect(await fault()).toBe('not_handoff')
    const bytes = await make2()
    bytes.writeUInt16BE(2, 8)
    await writeFile(file, bytes)
    expect(await fault()).toBe('newer')
  })

  async function make2(): Promise<Buffer> {
    await rm(file, { force: true })
    return make(null)
  }

  it.each([null, 'a good password'])('notices a file cut short (password %s)', async (password) => {
    const bytes = await make(password)
    for (const size of [30, 50, 400_000, bytes.length - 1]) {
      await writeFile(file, bytes.subarray(0, size))
      expect(await fault(password)).toMatch(/truncated|damaged/)
    }
    // Cut exactly between two frames, where only the nonce of the last one tells.
    if (password !== null) {
      await writeFile(file, bytes.subarray(0, 44 + 4 + 256 * 1024 + 16))
      expect(await fault(password)).toBe('truncated')
    }
  })

  it.each([null, 'a good password'])('notices a changed byte (password %s)', async (password) => {
    const bytes = await make(password)
    bytes[600_000]! ^= 1
    await writeFile(file, bytes)
    expect(await fault(password)).toBe('damaged')
  })

  it('refuses bytes after the end', async () => {
    await writeFile(file, crafted([{ type: 1, stored: manifest }], Buffer.from('more')))
    expect(await fault()).toBe('damaged')
    const bytes = await make2Locked()
    await writeFile(file, Buffer.concat([bytes, Buffer.from('more')]))
    expect(await fault('a good password')).toBe('damaged')
  })

  async function make2Locked(): Promise<Buffer> {
    await rm(file, { force: true })
    return make('a good password')
  }

  it('refuses sections twice, out of order or unknown', async () => {
    const one = { type: 1, stored: manifest }
    const two = { type: 2, stored: manifest }
    for (const sections of [[one, one], [two, one], [{ type: 9, stored: manifest }]]) {
      await writeFile(file, crafted(sections))
      expect(await fault()).toBe('damaged')
    }
  })

  it('takes no size on trust', async () => {
    // Larger than any section may be, larger than the file, and past what a number holds.
    for (const claim of [5n * 1024n ** 3n, 2n ** 64n - 1n]) {
      await writeFile(file, crafted([{ type: 1, stored: manifest, claim }]))
      expect(await fault()).toBe('too_big')
    }
    await writeFile(file, crafted([{ type: 1, stored: manifest, raw: 5 * 1024 ** 2 }]))
    expect(await fault()).toBe('too_big')
    await writeFile(file, crafted([{ type: 1, stored: manifest, claim: 10_000n, raw: 10_000 }]))
    expect(await fault()).toBe('truncated')
  })

  it('stops a section that unpacks to more than it named', async () => {
    const bomb = deflateRawSync(Buffer.alloc(64 * 1024 ** 2))
    await writeFile(file, crafted([{ type: 1, packed: 1, stored: bomb, raw: 1000 }]))
    expect(await fault()).toBe('damaged')
    await writeFile(file, crafted([{ type: 1, packed: 1, stored: Buffer.from('no'), raw: 9 }]))
    expect(await fault()).toBe('damaged')
  })

  it('leaves nothing of a cancelled file', async () => {
    const stop = new AbortController()
    await writeFile(path.join(folder, 'c'), code)
    const writing = writeHandoff(
      file,
      [{ name: 'code', file: path.join(folder, 'c'), pack: false }],
      null,
      { signal: stop.signal, progress: () => stop.abort() },
    )
    await expect(writing).rejects.toThrow('cancelled')
    expect(existsSync(file)).toBe(false)
  })
})
