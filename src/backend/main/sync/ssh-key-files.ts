// The SSH keys a managed server signs in with from this computer's disk, as the account's other
// computers take them: the contents of a `key_file` credential's file, and of the first key
// `~/.ssh/config` names for a server that signs in by it. They leave this computer only inside the
// encrypted vault, and only for an account whose own key encrypts it.

import { readFile } from 'node:fs/promises'
import type {
  ManagedSshServer,
  SshCredentialMeta,
  SshCredentialSecret,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import { parseResolvedConfig, systemResolve, type Resolve } from '../../../common/node/ssh-config'
import { inspectLocalSshKeyFile, resolveLocalSshKeyPath } from '../../../common/node/ssh-key-file'
import { deriveSshKeyFingerprint } from '../../../common/node/ssh-key-parse'

/** `ssh -G` runs once per server in this long, as a sync runs often and the file seldom changes. */
const RESOLVED_FOR_MS = 10 * 60_000

/** The id under which a server's key from `~/.ssh/config` goes to the other computers. */
export function configCredentialId(serverId: string): string {
  return `ssh-config-${serverId}`
}

export interface PortableSsh {
  servers: ManagedSshServer[]
  credentials: SshCredentialMeta[]
  /** By credential id; merged over the managed credentials' own. */
  secrets: Record<string, SshCredentialSecret>
  /** A key that was there could not be read now, so nothing may be taken for deleted. */
  incomplete: boolean
}

type KeyRead = { key: string } | 'missing' | 'unreadable'

async function readKey(file: string): Promise<KeyRead> {
  const inspected = await inspectLocalSshKeyFile(file)
  if (inspected.status === 'unreadable') return 'unreadable'
  const resolved = inspected.status === 'valid' ? resolveLocalSshKeyPath(file) : null
  if (!resolved) return 'missing'
  try {
    return { key: (await readFile(resolved, 'utf8')).trim() }
  } catch {
    return 'unreadable'
  }
}

/** The key's public half as the vault shows it; none for an encrypted key without its passphrase. */
function described(
  key: string,
  passphrase?: string,
): Pick<SshCredentialMeta, 'keyAlgorithm' | 'keyFingerprint'> {
  try {
    const { algorithm, fingerprint } = deriveSshKeyFingerprint(key, passphrase)
    return { keyAlgorithm: algorithm, keyFingerprint: fingerprint }
  } catch {
    return {}
  }
}

export class SshKeyFiles {
  private readonly resolved = new Map<string, { at: number; files: string[] }>()

  constructor(
    private readonly options: {
      /** Whether this account's vault may carry the keys. */
      enabled: () => boolean
      resolve?: Resolve
      now?: () => number
    },
  ) {}

  /** The servers and credentials with the keys on this computer's disk put in their place. */
  async portable(
    snapshot: SshVaultSnapshot,
    secrets: Readonly<Record<string, SshCredentialSecret>>,
  ): Promise<PortableSsh> {
    const out: PortableSsh = {
      servers: snapshot.servers,
      credentials: snapshot.credentials,
      secrets: {},
      incomplete: false,
    }
    if (!this.options.enabled()) return out

    out.credentials = await Promise.all(
      snapshot.credentials.map(async (credential) => {
        if (credential.authType !== 'key_file' || !credential.keyFilePath) return credential
        const read = await readKey(credential.keyFilePath)
        if (read === 'missing') return credential
        const rest = { ...credential }
        delete rest.keyFilePath
        if (read === 'unreadable') {
          out.incomplete = true
          return { ...rest, authType: 'managed_key' as const }
        }
        const kept = secrets[credential.id]
        out.secrets[credential.id] = { ...kept, privateKey: read.key }
        return {
          ...rest,
          authType: 'managed_key' as const,
          ...described(read.key, kept?.passphrase),
        }
      }),
    )

    const known = new Set(snapshot.credentials.map((credential) => credential.id))
    const added: SshCredentialMeta[] = []
    out.servers = []
    for (const server of snapshot.servers) {
      const id = configCredentialId(server.id)
      const read =
        server.signIn === 'ssh_config' && !known.has(id) ? await this.configKey(server) : null
      if (!read) {
        out.servers.push(server)
        continue
      }
      out.secrets[id] = { privateKey: read.key }
      added.push({
        id,
        name: server.alias,
        authType: 'managed_key',
        ...described(read.key),
        updatedAt: server.updatedAt,
      })
      out.servers.push({ ...server, signIn: 'credential', credentialId: id })
    }
    out.credentials = [...out.credentials, ...added]
    return out
  }

  private async configKey(server: ManagedSshServer): Promise<{ key: string } | null> {
    for (const file of await this.identityFiles(server.alias)) {
      const read = await readKey(file)
      if (typeof read === 'object') return read
    }
    return null
  }

  private async identityFiles(alias: string): Promise<string[]> {
    const now = (this.options.now ?? Date.now)()
    const kept = this.resolved.get(alias)
    if (kept && now - kept.at < RESOLVED_FOR_MS) return kept.files
    const answer = await (this.options.resolve ?? systemResolve)(alias)
    const files =
      typeof answer === 'object' ? (parseResolvedConfig(answer.stdout)?.identityFiles ?? []) : []
    this.resolved.set(alias, { at: now, files })
    return files
  }
}
