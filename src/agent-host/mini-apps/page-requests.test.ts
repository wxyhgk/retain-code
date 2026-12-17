import { expect, it } from 'vitest'
import { APP_PAGE_LIMITS } from '@shared/app-pages'
import { createValidators } from '../validate'

const read = createValidators('darwin')

it('takes a page’s requests in their known shapes alone', () => {
  const fetch = {
    id: 'notes',
    url: '/a?b',
    method: 'POST',
    headers: { accept: '*/*' },
    built: true,
  }
  expect(read['apps.fetch']({ ...fetch, body: 'aGk=' })).toEqual({ ...fetch, body: 'aGk=' })
  const connect = { id: 'notes', url: '/', protocols: ['vite-hmr'] }
  expect(read['apps.connect'](connect)).toEqual(connect)
  for (const [method, params] of [
    ['apps.open', { id: '../notes', built: false }],
    ['apps.open', { id: 'notes' }],
    ['apps.fetch', { ...fetch, id: 'a/b' }],
    ['apps.fetch', { ...fetch, method: 'CONNECT' }],
    ['apps.fetch', { ...fetch, method: 'GET / HTTP/1.1\r\n' }],
    ['apps.fetch', { ...fetch, url: `/${'a'.repeat(APP_PAGE_LIMITS.url)}` }],
    ['apps.fetch', { ...fetch, headers: { accept: 1 } }],
    ['apps.fetch', { ...fetch, body: 'not base64!' }],
    ['apps.connect', { ...connect, protocols: ['a, b'] }],
    ['apps.connect', { ...connect, protocols: Array(11).fill('a') }],
    ['apps.send', { stream: 's' }],
    ['apps.send', { stream: 's', text: 'a'.repeat(APP_PAGE_LIMITS.message + 1) }],
    ['apps.next', { stream: 7 }],
  ] as const) {
    expect(() => read[method](params), `${method} ${JSON.stringify(params).slice(0, 80)}`).toThrow(
      expect.objectContaining({ code: 'invalid_params' }),
    )
  }
})
