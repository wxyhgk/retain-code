// The threads and files on screen, each by what tells and sets the place its reader is at. A view
// registers itself while it is shown, so what follows a reader needs to know nothing of its markup.

import type { ThreadPlace } from '@shared/presence'

/** Someone else's place in a file on screen. */
export interface LineMark {
  id: string
  name: string
  color: string
  line: number
}

export interface FileLines {
  scroller: HTMLElement
  /** The first line in view, from 1. */
  top(): number
  /** The line the reader is on: the cursor's while it is in view, else the first; null in a text
   * that shows no numbers. */
  line(): number | null
  /** How far to scroll so that `line` is the first in view. */
  distanceTo(line: number): number
  mark(marks: readonly LineMark[]): void
}

/** The list of changed files in a session's side panel. */
export interface ChangesList {
  projectPath: string
  /** The file opened last in the list, as git names it. */
  path: string | null
  open(path: string): void
}

/** Null at the thread's end; undefined while nothing of the thread is shown. */
type ThreadReader = () => ThreadPlace | null | undefined

const threads = new Map<string, ThreadReader>()
const files = new Map<string, FileLines>()
const changes = new Map<string, ChangesList>()
const listeners = new Set<() => void>()

const fileKey = (projectPath: string, path: string): string => `${projectPath}\0${path}`

function keep<T>(all: Map<string, T>, key: string, value: T): () => void {
  all.set(key, value)
  for (const listener of [...listeners]) listener()
  return () => {
    if (all.get(key) === value) all.delete(key)
  }
}

export function registerThread(sessionId: string, read: ThreadReader): () => void {
  return keep(threads, sessionId, read)
}

export function threadPlace(sessionId: string): ThreadPlace | null | undefined {
  return threads.get(sessionId)?.()
}

/** `path` is the file's as its tab names it. */
export function registerFile(projectPath: string, path: string, lines: FileLines): () => void {
  return keep(files, fileKey(projectPath, path), lines)
}

export function fileLines(projectPath: string, path: string): FileLines | null {
  return files.get(fileKey(projectPath, path)) ?? null
}

export function registerChanges(sessionId: string, list: ChangesList): () => void {
  return keep(changes, sessionId, list)
}

export const changesOf = (sessionId: string): ChangesList | null => changes.get(sessionId) ?? null

/** Called when a thread, a file or the changes come on screen, or another file opens in these. */
export function onReadingPlace(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
