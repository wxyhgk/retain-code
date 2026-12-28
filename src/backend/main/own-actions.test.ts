import { describe, expect, it, vi } from 'vitest'
import { ownAction } from './own-actions'

type Deps = Parameters<typeof ownAction>[0]

function make() {
  const removeDevice = vi.fn(async () => true)
  const setInboxDir = vi.fn()
  const setAgentBinary = vi.fn()
  const deps = {
    platform: 'darwin',
    settings: { unread: false, setInboxDir, setAgentBinary, update: vi.fn() },
    remote: { removeDevice },
    remoteStatus: () => ({ devices: [] }),
  } as unknown as Deps
  const asDevice = vi.fn(async (method: string) => method)
  const run = (method: string, params: unknown) => ownAction(deps, asDevice, method, params)
  return { run, asDevice, removeDevice, setInboxDir, setAgentBinary }
}

describe('the settings actions an agent runs for the computer’s own user', () => {
  it('reach only the methods listed, never another of a device', async () => {
    const t = make()
    await expect(t.run('settings.renameAgent', {})).resolves.toBe('settings.renameAgent')
    for (const method of ['remote.pair', 'host.restart', 'account.attach', 'settings.update']) {
      await expect(t.run(method, {})).rejects.toThrow('There is no action')
    }
    expect(t.asDevice).toHaveBeenCalledTimes(1)
  })

  it('check what they are given', async () => {
    const t = make()
    await expect(t.run('remote.removeDevice', { id: '../x' })).rejects.toThrow()
    expect(t.removeDevice).not.toHaveBeenCalled()
    await expect(t.run('settings.setInboxDir', { path: 'relative' })).rejects.toThrow('absolute')
    await t.run('settings.setInboxDir', { path: '/tmp/in/../box' })
    expect(t.setInboxDir).toHaveBeenCalledWith('/tmp/box')
    await expect(
      t.run('settings.setAgentBinary', { harnessId: 'codex', path: '/etc/hosts' }),
    ).rejects.toThrow()
    expect(t.setAgentBinary).not.toHaveBeenCalled()
  })
})
