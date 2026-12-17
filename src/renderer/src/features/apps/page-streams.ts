// The streams the shown apps' pages opened with `kettu.use`, by the name this window gave each:
// their events come among the host's others, this computer's or another's.

import type { RuntimeAnswer } from '@shared/artifact-capabilities'

const streams = new Map<string, (answer: RuntimeAnswer) => void>()

export function openAppStream(stream: string, listener: (answer: RuntimeAnswer) => void): void {
  streams.set(stream, listener)
}

export function closeAppStream(stream: string): void {
  streams.delete(stream)
}

/** The host's `apps.runtime` event. */
export function appStreamEvent(stream: string, answer: RuntimeAnswer): void {
  streams.get(stream)?.(answer)
}
