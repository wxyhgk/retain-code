// What Settings > Control tree shows of a host, read while the page is open and again when the
// host says it changed.

import { useCallback, useEffect, useState } from 'react'
import type { ControlAuditRecord, ControlTreeState } from '@shared/control-tree'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { controlRequest, useControlTreeChanges } from '@renderer/stores/control-tree'
import { useHostScope } from '@renderer/stores/host-scope'
import { useViewStore } from '@renderer/stores/view'

const RECORDS_SHOWN = 20

export interface TreeData {
  state: ControlTreeState | null
  records: ControlAuditRecord[] | null
  more: boolean
  error: string | null
  /** The host's Kettu is older than the control tree. */
  unsupported: boolean
  put: (state: ControlTreeState) => void
  loadMore: () => Promise<void>
  retry: () => void
}

export function useControlTree(): TreeData {
  const { hostId } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'control-tree')
  const changes = useControlTreeChanges((s) => s.byHost[hostId ?? ''] ?? 0)
  const [of, setOf] = useState(hostId)
  const [state, setState] = useState<ControlTreeState | null>(null)
  const [records, setRecords] = useState<ControlAuditRecord[] | null>(null)
  const [more, setMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // Another computer's page starts with nothing of the last one's.
  if (of !== hostId) {
    setOf(hostId)
    setState(null)
    setRecords(null)
    setError(null)
    setUnsupported(false)
  }
  useEffect(() => {
    if (!active) return
    let live = true
    Promise.all([
      controlRequest(hostId, 'controlTree.state', undefined),
      controlRequest(hostId, 'controlTree.audit', { limit: RECORDS_SHOWN }),
    ]).then(
      ([next, audit]) => {
        if (!live) return
        setState(next)
        setRecords(audit.records)
        setMore(audit.more)
        setError(null)
        setUnsupported(false)
      },
      (reason: unknown) => {
        if (!live) return
        if (errorCode(reason) === 'unknown_method') setUnsupported(true)
        else setError(errorMessage(reason))
      },
    )
    return () => {
      live = false
    }
  }, [active, hostId, changes, attempt])
  const loadMore = useCallback(async () => {
    const before = records?.at(-1)?.at
    const next = await controlRequest(hostId, 'controlTree.audit', {
      limit: RECORDS_SHOWN,
      ...(before !== undefined && { before }),
    })
    setRecords((was) => [...(was ?? []), ...next.records])
    setMore(next.more)
  }, [hostId, records])
  return {
    state,
    records,
    more,
    error,
    unsupported,
    put: setState,
    loadMore,
    retry: () => setAttempt((n) => n + 1),
  }
}
