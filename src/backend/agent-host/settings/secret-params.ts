// The secrets among the parameters of a settings action, known by the names they go under, so the
// thread, its cards and the results an agent reads hold only that one was there.

const SECRET_KEY =
  /^(?:api_?key|relayKey|(?:auth|access)?_?token|secret|password|passphrase|privateKey|clientSecret)$/i
/** Records whose every value may be a secret, such as a request's headers. */
const SECRET_RECORD = /^(?:headers|env)$/i

/** `value` with `mask` in place of each secret; the same object when it holds none. */
export function maskParams<T>(value: T, mask: string, found?: (secret: string) => void): T {
  const visit = (node: unknown, secret: boolean): unknown => {
    if (typeof node === 'string') {
      if (!secret || node === '' || node === mask) return node
      found?.(node)
      return mask
    }
    if (typeof node !== 'object' || node === null) return node
    if (Array.isArray(node)) {
      const next = node.map((item) => visit(item, secret))
      return next.some((item, i) => item !== node[i]) ? next : node
    }
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(node)) {
      next[key] = visit(item, secret || SECRET_KEY.test(key) || SECRET_RECORD.test(key))
      if (next[key] !== item) changed = true
    }
    return changed ? next : node
  }
  return visit(value, false) as T
}

/** Whether text that is no whole JSON, such as a script, names a secret parameter: none of it is shown. */
export function namesSecretParam(text: string): boolean {
  return /\b(?:api_?key|relayKey|(?:auth|access)?_?token|secret|password|passphrase|privateKey|clientSecret|headers|env)\b/i.test(
    text,
  )
}
