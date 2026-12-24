// The parts of apps that agents reach in the control tree: `/apps/<id>/<path>`, as each app's
// manifest names them. They answer while no window shows the app: documents straight from its data,
// and its backend, which is started for a read or a change when the user allowed its commands.
// Listing starts nothing. The idea comes from RetainNote's app controls (MIT, Peng Yu Yan).

import http from 'node:http'
import type { ControlErrorCode, ControlJson, ControlNode } from '@shared/control-tree'
import type { AppControl } from '@shared/mini-apps'
import { CapabilityError } from '../artifacts/runtime/dispatcher'
import { HostError } from '../errors'
import type { MiniApps } from './service'

export const ANSWER_BYTES = 256 * 1024
const ANSWER_MS = 20_000

interface ControlContext {
  signal?: AbortSignal
}

/** The shape the control tree's registry mounts. */
export interface AppControlProvider {
  list(segments: string[]): Promise<ControlNode[]>
  read(segments: string[], context?: ControlContext): Promise<ControlJson>
  write(segments: string[], value: ControlJson, context?: ControlContext): Promise<ControlJson>
  run(segments: string[], input: ControlJson, context?: ControlContext): Promise<ControlJson>
}

/** Makes the error the control tree understands, its `ControlError`. */
export type MakeControlError = (code: ControlErrorCode, message: string) => Error

export class AppControlError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ControlError'
  }
}

export function appControls(
  apps: Pick<MiniApps, 'list' | 'read' | 'backend' | 'data'>,
  makeError: MakeControlError = (code, message) => new AppControlError(code, message),
): AppControlProvider {
  async function find(segments: string[], kind: AppControl['kind']): Promise<[string, AppControl]> {
    const [id, ...rest] = segments
    const app = id === undefined ? null : await apps.read(id)
    if (app?.problem) throw makeError('unavailable', `The app ${id} cannot be used: ${app.problem}`)
    const control = app?.manifest.controls?.find((one) => one.path === rest.join('/'))
    if (!control || control.kind !== kind) {
      throw makeError('unavailable', `There is no ${kind} at /apps/${segments.join('/')}.`)
    }
    return [id!, control]
  }

  async function translated<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (error instanceof CapabilityError) {
        throw makeError(
          error.code === 'conflict'
            ? 'conflict'
            : error.code === 'invalid' || error.code === 'too_large'
              ? 'invalid_input'
              : 'failed',
          error.message,
        )
      }
      if (error instanceof HostError) {
        throw makeError(error.code === 'restricted' ? 'denied' : 'unavailable', error.message)
      }
      throw error
    }
  }

  async function ask(
    id: string,
    method: 'GET' | 'PUT' | 'POST',
    path: string,
    body: ControlJson | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ControlJson> {
    const address = await translated(() => apps.backend(id))
    const answer = await send(address, method, path, body, signal).catch((error: unknown) => {
      throw makeError('failed', `The app's backend did not answer: ${(error as Error).message}`)
    })
    if (answer.status < 200 || answer.status > 299) {
      const code = { 400: 'invalid_input', 409: 'conflict', 422: 'invalid_input' } as const
      throw makeError(
        code[answer.status as keyof typeof code] ?? 'failed',
        `The app's backend answered ${answer.status}: ${answer.text.slice(0, 500)}`,
      )
    }
    if (answer.text.trim() === '') return null
    try {
      return JSON.parse(answer.text) as ControlJson
    } catch {
      throw makeError('failed', "The app's backend did not answer with JSON.")
    }
  }

  return {
    async list(segments) {
      const [id, ...under] = segments
      if (id === undefined) {
        return (await apps.list())
          .filter((app) => !app.problem)
          .map(({ id: name, manifest }) => ({
            path: `/apps/${name}`,
            kind: 'directory',
            description: manifest.description ?? manifest.name,
          }))
      }
      const app = await apps.read(id)
      if (!app || app.problem) return []
      const nodes = new Map<string, ControlNode>()
      for (const control of app.manifest.controls ?? []) {
        const parts = control.path.split('/')
        if (parts.length <= under.length || under.some((part, i) => part !== parts[i])) continue
        const path = `/apps/${[id, ...parts.slice(0, under.length + 1)].join('/')}`
        nodes.set(
          path,
          parts.length === under.length + 1 ? node(path, control) : { path, kind: 'directory' },
        )
      }
      return [...nodes.values()]
    },

    async read(segments, context) {
      const [id, { source }] = await find(segments, 'value')
      if (source.type === 'data') {
        return (await translated(() => apps.data.get(id, source.document)))?.value ?? null
      }
      return ask(id, 'GET', source.path, undefined, context?.signal)
    },

    async write(segments, value, context) {
      const [id, { source, writable }] = await find(segments, 'value')
      if (writable !== true) {
        throw makeError('denied', `/apps/${segments.join('/')} cannot be written.`)
      }
      if (source.type === 'backend') return ask(id, 'PUT', source.path, value, context?.signal)
      await translated(async () => {
        const was = await apps.data.get(id, source.document)
        await apps.data.set(id, source.document, value, was?.revision ?? 0)
      })
      return value
    },

    async run(segments, input, context) {
      const [id, { source }] = await find(segments, 'action')
      if (source.type !== 'backend') throw makeError('unavailable', 'The action has no backend.')
      return ask(id, 'POST', source.path, input, context?.signal)
    },
  }
}

function node(path: string, control: AppControl): ControlNode {
  const { kind, description, schema } = control
  return {
    path,
    kind,
    description,
    schema,
    ...(kind === 'value' ? { readable: true, writable: control.writable === true } : {}),
  }
}

/** One request to the app's own server on this computer; a redirect is not followed. */
function send(
  { host, port }: { host: string; port: number },
  method: string,
  path: string,
  body: ControlJson | undefined,
  signal: AbortSignal | undefined,
): Promise<{ status: number; text: string }> {
  const limit = AbortSignal.timeout(ANSWER_MS)
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    // eslint-disable-next-line kettu/one-way-out -- the app's own server on this computer.
    const request = http.request(
      {
        host,
        port,
        method,
        path,
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: {
          accept: 'application/json',
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > ANSWER_BYTES) {
            request.destroy(new Error(`it answered more than ${ANSWER_BYTES} bytes`))
          } else chunks.push(chunk)
        })
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
        response.on('error', reject)
      },
    )
    request.on('error', reject)
    request.end(payload ?? undefined)
  })
}
