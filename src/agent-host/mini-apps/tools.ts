// The app tools of Kettu's MCP service: an agent finds the apps on its host, makes one, and sees
// how one runs. It writes the app with its own file tools; what the app may do, the user alone
// allows. The guide topic `apps` tells how an app is written.

import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { APP_ID, APP_NAME_CHARS, wantedPermissions, type AppSummary } from '@shared/mini-apps'
import type { Caller } from '../artifacts/tools'
import { HostError } from '../errors'
import type { MiniApps } from './service'

export const LIST_APPS = 'list_apps'
export const CREATE_APP = 'create_app'
export const APP_STATUS = 'app_status'
/** Allowed when the agent starts: none asks the user for anything. */
export const APP_TOOL_NAMES = [LIST_APPS, CREATE_APP, APP_STATUS]

const STATUS_LINES = 60
const DESCRIPTION_CHARS = 500

export const isAppToolName = (name: string): boolean => APP_TOOL_NAMES.includes(name)

export const APP_TOOLS: Tool[] = [
  {
    name: LIST_APPS,
    title: 'List apps',
    description:
      'Lists the small apps made inside Kettu on this computer: id, name, folder and state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: CREATE_APP,
    title: 'Create app',
    description:
      'Makes a small app the user opens inside Kettu, when they ask for a tool, tracker or ' +
      'utility of their own to keep using. Gives the folder to write it in. Read the guide ' +
      'topic apps first.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: APP_NAME_CHARS },
        description: { type: 'string', maxLength: DESCRIPTION_CHARS },
        template: {
          type: 'string',
          enum: ['page', 'react'],
          description: 'page: one HTML file. react: Vite, React, TypeScript; the user installs.',
        },
        id: { type: 'string', pattern: APP_ID.source, description: 'Its folder name.' },
      },
      required: ['name', 'template'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: APP_STATUS,
    title: 'App status',
    description:
      "One app's state, what the user allowed, its recent output and the errors its pages " +
      'reported. Call it before changing an app and after.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
]

type Apps = Pick<MiniApps, 'list' | 'create' | 'summary' | 'logs' | 'beforeLook'>

export class AppTools {
  constructor(private readonly apps: Apps) {}

  async call(
    caller: Pick<Caller, 'sessionId'>,
    name: string,
    input: unknown,
  ): Promise<CallToolResult> {
    try {
      const o = fields(input)
      switch (name) {
        case LIST_APPS:
          return reply({ apps: (await this.apps.list()).map(brief) })
        case CREATE_APP:
          return reply(await this.create(o))
        case APP_STATUS:
          return reply(await this.status(caller, o))
        default:
          return failed(`Unknown tool: ${name}`)
      }
    } catch (error) {
      if (error instanceof HostError) return failed(error.message)
      throw error
    }
  }

  private async create(o: Record<string, unknown>): Promise<unknown> {
    const name = typeof o.name === 'string' ? o.name.trim() : ''
    if (name === '' || name.length > APP_NAME_CHARS) {
      throw refusal(`name must be 1 to ${APP_NAME_CHARS} characters.`)
    }
    if (o.template !== 'page' && o.template !== 'react') {
      throw refusal('template must be page or react.')
    }
    if (
      o.description !== undefined &&
      (typeof o.description !== 'string' || o.description.length > DESCRIPTION_CHARS)
    ) {
      throw refusal(`description must be at most ${DESCRIPTION_CHARS} characters.`)
    }
    if (o.id !== undefined && (typeof o.id !== 'string' || !APP_ID.test(o.id))) {
      throw refusal('id must be lowercase letters, digits and "-", starting with a letter.')
    }
    const app = await this.apps.create(o.template, {
      name,
      ...(typeof o.id === 'string' ? { id: o.id } : {}),
      ...(typeof o.description === 'string' ? { description: o.description } : {}),
    })
    return {
      ...brief(app),
      next:
        'Write the app in its folder, then check app_status. The user opens it on the Apps page' +
        (app.kind === 'project'
          ? ', where they allow its commands and install its packages.'
          : '.'),
    }
  }

  private async status(
    caller: Pick<Caller, 'sessionId'>,
    o: Record<string, unknown>,
  ): Promise<unknown> {
    if (typeof o.id !== 'string' || !APP_ID.test(o.id)) throw refusal('id is not the id of an app.')
    const app = await this.apps.summary(o.id)
    // It asks because it means to change the app, as a rule.
    await this.apps.beforeLook(caller.sessionId, app.id)
    const { lines, errors } = await this.apps.logs(app.id)
    const allowed = new Set(app.allowed)
    return {
      ...brief(app),
      allowed: app.allowed,
      notAllowed: wantedPermissions(app.manifest).filter((one) => !allowed.has(one)),
      output: lines.slice(-STATUS_LINES),
      pageErrors: errors.map(({ at, message, source }) => ({
        at: new Date(at).toISOString(),
        message,
        source,
      })),
    }
  }
}

function brief(app: AppSummary): Record<string, unknown> {
  return {
    id: app.id,
    name: app.manifest.name,
    kind: app.kind,
    folder: app.folder,
    run: app.run,
    ...(app.backend === 'not-required' ? {} : { backend: app.backend }),
    ...(app.install ? { packages: app.install } : {}),
    ...(app.failure ? { failure: app.failure } : {}),
    ...(app.problem ? { problem: app.problem } : {}),
    errors: app.errors,
    updatedAt: new Date(app.updatedAt).toISOString(),
  }
}

const refusal = (message: string): HostError => new HostError('invalid_params', message)

function fields(input: unknown): Record<string, unknown> {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw refusal('The arguments must be an object.')
  }
  return input as Record<string, unknown>
}

function reply(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

function failed(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}
