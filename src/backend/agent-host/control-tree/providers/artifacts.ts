// /artifacts: the artifacts of the session's project and the data their pages keep, read only. The
// artifact tools make and change them, with the versions a change has to name.

import type { ControlJson, ControlNode } from '@shared/control-tree'
import { ControlError, type ControlProvider } from '../registry'
import { ask, records, type ToolCalls } from './calls'

/** The most artifacts and documents a listing holds; the artifact tools page through more. */
const LISTED = 100

export function artifactsProvider(tools: ToolCalls): ControlProvider {
  return {
    async list(segments, context): Promise<ControlNode[]> {
      const [id, part, collection] = segments
      if (id === undefined) {
        const { artifacts } = await ask(tools, context, 'list_artifacts', { limit: LISTED })
        return records(artifacts).map((artifact) => ({
          path: `/artifacts/${String(artifact.id)}`,
          kind: 'directory',
          description: String(artifact.title),
        }))
      }
      const path = `/artifacts/${id}`
      if (part === undefined) {
        await ask(tools, context, 'read_artifact_data', { id })
        return [
          { path: `${path}/info`, kind: 'value', description: 'Its title, version and author' },
          { path: `${path}/data`, kind: 'directory', description: 'What its pages keep' },
        ]
      }
      if (part !== 'data' || segments.length > 3) return []
      if (collection === undefined) {
        const { collections } = await ask(tools, context, 'read_artifact_data', { id })
        return records(collections).map((each) => ({
          path: `${path}/data/${String(each.name)}`,
          kind: 'directory',
          description: `${String(each.count)} documents`,
        }))
      }
      const { documents } = await ask(tools, context, 'read_artifact_data', {
        id,
        collection,
        limit: LISTED,
      })
      return records(documents).map((document) => ({
        path: `${path}/data/${collection}/${String(document.id)}`,
        kind: 'value',
        description: `Version ${String(document.version)}; write_artifact_data changes it`,
      }))
    },
    async read([id, part, collection, document], context): Promise<ControlJson> {
      if (part === 'info') {
        const { artifacts } = await ask(tools, context, 'list_artifacts', { limit: LISTED })
        const found = records(artifacts).find((artifact) => artifact.id === id)
        if (found) return found
        throw new ControlError('unavailable', 'It is not among the newest: use read_artifact.')
      }
      const answer = await ask(tools, context, 'read_artifact_data', {
        id,
        collection,
        doc_id: document,
      })
      const found = answer.document as { value?: ControlJson } | null | undefined
      if (!found) throw new ControlError('unavailable', 'There is no such document now.')
      return found.value ?? null
    },
  }
}
