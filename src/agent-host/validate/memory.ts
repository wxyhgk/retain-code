// Memory: entries, layers, backends and imports.

import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import {
  ID_CHARS,
  MEMORY_IMPORT_KEYS,
  MEMORY_IMPORT_SOURCES,
  absolutePath,
  agentId,
  fields,
  flag,
  memoryBackendId,
  memoryDraft,
  memoryId,
  memoryListParams,
  memoryProviders,
  memoryScope,
  none,
  string,
  type Validators,
} from './shared'

export function memoryValidators(platform: Platform) {
  return {
    'memory.overview': none,
    'memory.list': (params) => memoryListParams(params, platform),
    'memory.query': (params) => memoryListParams(params, platform),
    'memory.get': (params) => {
      const o = fields(params)
      return { scope: memoryScope(o.scope, platform), id: memoryId(o) }
    },
    'memory.save': (params) => {
      const o = fields(params)
      if (o.id !== null && o.id !== undefined && typeof o.id !== 'string') {
        throw invalidParams('id must be a memory id or null')
      }
      return {
        scope: memoryScope(o.scope, platform),
        id: o.id === null || o.id === undefined ? null : memoryId(o),
        draft: memoryDraft(o.draft),
      }
    },
    'memory.remove': (params) => {
      const o = fields(params)
      return { scope: memoryScope(o.scope, platform), id: memoryId(o) }
    },
    'memory.moveToGlobal': (params) => {
      const o = fields(params)
      return { project: absolutePath(o, 'project', platform), id: memoryId(o) }
    },
    'memory.setEnabled': (params) => ({ enabled: flag(fields(params), 'enabled') }),
    'memory.setProviders': (params) => memoryProviders(params),
    'memory.backendStatus': (params) => ({ backendId: memoryBackendId(fields(params)) }),
    'memory.importScan': none,
    'memory.import': (params) => {
      const o = fields(params)
      const { sources, global } = o
      if (!Array.isArray(sources) || sources.length > MEMORY_IMPORT_SOURCES) {
        throw invalidParams(`sources must be an array of at most ${MEMORY_IMPORT_SOURCES}`)
      }
      if (!Array.isArray(global) || global.length > MEMORY_IMPORT_KEYS) {
        throw invalidParams(`global must be an array of at most ${MEMORY_IMPORT_KEYS} keys`)
      }
      return {
        sources: sources.map((item: unknown) => {
          const source = fields(item)
          return {
            agentId: agentId(source),
            project: absolutePath(source, 'project', platform),
          }
        }),
        global: global.map((key: unknown) => string({ key }, 'key', ID_CHARS)),
      }
    },
  } satisfies Partial<Validators>
}
