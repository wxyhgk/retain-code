import { describe, expect, it, vi } from 'vitest'
import type { ControlJson, ControlNode } from '@shared/control-tree'
import { ControlError, ControlTree, type ControlProvider } from './registry'

const allow = async (): Promise<void> => {}

function part(
  nodes: () => ControlNode[],
  values: Record<string, ControlJson> = {},
): ControlProvider {
  return {
    list: async (segments) => (segments.length === 0 ? nodes() : []),
    read: async ([name]) => values[name!]!,
    write: async ([name], value) => {
      values[name!] = value
    },
    run: async (_segments, input) => ({ ran: input }),
  }
}

const node: ControlNode = {
  path: '/settings/size',
  kind: 'value',
  schema: { type: 'integer', minimum: 1, maximum: 9 },
  writable: true,
}

describe('ControlTree', () => {
  it('refuses a second owner of a root, an unknown root and paths that leave the tree', async () => {
    const tree = new ControlTree()
    tree.mount(
      'kettu',
      'settings',
      part(() => [node]),
    )
    expect(() =>
      tree.mount(
        'other',
        'settings',
        part(() => []),
      ),
    ).toThrow(ControlError)
    expect(() =>
      tree.mount(
        'other',
        'secrets' as 'settings',
        part(() => []),
      ),
    ).toThrow(/no root/)
    for (const path of ['settings', '/settings/', '/settings/../ssh', '//ssh', '/a b', '/é']) {
      await expect(tree.list(path)).rejects.toMatchObject({ code: 'invalid_input' })
    }
    await expect(tree.read('/ssh/x')).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('checks a value against the schema before it asks, and asks before it writes', async () => {
    const tree = new ControlTree()
    const values: Record<string, ControlJson> = { size: 3 }
    tree.mount(
      'kettu',
      'settings',
      part(() => [node], values),
    )
    const asked = vi.fn(allow)
    for (const bad of [0, 10, 1.5, 'big', null, {}, undefined]) {
      await expect(tree.write('/settings/size', bad, asked)).rejects.toMatchObject({
        code: 'invalid_input',
      })
    }
    expect(asked).not.toHaveBeenCalled()
    await expect(
      tree.write('/settings/size', 5, async () => {
        expect(values.size).toBe(3)
        throw new ControlError('denied', 'no')
      }),
    ).rejects.toMatchObject({ code: 'denied' })
    expect(values.size).toBe(3)
    expect(await tree.write('/settings/size', '5', asked)).toEqual({
      before: 3,
      value: 5,
      changed: true,
    })
    expect(asked).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'write', before: 3, value: 5, permission: 'confirm' }),
    )
  })

  it('refuses what is read only, what is no action, and input an action does not take', async () => {
    const tree = new ControlTree()
    tree.mount(
      'kettu',
      'settings',
      part(
        () => [
          { path: '/settings/fixed', kind: 'value', schema: { type: 'string' } },
          { path: '/settings/hidden', kind: 'value', readable: false },
          { path: '/settings/go', kind: 'action' },
          // Outside its own root and deeper than a direct child: never listed.
          { path: '/ssh/x', kind: 'value' },
          { path: '/settings/a/b', kind: 'value' },
        ],
        { fixed: 'x', hidden: 'y' },
      ),
    )
    expect((await tree.list('/settings')).map(({ path }) => path)).toEqual([
      '/settings/fixed',
      '/settings/hidden',
      '/settings/go',
    ])
    await expect(tree.write('/settings/fixed', 'z', allow)).rejects.toMatchObject({
      code: 'denied',
    })
    await expect(tree.read('/settings/hidden')).rejects.toMatchObject({ code: 'denied' })
    await expect(tree.run('/settings/fixed', {}, allow)).rejects.toMatchObject({
      code: 'invalid_input',
    })
    await expect(tree.run('/settings/go', { force: true }, allow)).rejects.toMatchObject({
      code: 'invalid_input',
    })
    expect(await tree.run('/settings/go', {}, allow)).toEqual({ ran: {} })
  })

  it('does nothing when the part, the node or the value went while the user was asked', async () => {
    const values: Record<string, ControlJson> = { size: 3 }
    let listed: ControlNode[] = [node]
    const tree = new ControlTree()
    const provider = part(() => listed, values)
    const unmount = tree.mount('kettu', 'settings', provider)

    await expect(
      tree.write('/settings/size', 5, async () => {
        values.size = 4
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      tree.write('/settings/size', 5, async () => {
        listed = [{ ...node, schema: { type: 'integer', maximum: 4 } }]
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    listed = [node]
    await expect(
      tree.write('/settings/size', 5, async () => tree.switchOff(['settings'])),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(await tree.list('/')).toEqual([])
    tree.switchOff([])
    await expect(
      tree.write('/settings/size', 5, async () => {
        unmount()
        // Another part under the same root is not what the user agreed to.
        tree.mount('other', 'settings', provider)
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
    expect(values.size).toBe(4)
    unmount()
    expect((await tree.list('/')).map(({ path }) => path)).toEqual(['/settings'])
  })
})
