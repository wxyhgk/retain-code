// @ts-check
// Follows up route.mjs: a facade such as `sessions.ts` only passes calls on to its parts, so when
// upstream changes a method's signature the part has the new one and the facade the old. This gives
// the facade the part's signature wherever the merge changed it, passes on the public methods
// upstream added, and names in a part's `Pick<...>` of its dependencies those it now uses.
//
//   node tools/upstream/facades.mjs
//
// Run it after route.mjs, in the middle of the merge. It compares with HEAD and can run again.

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

/** Our facades, and the folder of each one's parts. */
const FACADES = [
  ['src/backend/agent-host/sessions.ts', 'src/backend/agent-host/sessions'],
  ['src/backend/agent-host/host.ts', 'src/backend/agent-host/host'],
  ['src/backend/agent-host/acp/connection.ts', 'src/backend/agent-host/acp/connection'],
  ['src/backend/agent-host/bots/manager.ts', 'src/backend/agent-host/bots/manager'],
  ['src/backend/agent-host/agents.ts', 'src/backend/agent-host/agent-manager'],
  ['src/backend/agent-host/session-tools.ts', 'src/backend/agent-host/session-tools'],
  ['src/backend/agent-host/workflow/engine.ts', 'src/backend/agent-host/workflow/engine'],
  ['src/backend/remote-host/client.ts', 'src/backend/remote-host/client'],
]

/**
 * @param {string} file
 * @param {string} [rev]
 */
const committed = (file, rev = 'HEAD') => {
  try {
    return execFileSync('git', ['show', `${rev}:${file}`], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return ''
  }
}
/** @param {string} text */
const parse = (text) => ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
/** @param {string} text */
const tight = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/[\s,]+/g, '')

/**
 * @typedef {{ node: ts.MethodDeclaration, signature: string, params: ts.NodeArray<ts.ParameterDeclaration> }} Method
 * @param {ts.SourceFile} source
 * @returns {Map<string, Map<string, Method>>} The methods of each class.
 */
function classesOf(source) {
  /** @type {Map<string, Map<string, Method>>} */
  const classes = new Map()
  for (const statement of source.statements) {
    if (!ts.isClassDeclaration(statement) || !statement.name) continue
    /** @type {Map<string, Method>} */
    const methods = new Map()
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || !member.body) continue
      const name = member.name.getText()
      const signature = source.text.slice(member.name.getStart(), member.body.getStart()).trimEnd()
      methods.set(name, { node: member, signature, params: member.parameters })
    }
    classes.set(statement.name.text, methods)
  }
  return classes
}

for (const [facade, folder] of /** @type {[string, string][]} */ (FACADES)) {
  /** @type {Map<string, { now: Method, before: Method | undefined }>} */
  const parts = new Map()
  /** @type {Map<string, string>} */
  const classOf = new Map()
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue
    const file = path.posix.join(folder, name)
    let text = readFileSync(file, 'utf8')
    for (const [, part, type] of text.matchAll(/^\s*(\w+): new (\w+)\(/gm))
      if (part && type) classOf.set(part, type)

    // The dependencies the part's constructor asks for.
    const next = text.replace(
      /(private readonly (deps|options): Pick<\s*)(\w+),([^>]*)>/g,
      (all, head, field, type, keys) => {
        const have = new Set([...keys.matchAll(/'(\w+)'/g)].map((m) => m[1]))
        const size = have.size
        for (const m of text.matchAll(new RegExp(`\\bthis\\.${field}\\.(\\w+)`, 'g')))
          have.add(m[1])
        if (have.size === size) return all
        const union = [...have].sort().map((key) => `'${key}'`)
        return `${head}${type}, ${union.join(' | ')}>`
      },
    )
    if (next !== text) {
      writeFileSync(file, next)
      console.log(`${file}: dependencies added`)
      text = next
    }

    const before = classesOf(parse(committed(file)))
    for (const [type, methods] of classesOf(parse(text)))
      for (const [method, now] of methods)
        parts.set(`${type}.${method}`, { now, before: before.get(type)?.get(method) })
  }

  const text = readFileSync(facade, 'utf8')
  /** @type {{ from: number, to: number, text: string }[]} */
  const edits = []
  for (const methods of classesOf(parse(text)).values()) {
    for (const [name, { node, signature }] of methods) {
      const body = node.body?.getText() ?? ''
      const call = /^\{\s*(return |await |void )?this\.parts\.(\w+)\.(\w+)\(([^()]*)\)\s*\}$/.exec(
        body,
      )
      if (!call) continue
      const [, how = '', part = '', method = ''] = call
      const target = parts.get(`${classOf.get(part) ?? ''}.${method}`)
      if (!target?.before || tight(target.before.signature) === tight(target.now.signature))
        continue
      const wanted = name + target.now.signature.slice(method.length)
      if (tight(wanted) === tight(signature)) continue
      const given = target.now.params.map((p) => (p.dotDotDotToken ? '...' : '') + p.name.getText())
      if (given.some((arg) => !/^[.\w]+$/.test(arg))) {
        console.log(`${facade}: ${name} needs a hand, its parameters are taken apart`)
        continue
      }
      edits.push({
        from: node.name.getStart(),
        to: node.getEnd(),
        text: `${wanted} {\n    ${how}this.parts.${part}.${method}(${given.join(', ')})\n  }`,
      })
      console.log(`${facade}: ${name}`)
    }
  }

  // Public in upstream's class, new in a part, and missing here.
  const upstream = classesOf(parse(committed(facade.replace('src/backend/', 'src/'), 'MERGE_HEAD')))
  const manager = parse(text).statements.find(
    (s) => ts.isClassDeclaration(s) && /this\.parts\./.test(s.getText()),
  )
  if (manager && ts.isClassDeclaration(manager)) {
    const has = new Set(manager.members.map((member) => member.name?.getText()))
    for (const [name, { node }] of upstream.get(manager.name?.text ?? '') ?? []) {
      if (has.has(name) || ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Private) continue
      const owner = [...classOf].find(([, type]) => parts.has(`${type}.${name}`))
      const target = owner && parts.get(`${owner[1]}.${name}`)
      if (!owner || !target || target.before) continue
      const given = target.now.params.map((p) => (p.dotDotDotToken ? '...' : '') + p.name.getText())
      const quiet = /\): (Promise<)?void>?$/.test(target.now.signature)
      const at = manager.getEnd() - 1
      edits.push({
        from: at,
        to: at,
        text: `\n  ${target.now.signature} {\n    ${quiet && !/Promise/.test(target.now.signature) ? '' : 'return '}this.parts.${owner[0]}.${name}(${given.join(', ')})\n  }\n`,
      })
      console.log(`${facade}: ${name} added`)
    }
  }
  if (!edits.length) continue
  let out = text
  for (const edit of edits.sort((a, b) => b.from - a.from))
    out = out.slice(0, edit.from) + edit.text + out.slice(edit.to)
  writeFileSync(facade, out)
}
