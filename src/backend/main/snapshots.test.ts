import { describe, expect, it } from 'vitest'
import {
  newSnapshotSecret,
  sealSnapshot,
  SNAPSHOT_NOTE_HEADER,
  type SnapshotUpload,
} from '@shared/snapshot-link'
import { SnapshotAccess, type SnapshotService } from './snapshots'

const BASE = 'https://account.example'
const sync = new Uint8Array(32).fill(3)

interface Sent {
  url: string
  init: RequestInit
}

function access(answer: (sent: Sent) => Response): { snapshots: SnapshotAccess; sent: Sent[] } {
  const sent: Sent[] = []
  const service: SnapshotService = {
    base: BASE,
    account: {
      accountKeys: () => ({ pairing: new Uint8Array(32), sync }),
      withAccessToken: (call) => call('the-token'),
    },
    fetch: (url, init) => {
      sent.push({ url, init })
      if (url.endsWith('/api/v1/server')) {
        return Promise.resolve(Response.json({ service: 'kettu-account', snapshots: true }))
      }
      return Promise.resolve(answer({ url, init }))
    },
  }
  return { snapshots: new SnapshotAccess(() => [service]), sent }
}

async function upload(password: string | null = null): Promise<SnapshotUpload> {
  const secret = newSnapshotSecret()
  const sealed = await sealSnapshot(new TextEncoder().encode('What was said'), secret, password)
  return { ...secret, password, title: 'The title', days: 7, sealed }
}

describe('putting a snapshot behind a link', () => {
  it('sends the service neither the key, the password nor the title', async () => {
    const { snapshots, sent } = access(() => Response.json({}))
    const one = await upload('correct horse')
    expect(await snapshots.publish(one)).toEqual({
      ok: true,
      link: `${BASE}/snapshot#${one.id}.${one.key}`,
    })
    const { url, init } = sent.at(-1)!
    expect(url).toBe(`${BASE}/api/v1/snapshots/${one.id}?days=7`)
    const headers = init.headers as Record<string, string>
    const all = url + JSON.stringify(headers) + Buffer.from(init.body as Uint8Array).toString()
    for (const secret of [one.key, 'correct horse', 'The title', 'What was said']) {
      expect(all).not.toContain(secret)
    }

    // The owner's computers read all of it back from the note.
    const row = {
      id: one.id,
      createdAt: 1,
      expiresAt: 2,
      bytes: 3,
      note: headers[SNAPSHOT_NOTE_HEADER],
    }
    const { snapshots: again } = access(() => Response.json({ snapshots: [row, { id: '../x' }] }))
    expect(await again.links()).toEqual({
      state: 'ready',
      links: [
        {
          id: one.id,
          title: 'The title',
          createdAt: 1,
          expiresAt: 2,
          bytes: 3,
          link: `${BASE}/snapshot#${one.id}.${one.key}`,
          password: 'correct horse',
        },
      ],
    })
  })

  it('takes from a window only what is encrypted', async () => {
    const { snapshots, sent } = access(() => Response.json({}))
    const one = await upload()
    for (const wrong of [
      null,
      { ...one, sealed: new TextEncoder().encode('<html>'.repeat(20)) },
      { ...one, password: 'said to have one' },
      { ...one, id: '../../me' },
      { ...one, days: 365 },
      { ...one, title: 3 },
    ]) {
      await expect(snapshots.publish(wrong)).rejects.toThrow()
    }
    await expect(snapshots.remove('../me')).rejects.toThrow()
    expect(sent).toEqual([])
  })

  it('says why there is no link', async () => {
    expect(await new SnapshotAccess(() => []).links()).toEqual({ state: 'signed-out' })
    const full = access(() => new Response('{}', { status: 507 }))
    expect(await full.snapshots.publish(await upload())).toEqual({ ok: false, reason: 'full' })
    const proxy = access(() => new Response('', { status: 413 }))
    expect(await proxy.snapshots.publish(await upload())).toEqual({
      ok: false,
      reason: 'too-large',
    })
  })
})
