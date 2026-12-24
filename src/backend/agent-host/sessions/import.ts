// Sessions that an agent's own tools made, listed and imported. Only one the agent lists can be
// imported; the title, time and folder it was last listed with are remembered for that.

import type { ImportableSession, SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { SessionParts } from './parts'
import type {
  SessionImportParams,
  SessionImportBatchParams,
  SessionImportBatchResult,
} from '@shared/session-import'

export class SessionImport {
  constructor(private readonly parts: Pick<SessionParts, 'importsUnit'>) {}

  listImportable(
    agentId: AgentId,
    projectPath: string,
    cursor: string | null,
    allFolders?: boolean,
  ): Promise<{ sessions: ImportableSession[]; nextCursor: string | null }> {
    return this.parts.importsUnit.listImportable(agentId, projectPath, cursor, allFolders)
  }

  importSession(params: SessionImportParams): Promise<SessionSummary> {
    return this.parts.importsUnit.importSession(params)
  }

  /**
   * Bounded concurrent batch import (default concurrency = 4) without re-paginating
   * `listSessions` per item, with per-item error classification and optional project registration.
   */
  importBatch(params: SessionImportBatchParams): Promise<SessionImportBatchResult<SessionSummary>> {
    return this.parts.importsUnit.importBatch(params)
  }
}
