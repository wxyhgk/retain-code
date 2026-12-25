// An agent's reply for a guest. The app's own renderer opens the owner's files, terminals and
// sessions, and brings all of the app with it; this one only shows the words.

import { cjk } from '@streamdown/cjk'
import type { ComponentProps } from 'react'
import remarkBreaks from 'remark-breaks'
import {
  defaultRemarkPlugins,
  Streamdown,
  type Components,
  type ExtraProps,
  type StreamdownProps,
} from 'streamdown'

const isWebUrl = (url: string): boolean => /^https?:\/\//i.test(url)

/** One to the web opens there; one to a file or a place in the app is its words. */
function ReplyLink({ href = '', children }: ComponentProps<'a'> & ExtraProps) {
  if (!isWebUrl(href)) return <span>{children}</span>
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      title={href}
      className="text-link underline"
    >
      {children}
    </a>
  )
}

const components: Components = {
  a: ReplyLink,
  // A picture is on the owner's machine, or on a site that would learn who watches.
  img: ({ src, alt }: ComponentProps<'img'> & ExtraProps) => (
    <ReplyLink href={typeof src === 'string' ? src : ''}>{alt || src}</ReplyLink>
  ),
  code: ({ children }: ComponentProps<'code'> & ExtraProps) => (
    <pre
      tabIndex={0}
      className="my-3 overflow-x-auto rounded-lg border bg-code-block px-3 py-2 font-mono text-caption"
    >
      <code>{children}</code>
    </pre>
  ),
  table: ({ children }: ComponentProps<'table'> & ExtraProps) => (
    <div className="my-3 overflow-x-auto" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  inlineCode: ({ children }: ComponentProps<'code'> & ExtraProps) => (
    <code data-streamdown="inline-code">{children}</code>
  ),
}

const plugins = { cjk }
const linkSafety = { enabled: false }
// A line break in an agent's text is one, as in its own terminal.
const remarkPlugins: StreamdownProps['remarkPlugins'] = [
  ...Object.values(defaultRemarkPlugins),
  remarkBreaks,
]

export function Reply({ markdown, streaming }: { markdown: string; streaming: boolean }) {
  return (
    <div className="markdown min-w-0 select-text" dir="auto">
      <Streamdown
        mode="streaming"
        parseIncompleteMarkdown={streaming}
        skipHtml
        plugins={plugins}
        remarkPlugins={remarkPlugins}
        components={components}
        linkSafety={linkSafety}
        controls={false}
      >
        {markdown}
      </Streamdown>
    </div>
  )
}
