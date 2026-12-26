import { describe, expect, it, vi } from 'vitest'
import { UPLOADS_AT_ONCE } from '@shared/remote/streams'
import { LinkRequests, type RequestWire } from './link-requests'

/** A wire that keeps what was sent, for a test to answer as the host. */
function wire() {
  const sent: Record<string, unknown>[] = []
  const to: RequestWire = {
    send: (value) => void sent.push(value as Record<string, unknown>),
    sendBytes: () => Promise.resolve(),
    buffered: () => 0,
    drained: () => Promise.resolve(),
    bytes: true,
  }
  const of = (type: string) => sent.filter((message) => message.type === type)
  return { to, of }
}

function setup() {
  let stream = 1
  const heard: { type: string; id: number }[] = []
  const requests = new LinkRequests({
    toMain: (message) => void heard.push(message as { type: string; id: number }),
    nextStream: () => (stream += 2),
    log: () => {},
  })
  const add = (count: number) => {
    for (let id = 1; id <= count; id++) {
      const params = { source: { bytes: new Uint8Array(3) } }
      requests.request({ type: 'request', id, method: 'attachments.add', params })
    }
  }
  return { requests, heard, add }
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('LinkRequests with many files', () => {
  it('sends a few at once and the rest as the host answers', async () => {
    const { requests, heard, add } = setup()
    const host = wire()
    requests.attach(host.to, 0)
    add(20)
    await settled()
    expect(host.of('stream.open')).toHaveLength(UPLOADS_AT_ONCE)

    for (let answered = 0; answered < 20; answered++) {
      await vi.waitFor(() => expect(host.of('request').length).toBeGreaterThan(answered))
      const { id } = host.of('request')[answered]!
      // A refused one makes room too.
      const type = answered % 2 ? 'error' : 'response'
      requests.received({ type, id, error: { code: 'internal', message: 'No' }, result: null })
      await settled()
      const open = host.of('stream.open').length - answered - 1
      expect(open).toBeLessThanOrEqual(UPLOADS_AT_ONCE)
    }
    expect(heard.map(({ id }) => id).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    )
  })

  it('sends those that waited again on the next connection, each once', async () => {
    const { requests, add } = setup()
    requests.attach(wire().to, 0)
    add(10)
    await settled()
    requests.detach()
    const next = wire()
    requests.attach(next.to, 0)
    for (let answered = 0; answered < 10; answered++) {
      await vi.waitFor(() => expect(next.of('request').length).toBeGreaterThan(answered))
      requests.received({ type: 'response', id: next.of('request')[answered]!.id, result: null })
    }
    await settled()
    expect(next.of('stream.open')).toHaveLength(10)
    expect(requests.waiting).toBe(0)
  })
})
