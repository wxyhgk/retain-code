// Reads an app's `app.json`. Agents and people write it by hand, so a mistake in it is said in
// words they can act on and never breaks the list; fields Kettu does not know are left alone.
// The manifest comes from RetainNote's mini apps (MIT, Peng Yu Yan).

import { createHash } from 'node:crypto'
import { controlSegments, type ControlJson } from '@shared/control-tree'
import {
  APP_NAME_CHARS,
  APP_PERMISSIONS,
  type AppControl,
  type AppDev,
  type AppManifest,
  type AppPermission,
} from '@shared/mini-apps'
import { projectPathProblem } from '../artifacts/runtime/files-capability'

export const MANIFEST_BYTES = 256 * 1024
const DESCRIPTION_CHARS = 500
const COMMAND_WORDS = 64
const WORD_CHARS = 4_096
const CONTROLS = 64
const CONTROL_DEPTH = 6
const SCHEMA_CHARS = 32 * 1024
const HTML = /\.html?$/i

/** The name of a document an app keeps: lowercase, so it is one file on every file system. */
export const DOCUMENT_NAME =
  /^(?!(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))[a-z0-9][a-z0-9._-]{0,63}$/

/** A backend path below `/api/` with nothing in it that another reader could take differently. */
const API_PATH = /^\/api(?:\/[A-Za-z0-9_-][A-Za-z0-9._~-]*)+$/

class Problem extends Error {}

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function text(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max) {
    throw new Problem(`${key} must be a text of at most ${max} characters.`)
  }
  return value
}

function size(o: Fields, key: string): number | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 10_000) {
    throw new Problem(`${key} must be a whole number of pixels from 100 to 10000.`)
  }
  return value
}

function command(value: unknown, name: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > COMMAND_WORDS ||
    !value.every(
      (word) => typeof word === 'string' && word.length <= WORD_CHARS && !word.includes('\0'),
    ) ||
    value[0] === ''
  ) {
    throw new Problem(`${name} must be a list of texts, the program first, such as ["npm", "run"].`)
  }
  return [...(value as string[])]
}

function dev(value: unknown): AppDev {
  if (!isFields(value)) throw new Problem('dev must be an object with a command.')
  const out: AppDev = { command: command(value.command, 'dev.command') }
  if (value.install !== undefined) out.install = command(value.install, 'dev.install')
  if (value.build !== undefined) {
    if (!isFields(value.build)) throw new Problem('dev.build must be an object with a command.')
    out.build = { command: command(value.build.command, 'dev.build.command') }
    const output = text(value.build, 'output', 400)
    if (output !== undefined) {
      if (output === '' || projectPathProblem(output) !== null) {
        throw new Problem('dev.build.output must be a folder of the app, such as dist.')
      }
      out.build.output = output
    }
  }
  if (value.backend !== undefined) {
    if (!isFields(value.backend)) throw new Problem('dev.backend must be an object with a command.')
    out.backend = { command: command(value.backend.command, 'dev.backend.command') }
    const health = text(value.backend, 'health', 200)
    if (health !== undefined) {
      if (!/^\/(?!\/)[^\s\\#]*$/.test(health)) {
        throw new Problem('dev.backend.health must be a path such as /health.')
      }
      out.backend.health = health
    }
  }
  return out
}

function permissions(value: unknown): AppPermission[] {
  const known: readonly unknown[] = APP_PERMISSIONS
  if (!Array.isArray(value) || !value.every((item) => known.includes(item))) {
    throw new Problem(`permissions must be a list of ${APP_PERMISSIONS.join(', ')}.`)
  }
  return APP_PERMISSIONS.filter((permission) => value.includes(permission))
}

function control(value: unknown, at: string, hasBackend: boolean): AppControl {
  if (!isFields(value)) throw new Problem(`${at} must be an object.`)
  const path = text(value, 'path', 200) ?? ''
  const segments = controlSegments(`/${path}`)
  if (!segments || segments.length === 0 || segments.length > CONTROL_DEPTH) {
    throw new Problem(`${at}.path must be names joined by /, such as todo/items.`)
  }
  const description = text(value, 'description', DESCRIPTION_CHARS)
  if (!description) throw new Problem(`${at}.description must say what it is.`)
  if (value.kind !== 'value' && value.kind !== 'action') {
    throw new Problem(`${at}.kind must be value or action.`)
  }
  if (value.writable !== undefined && typeof value.writable !== 'boolean') {
    throw new Problem(`${at}.writable must be true or false.`)
  }
  if (!isFields(value.schema) || JSON.stringify(value.schema).length > SCHEMA_CHARS) {
    throw new Problem(`${at}.schema must be a JSON Schema object.`)
  }
  const given = isFields(value.source) ? value.source : {}
  let source: AppControl['source']
  if (given.type === 'data') {
    if (typeof given.document !== 'string' || !DOCUMENT_NAME.test(given.document)) {
      throw new Problem(`${at}.source.document must be the name of a document of the app.`)
    }
    if (value.kind === 'action') throw new Problem(`${at} is an action, which needs a backend.`)
    source = { type: 'data', document: given.document }
  } else if (given.type === 'backend') {
    if (typeof given.path !== 'string' || !API_PATH.test(given.path)) {
      throw new Problem(`${at}.source.path must be a path under /api/.`)
    }
    if (!hasBackend) throw new Problem(`${at} names a backend, but dev.backend is missing.`)
    source = { type: 'backend', path: given.path }
  } else {
    throw new Problem(`${at}.source.type must be data or backend.`)
  }
  return {
    path,
    description,
    source,
    kind: value.kind,
    ...(value.writable === undefined ? {} : { writable: value.writable }),
    schema: value.schema as { [key: string]: ControlJson },
  }
}

function controls(value: unknown, hasBackend: boolean): AppControl[] {
  if (!Array.isArray(value) || value.length > CONTROLS) {
    throw new Problem(`controls must be a list of at most ${CONTROLS}.`)
  }
  const all = value.map((item, i) => control(item, `controls[${i}]`, hasBackend))
  for (const one of all) {
    if (all.some((other) => other !== one && `${one.path}/`.startsWith(`${other.path}/`))) {
      throw new Problem(`The control path ${one.path} is the same as another or lies below it.`)
    }
  }
  return all
}

export interface ReadManifest {
  manifest: AppManifest
  problem?: string
}

/** The manifest in `json`, or defaults with the `problem` that keeps it from being used. */
export function parseManifest(id: string, json: string): ReadManifest {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch (error) {
    return unusable(id, `app.json is not valid JSON: ${(error as Error).message}`)
  }
  try {
    if (!isFields(raw)) throw new Problem('it must hold an object.')
    const name = text(raw, 'name', APP_NAME_CHARS)?.trim()
    if (!name) throw new Problem('name is missing.')
    const entry = text(raw, 'entry', 400)
    if (entry !== undefined && (projectPathProblem(entry) !== null || !HTML.test(entry))) {
      throw new Problem('entry must be the path of an HTML file in the app.')
    }
    const manifest: AppManifest = { name }
    const description = text(raw, 'description', DESCRIPTION_CHARS)
    const icon = text(raw, 'icon', 100)
    const width = size(raw, 'width')
    const height = size(raw, 'height')
    if (description !== undefined) manifest.description = description
    if (icon !== undefined) manifest.icon = icon
    if (entry !== undefined) manifest.entry = entry
    if (width !== undefined) manifest.width = width
    if (height !== undefined) manifest.height = height
    if (raw.permissions !== undefined) manifest.permissions = permissions(raw.permissions)
    if (raw.dev !== undefined) manifest.dev = dev(raw.dev)
    if (raw.controls !== undefined) {
      manifest.controls = controls(raw.controls, manifest.dev?.backend !== undefined)
    }
    return { manifest }
  } catch (error) {
    if (error instanceof Problem) return unusable(id, `In app.json, ${error.message}`)
    throw error
  }
}

export function unusable(id: string, problem: string): ReadManifest {
  return { manifest: { name: id }, problem }
}

/**
 * What a yes to `permission` covers. For `run` that is the commands the user was shown, and whether
 * the pages may run others, so a manifest that changes them asks again instead of inheriting it.
 */
export function grantScope(manifest: AppManifest, permission: AppPermission): string {
  if (permission !== 'run') return ''
  const { command: start, backend, build, install } = manifest.dev ?? {}
  const shown = [
    start ?? null,
    backend?.command ?? null,
    build?.command ?? null,
    install ?? null,
    manifest.permissions?.includes('run') === true,
  ]
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex')
}
