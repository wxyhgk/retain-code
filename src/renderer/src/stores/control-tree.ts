// The control tree's settings on each host, as Settings shows them: the parts agents see and what
// the user allowed for a while. The host decides; this only reads and asks again when told.

import { create } from 'zustand'
import type { ControlTreeRequests } from '@shared/control-tree'
import type { HostMethod } from '@shared/agent-host'
import { hostAt } from '@renderer/lib/host'

export function controlRequest<M extends keyof ControlTreeRequests>(
  hostId: string | null,
  method: M,
  params: ControlTreeRequests[M]['params'],
): Promise<ControlTreeRequests[M]['result']> {
  return hostAt(hostId, method as HostMethod, params as never) as Promise<unknown> as Promise<
    ControlTreeRequests[M]['result']
  >
}

/** How often each host said its tree's settings changed, so an open page reads them again. */
export const useControlTreeChanges = create<{ byHost: Record<string, number> }>()(() => ({
  byHost: {},
}))

export function controlTreeChanged(hostId: string | null): void {
  const key = hostId ?? ''
  useControlTreeChanges.setState(({ byHost }) => ({
    byHost: { ...byHost, [key]: (byHost[key] ?? 0) + 1 },
  }))
}
