// What the user allowed below a path for a while. Kept in memory only and given only through the
// host's requests, which no agent tool reaches.

import { randomUUID } from 'node:crypto'
import {
  CONTROL_GRANT_MINUTES,
  controlSegments,
  type ControlGrant,
  type ControlGrantMinutes,
} from '@shared/control-tree'
import { HostError } from '../errors'

const MAX_GRANTS = 100

export type GrantFor = ControlGrant['for']

function sameHolder(a: GrantFor, b: GrantFor): boolean {
  return 'session' in a
    ? 'session' in b && a.session === b.session
    : 'computer' in b && a.computer === b.computer
}

function below(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`)
}

export class ControlGrants {
  private readonly held = new Map<string, ControlGrant>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly deps: {
      /** A grant started or ended, by itself or not. */
      changed(event: 'grant' | 'end', grant: ControlGrant): void
      now?(): number
    },
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  give(holder: GrantFor, prefix: string, minutes: ControlGrantMinutes): ControlGrant {
    if (!controlSegments(prefix)?.length) {
      throw new HostError('invalid_params', 'A grant is for a path below / of the control tree.')
    }
    if (!CONTROL_GRANT_MINUTES.includes(minutes)) {
      throw new HostError('invalid_params', 'A grant lasts 15, 60 or 240 minutes.')
    }
    // The same one again only moves its end.
    this.end((grant) => grant.prefix === prefix && sameHolder(grant.for, holder))
    if (this.held.size >= MAX_GRANTS) throw new HostError('conflict', 'There are too many grants.')
    const now = this.now()
    const grant: ControlGrant = {
      id: randomUUID(),
      prefix,
      for: 'session' in holder ? { session: holder.session } : { computer: holder.computer },
      createdAt: now,
      expiresAt: now + minutes * 60_000,
    }
    this.held.set(grant.id, grant)
    const timer = setTimeout(() => this.end((other) => other.id === grant.id), minutes * 60_000)
    timer.unref?.()
    this.timers.set(grant.id, timer)
    this.deps.changed('grant', grant)
    return grant
  }

  covers(holder: GrantFor, path: string): boolean {
    const now = this.now()
    return [...this.held.values()].some(
      (grant) =>
        grant.expiresAt > now && sameHolder(grant.for, holder) && below(path, grant.prefix),
    )
  }

  end(which: (grant: ControlGrant) => boolean): number {
    const ended = [...this.held.values()].filter(which)
    for (const grant of ended) {
      this.held.delete(grant.id)
      clearTimeout(this.timers.get(grant.id))
      this.timers.delete(grant.id)
      this.deps.changed('end', grant)
    }
    return ended.length
  }

  list(): ControlGrant[] {
    const now = this.now()
    return [...this.held.values()]
      .filter((grant) => grant.expiresAt > now)
      .sort((a, b) => a.expiresAt - b.expiresAt)
  }
}
