import { once } from 'node:events'
import { createServer, connect, type Socket } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { socketPort } from './socket-port'

const sockets: Socket[] = []
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy()
})

async function pair() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const near = connect((server.address() as AddressInfo).port, '127.0.0.1')
  const [far] = (await once(server, 'connection')) as [Socket]
  sockets.push(near, far)
  server.close()
  return [socketPort(near), socketPort(far)] as const
}

it('carries plain messages with their JSON, and buffers wherever they are', async () => {
  const [near, far] = await pair()
  const got: { data: unknown; json: string | undefined }[] = []
  const all = new Promise<void>((resolve) =>
    far.onMessage((data, json) => {
      got.push({ data, json })
      if (got.length === 4) resolve()
    }),
  )
  const bytes = new Uint8Array([1, 2, 3]).buffer
  const plain = { text: 'héllo', empty: {}, list: [{}, null] }
  expect(near.send(plain)).toBe(Buffer.byteLength(JSON.stringify(plain)))
  expect(near.send({ deep: [{ at: bytes }], empty: {} })).toBeUndefined()
  near.send(bytes)
  near.send('{}')
  await all
  expect(got[0]).toEqual({ data: plain, json: JSON.stringify(plain) })
  expect(got[1]!.json).toBeUndefined()
  const { deep } = got[1]!.data as { deep: [{ at: ArrayBuffer }] }
  expect(deep[0].at).toBeInstanceOf(ArrayBuffer)
  expect([...new Uint8Array(deep[0].at)]).toEqual([1, 2, 3])
  expect([...new Uint8Array(got[2]!.data as ArrayBuffer)]).toEqual([1, 2, 3])
  expect(got[3]).toEqual({ data: '{}', json: '"{}"' })
})
