// @ts-check
// Reads upstream's large files and our parts of them as members (the methods and fields of a class,
// and the names at the top of a file), so a change can be followed by name instead of by line.

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import * as prettier from 'prettier'
import ts from 'typescript'

/**
 * Upstream's large file, the folder of our parts, members our parts reach by another way,
 * and whether classes upstream took out are built in our parts and not by the registry.
 * @type {{ name: string, file: string, folder: string, alias?: Record<string, string>, inPlace?: boolean }[]}
 */
export const MODULES = [
  {
    name: 'sessions',
    file: 'src/agent-host/sessions.ts',
    folder: 'src/backend/agent-host/sessions',
  },
  {
    name: 'host',
    file: 'src/agent-host/host.ts',
    folder: 'src/backend/agent-host/host',
    inPlace: true,
  },
  {
    name: 'acp',
    file: 'src/agent-host/acp/connection.ts',
    folder: 'src/backend/agent-host/acp/connection',
    alias: { hooks: 'deps.hooks' },
  },
  {
    name: 'bots',
    file: 'src/agent-host/bots/manager.ts',
    folder: 'src/backend/agent-host/bots/manager',
  },
  {
    name: 'agents',
    file: 'src/agent-host/agents.ts',
    folder: 'src/backend/agent-host/agent-manager',
  },
  {
    name: 'tools',
    file: 'src/agent-host/session-tools.ts',
    folder: 'src/backend/agent-host/session-tools',
  },
  {
    name: 'engine',
    file: 'src/agent-host/workflow/engine.ts',
    folder: 'src/backend/agent-host/workflow/engine',
  },
  { name: 'client', file: 'src/remote-host/client.ts', folder: 'src/backend/remote-host/client' },
]

/** @param {string[]} argv */
export const git = (...argv) =>
  execFileSync('git', argv, {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
/** @param {string} rev @param {string} file */
export const show = (rev, file) => {
  try {
    return git('show', `${rev}:${file}`)
  } catch {
    return null
  }
}

const style = (await prettier.resolveConfig('src/backend/agent-host/sessions.ts')) ?? {}
/** @param {string} text */
export const format = (text) =>
  prettier.format(text, { ...style, plugins: [], parser: 'typescript' })

/**
 * One member or top name. `text` runs from its comment to its end.
 * @typedef {{ name: string, of: string | null, kind: string, from: number, to: number, text: string }} Item
 */

/** @param {string} text @returns {Item[]} */
export function itemsOf(text) {
  const source = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  /** @type {Item[]} */
  const out = []
  /** @param {ts.Node} node @param {string} name @param {string | null} of @param {string} kind */
  const add = (node, name, of, kind) => {
    const comments = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []
    // A comment on the line of what comes before belongs to that.
    const own = comments.filter(
      (c) => /\n/.test(text.slice(node.getFullStart(), c.pos)) || node.getFullStart() === 0,
    )
    const from = own[0]?.pos ?? node.getStart()
    out.push({ name, of, kind, from, to: node.getEnd(), text: text.slice(from, node.getEnd()) })
  }
  for (const s of source.statements) {
    if (ts.isImportDeclaration(s)) continue
    if (ts.isClassDeclaration(s) && s.name) {
      const cls = s.name.text
      add(s, cls, null, 'class')
      for (const m of s.members) {
        const name = ts.isConstructorDeclaration(m) ? 'constructor' : (m.name?.getText() ?? '?')
        const kind = ts.isConstructorDeclaration(m)
          ? 'constructor'
          : ts.isPropertyDeclaration(m)
            ? 'field'
            : ts.isGetAccessor(m)
              ? 'get'
              : ts.isSetAccessor(m)
                ? 'set'
                : ts.isMethodDeclaration(m) && !m.body
                  ? 'overload'
                  : 'method'
        add(m, name, cls, kind)
      }
      continue
    }
    if (ts.isVariableStatement(s))
      add(s, s.declarationList.declarations.map((d) => d.name.getText()).join(','), null, 'const')
    else if (ts.isFunctionDeclaration(s) && s.name)
      add(s, s.name.text, null, s.body ? 'function' : 'overload')
    else if (
      ts.isInterfaceDeclaration(s) ||
      ts.isTypeAliasDeclaration(s) ||
      ts.isEnumDeclaration(s)
    )
      add(s, s.name.text, null, 'type')
    else add(s, s.getText().slice(0, 40), null, 'other')
  }
  return out
}

/**
 * The files of a module's folder that are parts: ours at HEAD that upstream does not have.
 * @param {string} folder
 * @param {string} base
 */
export function partFiles(folder, base) {
  const theirs = new Set(
    (git('ls-tree', '--name-only', base, `${folder.replace('src/backend/', 'src/')}/`) || '')
      .split('\n')
      .map((f) => path.basename(f)),
  )
  return git('ls-tree', '--name-only', 'HEAD', `${folder}/`)
    .split('\n')
    .map((f) => path.basename(f))
    .filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f) && !theirs.has(f))
}

/** What a member is called in `this`, without where it lives. @param {string} text */
export const plain = (text) =>
  text.replace(/\bthis\s*\.(?:core|parts\s*\.\w+)(?=\s*\??\.)\s*\./g, 'this.')
