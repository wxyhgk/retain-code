// Which paths of a tree may be written to a disk. The maker of a file leaves the others behind and
// the receiver refuses a file that has one, since a file made here has none.

import type { HandoffLeftReason } from '@shared/handoff'

export interface TreeEntry {
  mode: string
  oid: string
  /** Null for a folder and a submodule. */
  size: number | null
  path: string
}

export const LINK = '120000'
export const SUBMODULE = '160000'
const MODES = new Set(['100644', '100755', LINK, SUBMODULE])

/** Devices of Windows, which a file of any extension opens there instead of itself. */
const RESERVED =
  /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?:\s*\..*|\s*)$/i
/** Characters macOS drops when it compares names, so `.g<one of them>it` is `.git` there. */
const IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

/** Whether a disk that folds case or characters could take the name for git's own folder. */
function isGitFolder(name: string): boolean {
  const plain = name.replace(IGNORED, '').toLowerCase()
  // NTFS: a stream (`.git::$INDEX_ALLOCATION`), dots and spaces at the end, and the short name.
  return /^(?:\.git|git~\d+)[. ]*(?::.*)?$/.test(plain)
}

/** Whether `path`, from git and so with `/` between its names, stays inside its folder anywhere. */
export function isSafePath(path: string, windows: boolean): boolean {
  if (path === '' || path.length > 4096) return false
  return path.split('/').every(
    (name) =>
      name !== '' &&
      name !== '.' &&
      name !== '..' &&
      Buffer.byteLength(name) <= 255 &&
      // A path that is not UTF-8 reads as this character, and two such could be one.
      !name.includes('\ufffd') &&
      // eslint-disable-next-line no-control-regex
      !/[\\\u0000-\u001f\u007f]/.test(name) &&
      !RESERVED.test(name) &&
      !isGitFolder(name) &&
      // A drive (`C:`) or a stream, and what Windows drops from a name's end.
      !(windows && (/[<>:"|?*]/.test(name) || /[. ]$/.test(name))),
  )
}

/** Whether a link at `path` leads to somewhere inside the tree, by its text alone. */
export function isInnerLink(path: string, target: string): boolean {
  if (target === '' || target.includes('\\') || target.includes('\0')) return false
  if (target.startsWith('/') || /^[a-z]:/i.test(target)) return false
  let depth = path.split('/').length - 1
  let down = false
  for (const name of target.split('/')) {
    if (name === '' || name === '.') continue
    if (name === '..') {
      // Up again after a name: that name may be a link itself, whose parent is another folder.
      if (down || --depth < 0) return false
    } else if (isGitFolder(name)) return false
    else down = true
  }
  return true
}

const folded = (path: string): string => path.normalize('NFC').toLowerCase()

/**
 * The entries that must not be written and why: unsafe names, modes git does not write, two names
 * a disk may take for one, links out of the tree, and files under a link. `links` holds each
 * link's target by its object.
 */
export function unfitEntries(
  entries: readonly TreeEntry[],
  links: ReadonlyMap<string, string>,
  windows: boolean,
): Map<string, HandoffLeftReason> {
  const unfit = new Map<string, HandoffLeftReason>()
  /** Each file and folder by its folded path, with how it was first written. */
  const seen = new Map<string, { path: string; folder: boolean }>()
  for (const { mode, oid, path } of entries) {
    if (!MODES.has(mode) || !isSafePath(path, windows)) {
      unfit.set(path, 'name')
      continue
    }
    if (mode === LINK) {
      const target = links.get(oid)
      if (target === undefined || !isInnerLink(path, target)) {
        unfit.set(path, 'link')
        continue
      }
    }
    const names = path.split('/')
    let clash = false
    for (let i = 1; i <= names.length && !clash; i++) {
      const part = names.slice(0, i).join('/')
      const folder = i < names.length
      const other = seen.get(folded(part))
      if (!other) seen.set(folded(part), { path: part, folder })
      // One folder again is its next file; anything else is two names for one place.
      else clash = !(folder && other.folder && other.path === part)
    }
    if (clash) unfit.set(path, 'name')
  }
  return unfit
}

/** `git ls-tree -r -l -z` read; null when it is not what git prints. */
export function parseTree(output: string): TreeEntry[] | null {
  const entries: TreeEntry[] = []
  for (const line of output.split('\0')) {
    if (line === '') continue
    const match = /^(\d{6}) (?:blob|commit) ([0-9a-f]{40,64}) +(\d+|-)\t([\s\S]+)$/.exec(line)
    if (!match) return null
    const [, mode, oid, size, path] = match
    entries.push({ mode: mode!, oid: oid!, size: size === '-' ? null : Number(size), path: path! })
  }
  return entries
}
