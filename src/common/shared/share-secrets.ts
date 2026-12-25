// Hides secrets in what leaves for people who were not there: a snapshot of a session, and a
// session someone takes along. The values the host knows are hidden wherever they are, and what
// looks like a key by its shape besides, which is a guess that errs toward hiding.

/** What stands for a secret's value; data, so it is not translated. */
export const HIDDEN_SECRET = '[secret hidden]'
/** Shorter strings would hide ordinary words; no key is this short. */
const MIN_KNOWN_CHARS = 8

/** Keys whose maker gave them a prefix, and whole private keys. */
const SHAPES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
] as const

/** `API_KEY=value`, `"password": "value"` and `Authorization: Bearer value`: the value alone. */
const NAMED = [
  /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|passwd|password|private[_-]?key|access[_-]?key)["']?\s*(?:=|:)\s*)(["'`]?)([^\s"'`,;(){}<>[\]]{8,})\2/gi,
  /\b(authorization["']?\s*(?:=|:)\s*["']?(?:bearer|basic)\s+)()([A-Za-z0-9._~+/=-]{8,})/gi,
] as const

/** The password in an address, as `postgres://user:password@host`. */
const IN_ADDRESS = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)([^\s/@]{3,})(@)/gi

/** Words and code that stand where a value would, and are none. */
const NO_VALUE =
  /^(?:process\.env|import\.meta|os\.environ|undefined|null|true|false|string|number|\$|%|\*+$|x{4,}$|your[_-]|<)/i

/** The text with its secrets hidden, and how many there were. */
export function hideSecrets(
  text: string,
  known: readonly string[] = [],
): { text: string; hidden: number } {
  let hidden = 0
  const hide = (): string => {
    hidden++
    return HIDDEN_SECRET
  }
  let out = text
  // Longest first, so a secret that holds another is hidden whole.
  for (const value of [...known].sort((a, b) => b.length - a.length)) {
    if (value.length >= MIN_KNOWN_CHARS) out = out.replaceAll(value, hide)
  }
  for (const shape of SHAPES) out = out.replace(shape, hide)
  for (const shape of NAMED) {
    out = out.replace(shape, (all: string, name: string, quote: string, value: string) =>
      value.startsWith('[secret') || NO_VALUE.test(value)
        ? all
        : `${name}${quote}${hide()}${quote}`,
    )
  }
  out = out.replace(IN_ADDRESS, (all: string, before: string, value: string, after: string) =>
    NO_VALUE.test(value) ? all : `${before}${hide()}${after}`,
  )
  return { text: out, hidden }
}

/** Files that hold secrets by their name, which never leave the computer in a bundle. */
export function isSecretFile(path: string): boolean {
  const name = path.split(/[\\/]/).at(-1)!.toLowerCase()
  if (/^\.env(?:\..+)?$/.test(name)) return !/\.(?:example|sample|template|dist)$/.test(name)
  return (
    /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx)$/.test(name) ||
    /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pypirc|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml))$/.test(
      name,
    )
  )
}
