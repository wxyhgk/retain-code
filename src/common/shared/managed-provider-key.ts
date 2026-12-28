// The names the user's model providers go under in the agents' own configuration: Codex's
// `model_provider`, and the provider before the slash of a model of OpenCode, Pi and DeepSeek.

const PREFIX = 'app_provider_'
/** The prefix before, which configuration files and the agents' own sessions still hold. */
const FORMER_PREFIX = 'kettu_'

function slugOf(providerId: string): string {
  const slug = providerId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return slug || 'provider'
}

/** The safe, lasting name of a provider in an agent's configuration. */
export function managedProviderKey(providerId: string): string {
  return PREFIX + slugOf(providerId)
}

/** Its name today and the one before, to find what either of them wrote. */
export function managedProviderKeys(providerId: string): readonly [string, string] {
  const slug = slugOf(providerId)
  return [PREFIX + slug, FORMER_PREFIX + slug]
}

/** Whether a provider's name, or a model's that starts with it, is one the app wrote. */
export function isManagedProviderKey(value: string): boolean {
  const lower = value.trim().toLowerCase()
  return lower.startsWith(PREFIX) || lower.startsWith(FORMER_PREFIX)
}

/** A name with the one before read as today's; another provider's stays as it is. */
export function currentProviderKey(key: string): string {
  const lower = key.trim().toLowerCase()
  return lower.startsWith(FORMER_PREFIX) ? PREFIX + lower.slice(FORMER_PREFIX.length) : lower
}

/** The provider's own name of a model under either of its names, or null for another's. */
export function managedModelOf(providerId: string, value: string): string | null {
  for (const key of managedProviderKeys(providerId)) {
    if (value.startsWith(`${key}/`)) return value.slice(key.length + 1).trim()
  }
  return null
}
