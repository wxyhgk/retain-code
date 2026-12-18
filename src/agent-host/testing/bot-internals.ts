// The private members of a Bot manager, for tests that have to reach one: each is read and replaced
// on the part that owns it, so a test need not know which part that is.

import type { BotManager } from '../bots/manager'

export function botInternals<T extends object>(manager: BotManager): T {
  const { core, parts } = manager as unknown as { core: object; parts: Record<string, object> }
  const ownerOf = (name: PropertyKey): object => {
    const owner = [core, ...Object.values(parts)].find((part) => name in part)
    if (!owner) throw new Error(`No part of the Bot manager has ${String(name)}`)
    return owner
  }
  return new Proxy({} as T, {
    get: (_, name) => {
      const owner = ownerOf(name)
      const value: unknown = Reflect.get(owner, name)
      return typeof value === 'function' ? (value.bind(owner) as unknown) : value
    },
    set: (_, name, value) => Reflect.set(ownerOf(name), name, value),
  })
}
