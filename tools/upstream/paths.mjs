// @ts-check
// Where a file of upstream Kettu's lives in this repository.

import { git } from './split.mjs'

const base = process.argv[2] ?? ''

/** Upstream's new files whose name a part of ours has, and their name here. @type {Map<string, string>} */
export const RENAMED = new Map(
  Object.entries({
    'src/agent-host/agent-manager/accounts.ts': 'account-values',
    'src/agent-host/agent-manager/limits.ts': 'usage-limits',
    'src/agent-host/sessions/bot-sessions.ts': 'bot-session-values',
    'src/agent-host/sessions/fork.ts': 'fork-values',
    'src/agent-host/sessions/project-config.ts': 'project-config-values',
    'src/agent-host/sessions/pull-requests.ts': 'pull-request-values',
    'src/agent-host/sessions/side-questions.ts': 'side-question-asks',
    'src/agent-host/sessions/titles.ts': 'title-values',
    'src/agent-host/sessions/turn-errors.ts': 'turn-error-types',
  }).map(([from, name]) => [
    from,
    `${from.replace('src/', 'src/backend/').replace(/[\w-]+\.ts$/, '')}${name}.ts`,
  ]),
)

/** Files of ours whose name upstream took later for the same names, so they are one file here. */
export const SHARED = new Set(
  [
    'agent-manager/deps',
    'agent-manager/slot',
    'host/options',
    'session-tools/args',
    'session-tools/errors',
    'sessions/deps',
    'sessions/live',
  ].map((name) => `src/backend/agent-host/${name}.ts`),
)

/** @type {Map<string, string>} */
export const moved = new Map()
for (const line of git(
  'diff',
  '-M40%',
  '-l30000',
  '--diff-filter=R',
  '--name-status',
  base,
  'HEAD',
).split('\n')) {
  const [, from, to] = line.split('\t')
  if (from && to) moved.set(from, to)
}
/** @type {[string, string][]} */
export const FOLDERS = [
  ...['agent-host', 'main', 'remote-host', 'terminal-host', 'plugin-host', 'device-host'].map(
    (n) => /** @type {[string, string]} */ ([`src/${n}/`, `src/backend/${n}/`]),
  ),
  ['src/renderer/', 'src/frontend/renderer/'],
  ['src/preload/', 'src/frontend/preload/'],
  ['src/shared/', 'src/common/shared/'],
  ['src/daemon/', 'src/server/daemon/'],
]
/** @param {string} file */
export const here = (file) => {
  const known = moved.get(file) ?? RENAMED.get(file)
  if (known) return known
  const folder = FOLDERS.find(([from]) => file.startsWith(from))
  return folder ? folder[1] + file.slice(folder[0].length) : file
}
