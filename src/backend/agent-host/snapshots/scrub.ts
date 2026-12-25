// Cleans the text of a snapshot: secrets are hidden, paths below the session's folders become
// relative, and the home folder, which names its user, becomes `~`.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { hideSecrets, isSecretFile } from '@shared/share-secrets'

const ESCAPE = /[.*+?^${}()|[\]\\]/g
const literal = (text: string): string => text.replace(ESCAPE, '\\$&')

/** After a folder's own name: nothing that would make it another folder's. */
const NAME_ENDS = String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9_])`
const FILE_URI = String.raw`(?:file:\/{2,3}(?=[A-Za-z/]))?`

/** Data in one unbroken run, such as an encoded file: nothing to read, and slow to search. */
const ENDLESS = /[\w.+/=-]{2000,}/g

/** Another account's home by its place, as a path from another computer has it. */
const HOME_SHAPES = [
  /(?<![\w.~-])\/Users\/(?!Shared\b)[^\s/\\"'`<>|:*?()[\]{},;]+/g,
  /\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)(?!Public\b)[^\s/\\"'`<>|:*?()[\]{},;]+/gi,
]

/**
 * The Linux home a project lies in, as one on another computer does. Its shape alone is no sign: a
 * site's `/home/page` has it too.
 */
const LINUX_HOME = /^(?:\/home\/[^/]+|\/root)(?=\/|$)/

/** How a folder is written: as it is, in a string of code or JSON, in a URL. */
function spellings(folder: string): string[] {
  const forward = folder.replaceAll('\\', '/')
  const all = [folder, folder.replaceAll('\\', '\\\\'), forward, encodeURI(forward)]
  // macOS writes the same temporary folder both ways.
  if (folder.startsWith('/private/')) all.push(folder.slice('/private'.length))
  else if (/^\/(?:tmp|var)\//.test(folder)) all.push(`/private${folder}`)
  return [...new Set(all)].sort((a, b) => b.length - a.length)
}

const usable = (folder: string): boolean => folder.length > 1 && path.dirname(folder) !== folder

export interface ScrubPlaces {
  /** The folders the session works in: its project's and its worktree's. */
  folders: readonly string[]
  homes: readonly string[]
  /** The secret values the host knows. */
  secrets: readonly string[]
}

export class SnapshotScrub {
  private readonly rules: [RegExp, string][] = []
  private readonly secrets: readonly string[]

  constructor({ folders, homes, secrets }: ScrubPlaces) {
    this.secrets = [...new Set(secrets)]
    const inner = [...new Set(folders)].filter(usable).sort((a, b) => b.length - a.length)
    for (const folder of inner) {
      const any = `${FILE_URI}(?:${spellings(folder).map(literal).join('|')})`
      this.rules.push(
        [new RegExp(String.raw`${any}[\\/]+(?=[^\s\\/"'\x60<>|:*?()[\]{},;])`, 'gi'), ''],
        [new RegExp(any + NAME_ENDS, 'gi'), '.'],
      )
    }
    const theirs = folders.flatMap((folder) => LINUX_HOME.exec(folder)?.[0] ?? [])
    for (const home of [...new Set([...homes, ...theirs])].filter(usable)) {
      const any = `${FILE_URI}(?:${spellings(home).map(literal).join('|')})`
      this.rules.push([new RegExp(any + NAME_ENDS, 'gi'), '~'])
      // Agents name their folder for a project after its path, with a dash for all but letters.
      const dashed = home.replace(/[^A-Za-z0-9]/g, '-')
      this.rules.push([new RegExp(`${literal(dashed)}(?![A-Za-z0-9])`, 'gi'), '~'])
    }
    for (const shape of HOME_SHAPES) this.rules.push([shape, '~'])
  }

  text(text: string): string {
    if (text === '') return text
    let out = hideSecrets(text.replace(ENDLESS, '\u2026'), this.secrets).text
    for (const [pattern, instead] of this.rules) out = out.replace(pattern, instead)
    return out
  }

  /** `value` with every string in it cleaned, but for the fields that hold no words. */
  all<T>(value: T, except: ReadonlySet<string>): T {
    if (typeof value === 'string') return this.text(value) as T
    if (Array.isArray(value)) return value.map((item: unknown) => this.all(item, except)) as T
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [
        key,
        except.has(key) ? field : this.all<unknown>(field, except),
      ]),
    ) as T
  }
}

const SECRET_NAME = /key|secret|token|pass|pwd|credential|private|auth/i
const ENV_LINE = /^[ \t]*(?:export[ \t]+)?([\w.-]{1,128})[ \t]*=[ \t]*(.*)$/gm
const MAX_ENV_BYTES = 64 * 1024

/** The values of an env file whose names say that they are secret. */
export function envSecrets(text: string): string[] {
  const found: string[] = []
  for (const [, name, raw] of text.matchAll(ENV_LINE)) {
    if (!SECRET_NAME.test(name!)) continue
    const quoted = /^(["'`])(.*?)\1/.exec(raw!)
    const value = quoted ? quoted[2]! : raw!.replace(/\s+#.*$/, '').trim()
    if (value.length >= 8) found.push(value)
  }
  return found
}

/** The secrets in the env files of these folders, which an agent may have repeated in its words. */
export async function secretsInFolders(folders: readonly string[]): Promise<string[]> {
  const found: string[] = []
  for (const folder of folders) {
    const names = await readdir(folder).catch(() => [])
    for (const name of names) {
      if (!name.toLowerCase().startsWith('.env') || !isSecretFile(name)) continue
      const file = path.join(folder, name)
      const info = await stat(file).catch(() => null)
      if (!info?.isFile() || info.size > MAX_ENV_BYTES) continue
      found.push(...envSecrets(await readFile(file, 'utf8').catch(() => '')))
    }
  }
  return found
}
