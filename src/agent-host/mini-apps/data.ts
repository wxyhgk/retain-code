// `data`: the JSON documents an app keeps, apart from its source, so that going back to a
// checkpoint leaves them alone. Every document has a revision, and a write names the one it is
// based on, so that of two windows the later one hears of the first instead of undoing it.

import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ControlJson } from '@shared/control-tree'
import { CapabilityError, type CapabilityHandler } from '../artifacts/runtime/dispatcher'
import { writeFileAtomic } from '../storage'
import { DOCUMENT_NAME } from './manifest'

export const DOCUMENT_BYTES = 1024 * 1024
export const DATA_BYTES = 64 * 1024 * 1024
export const DOCUMENTS = 1_000
const SUFFIX = '.json'

export interface AppDocument {
  name: string
  value: ControlJson
  /** Grows with every write, also over a document that was deleted and made again. */
  revision: number
  updatedAt: number
}

export interface DocumentChange {
  name: string
  /** 0 when it was deleted. */
  revision: number
}

type Listener = (change: DocumentChange) => void

function documentName(value: unknown): string {
  if (typeof value !== 'string' || !DOCUMENT_NAME.test(value)) {
    throw new CapabilityError(
      'invalid',
      'A document name is 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit.',
    )
  }
  return value
}

export class AppData {
  /** Each app's writes, one after another. */
  private readonly writing = new Map<string, Promise<unknown>>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private lastRevision = 0

  constructor(
    private readonly folder: string,
    private readonly now: () => number = Date.now,
  ) {}

  folderOf(id: string): string {
    return path.join(this.folder, id)
  }

  async get(id: string, name: unknown): Promise<AppDocument | null> {
    const file = path.join(this.folderOf(id), documentName(name) + SUFFIX)
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const { value, revision, updatedAt } = JSON.parse(text) as AppDocument
    return { name: name as string, value, revision, updatedAt }
  }

  /** Writes the document; `base` is the revision it changes, 0 for one that is not there yet. */
  set(
    id: string,
    name: unknown,
    value: unknown,
    base: unknown,
  ): Promise<{ name: string; revision: number }> {
    return this.inTurn(id, async () => {
      const at = documentName(name)
      const json = JSON.stringify(value)
      if (json === undefined) throw new CapabilityError('invalid', 'The value must be JSON.')
      const bytes = Buffer.byteLength(json)
      if (bytes > DOCUMENT_BYTES) {
        throw new CapabilityError('too_large', 'A document may be at most 1 MiB of JSON.')
      }
      const was = await this.based(id, at, base)
      const others = (await this.files(id)).filter((file) => file.name !== at)
      if (others.length >= DOCUMENTS) {
        throw new CapabilityError('too_large', `An app keeps at most ${DOCUMENTS} documents.`)
      }
      if (others.reduce((sum, file) => sum + file.size, bytes) > DATA_BYTES) {
        throw new CapabilityError('too_large', 'An app keeps at most 64 MiB of documents.')
      }
      const updatedAt = this.now()
      // Never one given before, or a window that knew a deleted document would pass for current.
      const revision = Math.max(updatedAt, (was?.revision ?? 0) + 1, this.lastRevision + 1)
      this.lastRevision = revision
      const folder = this.folderOf(id)
      await mkdir(folder, { recursive: true })
      await writeFileAtomic(
        path.join(folder, at + SUFFIX),
        `{"revision":${revision},"updatedAt":${updatedAt},"value":${json}}\n`,
      )
      this.tell(id, { name: at, revision })
      return { name: at, revision }
    })
  }

  delete(id: string, name: unknown, base: unknown): Promise<void> {
    return this.inTurn(id, async () => {
      const at = documentName(name)
      if (!(await this.based(id, at, base))) return
      await rm(path.join(this.folderOf(id), at + SUFFIX), { force: true })
      this.tell(id, { name: at, revision: 0 })
    })
  }

  async list(id: string): Promise<{ name: string; size: number; updatedAt: number }[]> {
    return (await this.files(id)).sort((a, b) => a.name.localeCompare(b.name))
  }

  watch(id: string, listener: Listener): () => void {
    let set = this.listeners.get(id)
    if (!set) this.listeners.set(id, (set = new Set()))
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0 && this.listeners.get(id) === set) this.listeners.delete(id)
    }
  }

  /** Runs `work` once the app's writes so far are done, and before later ones. */
  inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.writing.get(id) ?? Promise.resolve()).then(work, work)
    const settled = turn.catch(() => {})
    this.writing.set(id, settled)
    void settled.then(() => {
      if (this.writing.get(id) === settled) this.writing.delete(id)
    })
    return turn
  }

  private async based(id: string, name: string, base: unknown): Promise<AppDocument | null> {
    if (typeof base !== 'number' || !Number.isSafeInteger(base) || base < 0) {
      throw new CapabilityError('invalid', 'base must be the revision read, 0 for a new document.')
    }
    const was = await this.get(id, name)
    if ((was?.revision ?? 0) !== base) {
      throw new CapabilityError(
        'conflict',
        was
          ? `${name} changed since it was read (revision ${was.revision}). Read it again first.`
          : `${name} was deleted since it was read. Read it again first.`,
      )
    }
    return was
  }

  private async files(id: string): Promise<{ name: string; size: number; updatedAt: number }[]> {
    const folder = this.folderOf(id)
    const names = await readdir(folder).catch(() => [] as string[])
    const found = await Promise.all(
      names
        .filter((name) => name.endsWith(SUFFIX) && DOCUMENT_NAME.test(name.slice(0, -5)))
        .map(async (file) => {
          const info = await stat(path.join(folder, file)).catch(() => null)
          return info
            ? { name: file.slice(0, -5), size: info.size, updatedAt: Math.round(info.mtimeMs) }
            : null
        }),
    )
    return found.filter((file) => file !== null)
  }

  private tell(id: string, change: DocumentChange): void {
    for (const listener of [...(this.listeners.get(id) ?? [])]) listener(change)
  }
}

const fields = (args: unknown): Record<string, unknown> =>
  typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {}

export function dataCapability(data: AppData): CapabilityHandler {
  return {
    name: 'data',
    consent: false,
    ops: ['get', 'set', 'delete', 'list', 'watch'],
    async call({ artifactId: id }, op, args) {
      const { name, value, base } = fields(args)
      switch (op) {
        case 'get': {
          const doc = await data.get(id, name)
          return doc && { value: doc.value, revision: doc.revision, updatedAt: doc.updatedAt }
        }
        case 'set':
          return data.set(id, name, value, base)
        case 'delete':
          return data.delete(id, name, base)
        case 'list':
          return data.list(id)
        default:
          throw new CapabilityError('unsupported', `data.${op} streams; use watch.`)
      }
    },
    async stream({ artifactId: id, signal }, op, _args, emit) {
      if (op !== 'watch') throw new CapabilityError('unsupported', `data.${op} does not stream.`)
      if (signal.aborted) return
      await new Promise<void>((resolve) => {
        const stop = data.watch(id, emit)
        signal.addEventListener(
          'abort',
          () => {
            stop()
            resolve()
          },
          { once: true },
        )
      })
    },
  }
}
