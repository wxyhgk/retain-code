// A map and a set that say when they change, so the runtime state they hold is written soon after.

/** A map that says when it changes, for state kept across a restart. */
export class WatchedMap<K, V> extends Map<K, V> {
  constructor(private readonly changed: () => void) {
    super()
  }
  override set(key: K, value: V): this {
    super.set(key, value)
    this.changed()
    return this
  }
  override delete(key: K): boolean {
    const had = super.delete(key)
    if (had) this.changed()
    return had
  }
  override clear(): void {
    const had = this.size > 0
    super.clear()
    if (had) this.changed()
  }
}

export class WatchedSet<T> extends Set<T> {
  constructor(private readonly changed: () => void) {
    super()
  }
  override add(value: T): this {
    const had = this.has(value)
    super.add(value)
    if (!had) this.changed()
    return this
  }
  override delete(value: T): boolean {
    const had = super.delete(value)
    if (had) this.changed()
    return had
  }
  override clear(): void {
    const had = this.size > 0
    super.clear()
    if (had) this.changed()
  }
}
