// The part of the Model Context Protocol a server with tools alone needs, over stdin and stdout:
// one JSON-RPC message a line. Nothing but messages may go to stdout.

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const PROGRESS_MS = 5000
const MAX_LINE_CHARS = 1024 * 1024

export type Property = { description: string } & (
  | { type: 'string'; maxLength?: number }
  | { type: 'integer'; minimum?: number; maximum?: number }
  | { type: 'boolean' }
)

export interface Tool {
  name: string
  title: string
  description: string
  readOnly: boolean
  properties: Record<string, Property>
  required?: string[]
  /** Its answer; what it throws, the agent reads as the tool's error. */
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<string>
}

export interface ServerInfo {
  name: string
  version: string
  instructions: string
}

type Json = Record<string, unknown>

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const UNKNOWN_METHOD = -32601
const INVALID_PARAMS = -32602

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

/** What is wrong with a tool's arguments, or null. */
export function argumentProblem(tool: Tool, args: Json): string | null {
  for (const name of tool.required ?? []) {
    if (args[name] === undefined) return `"${name}" is required`
  }
  for (const [name, value] of Object.entries(args)) {
    const property = Object.hasOwn(tool.properties, name) ? tool.properties[name] : undefined
    if (!property) return `there is no "${name}"`
    if (property.type === 'integer') {
      const { minimum = -Infinity, maximum = Infinity } = property
      if (!Number.isSafeInteger(value)) return `"${name}" must be a whole number`
      if ((value as number) < minimum) return `"${name}" must be at least ${minimum}`
      if ((value as number) > maximum) return `"${name}" must be at most ${maximum}`
    } else if (typeof value !== property.type) {
      return `"${name}" must be a ${property.type}`
    } else if (
      property.type === 'string' &&
      (value as string).length > (property.maxLength ?? Infinity)
    ) {
      return `"${name}" is longer than ${property.maxLength} characters`
    }
  }
  return null
}

export class McpServer {
  private readonly running = new Map<string | number, AbortController>()

  constructor(
    private readonly info: ServerInfo,
    private readonly tools: readonly Tool[],
    private readonly send: (line: string) => void,
  ) {}

  /** Takes one line of input; resolves once it is answered. */
  async line(text: string): Promise<void> {
    if (text.trim() === '') return
    let value: unknown
    try {
      if (text.length > MAX_LINE_CHARS) throw new Error('too long')
      value = JSON.parse(text)
    } catch {
      return this.fail(null, new RpcError(PARSE_ERROR, 'Not a line of JSON'))
    }
    // Version 2025-03-26 alone lets a client send several at once.
    const messages: unknown[] = Array.isArray(value) ? value : [value]
    await Promise.all(messages.map((message) => this.take(message)))
  }

  /** Ends what still runs, as when the client goes. */
  stop(): void {
    for (const controller of this.running.values()) controller.abort()
  }

  private async take(message: unknown): Promise<void> {
    const { jsonrpc, id, method, params } = (message ?? {}) as Json
    const given = (typeof params === 'object' && params !== null ? params : {}) as Json
    if (jsonrpc !== '2.0' || typeof method !== 'string') {
      // An answer to nothing this server asked is passed over.
      if (id !== undefined && method === undefined) return
      return this.fail(null, new RpcError(INVALID_REQUEST, 'Not a JSON-RPC 2.0 request'))
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      if (method === 'notifications/cancelled') {
        this.running.get(given.requestId as string | number)?.abort()
      }
      return
    }
    const controller = new AbortController()
    this.running.set(id, controller)
    try {
      const result = await this.answer(method, given, controller.signal)
      // A cancelled request gets no answer.
      if (!controller.signal.aborted) this.write({ id, result })
    } catch (error) {
      if (!controller.signal.aborted) this.fail(id, error)
    } finally {
      this.running.delete(id)
    }
  }

  private async answer(method: string, params: Json, signal: AbortSignal): Promise<Json> {
    switch (method) {
      case 'initialize': {
        const asked = VERSIONS.find((version) => version === params.protocolVersion)
        const { name, version, instructions } = this.info
        return {
          protocolVersion: asked ?? VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name, version },
          instructions,
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: this.tools.map(described) }
      case 'tools/call':
        return this.call(params, signal)
      default:
        throw new RpcError(UNKNOWN_METHOD, `There is no method ${method}`)
    }
  }

  private async call(params: Json, signal: AbortSignal): Promise<Json> {
    const tool = this.tools.find(({ name }) => name === params.name)
    if (!tool) throw new RpcError(INVALID_PARAMS, `There is no tool ${String(params.name)}`)
    const args = Object.fromEntries(
      // Some clients send null for what the model left out.
      Object.entries((params.arguments ?? {}) as Json).filter(([, value]) => value !== null),
    )
    const problem = argumentProblem(tool, args)
    if (problem) return answered(`Wrong arguments: ${problem}.`, true)
    const token = (params._meta as Json | undefined)?.progressToken
    let progress = 0
    const timer =
      token === undefined
        ? undefined
        : setInterval(() => {
            this.write({
              method: 'notifications/progress',
              params: { progressToken: token, progress: ++progress },
            })
          }, PROGRESS_MS)
    try {
      return answered(await tool.run(args, signal), false)
    } catch (error) {
      return answered(error instanceof Error ? error.message : 'It failed', true)
    } finally {
      clearInterval(timer)
    }
  }

  private fail(id: string | number | null, error: unknown): void {
    const { code, message } =
      error instanceof RpcError ? error : new RpcError(-32603, 'The program failed')
    this.write({ id, error: { code, message } })
  }

  private write(message: Json): void {
    this.send(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
}

const answered = (text: string, isError: boolean): Json => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError } : {}),
})

function described({ name, title, description, readOnly, properties, required }: Tool): Json {
  return {
    name,
    title,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required ? { required } : {}),
      additionalProperties: false,
    },
    annotations: { title, readOnlyHint: readOnly, destructiveHint: false, openWorldHint: true },
  }
}
