import { describe, expect, it } from 'vitest'
import {
  newSnapshotSecret,
  openSnapshot,
  openSnapshotNote,
  parseSnapshotFragment,
  sealSnapshot,
  sealSnapshotNote,
  snapshotLink,
  snapshotNeeds,
} from './snapshot-link'

const content = new TextEncoder().encode('<p>What was said</p>')
const syncKey = new Uint8Array(32).fill(7)

describe('a snapshot behind a link', () => {
  it('opens with its own link alone', async () => {
    const secret = newSnapshotSecret()
    const sealed = await sealSnapshot(content, secret, null)
    expect(new TextDecoder().decode(sealed)).not.toContain('What was said')
    const link = snapshotLink('https://example.com', secret)
    const read = parseSnapshotFragment(new URL(link).hash.slice(1))
    expect(read).toEqual(secret)
    expect(await openSnapshot(sealed, read!, null)).toEqual(content)

    const other = newSnapshotSecret()
    expect(await openSnapshot(sealed, { ...secret, key: other.key }, null)).toBeNull()
    // The service cannot put one snapshot in the place of another.
    expect(await openSnapshot(sealed, { ...secret, id: other.id }, null)).toBeNull()
    expect(await openSnapshot(sealed, secret, 'a password')).toBeNull()
    const changed = sealed.slice()
    changed[changed.length - 1]! ^= 1
    expect(await openSnapshot(changed, secret, null)).toBeNull()
  })

  it('takes both the link and the password when it has one', async () => {
    const secret = newSnapshotSecret()
    const sealed = await sealSnapshot(content, secret, 'correct horse')
    expect(snapshotNeeds(sealed)).toBe('password')
    expect(await openSnapshot(sealed, secret, null)).toBeNull()
    expect(await openSnapshot(sealed, secret, 'wrong horse')).toBeNull()
    expect(await openSnapshot(sealed, secret, 'correct horse')).toEqual(content)
    // The service cannot pass it off as one without a password either.
    const passed = sealed.slice()
    passed[0] = 1
    expect(await openSnapshot(passed, secret, null)).toBeNull()
  })

  it('reads no link that was cut off or is another', () => {
    const { id, key } = newSnapshotSecret()
    for (const text of ['', id, `${id}.`, `${id}.${key.slice(1)}`, `${id}.${key}.x`, `../${id}`]) {
      expect(parseSnapshotFragment(text)).toBeNull()
    }
    expect(snapshotNeeds(new Uint8Array(8))).toBeNull()
    expect(snapshotNeeds(content.slice().fill(9))).toBeNull()
  })

  it("keeps the owner's note for the account's own keys", async () => {
    const { id, key } = newSnapshotSecret()
    const note = { title: '\u6807\u9898', key, password: null }
    const sealed = await sealSnapshotNote(note, id, syncKey)
    expect(await openSnapshotNote(sealed, id, syncKey)).toEqual(note)
    expect(await openSnapshotNote(sealed, id, new Uint8Array(32))).toBeNull()
    expect(await openSnapshotNote(sealed, newSnapshotSecret().id, syncKey)).toBeNull()
    expect(await openSnapshotNote('x', id, syncKey)).toBeNull()
  })
})
