// Settings' item pages and lists with more than fits: agents, providers, SSH servers and other
// computers with long names, unbroken addresses, large counts and errors.
import type { AgentStatus } from '@shared/agent-host'
import type { MigrationPlanPreview } from '@shared/migration-contract'
import type { ModelProvider, ProviderModel } from '@shared/providers'
import type { HostStatus } from '@shared/remote/hosts'
import type { SettingsPart } from '@shared/settings-catalog'
import type { ManagedSshServer, SshServerCheckState } from '@shared/ssh-vault'
import type { AgentId } from '@shared/thread'
import { useAgentsStore } from '@renderer/stores/agents'
import { useHostsStore } from '@renderer/stores/hosts'
import { openImportBotDialog, useImportBotStore } from '@renderer/stores/import-bot'
import {
  closeMigrationWizard,
  openMigrationWizard,
  useMigrationStore,
} from '@renderer/stores/migration'
import { useProvidersStore } from '@renderer/stores/providers'
import { useSshVaultStore } from '@renderer/stores/ssh-vault'
import { openSettingsItem } from '@renderer/stores/view'

const NOW = 1_770_000_000_000
const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
const WORDS = 'The gateway our whole company shares for its coding agents, its bots and its tests'
const MODEL_IDS = ['gpt-6', `accounts/fireworks/models/${LONG}`, 'claude-opus-5', 'qwen4-max']

function model(id: string, index: number): ProviderModel {
  return {
    id,
    name: index % 2 === 0 ? undefined : WORDS,
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    reasoning: true,
    reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    price: { currency: 'USD', input: 1234.5678, output: 98_765.4321, cacheRead: 123.4567 },
    enabled: index % 3 !== 0,
    recommended: index === 0,
    source: index % 2 === 0 ? 'synced' : 'custom',
    isNew: index === 1,
    missingUpstream: index === 3,
    userModified: index === 2,
  }
}

function provider(id: string, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: id,
    icon: 'openai',
    kind: 'custom',
    presetId: null,
    followPresetUpdates: false,
    isLocal: false,
    endpoints: {
      anthropic: `https://${LONG}.gateway.internal.example/anthropic`,
      chat: `https://${LONG}.gateway.internal.example/v1`,
      responses: `https://${LONG}.gateway.internal.example/v1`,
    },
    authKind: 'bearer',
    headers: { [`X-${LONG}`]: LONG },
    key: { set: true, last4: 'a1b2', plainText: true },
    currency: 'USD',
    balanceSpec: { reader: 'custom', url: `https://${LONG}.example/balance`, jsonPath: 'data' },
    balance: {
      total: 1_234_567.89,
      currency: 'USD',
      parts: [
        { kind: 'topped_up', amount: 1_000_000.5, currency: 'USD' },
        { kind: 'granted', amount: 234_567.39, currency: 'USD' },
      ],
      fetchedAt: NOW,
      error: null,
    },
    budget: { monthlyAmount: 1_000_000, currency: 'USD' },
    status: { state: 'connected', checkedAt: NOW, latencyMs: 12_345, error: null },
    models: Array.from({ length: 40 }, (_, i) =>
      model(i < 4 ? MODEL_IDS[i]! : `${MODEL_IDS[i % 4]}-${i}`, i),
    ),
    modelsPicked: true,
    modelsCheckedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function fillProviders(): void {
  const providers = [
    provider('crowd-long', { name: LONG }),
    provider('crowd-error', {
      name: WORDS,
      status: {
        state: 'auth_error',
        checkedAt: NOW,
        latencyMs: null,
        httpStatus: 401,
        errorKind: 'auth_invalid',
        error: `{"error":{"message":"Incorrect API key provided: ${LONG}${LONG}"}}`,
      },
    }),
    provider('crowd-unconfirmed', {
      name: 'Unconfirmed',
      key: { set: true, last4: 'a1b2', unconfirmed: true },
    }),
    provider('crowd-off', { name: `${WORDS} (off)`, disabled: true }),
    ...Array.from({ length: 12 }, (_, i) => provider(`crowd-${i}`, { name: `Provider ${i}` })),
  ]
  useProvidersStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      '': {
        loaded: true,
        loading: false,
        error: null,
        windowRevoked: false,
        presets: s.byHost['']?.presets ?? null,
        providers,
      },
    },
  }))
}

const CHECKS: SshServerCheckState[] = [
  { status: 'ready', checkedAt: NOW, latencyMs: 12_345 },
  {
    status: 'signin_failed',
    checkedAt: NOW,
    authReason: 'publickey_rejected',
    errorCode: 'publickey_rejected',
    error: `Permission denied (publickey,gssapi-keyex,gssapi-with-mic,password) for ${LONG}`,
  },
  {
    status: 'host_key_changed',
    checkedAt: NOW,
    offeredKey: { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${LONG}` },
    expectedKey: { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${LONG}` },
  },
  {
    status: 'unreachable',
    checkedAt: NOW,
    unreachableCause: `kex_exchange_identification: connection closed by ${LONG}`,
    errorCode: 'timeout',
    error: `ssh: connect to host ${LONG}.internal.example port 22222: Operation timed out`,
  },
  {
    status: 'new_host_key',
    checkedAt: NOW,
    offeredKey: { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${LONG}` },
  },
]

function sshServer(index: number): ManagedSshServer {
  return {
    id: `crowd-ssh-${index}`,
    alias: `crowd-ssh-${index}`,
    name: index % 3 === 0 ? undefined : WORDS.slice(0, 40),
    host: `${index}.${LONG}.internal.example`,
    port: 22_222,
    username: 'a-deployment-user-with-a-long-name',
    groups: index % 4 === 0 ? [] : [LONG.slice(0, 47)],
    tier: index % 2 === 0 ? 'production' : 'standard',
    note: WORDS,
    signIn: 'credential',
    source: 'manual',
    jumpServerId: index > 0 ? 'crowd-ssh-0' : undefined,
    credentialId: 'crowd-key',
    remoteOs: 'linux',
    remoteOsLabel: 'Red Hat Enterprise Linux Server 9.4 (Plow)',
    lastCheck: CHECKS[index % CHECKS.length],
    updatedAt: NOW,
  }
}

function fillSshServers(): void {
  const servers = Array.from({ length: 24 }, (_, i) => sshServer(i))
  useSshVaultStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      __local__: {
        loaded: true,
        loading: false,
        error: null,
        snapshot: {
          enabled: true,
          servers,
          credentials: [
            {
              id: 'crowd-key',
              name: LONG,
              authType: 'key_file',
              keyFilePath: `/Users/me/.ssh/${LONG}/id_ed25519`,
              updatedAt: NOW,
            },
          ],
          plainTextSecrets: true,
        },
        leases: [0, 1].map((i) => ({
          id: `crowd-lease-${i}`,
          sessionId: `crowd-${i}`,
          agentName: 'Claude Code',
          serverIds: servers.map((it) => it.id),
          serverAliases: servers.map((it) => it.alias),
          tier: 'production' as const,
          level: 'exec' as const,
          createdAt: NOW,
          expiresAt: i === 0 ? null : Date.now() + 5_400_000,
          approvedByDevice: WORDS,
        })),
        forwards: [0, 1].map((i) => ({
          id: `crowd-forward-${i}`,
          sessionId: `crowd-${i}`,
          serverId: `crowd-ssh-${i}`,
          serverAlias: LONG,
          remoteHost: '127.0.0.1' as const,
          remotePort: 54_321,
          localHost: '127.0.0.1' as const,
          localPort: 65_000 + i,
          previewUrl: `http://127.0.0.1:${65_000 + i}`,
          createdAt: NOW,
        })),
      },
    },
  }))
}

function computer(id: string, overrides: Partial<HostStatus>): HostStatus {
  return {
    id,
    publicKey: `key-${id}`,
    name: `${LONG}.internal.example`,
    platform: 'linux',
    version: '0.1.90-nightly.20260201.1234',
    addresses: Array.from({ length: 6 }, (_, i) => ({
      host: `fd7a:115c:a1e0:ab12:4843:cd96:6253:${1000 + i}`,
      port: 47_474,
    })),
    deviceName: WORDS,
    addedAt: NOW,
    lastOnlineAt: NOW,
    removed: false,
    connection: { state: 'offline' },
    ...overrides,
  }
}

function fillComputers(): void {
  const more = [
    computer('crowd-ssh-host', {
      ssh: { target: `deployment-user@${LONG}.internal.example`, sshPort: 22_222, port: 47_474 },
      connection: { state: 'online', peer: true, rtt: 1234 },
    }),
    computer('crowd-relay-host', {
      name: WORDS,
      connection: {
        state: 'online',
        relay: `https://${LONG}.relay.example`,
        own: true,
        rtt: 1234,
      },
    }),
    computer('crowd-stopped', {
      name: 'Old',
      connection: { state: 'stopped', reason: 'update_host' },
    }),
    ...Array.from({ length: 12 }, (_, i) =>
      computer(`crowd-host-${i}`, { name: `Build machine ${i}` }),
    ),
  ]
  useHostsStore.setState((s) => {
    if (!s.status) return s
    const ids = new Set(more.map((it) => it.id))
    const had = (s.status.hosts ?? []).filter((it) => !ids.has(it.id))
    return { status: { ...s.status, hosts: [...had, ...more] } }
  })
}

function fillAgents(): void {
  const { byId, order } = useAgentsStore.getState()
  const codex = byId['codex' as AgentId]
  if (!codex) return
  const work: AgentStatus = {
    ...codex,
    id: 'codex~work' as AgentId,
    name: WORDS,
    isDefault: false,
    configDir: { runs: `/Users/me/Library/${LONG}/${LONG}`, active: null, created: false },
    launchCommand: `/Users/me/.local/share/${LONG}/bin/codex`,
    binaryOverride: `/Users/me/.local/share/${LONG}/bin/codex`,
    detail: `Error: spawn /Users/me/.local/share/${LONG}/bin/codex ENOENT`,
  }
  useAgentsStore.setState({
    byId: { ...byId, [work.id]: work },
    order: [...order.filter((id) => id !== work.id), work.id],
  })
}

/** The pages read their lists from the host again as they open, which would empty them. */
let kept = false
function keepFilled(): void {
  if (kept) return
  kept = true
  useProvidersStore.subscribe((s) => {
    if (!s.byHost['']?.providers.some((it) => it.id === 'crowd-long')) fillProviders()
  })
  useSshVaultStore.subscribe((s) => {
    if (!s.byHost['__local__']?.snapshot?.servers.length) fillSshServers()
  })
  useHostsStore.subscribe((s) => {
    if (s.status && !s.status.hosts?.some((it) => it.id === 'crowd-stopped')) fillComputers()
  })
}

/** Fills what Settings lists, and shows a section or the page of one of its items. */
export function settings(section?: SettingsPart, item: string | null = null): void {
  fillAgents()
  fillProviders()
  fillSshServers()
  fillComputers()
  keepFilled()
  if (!section) return
  openSettingsItem(section, item)
}

/** The migration wizard on an offline plan, over the page Settings shows. */
export function settingsMigration(targetPath: string): void {
  settings()
  if (!useMigrationStore.getState().wizard?.open)
    openMigrationWizard(null, { kind: 'offline', targetPath })
}

/** Import Bot with a read plan, over the page Settings shows. */
export function settingsImportBot(targetPath: string, preview: MigrationPlanPreview): void {
  settings()
  closeMigrationWizard()
  if (!useImportBotStore.getState().open) openImportBotDialog(null, { targetPath, preview })
}
