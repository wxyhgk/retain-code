// The editor's lines for what follows its reader, and other people's places on them.

import { type EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view'
import { registerFile, type LineMark } from '@renderer/stores/reading-places'

const setMarks = StateEffect.define<readonly LineMark[]>()

function decorate(state: EditorState, marks: readonly LineMark[]): DecorationSet {
  const byLine = new Map<number, LineMark[]>()
  for (const mark of marks) {
    if (mark.line <= state.doc.lines)
      byLine.set(mark.line, [...(byLine.get(mark.line) ?? []), mark])
  }
  return Decoration.set(
    [...byLine]
      .sort(([a], [b]) => a - b)
      .map(([line, here]) =>
        Decoration.line({
          class: 'cm-person-line',
          attributes: {
            style: `--person: ${here[0]!.color}`,
            'data-people': here.map(({ name }) => name).join(' · '),
          },
        }).range(state.doc.line(line).from),
      ),
  )
}

const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects)
      if (effect.is(setMarks)) return decorate(tr.state, effect.value)
    return tr.docChanged ? marks.map(tr.changes) : marks
  },
  provide: (field) => EditorView.decorations.from(field),
})

const theme = EditorView.theme({
  '.cm-person-line': { boxShadow: '-2px 0 0 var(--person)' },
  '.cm-person-line::after': {
    content: 'attr(data-people)',
    float: 'right',
    maxWidth: '10em',
    marginRight: '8px',
    overflow: 'hidden',
    color: 'color-mix(in srgb, var(--person) 55%, var(--text-primary))',
    fontFamily: 'var(--font-sans)',
    fontSize: '0.85em',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    pointerEvents: 'none',
  },
})

/** Offers the editor's lines while it is on screen; `path` is the file's as its tab names it. */
export function offerLines(editor: EditorView, projectPath: string, path: string): () => void {
  const { scrollDOM } = editor
  // From the document's own top, which is below the scroller's by what stands above the lines.
  const heightAt = (): number =>
    Math.max(0, scrollDOM.getBoundingClientRect().top - editor.documentTop)
  // A line of which only the last pixel shows is not the first.
  const top = (): number =>
    editor.state.doc.lineAt(editor.lineBlockAtHeight(heightAt() + 1.5).from).number
  return registerFile(projectPath, path, {
    scroller: scrollDOM,
    top,
    line() {
      const at = editor.lineBlockAt(editor.state.selection.main.head)
      const from = heightAt()
      const inView = at.top >= from - 1 && at.bottom <= from + scrollDOM.clientHeight
      return inView ? editor.state.doc.lineAt(at.from).number : top()
    },
    distanceTo(line) {
      const { doc } = editor.state
      const at = editor.lineBlockAt(doc.line(Math.min(Math.max(1, line), doc.lines)).from).top
      const { scrollTop, scrollHeight, clientHeight } = scrollDOM
      if (line <= 1) return -scrollTop
      const by = at + editor.documentTop - scrollDOM.getBoundingClientRect().top
      return Math.min(by, scrollHeight - clientHeight - scrollTop)
    },
    mark(marks) {
      if (marks.length === 0 && !editor.state.field(marksField, false)) return
      const effects: StateEffect<unknown>[] = [setMarks.of(marks)]
      if (!editor.state.field(marksField, false)) {
        effects.unshift(StateEffect.appendConfig.of([marksField, theme]))
      }
      editor.dispatch({ effects })
    },
  })
}
