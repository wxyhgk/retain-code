// The container of a handoff file, read as if a stranger wrote it: every size is checked against
// its limit before a byte is stored, nothing in it names a path, and it ends in a hash of all of it.
//
//   header   magic (8) | version (2) | flags (1) | 0 (1) | salt (32)
//   body     section* | end
//   section  type (1) | packed (1) | 0 (2) | stored bytes (8) | raw bytes (8) | the bytes
//
// With a password the body goes in frames, each `length (4) | AES-256-GCM`, whose nonce counts them
// and marks the last, so none can be dropped, moved or cut off unnoticed.

import { createCipheriv, createDecipheriv, createHash, randomBytes, type Hash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createDeflateRaw, createInflateRaw } from 'node:zlib'
import { HANDOFF_LIMITS } from '@shared/handoff'
import { shareKey } from '@shared/remote/share'
import { HandoffCancelled, HandoffError, stopIfCancelled } from './errors'

const MAGIC = Buffer.from('RCHANDOF', 'latin1')
export const HANDOFF_VERSION = 1
const ENCRYPTED = 1
const SALT = 32
const HEADER = 12 + SALT
const SECTION = 20
const FRAME = 256 * 1024
const TAG = 16

export type SectionName = 'manifest' | 'thread' | 'pictures' | 'code'

/** In the order they come in; `raw` is the most a section may be once unpacked. */
const SECTIONS: Record<SectionName, { type: number; raw: number }> = {
  manifest: { type: 1, raw: 4 * 1024 ** 2 },
  thread: { type: 2, raw: HANDOFF_LIMITS.thread },
  pictures: { type: 3, raw: HANDOFF_LIMITS.allPictures },
  code: { type: 4, raw: HANDOFF_LIMITS.pack },
}
const END = 255

export interface SectionSource {
  name: SectionName
  file: string
  /** Whether deflating it is worth the time: a git pack and pictures are compressed already. */
  pack: boolean
}

export interface TransferOptions {
  signal: AbortSignal
  /** Called with the bytes gone through so far and all there are. */
  progress?: (done: number, total: number) => void
}

async function keyOf(password: string, salt: Buffer): Promise<Buffer> {
  return Buffer.from(await shareKey(password, salt.subarray(0, 16), salt.subarray(16)))
}

function nonceOf(count: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.writeUInt32BE(last ? 1 : 0, 0)
  nonce.writeBigUInt64BE(BigInt(count), 4)
  return nonce
}

async function* sealed(
  body: AsyncIterable<Buffer>,
  key: Buffer,
  header: Buffer,
): AsyncGenerator<Buffer> {
  let held: Buffer[] = []
  let size = 0
  let count = 0
  const seal = (plain: Buffer, last: boolean): Buffer => {
    const cipher = createCipheriv('aes-256-gcm', key, nonceOf(count++, last))
    cipher.setAAD(header)
    const text = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(text.length)
    return Buffer.concat([length, text])
  }
  for await (const chunk of body) {
    held.push(chunk)
    size += chunk.length
    // One byte more than a frame, so the last frame is known to be the last when it is sealed.
    while (size > FRAME) {
      const all = Buffer.concat(held)
      yield seal(all.subarray(0, FRAME), false)
      held = [all.subarray(FRAME)]
      size -= FRAME
    }
  }
  yield seal(Buffer.concat(held), true)
}

/** Writes the sections to `target`, a new file; a failed or cancelled one leaves nothing. */
export async function writeHandoff(
  target: string,
  sections: readonly SectionSource[],
  password: string | null,
  { signal, progress }: TransferOptions,
): Promise<number> {
  const header = Buffer.alloc(HEADER)
  MAGIC.copy(header)
  header.writeUInt16BE(HANDOFF_VERSION, 8)
  const salt = password === null ? Buffer.alloc(SALT) : randomBytes(SALT)
  if (password !== null) header.writeUInt8(ENCRYPTED, 10)
  salt.copy(header, 12)

  const packed: string[] = []
  try {
    const ready: { type: number; packed: boolean; file: string; stored: number; raw: number }[] = []
    for (const section of sections) {
      const { type, raw: most } = SECTIONS[section.name]
      const raw = (await stat(section.file)).size
      if (raw > most) throw new HandoffError('too_big', section.name)
      let file = section.file
      if (section.pack) {
        file = `${section.file}.z`
        packed.push(file)
        await pipeline(
          createReadStream(section.file),
          createDeflateRaw(),
          createWriteStream(file, { mode: 0o600 }),
          { signal },
        )
      }
      ready.push({ type, packed: section.pack, file, stored: (await stat(file)).size, raw })
    }
    const total = ready.reduce((sum, item) => sum + item.stored, 0)
    if (total > HANDOFF_LIMITS.file - 1024 ** 2) throw new HandoffError('too_big', 'file')

    async function* body(): AsyncGenerator<Buffer> {
      const hash = createHash('sha256').update(header)
      let done = 0
      for (const item of ready) {
        const head = Buffer.alloc(SECTION)
        head.writeUInt8(item.type, 0)
        head.writeUInt8(item.packed ? 1 : 0, 1)
        head.writeBigUInt64BE(BigInt(item.stored), 4)
        head.writeBigUInt64BE(BigInt(item.raw), 12)
        hash.update(head)
        yield head
        for await (const chunk of createReadStream(item.file) as AsyncIterable<Buffer>) {
          hash.update(chunk)
          yield chunk
          done += chunk.length
          progress?.(done, total)
        }
      }
      const end = Buffer.alloc(SECTION)
      end.writeUInt8(END, 0)
      end.writeBigUInt64BE(32n, 4)
      end.writeBigUInt64BE(32n, 12)
      yield end
      yield hash.update(end).digest()
    }
    const key = password === null ? null : await keyOf(password, salt)
    async function* whole(): AsyncGenerator<Buffer> {
      yield header
      yield* key ? sealed(body(), key, header) : body()
    }
    await pipeline(
      Readable.from(whole()),
      createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      { signal },
    )
    return (await stat(target)).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(target, { force: true })
    if (signal.aborted) throw new HandoffCancelled()
    throw error
  } finally {
    await Promise.all(packed.map((file) => rm(file, { force: true })))
  }
}

/** Reads exact counts of bytes from a stream of chunks. */
class Bytes {
  private held: Buffer = Buffer.alloc(0)
  constructor(private readonly source: AsyncIterator<Buffer>) {}

  /** The next chunk of at most `most` bytes; null at the end. */
  private async next(most: number): Promise<Buffer | null> {
    while (this.held.length === 0) {
      const { value, done } = await this.source.next()
      if (done) return null
      this.held = value
    }
    const out = this.held.subarray(0, most)
    this.held = this.held.subarray(out.length)
    return out
  }

  /** For small counts only: they are held in memory whole. */
  async take(count: number): Promise<Buffer> {
    const parts: Buffer[] = []
    for await (const part of this.stream(count)) parts.push(part)
    return Buffer.concat(parts)
  }

  async *stream(count: number): AsyncGenerator<Buffer> {
    let left = count
    while (left > 0) {
      const chunk = await this.next(left)
      if (!chunk) throw new HandoffError('truncated')
      left -= chunk.length
      yield chunk
    }
  }

  async ended(): Promise<boolean> {
    return (await this.next(1)) === null
  }
}

async function* opened(source: Bytes, key: Buffer, header: Buffer): AsyncGenerator<Buffer> {
  for (let count = 0; ; count++) {
    const length = (await source.take(4)).readUInt32BE()
    if (length < TAG || length > FRAME + TAG) {
      throw new HandoffError(count === 0 ? 'password' : 'damaged', 'frame length')
    }
    const frame = await source.take(length)
    const read = (last: boolean): Buffer | null => {
      const plain = createDecipheriv('aes-256-gcm', key, nonceOf(count, last))
      plain.setAAD(header)
      plain.setAuthTag(frame.subarray(length - TAG))
      const text = plain.update(frame.subarray(0, length - TAG))
      try {
        plain.final()
        return text
      } catch {
        return null
      }
    }
    // Only a full frame may be followed by another.
    const more = length === FRAME + TAG ? read(false) : null
    const text = more ?? read(true)
    if (!text) throw new HandoffError(count === 0 ? 'password' : 'damaged', 'frame')
    if (text.length > 0) yield text
    if (more) continue
    if (!(await source.ended())) throw new HandoffError('damaged', 'bytes after the end')
    return
  }
}

/** Whether the file asks for a password; throws for one that is no handoff file of this version. */
export async function isLocked(file: string): Promise<boolean> {
  return (await headerOf(file)).locked
}

async function headerOf(file: string): Promise<{ header: Buffer; locked: boolean; size: number }> {
  const handle = await open(file, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new HandoffError('not_handoff')
    const header = Buffer.alloc(HEADER)
    const { bytesRead } = await handle.read(header, 0, HEADER, 0)
    if (bytesRead < 10 || !header.subarray(0, 8).equals(MAGIC)) {
      throw new HandoffError('not_handoff')
    }
    const version = header.readUInt16BE(8)
    if (version > HANDOFF_VERSION) throw new HandoffError('newer', `version ${version}`)
    if (bytesRead < HEADER) throw new HandoffError('truncated')
    const flags = header.readUInt8(10)
    if (version < 1 || flags > ENCRYPTED || header.readUInt8(11) !== 0) {
      throw new HandoffError('damaged', 'header')
    }
    if (info.size > HANDOFF_LIMITS.file) throw new HandoffError('too_big', 'file')
    return { header, locked: flags === ENCRYPTED, size: info.size }
  } finally {
    await handle.close()
  }
}

function sizeOf(head: Buffer, at: number): number {
  const size = head.readBigUInt64BE(at)
  if (size > BigInt(HANDOFF_LIMITS.file)) throw new HandoffError('too_big', 'section')
  return Number(size)
}

/** Takes a section to its file, unpacked, and never past the size it named. */
async function takeSection(
  source: AsyncGenerator<Buffer>,
  section: { packed: boolean; raw: number },
  target: string,
  signal: AbortSignal,
): Promise<void> {
  let size = 0
  const cap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > section.raw) done(new HandoffError('damaged', 'more bytes than it named'))
      else done(null, chunk)
    },
  })
  const out = createWriteStream(target, { flags: 'wx', mode: 0o600 })
  try {
    if (section.packed) {
      await pipeline(Readable.from(source), createInflateRaw(), cap, out, { signal })
    } else {
      await pipeline(Readable.from(source), cap, out, { signal })
    }
  } catch (error) {
    if (String((error as NodeJS.ErrnoException).code).startsWith('Z_')) {
      throw new HandoffError('damaged', 'deflate')
    }
    throw error
  }
  if (size !== section.raw) throw new HandoffError('damaged', 'fewer bytes than it named')
}

/**
 * Takes a file apart into `folder`, a new one: a file per section, named by the section alone.
 * Whatever is wrong with it, the folder is gone again and nothing else was written.
 */
export async function readHandoff(
  file: string,
  password: string | null,
  folder: string,
  { signal, progress }: TransferOptions,
): Promise<Partial<Record<SectionName, string>>> {
  const { header, locked, size: total } = await headerOf(file)
  if (locked && password === null) throw new HandoffError('password')
  await mkdir(folder, { mode: 0o700 })
  const input = createReadStream(file, { start: HEADER, highWaterMark: 256 * 1024 })
  let done = HEADER
  async function* counted(): AsyncGenerator<Buffer> {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      stopIfCancelled(signal)
      done += chunk.length
      progress?.(done, total)
      yield chunk
    }
  }
  try {
    const outer = new Bytes(counted())
    const key = locked ? await keyOf(password!, header.subarray(12)) : null
    const source = key ? new Bytes(opened(outer, key, header)) : outer
    const hash = createHash('sha256').update(header)
    const files = await sectionsOf(source, hash, folder, signal)
    if (!(await source.ended())) throw new HandoffError('damaged', 'bytes after the end')
    return files
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    if (signal.aborted) throw new HandoffCancelled()
    throw error
  } finally {
    input.destroy()
  }
}

async function sectionsOf(
  source: Bytes,
  hash: Hash,
  folder: string,
  signal: AbortSignal,
): Promise<Partial<Record<SectionName, string>>> {
  const files: Partial<Record<SectionName, string>> = {}
  async function* hashed(count: number): AsyncGenerator<Buffer> {
    for await (const chunk of source.stream(count)) {
      hash.update(chunk)
      yield chunk
    }
  }
  let before = 0
  for (;;) {
    const head = await source.take(SECTION)
    hash.update(head)
    const type = head.readUInt8(0)
    const packed = head.readUInt8(1)
    const stored = sizeOf(head, 4)
    const raw = sizeOf(head, 12)
    if (type === END) {
      if (stored !== 32 || raw !== 32) throw new HandoffError('damaged', 'end')
      if (!hash.digest().equals(await source.take(32))) throw new HandoffError('damaged', 'hash')
      return files
    }
    const known = Object.entries(SECTIONS).find(([, section]) => section.type === type)
    // Each comes once and in order, so none can stand in for one already checked.
    if (!known || type <= before || packed > 1 || head.readUInt16BE(2) !== 0) {
      throw new HandoffError('damaged', 'section')
    }
    before = type
    const name = known[0] as SectionName
    if (raw > known[1].raw) throw new HandoffError('too_big', name)
    const target = path.join(folder, name)
    await takeSection(hashed(stored), { packed: packed === 1, raw }, target, signal)
    files[name] = target
  }
}
