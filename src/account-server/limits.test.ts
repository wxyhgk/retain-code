import { describe, expect, it } from 'vitest'
import { AttemptLimit } from './limits'

describe('the limit on guesses', () => {
  it('holds until its time is over, and for one key alone', () => {
    let now = 0
    const limit = new AttemptLimit(2, 1000, () => now)
    limit.add('a')
    expect(limit.wait('a')).toBe(0)
    limit.add('a')
    now = 400
    expect(limit.wait('a')).toBe(600)
    expect(limit.wait('b')).toBe(0)
    now = 1000
    expect(limit.wait('a')).toBe(0)
  })
})
