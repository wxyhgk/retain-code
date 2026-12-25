// The code of a handoff: three states of it in one git pack, the last commit, what was staged and
// the files as they were. A project that is no repository has the last alone.

import type { HandoffHistory } from '@shared/handoff'
import { HandoffError } from './errors'
import { isSafePath } from './tree-paths'
import { branchProblem } from '@shared/branch-name'

export interface CodeManifest {
  kind: 'git' | 'files'
  format: 'sha1' | 'sha256'
  branch: string | null
  /** The last commit, made anew without its past unless `history` is `whole`; null for files. */
  head: string | null
  /** Trees: what was staged (null for files), and the files as they were. */
  index: string | null
  work: string
  history: HandoffHistory
  commits: number
  changed: number
  /** The last commit as it was made and some before it, by which the receiver knows a repository. */
  known: string[]
  /** The project's folder within the repository, '' for the whole. */
  folder: string
}

/** How many commits a repository is known by: the latest and the first ones. */
export const KNOWN_COMMITS = 200

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0

/** Reads the manifest's part about the code field by field; null when there is no code. */
export function codeManifest(value: unknown): CodeManifest | null {
  if (value === null || value === undefined) return null
  const bad = (what: string): never => {
    throw new HandoffError('damaged', `code: ${what}`)
  }
  if (typeof value !== 'object' || Array.isArray(value)) return bad('shape')
  const o = value as Record<string, unknown>
  if (o.kind !== 'git' && o.kind !== 'files') return bad('kind')
  if (o.format !== 'sha1' && o.format !== 'sha256') return bad('format')
  const digits = o.format === 'sha1' ? 40 : 64
  const isOid = (oid: unknown): oid is string =>
    typeof oid === 'string' && oid.length === digits && /^[0-9a-f]+$/.test(oid)
  const git = o.kind === 'git'
  if (!isOid(o.work) || (git ? !isOid(o.head) || !isOid(o.index) : o.head !== null)) {
    return bad('objects')
  }
  if (!['whole', 'secret', 'shallow', 'size'].includes(o.history as string)) return bad('history')
  if (!isCount(o.commits) || !isCount(o.changed)) return bad('counts')
  if (!Array.isArray(o.known) || o.known.length > KNOWN_COMMITS || !o.known.every(isOid)) {
    return bad('known')
  }
  if (typeof o.folder !== 'string' || (o.folder !== '' && !isSafePath(o.folder, true))) {
    return bad('folder')
  }
  // A name git or a disk would not take is no reason to refuse the code: it gets another.
  const branch =
    typeof o.branch === 'string' && branchProblem(o.branch) === null && isSafePath(o.branch, true)
      ? o.branch
      : null
  return {
    kind: o.kind,
    format: o.format,
    branch,
    head: git ? (o.head as string) : null,
    index: git ? (o.index as string) : null,
    work: o.work,
    history: o.history as HandoffHistory,
    commits: o.commits,
    changed: o.changed,
    known: o.known as string[],
    folder: o.folder,
  }
}
