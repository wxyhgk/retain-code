import { describe, expect, it } from 'vitest'
import {
  buildFileEditorDoc,
  editorsFor,
  FILE_EDITOR_LIMITS,
  parseFileEditorMessage,
} from './file-editors'

describe("the messages of a file editor's page", () => {
  const message = { channel: 'kettu-editor', token: 't', type: 'change', text: 'a' }

  it('reads an edit and drops whatever else comes with it', () => {
    expect(parseFileEditorMessage({ ...message, path: '/etc/hosts' }, 't')).toEqual({
      type: 'change',
      text: 'a',
    })
  })

  it.each([
    ['of another page', { ...message, token: 'other' }],
    ['of another channel', { ...message, channel: 'kettu-genui' }],
    ['without text', { ...message, text: { length: 1 } }],
    ['of an unknown type', { ...message, type: 'open' }],
    ['that is no object', 'change'],
  ])('refuses a message %s', (_, data) => {
    expect(parseFileEditorMessage(data, 't')).toBeNull()
  })
})

describe("the document of a file editor's page", () => {
  it('puts the offline policy before anything of the plugin, and keeps the token a string', () => {
    const html = '<script>evil()</script><html><head><title>x</title></head></html>'
    const doc = buildFileEditorDoc(html, '</script>$&', { mode: 'dark', vars: {} })
    expect(doc.indexOf('Content-Security-Policy')).toBeGreaterThan(-1)
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('evil()'))
    expect(doc).not.toContain('token: </script>')
    expect(doc).not.toContain('</script>$&')
  })
})

describe('which editor opens a file', () => {
  const editor = (id: string, extensions: string[], filenames: string[] = []) => ({
    id,
    extensions,
    filenames,
  })
  const all = [
    editor('json', ['.json']),
    editor('board', ['.board.json']),
    editor('package', [], ['package.json']),
  ]
  const ids = (path: string) => editorsFor(all, path, null).map(({ id }) => id)

  it('takes the closest fit first', () => {
    expect(ids('/a/Sprint.Board.JSON')).toEqual(['board', 'json'])
    expect(ids('C:\\a\\package.json')).toEqual(['package', 'json'])
    expect(ids('/a/.json')).toEqual([])
  })

  it('takes a file by its content only when the text is near its start', () => {
    const logs = [{ ...editor('run', ['.log']), contains: ['Started run', 'Resumed run'] }]
    const found = (head: string | null) => editorsFor(logs, '/a/x.log', head).length
    expect(found('v1\nResumed run 4')).toBe(1)
    expect(found('started run')).toBe(0)
    expect(found(`${' '.repeat(FILE_EDITOR_LIMITS.head)}Started run`)).toBe(0)
    expect(found(null)).toBe(0)
  })
})
