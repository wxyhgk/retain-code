import { expect, it } from 'vitest'
import { newSharePassword } from './share'
import { parseShareCall } from './share-control'

it('takes an invitation only with a target, a password and its rights spelled out', () => {
  const rights = { send: true, direct: false, approve: false, take: false }
  const target = { kind: 'session', sessionId: 's1' }
  const call = { do: 'invite', target, password: newSharePassword(), rights }
  expect(parseShareCall({ ...call, extra: 1 })).toEqual(call)
  for (const broken of [
    { ...call, rights: undefined },
    { ...call, rights: { send: true } },
    { ...call, rights: { send: 'yes', approve: false } },
    { ...call, target: { kind: 'computer' } },
    { ...call, password: '' },
    { ...call, do: 'everything' },
  ]) {
    expect(parseShareCall(broken)).toBeNull()
  }
})
