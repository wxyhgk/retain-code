// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { SnapshotPart } from '@shared/snapshot'
import { outsideLink } from './markdown'
import { pageHtml, turnHtml, type PageTools } from './page'

// Vitest reads a style sheet as empty.
const { sheet } = vi.hoisted(() => ({
  sheet: (file: string) => ({
    default: readFileSync(`src/frontend/renderer/src/${file}`, 'utf8'),
  }),
}))
vi.mock('@renderer/styles/tokens.css?raw', () => sheet('styles/tokens.css'))
vi.mock('./snapshot.css?raw', () => sheet('features/session/snapshot/snapshot.css'))
vi.mock('../markdown/mermaid-render', () => ({
  mermaidThemeKey: () => 'key',
  requestMermaidPicture: ({ code }: { code: string }) => ({
    promise: Promise.resolve(
      code.includes('graph')
        ? { url: 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E' }
        : { error: 'x' },
    ),
  }),
}))

const tools: PageTools = {
  word: (key, values) => (values ? `${key}(${Object.values(values).join(', ')})` : key),
  time: String,
  pictures: { url: () => Promise.resolve(null) },
}
const reply = (markdown: string): SnapshotPart => ({
  kind: 'reply',
  markdown,
  images: [],
  files: [],
})
const message = (markdown: string): SnapshotPart => ({
  kind: 'message',
  from: 'you',
  at: 1,
  markdown,
  images: [],
  files: [],
})
const fileOf = async (parts: SnapshotPart[], title = 'Title'): Promise<string> =>
  pageHtml({ title, language: 'en', facts: ['Agent'] }, [await turnHtml(parts, tools)], tools.word)
const read = (html: string): Document => new DOMParser().parseFromString(html, 'text/html')

const HOSTILE = [
  '</script><script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<svg onload=alert(1)><a xlink:href="javascript:alert(1)">x</a></svg>',
  '<a href="javascript:alert(1)" onclick="alert(1)">a</a> [b](javascript:alert(1))',
  '[c](JaVaScRiPt:alert(1)) [d](data:text/html,x) <a href=" javascript:alert(1)">e</a>',
  '<style>body{background:url(https://evil.example/a)}</style>',
  '<p style="background:url(https://evil.example/b)" class="ask" id="x">styled</p>',
  '<iframe src="https://evil.example"></iframe><object data="x"></object><embed src="x">',
  '<form action="https://evil.example"><input name="q"><button>go</button></form>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example">',
  '<link rel="stylesheet" href="https://evil.example/c.css"><math href="javascript:alert(1)">m</math>',
  '![pic](https://evil.example/p.png) ![x](data:image/svg+xml,<svg/onload=alert(1)>)',
  '```"><img src=x onerror=alert(1)>\n</code></pre><script>alert(1)</script>\n```',
  '$$\\href{javascript:alert(1)}{x} \\url{javascript:alert(1)}$$',
  '`</code><script>alert(1)</script>`',
]

function expectHarmless(html: string): void {
  const page = read(html)
  expect(
    page.querySelectorAll(
      'script, iframe, object, embed, form, input, button, link, base, svg, video, audio, template',
    ),
  ).toHaveLength(0)
  expect(page.querySelectorAll('style')).toHaveLength(1)
  expect(page.querySelectorAll('meta[http-equiv]')).toHaveLength(1)
  for (const element of page.querySelectorAll('*')) {
    for (const { name, value } of element.attributes) {
      expect(name).not.toMatch(/^on|^style$|^id$|^action$|^data-/)
      if (name === 'href') expect(value).toMatch(/^(?:https?:\/\/|mailto:)/)
      if (name === 'src' || name === 'srcset') expect(value).toMatch(/^data:image\//)
    }
  }
}

describe("a snapshot's file", () => {
  it.each(HOSTILE)('does nothing with %s', async (text) => {
    expectHarmless(await fileOf([message(text), reply(text)], text))
  })

  it('does nothing with hostile words in steps, changes, answers and names', async () => {
    for (const text of HOSTILE) {
      const image = { name: text, mimeType: 'image/png', hash: 'x' }
      const html = await fileOf([
        { kind: 'message', from: 'you', at: null, markdown: '', images: [image], files: [text] },
        {
          kind: 'step',
          step: 'run',
          target: text,
          state: 'failed',
          input: text,
          output: text,
          cut: true,
        },
        { kind: 'answers', answers: [{ question: text, answer: text }] },
        {
          kind: 'change',
          path: text,
          added: 1,
          removed: 0,
          deleted: false,
          patch: `+${text}`,
          left: null,
        },
      ])
      expectHarmless(html)
    }
  })

  it('takes a picture only as a data address the app made', async () => {
    const image = { name: 'p', mimeType: 'image/png', hash: 'x' }
    const with_ = (url: string) =>
      turnHtml([{ ...message(''), images: [image] } as SnapshotPart], {
        ...tools,
        pictures: { url: () => Promise.resolve(url) },
      })
    expect(await with_('data:image/webp;base64,AAAA')).toContain(
      'src="data:image/webp;base64,AAAA"',
    )
    for (const url of [
      'https://evil.example/a.png',
      'data:text/html;base64,AAAA',
      'data:image/png;base64,"',
    ]) {
      expect(await with_(url)).not.toContain('<img')
    }
  })

  it('says by its policy that it runs nothing and loads nothing', async () => {
    const page = read(await fileOf([reply('Hello')]))
    const metas = [...page.head.querySelectorAll('meta')]
    // Before anything it speaks for, or that would not be under it.
    expect(metas[0]!.getAttribute('charset')).toBe('utf-8')
    expect(metas[1]!.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    const style = page.querySelector('style')!.textContent
    expect(style).toContain('.ask {')
    const hash = createHash('sha256').update(style).digest('base64')
    expect(metas[1]!.getAttribute('content')).toBe(
      `default-src 'none'; img-src data:; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`,
    )
    expect(style).not.toMatch(
      /url\(|@import|<|var\(--(?!bg|text|border|diff|syntax|success|danger)/,
    )
    // Every token it names has a value in it.
    for (const [, name] of style.matchAll(/var\((--[\w-]+)\)/g)) expect(style).toContain(`${name}:`)
  })

  it('keeps what a person wrote, and draws what a reply says', async () => {
    const page = read(
      await fileOf([
        message('Use <div class="a"> here\nand here'),
        reply(
          [
            '| a | b |\n| --- | --: |\n| 1 | 2 |',
            '```ts\nconst a = 1 // <b>\n```',
            'So $$x^2$$ and [a](https://example.com/?a=1&b=2), [file](src/a.ts)',
            '```mermaid\ngraph TD\n```',
            '```mermaid\nbroken\n```',
            '- [x] done',
          ].join('\n\n'),
        ),
      ]),
    )
    expect(page.querySelector('.ask')!.textContent).toContain('Use <div class="a"> here')
    expect(page.querySelector('.reply table td[align="right"]')!.textContent).toBe('2')
    const code = page.querySelector('pre code')!
    expect(code.textContent).toBe('const a = 1 // <b>')
    expect(code.querySelector('.k')!.textContent).toContain('const')
    expect(page.querySelector('math')).not.toBeNull()
    const links = [...page.querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['https://example.com/?a=1&b=2'])
    expect(page.querySelectorAll('picture img')).toHaveLength(1)
    expect(page.body.textContent).toContain('broken')
    expect(page.body.textContent).toContain('\u2611 done')
  })

  it('leads out only to pages and mail', () => {
    expect(outsideLink('https://example.com/a b')).toBe('https://example.com/a%20b')
    expect(outsideLink('mailto:a@example.com')).toBe('mailto:a@example.com')
    for (const href of ['javascript:alert(1)', 'java\nscript:x', 'file:///etc', '//x', '#a', 3]) {
      expect(outsideLink(href)).toBeNull()
    }
  })
})
