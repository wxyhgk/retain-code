import { describe, expect, it } from 'vitest'
import { browseRoute } from './browse-route'

describe('browseRoute', () => {
  it('sends the host its own loopback, as the port tunnel names it', () => {
    expect(browseRoute('localhost')).toEqual({ via: 'host', host: '127.0.0.1' })
    expect(browseRoute('app.localhost')).toEqual({ via: 'host', host: '127.0.0.1' })
    expect(browseRoute('127.0.0.1')).toEqual({ via: 'host', host: '127.0.0.1' })
    expect(browseRoute('[::1]')).toEqual({ via: 'host', host: '::1' })
  })

  it('sends the host its private LAN addresses in canonical form', () => {
    expect(browseRoute('192.168.2.162')).toEqual({ via: 'host', host: '192.168.2.162' })
    expect(browseRoute('10.0.0.1')).toEqual({ via: 'host', host: '10.0.0.1' })
    expect(browseRoute('172.20.0.5')).toEqual({ via: 'host', host: '172.20.0.5' })
  })

  it('sends the host the names only a local network resolves', () => {
    expect(browseRoute('nas')).toEqual({ via: 'host', host: 'nas' })
    expect(browseRoute('DS720.local')).toEqual({ via: 'host', host: 'ds720.local' })
    expect(browseRoute('router.lan')).toEqual({ via: 'host', host: 'router.lan' })
    expect(browseRoute('printer.home.arpa')).toEqual({ via: 'host', host: 'printer.home.arpa' })
    expect(browseRoute('git.internal')).toEqual({ via: 'host', host: 'git.internal' })
  })

  it('keeps public sites on this computer', () => {
    expect(browseRoute('github.com')).toEqual({ via: 'here' })
    expect(browseRoute('8.8.8.8')).toEqual({ via: 'here' })
    expect(browseRoute('lan.example.com')).toEqual({ via: 'here' })
    expect(browseRoute('local.example.com')).toEqual({ via: 'here' })
  })

  it('sends nowhere what no page should reach', () => {
    expect(browseRoute('0.0.0.0')).toEqual({ via: 'none' })
    expect(browseRoute('::')).toEqual({ via: 'none' })
    expect(browseRoute('fe80::1%en0')).toEqual({ via: 'none' })
    expect(browseRoute('bad host')).toEqual({ via: 'none' })
    expect(browseRoute('')).toEqual({ via: 'none' })
  })
})
