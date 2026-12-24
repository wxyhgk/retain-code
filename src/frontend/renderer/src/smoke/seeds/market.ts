// The Marketplace with more than fits: long names, publishers and paths, many tags and large
// counts in the catalog, on item pages, among what is installed and in the publish flow. The host is
// a fake one here, so nothing is asked of a Marketplace server.
import type { HostMethod, PublishPlan } from '@shared/agent-host'
import type { CommunityListingState as Listed } from '@renderer/stores/marketplace'
import type { CommunityItem, CommunityStanding } from '@shared/market-community'
import type {
  MarketListing,
  MarketPublished,
  MineListing,
  MineVersion,
  PublishKind,
} from '@shared/market-publish'
import type {
  CatalogServer,
  CatalogSkill,
  MarketServer,
  MarketSkill,
  McpSpec,
} from '@shared/marketplace'
import type { McpDiscoveryRow } from '@shared/mcp-discovery'
import type { McpToolInfo } from '@shared/mcp-insight'
import type { InstalledKettuPlugin, PluginContents } from '@shared/plugins'
import type { AgentId } from '@shared/thread'
import type { InstalledTheme, Theme } from '@shared/themes'
import type { WireWorkflowEntry, Workflow } from '@shared/workflow'
import type { HostRequest } from '@renderer/lib/host'
import { useAccountStore } from '@renderer/stores/account'
import { useAvatarPacksStore } from '@renderer/stores/avatar-packs'
import { LOCAL_SCOPE, scopeOfHost, type HostScope } from '@renderer/stores/host-scope'
import { useHostsStore } from '@renderer/stores/hosts'
import { publishedStore } from '@renderer/stores/market-published'
import {
  communityScopeKey,
  type CommunityPages,
  type CommunityScope,
} from '@renderer/stores/marketplace'
import { openPublishReview, openPublishSheet } from '@renderer/stores/publish-flow'
import { useThemesStore } from '@renderer/stores/themes'
import { openPluginMain } from '@renderer/stores/plugin-page'
import { openMarketplace } from '@renderer/stores/view'
import { useWorkflowsStore } from '@renderer/stores/workflows'

const NOW = 1_770_000_000_000
const DAY = 86_400_000
const ISO = '2026-12-06T00:00:00.000Z'
const SLUG = 'refactor-the-session-host-connection'
const UNBROKEN = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const PATH = `/Users/me/code/clients/2026/${UNBROKEN}/packages/marketplace-extensions`
const HANDLE = 'international-tools-guild-of-it'
const NAMES = [
  'Notes',
  'Reads every pull request, issue and discussion of a repository and sorts them',
  UNBROKEN,
  '\u8def\u7531\u5668\u5728\u7f8e\u56fd\u8282\u70b9\u4e4b\u95f4\u5207\u6362\u65f6\u7684\u91cd\u8fde\u95ee\u9898\u6392\u67e5\u4e0e\u4fee\u590d\u65b9\u6848',
] as const
const LINE =
  'Reads the branch, its issue and the review comments, then writes the description, the release ' +
  `note and the changelog entry for ${UNBROKEN}, in every language the project has.`
const ERROR = `EACCES: permission denied, open '${PATH}/node_modules/.cache/kettu/market.json'`
const TAGS = [
  'documentation',
  'continuous-integration',
  UNBROKEN.slice(0, 40),
  'pull requests',
  'ci',
]
const AGENTS = ['claude-code', 'codex', 'opencode', 'pi'] as AgentId[]
const KINDS = [
  'agent-plugin',
  'skill',
  'workflow',
  'mcp-server',
  'theme',
  'avatar-pack',
] as const satisfies readonly PublishKind[]

const many = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, i) => make(i))
const nameOf = (i: number): string => NAMES[i % NAMES.length]!
/** A listing's id: 10 base32 characters. */
const listingId = (kind: number, i: number): string =>
  `crowd${'abcdefgh'[kind]}${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${'abc'[Math.floor(i / 26)]}zz`

const HTTP: McpSpec = {
  type: 'http',
  transport: 'streamable-http',
  url: `https://mcp.${UNBROKEN.slice(0, 60)}.example.com/v1/workspaces/default/mcp`,
  headers: [],
  oauth: { flow: 'browser' },
}
const STDIO: McpSpec = {
  type: 'stdio',
  command: 'npx',
  args: ['-y', `@${HANDLE}/${UNBROKEN}@latest`, '--root', PATH],
  env: many(6, (i) => ({
    name: `${UNBROKEN.slice(0, 40).toUpperCase().replaceAll('-', '_')}_${i}`,
    input: true as const,
    secret: i % 2 === 0,
    required: i < 3,
    description: LINE,
  })),
}

const servers: CatalogServer[] = many(24, (i) => ({
  id: `io.github.${HANDLE}/${i === 0 ? 'notes' : `server-${i}`}`,
  title: nameOf(i),
  publisher: i % 2 ? HANDLE : 'Example',
  official: i % 5 === 0,
  description: i % 3 ? LINE : 'Reads and writes your notes.',
  version: i % 4 ? '1.2.0' : '2026.12.24-canary.20261224101112',
  updated: ISO,
  repository: `https://github.com/${HANDLE}/${UNBROKEN}`,
  website: `https://${UNBROKEN.slice(0, 60)}.example.com`,
  brand: null,
  spec: i % 2 ? STDIO : HTTP,
}))

const skills: CatalogSkill[] = many(30, (i) => ({
  id: `${HANDLE}/skills:${i % 4 === 2 ? `${SLUG}-${i}` : `skill-${i}`}`,
  name: i % 4 === 2 ? `${UNBROKEN}-${i}` : `frontend-design-${i}`,
  description: LINE,
  publisher: i % 2 ? HANDLE : 'Example',
  official: i % 5 === 0,
  trust: (['official', 'verified', 'community'] as const)[i % 3]!,
  category: (['documents', 'frontend', 'security'] as const)[i % 3]!,
  repository: `https://github.com/${HANDLE}/skills`,
  path: `packages/${UNBROKEN}/skills/skill-${i}`,
  version: '3f2a1c9e8b7d6f5a4c3b2a1908f7e6d5c4b3a291',
  license: 'LicenseRef-Proprietary-With-Attribution',
  allowedTools: ['Bash(git log:*)', 'Read', `Bash(${UNBROKEN}:*)`],
}))

/* eslint-disable kettu/no-color-literals -- a theme's own colors, which its file holds */
const COLORS = {
  'bg-app': 'oklch(0.97 0.01 90)',
  'bg-sidebar': 'oklch(0.94 0.02 90)',
  'bg-surface': 'oklch(1 0 0)',
  'border-default': 'oklch(0.85 0.02 90)',
  'primary-from': 'oklch(0.6 0.15 40)',
  'primary-to': 'oklch(0.55 0.15 40)',
  'primary-foreground': 'oklch(1 0 0)',
}
/* eslint-enable kettu/no-color-literals */
const themeSummary = {
  modes: ['light', 'dark'] as ('light' | 'dark')[],
  preview: { light: COLORS, dark: COLORS },
  parts: ['colors', 'fonts', 'shape', 'components', 'background', 'icons', 'sounds', 'css'],
  contrast: { light: 12, dark: 128 },
  css: true,
} as MarketListing['theme']
const packSummary = {
  count: 12_480,
  states: ['idle', 'working'],
  modes: ['image'],
  sample: [],
} as unknown as MarketListing['avatarPack']

const kindParts = (kind: PublishKind) => ({
  ...(kind === 'theme' ? { theme: themeSummary } : {}),
  ...(kind === 'avatar-pack' ? { avatarPack: packSummary } : {}),
})
const ADDS = ['skills', 'servers', 'commands', 'roles', 'workflows', 'themes', 'script'].map(
  (label, i) => ({ label, items: many(1 + i * 4, (n) => (n % 3 ? `item-${n}` : UNBROKEN)) }),
)

const items: CommunityItem[] = KINDS.flatMap((kind, k) =>
  many(14, (i) => ({
    id: listingId(k, i),
    handle: i % 2 ? HANDLE : 'me',
    slug: i % 3 ? SLUG.slice(0, 32) : `item-${i}`,
    name: nameOf(i + k),
    kind,
    description: i % 4 ? LINE : 'Keeps notes.',
    category: 'development',
    tags: TAGS,
    runtimeTier: ((i % 3) + 1) as 1 | 2 | 3,
    visibility: 'public' as const,
    official: i % 5 === 0,
    version: i % 3 ? '1.4.0' : '12.104.2048-canary.20261224',
    installs: i % 2 ? 12_480_731 : 3,
    updatedAt: ISO,
    steps: many(9, (n) => nameOf(n)),
    waits: [nameOf(1)],
    adds: ADDS,
    ...kindParts(kind),
  })),
)

const listed = (item: CommunityItem, mine = false): Listed => ({
  listing: {
    state: 'listed',
    listing: {
      ...item,
      icon: null,
      about: `${LINE}\n\n## ${NAMES[1]}\n\n- \`${PATH}\`\n- ${LINE}\n\n${LINE}`,
      language: 'en',
      examples: many(6, (i) => (i % 2 ? LINE.slice(0, 160) : `Tidy ${UNBROKEN}`)),
      version: item.version ?? '1.0.0',
      versions: many(12, (i) => `1.${i}.0`),
      installs: item.installs ?? 0,
      mine,
      homepage: `https://${UNBROKEN.slice(0, 60)}.example.com/docs`,
      license: 'LicenseRef-Proprietary-With-Attribution',
      source: {
        url: `https://github.com/${HANDLE}/${UNBROKEN}`,
        repository: `https://github.com/${HANDLE}/${UNBROKEN}`,
      },
      categories: ['development', 'documents'],
      shareUrl: `https://market.example.com/${HANDLE}/${UNBROKEN}`,
    },
    server: item.kind === 'mcp-server' ? { ...servers[1]!, id: `kettu:${item.id}` } : null,
    bundle: null,
  },
  error: null,
})

const PERMISSIONS = [
  'sessions.summary',
  'sessions.content',
  'prompt.rewrite',
  'requests.decide',
  'files.write',
  'process.run',
  'git.write',
  'system.notify',
  'tools',
  `network:*.${UNBROKEN.slice(0, 60)}.example.com`,
  'network:api.example.com',
]
const texts = (title: string) => ({ en: title })

const contents = (i: number, title: string): PluginContents => ({
  name: `plugin-${i}`,
  title,
  description: LINE,
  version: i % 3 ? '1.4.0' : '12.104.2048-canary.20261224',
  author: HANDLE,
  homepage: `https://${UNBROKEN.slice(0, 60)}.example.com`,
  repository: `https://github.com/${HANDLE}/${UNBROKEN}`,
  license: 'LicenseRef-Proprietary-With-Attribution',
  titles: {},
  descriptions: {},
  tags: TAGS,
  kettu: '>=0.1.0',
  icon: null,
  skills: many(6, (n) => ({
    name: n % 2 ? UNBROKEN : `skill-${n}`,
    description: LINE,
    path: PATH,
  })),
  servers: many(3, (n) => ({
    name: n % 2 ? UNBROKEN : `server-${n}`,
    type: 'stdio' as const,
    runs: `npx -y @${HANDLE}/${UNBROKEN} --root ${PATH}`,
  })),
  commands: many(5, (n) => ({
    name: n % 2 ? UNBROKEN : `run-${n}`,
    description: LINE,
    path: PATH,
  })),
  roles: many(2, (n) => ({
    name: `role-${n}`,
    title: nameOf(n + 1),
    description: LINE,
    path: PATH,
  })),
  workflows: many(2, (n) => ({
    name: `flow-${n}`,
    title: nameOf(n + 1),
    description: '',
    path: '',
  })),
  themes: [],
  templates: [],
  allows: [
    { item: 'skill', name: UNBROKEN, kind: 'tool', what: `Bash(${UNBROKEN}:*)`, high: true },
    { item: 'command', name: 'run-0', kind: 'runs', what: `git -C ${PATH} status`, high: true },
  ],
  script: { entry: './sh.kettu/main.js', api: 1 },
  permissions: PERMISSIONS,
  events: ['session.created', 'session.beforeSend', 'session.permissionRequested'],
  tools: many(6, (n) => ({
    name: n % 2 ? 'read_the_review_notes_x' : 'list',
    description: LINE,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: LINE } },
      additionalProperties: false,
    },
  })),
  background: { start: true, schedules: [] },
  views: [],
  mentions: [],
  links: [],
  channels: many(2, (n) => ({ id: `channel-${n}`, title: texts(nameOf(n + 1)) })),
  hooks: true,
  warnings: [ERROR, `Unknown field ${UNBROKEN}`],
  settings: [
    { key: 'token', type: 'secret', title: nameOf(1), description: LINE, required: true },
    { key: 'place', type: 'text', title: UNBROKEN, description: LINE },
    { key: 'folder', type: 'folder', title: 'Folder', description: LINE },
    { key: 'every', type: 'number', title: nameOf(1), unit: 'milliseconds', min: 0, max: 9 },
    { key: 'on', type: 'boolean', title: nameOf(1), description: LINE, default: true },
    {
      key: 'mode',
      type: 'select',
      title: nameOf(1),
      options: many(3, (n) => ({ value: `${n}`, title: nameOf(n + 1) })),
      default: '0',
    },
  ] as PluginContents['settings'],
})

const plugin = (i: number): InstalledKettuPlugin => {
  const title = nameOf(i)
  return {
    id: `p${String(i).padStart(12, '0')}`,
    source:
      i % 3 === 0
        ? { kind: 'kettu', id: listingId(0, i) }
        : i % 3 === 1
          ? { kind: 'github', url: `https://github.com/${HANDLE}/${UNBROKEN}/tree/main/plugins` }
          : { kind: 'local', path: PATH },
    development: i % 3 === 2,
    enabled: i % 4 !== 3,
    installedAt: NOW - DAY,
    updatedAt: NOW,
    revision: i % 3 === 1 ? '3f2a1c9e8b7d6f5a4c3b2a1908f7e6d5c4b3a291' : '1.4.0',
    origin: i % 3 === 0 ? `@${HANDLE}/${SLUG}` : null,
    contents: contents(i, title),
    kept: { skills: [], servers: [], workflows: [] },
    previous: { version: '12.104.2047', revision: '12.104.2047', automatic: true },
    held:
      i % 4 === 1
        ? {
            version: '12.105.0-canary.20261225',
            revision: '9f2a1c9e8b7d6f5a4c3b2a1908f7e6d5c4b3a291',
            script: true,
            permissions: PERMISSIONS,
            declared: PERMISSIONS,
            servers: [
              { name: UNBROKEN, type: 'stdio', runs: `npx ${UNBROKEN} ${PATH}`, change: 'added' },
            ],
            foundAt: NOW,
          }
        : null,
    availableUpdate:
      i % 4 === 0
        ? { version: '12.105.0-canary.20261225', revision: '12.105.0', foundAt: NOW }
        : null,
    updateError: i % 4 === 2 ? ERROR : null,
    skipped: [{ name: UNBROKEN, from: `@${HANDLE}/${SLUG}` }],
    values: { place: PATH, folder: PATH, every: 5, on: true, mode: '0' },
    secretsSet: i % 2 ? ['token'] : [],
    scriptState: i % 4 === 2 ? 'disabled' : 'active',
    status: `Signed in as ${UNBROKEN}@example.com`,
    toolAgents: 'all',
    listenLan: false,
    background: {
      start: true,
      lastWokeAt: NOW,
      schedules: [{ name: UNBROKEN, every: 60_000, nextAt: NOW + 60_000 }],
    },
    shortcuts: ['CommandOrControl+Shift+Alt+K'],
  }
}

const keptServers: MarketServer[] = many(10, (i) => ({
  id: i % 3 === 0 ? `kettu:${listingId(3, i)}` : i % 3 === 1 ? servers[i]!.id : `manual:crowd-${i}`,
  name: i % 2 ? UNBROKEN.slice(0, 60) : `server-${i}`,
  title: nameOf(i),
  source: (['kettu', 'registry', 'manual'] as const)[i % 3]!,
  version: i % 3 === 2 ? null : '1.0.0',
  spec: i % 2 ? { ...STDIO, env: [] } : { ...HTTP, oauth: undefined },
  agents: i % 2 ? 'all' : AGENTS,
  on: i % 4 !== 3,
}))
const keptSkills: MarketSkill[] = many(12, (i) => ({
  id:
    i % 3 === 0
      ? `kettu:${listingId(1, i)}`
      : i % 3 === 1
        ? `github:${HANDLE}/skills/${UNBROKEN}-${i}`
        : `local:crowd-${i}`,
  name: i % 2 ? `${UNBROKEN}-${i}` : `skill-${i}`,
  description: LINE,
  source: (['kettu', 'github', 'local'] as const)[i % 3]!,
  origin: (
    [`@${HANDLE}/${SLUG}`, `https://github.com/${HANDLE}/${UNBROKEN}`, `${PATH}/skill`] as const
  )[i % 3]!,
  version: i % 3 === 0 ? '1.0.0' : i % 3 === 1 ? '3f2a1c9e8b7d6f5a4c3b2a1908f7e6d5' : null,
  agents: i % 2 ? 'all' : AGENTS,
  on: i % 5 !== 4,
}))

const standings: Record<string, CommunityStanding> = Object.fromEntries(
  items.map((item, i) => [
    item.id,
    i % 6 === 5
      ? { state: 'taken-down' as const }
      : { state: 'listed' as const, current: '12.105.0-canary.1', versions: ['1.0.0', '1.4.0'] },
  ]),
)

const workflow = (name: string): Workflow => {
  const steps = many(7, (i) => ({
    id: `step-${i}`,
    name: nameOf(i),
    prompt: LINE,
    by: i % 3 === 2 ? ('you' as const) : ('agent' as const),
    handIn: i % 2 ? ('outcome' as const) : ('document' as const),
    outcomes: [
      {
        name: i % 2 ? UNBROKEN.slice(0, 40) : 'Done',
        to: i === 6 ? [] : [`step-${i + 1}`],
        end: i === 6 ? ('done' as const) : null,
        limit: null,
      },
      ...(i === 4 ? [{ name: 'Send back', to: ['step-1'], end: null, limit: 120 }] : []),
    ],
    youReview: i % 2 === 0,
    hint: LINE,
    reviewOf: i === 4 ? ['step-1'] : [],
    tools: { mcp: [UNBROKEN.slice(0, 60)], skills: [UNBROKEN] },
  }))
  return {
    format: 1,
    name,
    description: LINE,
    when: LINE,
    category: 'development',
    tags: TAGS,
    locales: {},
    sendBackLimit: 3,
    maxRounds: 1_200,
    maxDurationMinutes: 14_400,
    steps,
  } as Workflow
}
const flows: WireWorkflowEntry[] = many(8, (i) => ({
  id: `wf-crowd-${i}`,
  source: 'user',
  workflow: i % 4 === 3 ? null : workflow(nameOf(i)),
  name: nameOf(i),
  problems: i % 4 === 3 ? [{ at: `steps[3].${UNBROKEN}`, message: ERROR }] : [],
  approval: (['approved', 'pending', 'changed'] as const)[i % 3]!,
  hash: 'a'.repeat(64),
  origin:
    i % 2
      ? {
          kind: 'community',
          listingId: listingId(2, i),
          version: '1.0.0',
          handle: HANDLE,
          slug: SLUG,
          official: false,
        }
      : { kind: 'github', url: `https://github.com/${HANDLE}/${UNBROKEN}/blob/main/flow.yaml` },
  file: `${PATH}/workflow.yaml`,
  addedAt: NOW - DAY,
  approvedAt: NOW,
  changedAt: null,
  pins: {},
  enabled: i % 5 !== 4,
  edited: i % 2 === 0,
  pending: i % 3 === 1 ? { hash: 'b'.repeat(64), version: '12.105.0-canary.1', at: NOW } : null,
})) as WireWorkflowEntry[]

const variant = { colors: COLORS }
const themes: InstalledTheme[] = many(9, (i) => ({
  id: `crowd-theme-${i}`,
  theme: {
    format: 2,
    name: nameOf(i),
    author: HANDLE,
    version: '12.104.2048-canary.20261224',
    license: 'LicenseRef-Proprietary-With-Attribution',
    description: LINE,
    options: [
      {
        id: 'accent',
        type: 'choice',
        label: nameOf(1),
        description: LINE,
        default: 'c0',
        choices: many(4, (c) => ({
          value: `c${c}`,
          label: nameOf(c),
          swatch: COLORS['primary-from'],
        })),
      },
      {
        id: 'face',
        type: 'choice',
        label: UNBROKEN,
        default: 'c0',
        choices: many(12, (c) => ({ value: `c${c}`, label: nameOf(c) })),
      },
      { id: 'dense', type: 'toggle', label: UNBROKEN, description: LINE, default: false },
      {
        id: 'blur',
        type: 'range',
        label: UNBROKEN,
        default: 12,
        min: 0,
        max: 40,
        unit: 'px',
        target: 'backgrounds.window.blur',
      },
    ],
    light: variant,
    dark: variant,
  } as unknown as Theme,
  ignored: i % 3 === 2 ? [`dark.colors.${UNBROKEN}`] : [],
  ...(i % 3 === 0
    ? { marketplace: { listingId: listingId(4, i), version: '1.0.0', handle: HANDLE } }
    : i % 3 === 1
      ? { github: { url: `https://github.com/${HANDLE}/${UNBROKEN}`, repo: `${HANDLE}/themes` } }
      : { plugin: { id: 'p000000000002', title: UNBROKEN } }),
}))

const version = (i: number): MineVersion => ({
  version: i === 0 ? '12.105.0-canary.20261225' : `1.${12 - i}.0`,
  notes: LINE,
  status: (['held', 'refused', 'live', 'withdrawn'] as const)[i % 4]!,
  bytes: 9_876_543,
  files: 398,
  checks: [
    { check: 'skill', target: `${UNBROKEN}/SKILL.md`, result: 'passed' },
    { check: 'package', target: `npm @${HANDLE}/${UNBROKEN}`, result: 'skipped', note: LINE },
  ],
  holdReason: 'script_review',
  findings: [
    { source: 'rules', rule: UNBROKEN, path: `${PATH}/main.js`, line: 12_048, reason: LINE },
  ],
  ...(i % 4 === 1 ? { refusal: { reason: LINE, at: ISO } } : {}),
  source: {
    repository: `https://github.com/${HANDLE}/${UNBROKEN}`,
    folder: PATH,
    commit: '3f2a1c9',
  },
  publishedAt: ISO,
})
const mine: MineListing[] = many(9, (i) => {
  const kind = KINDS[i % KINDS.length]!
  return {
    id: listingId(6, i),
    handle: HANDLE,
    slug: SLUG.slice(0, 32),
    name: nameOf(i),
    kind,
    description: LINE,
    about: LINE,
    language: 'en',
    locales: { 'zh-CN': { name: NAMES[3], description: NAMES[3], readme: NAMES[3] } },
    categories: ['development', 'documents'],
    examples: [LINE.slice(0, 160), UNBROKEN],
    homepage: `https://${UNBROKEN.slice(0, 60)}.example.com/docs`,
    license: 'LicenseRef-Proprietary-With-Attribution',
    source: {
      repository: `https://github.com/${HANDLE}/${UNBROKEN}`,
      folder: PATH,
      follow: 'release',
    },
    pins: ['name', 'description'],
    drafts:
      i % 3 === 0 ? [{ id: `d${i}`, reason: 'release', tag: `v${UNBROKEN}`, createdAt: ISO }] : [],
    visibility: (['public', 'link', 'private', 'unlisted'] as const)[i % 4]!,
    official: false,
    current: '1.10.0',
    shareUrl: `https://market.example.com/${HANDLE}/${UNBROKEN}`,
    versions: many(8, version),
    installs: { total: 12_480_731, week: 104_882, days: many(30, (d) => d * 97) },
    takenDown: i % 5 === 4 ? { reason: LINE, at: ISO } : null,
    createdAt: ISO,
    updatedAt: ISO,
    ...kindParts(kind),
  }
})
const ACCOUNT = { name: nameOf(1), email: `${UNBROKEN}@example.com` }
const problem = { path: `${PATH}/SKILL.md`, message: LINE }
const published: MarketPublished = {
  account: ACCOUNT,
  mine: {
    publisher: { handle: HANDLE, since: ISO },
    listings: mine,
    storage: { bytes: 987_654_321, limit: 1_073_741_824 },
  },
  error: null,
  drafts: many(4, (i) => ({
    id: `draft-${i}`,
    path: `${PATH}/draft-${i}`,
    manifest: {
      slug: SLUG.slice(0, 32),
      name: nameOf(i),
      kind: KINDS[i]!,
      description: LINE,
      version: '12.105.0-canary.20261225',
    },
    listingId: i % 2 ? mine[i]!.id : null,
    sessionId: 'crowd-1',
    sessionTitle: nameOf(1),
    agentId: 'codex',
    createdAt: NOW,
    error: i % 2 ? null : LINE,
    problems: i % 2 ? [] : [problem],
  })),
  origins: Object.fromEntries(
    mine.map((listing) => [listing.id, { path: PATH, sessions: { '1.10.0': 'crowd-1' } }]),
  ),
}

const plan = (listing: string | null): PublishPlan => ({
  ask: {
    action: 'publish',
    item: {
      name: listing ? UNBROKEN : NAMES[1],
      slug: SLUG.slice(0, 32),
      kind: listing ? 'agent-plugin' : 'skill',
      harness: null,
      description: LINE,
    },
    listingId: listing,
    version: '12.105.0-canary.20261225',
    previous: listing ? '1.10.0' : null,
    installs: listing ? 12_480_731 : 0,
    visibility: 'public',
    notes: listing ? LINE : null,
    adds: ADDS,
    runs: [`npx -y @${HANDLE}/${UNBROKEN} --root ${PATH}`],
    manifest: `${UNBROKEN}/SKILL.md`,
    folder: PATH,
    path: PATH,
    files: many(40, (i) => ({
      path: `${UNBROKEN}/references/${i}-${UNBROKEN}.md`,
      size: 9_876_543,
    })),
    bytes: 9_876_543,
    changes: listing
      ? many(12, (i) => ({
          path: `${UNBROKEN}/references/${i}-${UNBROKEN}.md`,
          status: 'changed' as const,
          added: 12_480,
          removed: 9_731,
        }))
      : null,
    publisher: listing ? null : { suggested: HANDLE },
    ...(listing
      ? {
          plugin: {
            script: { entry: './sh.kettu/main.js', api: 1 },
            permissions: PERMISSIONS,
            notes: [LINE],
          },
        }
      : {}),
  },
  about: LINE,
  problems: listing ? [] : [problem, { ...problem, check: 'secrets' }],
})

const tools: McpToolInfo[] = many(24, (i) => ({
  name: i % 2 ? UNBROKEN.replaceAll('-', '_') : `list_${i}`,
  summary: LINE,
  bytes: 123_456,
  tags: i % 3 ? ['changes', 'deletes'] : ['read-only'],
  off: i % 5 === 0,
  ...(i % 4 === 1 ? { change: 'changed' as const, held: true } : {}),
}))
const changes = (serverId: string) => ({
  serverId,
  guard: 'hold' as const,
  added: many(3, (i) => `${UNBROKEN}_${i}`),
  changed: [UNBROKEN],
  removed: ['list'],
  since: NOW,
  revision: '1',
})
const discovered: McpDiscoveryRow[] = many(7, (i) => ({
  id: `found-${i}`,
  name: i % 2 ? UNBROKEN : `server-${i}`,
  spec: i % 2 ? STDIO : HTTP,
  sources: many(3, (n) => ({
    id: `source-${n}`,
    name: UNBROKEN,
    keys: ['API_KEY'],
    path: `${PATH}/.mcp.json`,
    agentId: AGENTS[n]!,
    project: PATH,
  })),
  differentKeys: ['API_KEY'],
  existing: i % 3 === 2 ? [servers[1]!.id] : [],
  nameConflict: i % 3 === 1,
  isNew: true,
}))
const inspected = many(8, (i) => ({
  key: `item-${i}`,
  kind: KINDS[i % 5]!,
  name: nameOf(i),
  version: '12.104.2048-canary.20261224',
  description: LINE,
  subpath: `plugins/${UNBROKEN}/${i}`,
  githubUrl: `https://github.com/${HANDLE}/${UNBROKEN}`,
  summary: { script: true, tools: 128, views: 12, permissions: PERMISSIONS, fileCount: 398 },
  valid: i % 4 !== 3,
  problem: i % 4 === 3 ? ERROR : null,
}))
const plugins = many(8, plugin)

/** What the fake host answers; a request that is not here never comes back. */
const ANSWERS: Partial<Record<HostMethod, (params: never) => unknown>> = {
  'market.communityListing': ({ id }: { id: string }) => {
    const item = items.find((each) => each.id === id)
    return item ? listed(item).listing : { state: 'gone' }
  },
  'market.communityNeeds': () => ({ kettu: '12.0.0', current: '0.1.102' }),
  'market.communityWorkflow': () => ({
    version: '1.4.0',
    workflow: workflow(NAMES[1]),
    problem: null,
  }),
  'market.localThemes': () => ({
    themes: many(5, (i) => ({
      id: `crowd-theme-${i}`,
      name: nameOf(i),
      version: '12.104.2048-canary.20261224',
      format: 2,
      optionsCount: 128,
      hasCss: true,
      path: `${PATH}/${i}`,
    })),
  }),
  'market.skillFiles': () => ({
    name: UNBROKEN,
    description: LINE,
    skillMd: `# ${NAMES[1]}\n\n${LINE}\n\n\`${PATH}\``,
    files: many(20, (i) => ({ path: `${UNBROKEN}/${i}/${UNBROKEN}.md`, size: 9_876_543 })),
  }),
  'market.versionFiles': () => ({
    files: many(30, (i) => ({ path: `${UNBROKEN}/${i}.md`, size: 9_876_543, sha256: 'a' })),
  }),
  'market.mcpInsight': ({ serverId }: { serverId?: string }) =>
    keptServers
      .filter((server) => !serverId || server.id === serverId)
      .map((server) => ({
        serverId: server.id,
        state: { state: 'error', reason: ERROR, at: NOW },
        tools,
        agents: AGENTS.map((agentId) => ({ agentId, carry: 'full', tokens: 1_234_567 })),
        changes: changes(server.id),
      })),
  'market.mcpInstances': () =>
    many(4, (i) => ({
      id: `instance-${i}`,
      sharing: 'session',
      sessionId: 'crowd-1',
      folder: PATH,
      startedAt: NOW,
      lastCallAt: NOW,
      stopsAt: NOW + DAY,
      running: true,
    })),
  'market.mcpCalls': ({ serverId }: { serverId: string }) => ({
    calls: many(30, (i) => ({
      at: NOW - i * 60_000,
      serverId,
      sessionId: 'crowd-1',
      agentId: AGENTS[i % 4]!,
      tool: tools[i % 24]!.name,
      ms: 1_234_567,
      bytes: 9_876_543,
      result: i % 3 ? 'ok' : 'error',
      ...(i % 3 ? {} : { error: ERROR }),
    })),
  }),
  'market.mcpLogs': ({ serverId }: { serverId: string }) =>
    many(2, (i) => ({
      instance: `instance-${i}`,
      serverId,
      sessionId: 'crowd-1',
      folder: PATH,
      running: true,
      text: many(20, () => ERROR).join('\n'),
    })),
  'market.mcpToolDiff': () =>
    (['added', 'changed', 'removed'] as const).map((kind) => ({
      name: `${UNBROKEN}_${kind}`,
      kind,
      before: kind === 'added' ? null : { name: UNBROKEN, description: LINE },
      after: kind === 'removed' ? null : { name: UNBROKEN, description: `${LINE} ${LINE}` },
      digest: kind,
    })),
  'market.inspectGithub': () => ({
    owner: HANDLE,
    repo: UNBROKEN,
    ref: 'main',
    commit: '3f2a1c9e8b7d6f5a4c3b2a1908f7e6d5c4b3a291',
    rootPath: '',
    canonicalUrl: `https://github.com/${HANDLE}/${UNBROKEN}`,
    items: inspected,
  }),
  'market.checkGithubPublish': () => ({
    ask: null,
    problems: [],
    candidates: many(8, (i) => ({
      kind: KINDS[i % 6]!,
      name: nameOf(i),
      version: '12.104.2048-canary.20261224',
      description: LINE,
      subpath: `plugins/${UNBROKEN}/${i}`,
      path: `${PATH}/${i}`,
    })),
    stagedPath: PATH,
    sourceLabel: `github.com/${HANDLE}/${UNBROKEN}@3f2a1c9`,
  }),
  'market.checkFolder': () => plan(null),
  'market.mcpTerminalPlan': ({ target }: { target: string }) => ({
    target,
    id: 'plan',
    files: many(2, () => ({
      path: `${PATH}/.claude.json`,
      keys: ['mcpServers', 'permissions.deny'],
      kind: 'servers',
      before: LINE,
      after: LINE,
    })),
    imports: many(4, () => ({ name: UNBROKEN, command: `npx ${UNBROKEN} ${PATH}`, keys: true })),
    entries: many(6, (i) => ({ name: nameOf(i), replaces: true })),
  }),
  'market.mcpTerminalDrift': () =>
    many(6, (i) => ({
      name: `${nameOf(i)}-${i}`,
      kind: i % 2 ? 'removed' : 'changed',
      command: `npx ${UNBROKEN} ${PATH}`,
      keys: true,
    })),
  'plugins.inspect': ({ source }: { source: InstalledKettuPlugin['source'] }) => ({
    token: '00000000-0000-0000-0000-000000000000',
    source,
    contents: contents(1, NAMES[1]),
    replaces: null,
    blocked: null,
    skipped: [{ name: UNBROKEN, from: `@${HANDLE}/${SLUG}` }],
  }),
  'plugins.activity': () => ({
    entries: many(24, (i) => ({
      kind: (['network', 'command', 'file-write', 'model'] as const)[i % 4]!,
      target: i % 2 ? PATH : `npx ${UNBROKEN} ${PATH}`,
      count: 12_480_731,
      sent: 987_654_321,
      received: 987_654_321,
      tokens: 12_480_731,
      firstAt: NOW - DAY,
      lastAt: NOW,
    })),
  }),
  'plugins.logs': () => ({
    logs: many(40, (i) => ({
      id: i,
      at: NOW,
      level: (['info', 'warn', 'error'] as const)[i % 3]!,
      text: i % 2 ? ERROR : LINE,
    })),
    limit: 500,
  }),
  'plugins.templates': () => ({ templates: [] }),
  'workflows.read': ({ workflowId }: { workflowId: string }) => ({
    entry: flows.find((entry) => entry.id === workflowId) ?? flows[0],
    text: `name: ${UNBROKEN}\ndescription: ${LINE}\n`,
  }),
}
const fakeHost = ((method: HostMethod, params: never) => {
  const answer = ANSWERS[method]
  return answer ? Promise.resolve(answer(params)) : new Promise(() => {})
}) as HostRequest

const rest = async () => {}

function page({ kind, publisher, q }: CommunityScope): CommunityPages {
  const found = items.filter(
    (item) => (!kind || item.kind === kind) && (!publisher || item.handle === publisher),
  )
  return {
    signedIn: true,
    items: q === 'nothing' ? [] : found,
    yours: found.slice(0, 2).map((item) => ({ ...item, id: `${item.id}y`, visibility: 'private' })),
    next: 'more',
    total: 12_480_731,
    loading: false,
    error: q ? ERROR : null,
    moreError: ERROR,
    at: Date.now(),
  }
}

/** One computer's Marketplace, whose lists nothing reads again. */
function fill(scope: HostScope): void {
  scope.request = fakeHost
  const { useMarketplaceStore: store } = scope
  const show = (asked: CommunityScope) =>
    store.setState((state) => {
      const key = communityScopeKey(asked)
      return state.communityPages[key]
        ? state
        : { communityPages: { ...state.communityPages, [key]: page(asked) } }
    })
  store.setState({
    visit: () => {},
    visitAuxiliary: () => {},
    loadCatalog: rest,
    loadSkills: rest,
    loadSkillRepository: rest,
    loadPlugins: rest,
    loadOwnPlugins: rest,
    loadDiscovery: rest,
    loadTerminal: rest,
    loadSkillTerminal: rest,
    loadMcpChecks: rest,
    loadMcpToolChanges: rest,
    loadKeys: rest,
    loadConnections: rest,
    loadFeatured: rest,
    loadCommunityInstalled: rest,
    loadCommandsAndRoles: rest,
    loadBuiltinSkills: rest,
    loadSkillUsage: rest,
    loadLocalSkillSources: rest,
    checkSkillUpdates: rest,
    checkAllUpdates: rest,
    clearCommunitySearch: () => {},
    loadCommunity: async (asked) => show(asked),
    ensureCommunity: show,
    ensureCommunityCount: async (asked) => show(asked),
    loadMoreCommunity: rest,
    loadCommunityListing: async (id) => {
      const item = items.find((each) => each.id === id)
      store.setState((state) => ({
        communityListings: {
          ...state.communityListings,
          [id]: item ? listed(item) : { listing: { state: 'gone' }, error: null },
        },
      }))
    },
    find: async (query) =>
      store.setState({
        search: { query, result: { query, items: servers, error: null }, error: ERROR },
      }),
    catalog: {
      sections: ['featured', 'development', 'data'].map((id, n) => ({
        id,
        items: servers.slice(n * 8, n * 8 + 8),
      })),
      fetchedAt: NOW,
      error: ERROR,
    },
    catalogLoading: false,
    catalogError: null,
    skills: {
      catalog: skills,
      own: many(8, (i) => ({
        agentId: AGENTS[i % 4]!,
        name: i % 2 ? UNBROKEN : `own-${i}`,
        description: LINE,
        path: `${PATH}/${i}`,
        enabled: true,
        plugin: null,
      })),
      error: null,
      repositories: many(3, (i) => ({
        id: `${HANDLE}/${UNBROKEN}-${i}`,
        publisher: HANDLE,
        trust: 'community',
        url: `https://github.com/${HANDLE}/${UNBROKEN}`,
        read: true,
        error: i ? ERROR : null,
      })),
      builtIn: [],
    },
    skillsLoading: false,
    skillsError: null,
    plugins,
    ownPlugins: {
      plugins: many(6, (i) => ({
        id: `${UNBROKEN}@${HANDLE}-${i}`,
        harness: i % 2 ? 'codex' : 'claude-code',
        agentId: AGENTS[i % 2]!,
        version: '12.104.2048-canary.20261224',
        scope: 'project',
        enabled: i % 3 !== 0,
        projectPath: PATH,
      })),
      errors: [{ agentId: AGENTS[0]!, message: ERROR }],
    },
    featuredPicks: items.filter((_, i) => i % 9 === 1),
    communityInstalled: { plugins: [], standings },
    communityListings: Object.fromEntries(items.map((item) => [item.id, listed(item)])),
    skillUpdates: Object.fromEntries(
      keptSkills
        .filter((skill) => skill.source === 'github')
        .map(({ id }) => [id, { id, current: '3f2a1c9e', latest: '9b2a1c9e', hasUpdate: true }]),
    ),
    localSkillSources: Object.fromEntries(
      keptSkills
        .filter((skill) => skill.source === 'local')
        .map(({ id }, i) => [
          id,
          i % 2 ? { state: 'unreadable', problem: ERROR } : { state: 'changed' },
        ]),
    ),
    recentSkillUpdates: keptSkills.slice(0, 3).map(({ id, name }) => ({
      id,
      name,
      fromVersion: '12.104.2047',
      toVersion: '12.104.2048',
      updatedAt: Date.now(),
      automatic: true,
    })),
    connections: { [keptServers[3]!.id]: { state: 'needs-reconnect', reason: LINE } },
    connectionsLoaded: true,
    keys: {},
    mcpChecks: Object.fromEntries(
      keptServers.map(({ id }, i) => [
        id,
        i % 2
          ? { state: 'error', reason: 'exited', step: 'start', detail: ERROR }
          : { state: 'connected', tools: 1_248, startMs: 9, initializeMs: 9, toolsMs: 9 },
      ]),
    ),
    mcpToolChanges: { [keptServers[0]!.id]: changes(keptServers[0]!.id) },
    discovery: { servers: discovered, errors: [], notice: 'found' },
    terminal: many(4, (i) => ({
      target: i === 3 ? 'app:cursor' : AGENTS[i]!,
      file: `${PATH}/${UNBROKEN}.json`,
      on: i % 2 === 0,
      own: 128,
      backedUpAt: NOW,
      changed: 12,
      ...(i === 1 ? { error: 'invalid-json' as const } : {}),
    })),
    skillTerminal: AGENTS.map((agentId, i) => ({
      agentId,
      dir: `${PATH}/skills`,
      on: i % 2 === 0,
      syncedCount: 1_248,
      conflicts: [UNBROKEN, 'skill-1'],
      error: i === 3 ? ERROR : null,
    })),
    commandsAndRoles: {
      commands: many(8, (i) => ({
        name: i % 2 ? UNBROKEN : `run-${i}`,
        description: LINE,
        inputHint: `<${UNBROKEN}>`,
        origin: 'user',
        file: `${PATH}/${i}.md`,
      })),
      roles: many(6, (i) => ({
        name: `role-${i}`,
        title: nameOf(i),
        description: LINE,
        suggests: UNBROKEN,
        origin: 'user',
        file: `${PATH}/${i}.md`,
      })),
      commandsDir: `${PATH}/commands`,
      rolesDir: `${PATH}/roles`,
    },
    lastCheckedAt: Date.now(),
  })
  scope.useSettingsStore.setState((state) => ({
    loaded: true,
    settings: { ...state.settings, marketplace: { mcp: keptServers, skills: keptSkills } },
  }))
  useWorkflowsStore.setState((state) => ({
    load: rest,
    byHost: {
      ...state.byHost,
      [scope.hostId ?? '']: { entries: flows, settings: null, loaded: true, error: null },
    },
  }))
}

/**
 * The Marketplace of this computer alone, or with others that have the same installed, with
 * Kettu's own catalog on or off.
 */
export function seedMarket(computers: 'one' | 'many' = 'one', catalog = true): void {
  fill(LOCAL_SCOPE)
  LOCAL_SCOPE.useSettingsStore.setState(({ settings }) => ({
    settings: { ...settings, cloud: { enabled: catalog, marketplaceCatalog: false } },
  }))
  if (computers === 'one') {
    useHostsStore.setState((state) => ({
      status: state.status && { ...state.status, hosts: [] },
      kept: [],
    }))
  } else {
    for (const { id } of useHostsStore.getState().status?.hosts ?? []) fill(scopeOfHost(id))
  }
  useAccountStore.setState({
    status: {
      state: 'signed-in',
      account: { id: 'me', email: ACCOUNT.email, name: ACCOUNT.name, avatar: null },
      subscription: 'none',
      plan: null,
      usage: null,
      points: null,
      manageUrl: '',
      pointsUrl: '',
      plainText: false,
    },
  })
  publishedStore(null, fakeHost).setState({
    account: ACCOUNT,
    published,
    error: null,
    loading: false,
    load: rest,
    loadAccount: rest,
  })
  useThemesStore.setState((state) => ({
    loaded: true,
    syncedAt: Date.now(),
    state: {
      ...state.state,
      installed: themes,
      failedPlugins: [
        {
          id: 'broken',
          plugin: { id: 'p000000000002', title: UNBROKEN },
          failure: { code: 'unreadable' },
        },
      ],
    },
  }))
  useAvatarPacksStore.setState((state) => ({
    refresh: async () => state.packsByHost.local ?? [],
    packsByHost: {
      ...state.packsByHost,
      local: many(5, (i) => ({
        id: `pack-${i}`,
        name: nameOf(i),
        description: LINE,
        version: '12.104.2048-canary.20261224',
        source: { kind: 'github', repo: `${HANDLE}/${UNBROKEN}` },
        avatars: many(12, (n) => ({
          id: `avatar-${n}`,
          name: nameOf(n),
          mode: 'image',
          states: { idle: 'assets/idle.png' },
        })),
        states: ['idle'],
        modes: ['image'],
        installedAt: NOW,
      })),
    } as unknown as typeof state.packsByHost,
  }))
  Object.assign(window, { market: walkDoors })
}

/** The ways into the Marketplace's pages the walk takes, which a click reaches only after others. */
const walkDoors = {
  open: openMarketplace,
  view: (pluginId: string, viewId: string) => openPluginMain({ hostId: null, pluginId, viewId }),
  item: (kind: number, i: number) => openMarketplace({ item: `community:${listingId(kind, i)}` }),
  search: (query: string) => LOCAL_SCOPE.useMarketplaceStore.setState({ query }),
  sheet: () => openPublishSheet(),
  mine: (i: number) => openMarketplace({ item: `published:${mine[i]!.id}`, tab: 'published' }),
  publish: (isUpdate: boolean) =>
    openPublishReview({
      folder: PATH,
      label: PATH,
      draftId: null,
      plan: plan(isUpdate ? mine[0]!.id : null),
    }),
}
