// The program a guest runs beside their own coding agent, to take the agent into a shared session:
// `join` asks for the password once in a terminal, and `serve` is the MCP server the agent starts.
// It is one file that needs Node.js alone; the app builds it and serves it beside the page of an
// invitation, so both ends are always of one version.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { terminalQuestions } from '../../common/node/questions'
import { dialOf } from './dial'
import { join } from './join'
import { INSTRUCTIONS } from './marked'
import { McpServer } from './mcp'
import { isSlug, SeatFile } from './record'
import { toolsFor } from './tools'
import { Visit } from './visit'
import { words } from './words'

declare const __KETTU_VERSION__: string

const NEEDS_NODE = 20

const file = fileURLToPath(import.meta.url)
const folder = path.dirname(file)

function serve(slug: string): void {
  const seat = new SeatFile(folder, slug)
  const visit = new Visit({
    seat: () => seat.read(),
    dial: dialOf,
    ended: (why) => seat.end(why),
    program: readFileSync(file, 'utf8'),
  })
  const server = new McpServer(
    { name: 'retaincode-share', version: __KETTU_VERSION__, instructions: INSTRUCTIONS },
    toolsFor(visit),
    (line) => process.stdout.write(line),
  )
  const stop = (): void => {
    server.stop()
    visit.close()
    process.exit(0)
  }
  process.stdout.on('error', stop)
  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => void server.line(line))
  lines.on('close', stop)
}

async function run([command, ...rest]: string[]): Promise<number | null> {
  if (Number.parseInt(process.versions.node) < NEEDS_NODE) {
    process.stderr.write(`${words().oldNode}\n`)
    return 1
  }
  if (command === 'serve' && isSlug(rest[0])) {
    serve(rest[0])
    return null
  }
  if (command === 'join') {
    const questions = terminalQuestions(process.stdin, process.stderr)
    try {
      return await join(rest, {
        folder,
        program: file,
        node: process.execPath,
        password: process.env.RETAINCODE_SHARE_PASSWORD,
        dial: dialOf,
        questions,
        say: (line) => process.stderr.write(`${line}\n`),
      })
    } finally {
      questions.close()
    }
  }
  process.stderr.write(`${words().usage}\n`)
  return 1
}

void run(process.argv.slice(2)).then(
  (code) => {
    if (code !== null) process.exit(code)
  },
  () => {
    process.stderr.write(`${words().failed}\n`)
    process.exit(1)
  },
)
