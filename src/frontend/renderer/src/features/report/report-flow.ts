// Building a problem report, shared by the report dialog and the card of a report an
// agent drafted.

import type { ReportPrepareResult } from '@shared/ipc'
import type { HostAdminResult } from '@shared/remote/host-admin'
import type { ReportRequest } from '@shared/report'
import type { ProblemReportOutcome } from '@shared/thread'
import { host } from '@renderer/lib/host'
import type { ReportEntryRef } from '@renderer/stores/report'
import { answeredBy } from '../session/entries/helpers'

/** A bundle for another host comes over its channel, and this computer's main keeps it the same. */
export async function prepare(
  hostId: string | null,
  request: ReportRequest,
): Promise<ReportPrepareResult> {
  if (hostId === null) return window.kettu.report.prepare(request)
  const answer = (await window.kettu.hosts.request(hostId, 'host.report', {
    request,
  })) as HostAdminResult<'host.report'>
  if (!answer.ok) return { ok: false, reason: answer.reason }
  return window.kettu.report.adopt(answer.zip)
}

/** Records what became of a drafted report; one answered elsewhere first keeps that answer. */
export function answerReportEntry(entry: ReportEntryRef, outcome: ProblemReportOutcome): void {
  host('sessions.answerReport', { ...entry, outcome }).catch((error: unknown) => {
    if (answeredBy(error) === undefined) console.warn('Could not record the report', error)
  })
}

/** The system of the host a report is about, for its issue; empty when it does not answer. */
export async function systemOf(hostId: string | null): Promise<string> {
  try {
    if (hostId === null) return (await window.kettu.app.getInfo()).system
    const info = (await window.kettu.hosts.request(
      hostId,
      'host.info',
      undefined,
    )) as HostAdminResult<'host.info'>
    return info.system
  } catch {
    return ''
  }
}
