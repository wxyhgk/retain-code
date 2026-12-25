import type { ReactNode } from 'react'

/** What a note says: as written, with what stands in backticks drawn as code. */
export function NoteText({ text }: { text: string }): ReactNode {
  return text.split(/`([^`\n]+)`/).map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="rounded bg-subtle px-1 font-mono text-small">
        {part}
      </code>
    ) : (
      part
    ),
  )
}
