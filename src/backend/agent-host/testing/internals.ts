// The private members of a class split over parts, for tests that have to reach one: each is read,
// replaced or spied on where it lives, so a test need not know which part that is.

interface Split {
  core: object
  parts: Record<string, object | undefined>
}

export function internalsOf<T extends object>(facade: object): T {
  const { core, parts } = facade as Split
  const owners = [core, ...Object.values(parts), facade].filter((part) => part !== undefined)
  // A unit whose name one of the parts has is kept as `<name>Unit`; a test means the unit.
  const nameOf = (name: PropertyKey): PropertyKey =>
    `${String(name)}Unit` in parts ? `${String(name)}Unit` : name
  const ownerOf = (name: PropertyKey): object => {
    if (nameOf(name) in parts && nameOf(name) !== name) return parts
    const owner = owners.find((part) => name in part)
    if (owner) return owner
    // A unit the class holds is a part itself here.
    if (name in parts) return parts
    throw new Error(`No part of ${facade.constructor.name} has ${String(name)}`)
  }
  const read = (name: PropertyKey): unknown => {
    const owner = ownerOf(name)
    const value: unknown = Reflect.get(owner, owner === parts ? nameOf(name) : name)
    // A spy stays itself, so that what it was called with can be read.
    if (typeof value !== 'function' || 'mock' in value) return value
    return value.bind(owner) as unknown
  }
  return new Proxy({} as T, {
    get: (_, name) => read(name),
    set: (_, name, value) => {
      const owner = ownerOf(name)
      if (owner === parts) return Reflect.set(parts, nameOf(name), value)
      // A part that only shows a member keeps it under the same name with an underscore.
      const kept = `_${String(name)}`
      return Reflect.set(owner, kept in owner ? kept : name, value)
    },
    has: (_, name) => owners.some((part) => name in part) || name in parts,
    getOwnPropertyDescriptor: (_, name) => ({
      value: read(name),
      configurable: true,
      enumerable: true,
      writable: true,
    }),
    defineProperty: (_, name, descriptor) =>
      Reflect.defineProperty(ownerOf(name), name, { ...descriptor, configurable: true }),
    deleteProperty: (_, name) => Reflect.deleteProperty(ownerOf(name), name),
  })
}
