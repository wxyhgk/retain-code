import { describe, expect, it } from 'vitest'
import { isNotesPage, notesPageOf } from '@shared/notes'
import { notesNavigation, notesPermission, withoutDevices } from './policy'

const PAGE = 'http://localhost:4321/retainnote'

describe('RetainNote’s view', () => {
  it('shows its own pages on this computer and no other address', () => {
    expect(isNotesPage(PAGE)).toBe(true)
    expect(isNotesPage('http://127.0.0.1:4321/retainnote/window?ai=1')).toBe(true)
    expect(isNotesPage('http://[::1]:4321/retainnote?article=a')).toBe(true)
    for (const url of [
      'https://localhost:4321/retainnote',
      'http://localhost/retainnote',
      'http://localhost:4321/',
      'http://localhost:4321/retainnotes',
      'http://localhost:4321/retainnote/../api',
      'http://user:pass@localhost:4321/retainnote',
      'http://localhost.example.com:4321/retainnote',
      'http://192.0.2.7:4321/retainnote',
      'file:///retainnote',
      'retainnote',
    ]) {
      expect(isNotesPage(url), url).toBe(false)
    }
    expect(notesPageOf('http://localhost:4321/')).toBe(PAGE)
    expect(notesPageOf('http://example.com:4321/')).toBeNull()
    expect(notesPageOf('nothing')).toBeNull()
  })

  it('leaves for no other page: web links go to the system’s browser', () => {
    expect(notesNavigation(`${PAGE}?article=a`, PAGE)).toBe('allow')
    expect(notesNavigation('http://localhost:4400/retainnote', PAGE)).toBe('outside')
    expect(notesNavigation('https://example.com/', PAGE)).toBe('outside')
    expect(notesNavigation(PAGE, null)).toBe('outside')
    for (const url of ['file:///etc/passwd', 'kettu-app://index.html', 'javascript:1', 'x']) {
      expect(notesNavigation(url, PAGE), url).toBe('refuse')
    }
  })

  it('gives web permissions to its own frame alone, and only the few it needs', () => {
    const own = { url: PAGE, isMainFrame: true }
    expect(notesPermission('clipboard-sanitized-write', own)).toBe(true)
    expect(notesPermission('fullscreen', own)).toBe(true)
    for (const permission of ['media', 'geolocation', 'notifications', 'openExternal', 'hid']) {
      expect(notesPermission(permission, own), permission).toBe(false)
    }
    expect(notesPermission('clipboard-read', { ...own, isMainFrame: false })).toBe(false)
    expect(notesPermission('clipboard-read', { ...own, url: 'https://example.com/' })).toBe(false)
    expect(notesPermission('clipboard-read', { ...own, url: undefined })).toBe(false)
  })

  it('may not ask for a microphone, a camera or the screen, whatever its server says', () => {
    const headers = withoutDevices({
      'Content-Type': ['text/html'],
      'permissions-policy': ['microphone=*'],
    })
    expect(Object.keys(headers)).toEqual(['Content-Type', 'Permissions-Policy'])
    expect(headers['Permissions-Policy']?.[0]).toContain('microphone=()')
    expect(withoutDevices(undefined)['Permissions-Policy']?.[0]).toContain('camera=()')
  })
})
