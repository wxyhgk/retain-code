// Puts third-party packages that few runs use into chunks of their own, which load at the first use
// of something in them instead of with the bundle. Only packages that do nothing but define things
// when they load belong here, since it changes when that happens.

import { parseAst, type Plugin } from 'vite'

const PREFIX = 'lazy-'

type Node = { type: string; start: number; end: number } & Record<string, unknown>
interface Edit {
  start: number
  end: number
  text: string
}

/** Each key names a chunk, and its value the packages it holds, with what only they depend on. */
export type LazyPackages = Record<string, readonly string[]>

/** Large packages that a host may run for days without. */
export const LAZY_PACKAGES: LazyPackages = {
  zod: ['zod', 'zod-to-json-schema'],
  ssh2: ['ssh2', 'asn1', 'bcrypt-pbkdf', 'tweetnacl', 'safer-buffer'],
  'css-tree': ['css-tree', 'mdn-data', 'source-map-js'],
  tldts: ['tldts', 'tldts-core'],
  yaml: ['yaml'],
  toml: ['@decimalturn/toml-patch'],
  jszip: ['jszip', 'pako', 'readable-stream'],
  mcp: ['@modelcontextprotocol/sdk'],
  acp: ['@agentclientprotocol/sdk'],
}

/** The bundler's groups for `lazyChunks`; a package listed earlier is kept out of later chunks. */
export function lazyGroups(packages: LazyPackages): {
  name: string
  test: RegExp
  priority: number
}[] {
  return Object.entries(packages).map(([name, names], index) => ({
    name: PREFIX + name,
    test: new RegExp(`[\\\\/]node_modules[\\\\/](?:${names.join('|')})[\\\\/]`),
    priority: 100 - index,
  }))
}

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

function eachChild(node: Node, visit: (child: Node, key: string) => void): void {
  for (const key in node) {
    const value = node[key]
    if (Array.isArray(value)) value.forEach((item) => isNode(item) && visit(item, key))
    else if (isNode(value)) visit(value, key)
  }
}

/** Whether a property's name rather than a variable: `a.name`, `{ name: 1 }` or a class member. */
const isKey = (parent: Node, key: string): boolean =>
  (key === 'property' && parent.type === 'MemberExpression' && !parent.computed) ||
  (key === 'key' &&
    !parent.computed &&
    !parent.shorthand &&
    /^(Property|MethodDefinition|PropertyDefinition)$/.test(parent.type))

/**
 * The code with its top-level variables that hold a lazy chunk, or a package of one, turned into
 * functions that load it once, and every use of them into a call.
 */
export function deferChunks(code: string): string {
  if (!code.includes(`/${PREFIX}`) && !code.includes(`./${PREFIX}`)) return code
  const program = parseAst(code) as unknown as Node
  const lazy = new Set<string>()
  const edits: Edit[] = []
  const declared = new Set<Node>()
  const usesLazy = (node: Node): boolean => {
    if (node.type === 'Identifier') return lazy.has(node.name as string)
    if (/Function/.test(node.type)) return false
    let found = false
    eachChild(node, (child, key) => {
      found ||= !isKey(node, key) && usesLazy(child)
    })
    return found
  }
  const loadsLazy = (init: Node): boolean => {
    if (init.type !== 'CallExpression') return false
    if (isPackageLoad(init)) return true
    const callee = init.callee as Node
    const [first] = init.arguments as Node[]
    if (callee.type === 'Identifier' && callee.name === 'require') {
      return typeof first?.value === 'string' && /\/lazy-[^/]*$/.test(first.value)
    }
    // The bundler puts its interop helper around the loader of a CommonJS package.
    return first !== undefined && isPackageLoad(first)
  }
  const isPackageLoad = (node: Node): boolean =>
    node.type === 'CallExpression' && (node.arguments as Node[]).length === 0 && usesLazy(node)

  for (const statement of program.body as Node[]) {
    if (statement.type !== 'VariableDeclaration') continue
    for (const declaration of statement.declarations as Node[]) {
      const id = declaration.id as Node
      const init = declaration.init
      if (id.type !== 'Identifier' || !isNode(init) || !loadsLazy(init)) continue
      lazy.add(id.name as string)
      declared.add(id)
      edits.push({ start: init.start, end: init.start, text: '__lazy(()=>' })
      edits.push({ start: init.end, end: init.end, text: ')' })
    }
  }
  const walk = (node: Node): void => {
    eachChild(node, (child, key) => {
      if (child.type !== 'Identifier' || !lazy.has(child.name as string)) return walk(child)
      if (declared.has(child) || isKey(node, key)) return
      if (/^(params|id|left)$/.test(key) || node.shorthand) {
        throw new Error(`A lazy chunk's ${child.name as string} is used as more than a value`)
      }
      edits.push({ start: child.end, end: child.end, text: '()' })
    })
    // Without parentheses `new lazy().Class()` makes one of the loader and calls the class.
    const callee = node.callee
    if (node.type === 'NewExpression' && isNode(callee) && usesLazy(callee)) {
      edits.push({ start: callee.start, end: callee.start, text: '(' })
      edits.push({ start: callee.end, end: callee.end, text: ')' })
    }
  }
  walk(program)
  edits.sort((a, b) => a.start - b.start)
  let out = 'const __lazy=load=>{let value;return()=>value??=load()};'
  let at = 0
  for (const edit of edits) {
    out += code.slice(at, edit.start) + edit.text
    at = edit.end
  }
  return out + code.slice(at)
}

export function lazyChunks(): Plugin {
  return {
    name: 'kettu:lazy-chunks',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type === 'chunk') output.code = deferChunks(output.code)
        }
      },
    },
  }
}
