// Memory: entries, layers, backends and imports.

import { longer } from '@shared/artifacts'
import {
  isMemoryEntryId,
  isMemoryScope,
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryBackendId,
  type MemoryDraft,
  type MemoryLayer,
  type MemoryLayerOverrides,
  type MemoryProvidersConfig,
  type MemoryScope,
} from '@shared/memory'
import { isValidMemoryBackendId, MEMORY_LAYERS, PLUGIN_MEMORY_LIMITS } from '@shared/plugin-memory'
import type { Platform } from '@shared/platform'
import { invalidParams } from '../errors'
import {
  ID_CHARS,
  absolutePath,
  agentId,
  fields,
  flag,
  none,
  string,
  type Fields,
  type Validators,
} from './shared'

// What one import names: each agent's memory of each project, and the entries ticked for global.
const MEMORY_IMPORT_SOURCES = 1_000
const MEMORY_IMPORT_KEYS = 10_000

function memoryScope(value: unknown, platform: Platform): MemoryScope {
  if (!isMemoryScope(value)) {
    throw invalidParams(
      'scope must be { layer: global }, { layer: project, project }, or { layer: bot, botId }',
    )
  }
  if (value.layer === 'global') return { layer: 'global' }
  if (value.layer === 'bot') return { layer: 'bot', botId: value.botId }
  return { layer: 'project', project: absolutePath(value, 'project', platform) }
}

function memoryId(o: Fields, key = 'id'): string {
  const value = o[key]
  if (!isMemoryEntryId(value)) {
    throw invalidParams(`${key} is not a memory id`)
  }
  return value
}

function memoryBackendId(o: Fields, key = 'backendId'): MemoryBackendId {
  const value = o[key]
  if (!isValidMemoryBackendId(value)) {
    throw invalidParams(`${key} must be "builtin" or a valid plugin memory backend id`)
  }
  return value
}

function memoryListParams(
  params: unknown,
  platform: Platform,
): { scope: MemoryScope; query?: string; offset?: number; limit?: number } {
  const o = fields(params)
  const out: { scope: MemoryScope; query?: string; offset?: number; limit?: number } = {
    scope: memoryScope(o.scope, platform),
  }
  if (o.query !== undefined) {
    if (typeof o.query !== 'string' || longer(o.query, PLUGIN_MEMORY_LIMITS.maxQueryChars)) {
      throw invalidParams(`query must be at most ${PLUGIN_MEMORY_LIMITS.maxQueryChars} characters`)
    }
    out.query = o.query
  }
  if (o.offset !== undefined) {
    if (typeof o.offset !== 'number' || !Number.isSafeInteger(o.offset) || o.offset < 0) {
      throw invalidParams('offset must be a non-negative integer')
    }
    out.offset = o.offset
  }
  if (o.limit !== undefined) {
    if (
      typeof o.limit !== 'number' ||
      !Number.isSafeInteger(o.limit) ||
      o.limit < 1 ||
      o.limit > PLUGIN_MEMORY_LIMITS.maxListLimit
    ) {
      throw invalidParams(
        `limit must be an integer between 1 and ${PLUGIN_MEMORY_LIMITS.maxListLimit}`,
      )
    }
    out.limit = o.limit
  }
  return out
}

function memoryProviders(params: unknown): MemoryProvidersConfig {
  const o = fields(params)
  const defaultBackend = memoryBackendId(o, 'defaultBackend')
  if (o.layerOverrides === undefined) return { defaultBackend }
  const rawOverrides = fields(o.layerOverrides)
  const layerOverrides: MemoryLayerOverrides = {}
  for (const [key, value] of Object.entries(rawOverrides)) {
    if (!(MEMORY_LAYERS as readonly string[]).includes(key)) {
      throw invalidParams(`Unknown memory layer ${key}`)
    }
    const layer = key as MemoryLayer
    if (value === null || value === undefined) {
      layerOverrides[layer] = null
      continue
    }
    if (!isValidMemoryBackendId(value)) {
      throw invalidParams(`layerOverrides.${layer} must be a valid backend id or null`)
    }
    layerOverrides[layer] = value
  }
  return { defaultBackend, layerOverrides }
}

function memoryText(o: Fields, key: string, max: number, blank: boolean): string {
  const value = o[key]
  if (typeof value !== 'string' || longer(value, max) || (!blank && value.trim() === '')) {
    throw invalidParams(`${key} must be ${blank ? 0 : 1} to ${max} characters`)
  }
  return value
}

function memoryDraft(value: unknown): MemoryDraft {
  const o = fields(value)
  return {
    title: memoryText(o, 'title', MEMORY_TITLE_CHARS, false),
    description: memoryText(o, 'description', MEMORY_DESCRIPTION_CHARS, true),
    body: memoryText(o, 'body', MEMORY_BODY_CHARS, true),
  }
}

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
    'memory.setBotEnabled': (params) => ({ enabled: flag(fields(params), 'enabled') }),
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
