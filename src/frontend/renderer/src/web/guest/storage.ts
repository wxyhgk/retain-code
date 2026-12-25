// What the app keeps in the browser while a guest looks at another person's session. The page may
// come from the address of the guest's own client, whose settings and layout stay out of it.

/** `base`, with every key under `prefix`: neither side sees the other's. */
export function scopedStorage(base: Storage, prefix: string): Storage {
  const keys = (): string[] =>
    Object.keys(base).flatMap((key) => (key.startsWith(prefix) ? [key.slice(prefix.length)] : []))
  return {
    get length() {
      return keys().length
    },
    key: (index) => keys()[index] ?? null,
    getItem: (key) => base.getItem(prefix + key),
    setItem: (key, value) => base.setItem(prefix + key, value),
    removeItem: (key) => base.removeItem(prefix + key),
    clear: () => keys().forEach((key) => base.removeItem(prefix + key)),
  }
}
