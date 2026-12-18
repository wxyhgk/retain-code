// @ts-check
// Keeps the parts of src/ apart: processes share only src/common/shared, and src/common/node where
// Node.js runs, imports run one way inside the renderer, and that one feature uses another only
// through its index. What broke these rules when they came is listed in boundaries.json, and that
// list only gets shorter: anything new fails, and so does an entry nothing needs any more, which
// `node tools/lint/boundaries.mjs --prune` removes.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const LIST = 'tools/lint/boundaries.json'
const RENDERER = 'src/frontend/renderer/src/'

const SOURCE_RE = /\.(?:ts|tsx|mts)$/
// Tests and what only they load may reach anywhere.
const TEST_RE = /\.test\.tsx?$|\/(?:testing|integration)\//
/** @type {[string, string][]} */
const ALIASES = [
  ['@shared/', 'src/common/shared/'],
  ['@renderer/', RENDERER],
]

/**
 * The renderer's parts from the bottom up. Each may import its own level and those below it.
 * @type {Record<string, number>}
 */
const LEVELS = {
  lib: 0,
  hooks: 0,
  components: 1,
  stores: 1,
  features: 2,
  app: 3,
  web: 3,
  viewers: 3,
}
const TOP = 4
// The pages and the sandboxed preload have no Node.js, and src/common/shared serves them too.
const NO_NODE_RE = /^(?:renderer|preload|shared)\b/

const files = readdirSync(`${ROOT}src`, { recursive: true, encoding: 'utf8' })
  .map((file) => `src/${file.replaceAll('\\', '/')}`)
  .filter((file) => SOURCE_RE.test(file) && !file.endsWith('.d.ts') && !TEST_RE.test(file))
  .sort()
const known = new Set(files)

/**
 * The part a file belongs to: a process, or in the renderer a folder or one feature.
 * @param {string} file
 */
function partOf(file) {
  // src/<group>/<process>/...: the part is the process.
  if (!file.startsWith('src/frontend/renderer/')) return file.split('/')[2] ?? ''
  if (!file.startsWith(RENDERER)) return 'renderer'
  const [folder = '', name = '', ...rest] = file.slice(RENDERER.length).split('/')
  if (!name) return 'renderer'
  return folder === 'features' && rest.length > 0
    ? `renderer/features/${name}`
    : `renderer/${folder}`
}

/** @param {string} part */
const levelOf = (part) => LEVELS[part.split('/')[1] ?? ''] ?? TOP

/**
 * The file of src/ an import means, or null for a package or an asset.
 * @param {string} from
 * @param {string} specifier
 */
function resolve(from, specifier) {
  const alias = ALIASES.find(([prefix]) => specifier.startsWith(prefix))
  if (!alias && !specifier.startsWith('.')) return null
  const base = (
    alias ? alias[1] + specifier.slice(alias[0].length) : posix.join(posix.dirname(from), specifier)
  ).replace(/\?.*$/, '')
  const bare = base.replace(/\.js$/, '')
  const paths = [
    base,
    `${bare}.ts`,
    `${bare}.tsx`,
    `${bare}.mts`,
    `${bare}/index.ts`,
    `${bare}/index.tsx`,
  ]
  return paths.find((path) => known.has(path)) ?? null
}

/**
 * Why `from` may not import `to`, or null when it may.
 * @param {string} from
 * @param {string} to
 */
function refusal(from, to) {
  const [part, target] = [partOf(from), partOf(to)]
  if (part === target || target === 'shared') return null
  if (target === 'node') {
    return NO_NODE_RE.test(part)
      ? `${part} runs without Node.js, which src/common/node needs`
      : null
  }
  const inRenderer = part.startsWith('renderer') && target.startsWith('renderer')
  if (!inRenderer) return 'processes share code only through src/common/shared and src/common/node'
  if (part.startsWith('renderer/features/') && target.startsWith('renderer/features/')) {
    return /^src\/frontend\/renderer\/src\/features\/[^/]+\/index\.tsx?$/.test(to)
      ? null
      : `a feature uses another only through its index, ${target.slice('renderer/'.length)}/index.ts`
  }
  return levelOf(target) > levelOf(part)
    ? `${part} is the lower part, so ${target} may use it but not the other way round`
    : null
}

/** @type {Record<string, string[]>} */
const listed = existsSync(ROOT + LIST) ? JSON.parse(readFileSync(ROOT + LIST, 'utf8')) : {}
/** @type {Map<string, Set<string>>} */
const used = new Map()
/** @type {string[]} */
const errors = []

for (const from of files) {
  const part = partOf(from)
  const text = readFileSync(ROOT + from, 'utf8')
  for (const { fileName, pos } of ts.preProcessFile(text, true, true).importedFiles) {
    const to = resolve(from, fileName)
    const why = to && refusal(from, to)
    if (!to || !why) continue
    if (listed[part]?.includes(to)) {
      used.set(part, (used.get(part) ?? new Set()).add(to))
      continue
    }
    const line = text.slice(0, pos).split('\n').length
    errors.push(`${from}:${line} imports ${to}: ${why}`)
  }
}

const stale = Object.entries(listed).flatMap(([part, targets]) =>
  targets.filter((to) => !used.get(part)?.has(to)).map((to) => `${part} -> ${to}`),
)
if (stale.length > 0 && process.argv.includes('--prune')) {
  const kept = Object.entries(listed)
    .map(([part, targets]) => [part, targets.filter((to) => used.get(part)?.has(to))])
    .filter(([, targets]) => (targets?.length ?? 0) > 0)
  const { format, resolveConfig } = await import('prettier')
  const style = { ...(await resolveConfig(ROOT + LIST)), filepath: ROOT + LIST }
  writeFileSync(ROOT + LIST, await format(JSON.stringify(Object.fromEntries(kept), null, 2), style))
  console.log(`Removed ${stale.length} from ${LIST}.`)
} else {
  for (const entry of stale)
    errors.push(`${LIST}: nothing needs ${entry} any more; run with --prune`)
}

if (errors.length > 0) {
  console.error(`Boundary check failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):`)
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}
