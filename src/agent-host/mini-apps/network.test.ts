import { expect, it } from 'vitest'
import type { CapabilityContext } from '../artifacts/runtime/dispatcher'
import { appNetworkCapability, MAX_REDIRECTS } from './network'

const ctx: CapabilityContext = {
  artifactId: 'a',
  project: null,
  version: 1,
  declared: ['network'],
  client: 'p',
  signal: new AbortController().signal,
}

interface Seen {
  url: string
  headers: Record<string, string>
  method: string
}

function setup(redirects: Record<string, string> = {}, addresses = ['93.184.216.34']) {
  const seen: Seen[] = []
  const answer = (
    url: URL,
    headers: Record<string, string>,
    method: string,
  ): { status: number; headers: Record<string, string> } => {
    seen.push({ url: url.toString(), headers, method })
    const to = redirects[url.toString()]
    return to ? { status: 302, headers: { location: to } } : { status: 200, headers: {} }
  }
  const network = appNetworkCapability({
    binary: async ({ url, headers }) => ({
      ...answer(url, headers, 'GET'),
      body: Buffer.from('ok'),
    }),
    text: async ({ url, headers, method }) => ({ ...answer(url, headers, method), body: 'ok' }),
    resolve: async () => addresses,
  })
  const fetch = (url: unknown, more = {}): Promise<unknown> =>
    network.call(ctx, 'fetch', { url, ...more }).catch((error: { code: string }) => error.code)
  return { seen, fetch }
}

it('refuses addresses on this computer or a private network, and anything but https', async () => {
  const { seen, fetch } = setup()
  for (const url of [
    'http://example.com/',
    'file:///etc/passwd',
    'https://localhost/',
    'https://127.0.0.1/',
    'https://2130706433/',
    'https://[::1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://192.168.1.1/',
    'https://169.254.169.254/latest/meta-data',
    'https://example.com:8443/',
    'https://user:pass@example.com/',
    'not a url',
  ]) {
    expect(['invalid', 'not_allowed'], url).toContain(await fetch(url))
  }
  expect(seen).toEqual([])
  expect(await setup({}, ['10.0.0.5', '127.0.0.1']).fetch('https://inside.example/')).toBe(
    'not_allowed',
  )
})

it('checks every redirect, drops secrets on another site and stops after a few', async () => {
  const inward = setup({ 'https://example.com/': 'https://127.0.0.1/admin' })
  expect(await inward.fetch('https://example.com/')).toBe('not_allowed')
  expect(inward.seen).toHaveLength(1)

  const away = setup({ 'https://example.com/': 'https://other.example/x' })
  const headers = { Authorization: 'Bearer x', 'X-Key': 'y', Accept: 'text/plain' }
  expect(
    await away.fetch('https://example.com/', { headers, method: 'POST', body: '1' }),
  ).toMatchObject({ status: 200, text: 'ok', url: 'https://other.example/x' })
  expect(away.seen[0]!.headers).toMatchObject({ authorization: 'Bearer x' })
  expect(away.seen[1]).toMatchObject({ method: 'GET', headers: { accept: 'text/plain' } })
  expect(Object.keys(away.seen[1]!.headers)).not.toContain('authorization')
  expect(Object.keys(away.seen[1]!.headers)).not.toContain('x-key')

  const loop = setup({ 'https://example.com/': 'https://example.com/' })
  expect(await loop.fetch('https://example.com/')).toBe('failed')
  expect(loop.seen).toHaveLength(MAX_REDIRECTS + 1)
})

it('refuses headers that change the connection or split the request', async () => {
  const { seen, fetch } = setup()
  for (const headers of [
    { Host: 'x' },
    { 'Content-Length': '1' },
    { a: 'x\r\nb: c' },
    { 'a b': 'c' },
  ]) {
    expect(await fetch('https://example.com/', { headers })).toBe('invalid')
  }
  expect(seen).toEqual([])
})
