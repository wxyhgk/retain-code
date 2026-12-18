// A finished reply folded to fewer words by rules alone, always in the agent's own words.
//
// After RetainNote's packages/answer-text (MIT, Copyright (c) Peng Yu Yan), which is derived from
// TextFold (Apache-2.0, Copyright 2026 Xia Chen, https://github.com/chenxiachan/textfold). Changed
// from both: rewritten as cuts in the reply's source found with Lezer's Markdown parser, with two
// folded levels instead of five and no model; quotes stay whole, and so does anything that holds
// code, a table, a formula or a picture; the last paragraph never folds into the ones before it.

import { GFM, parser, type MarkdownConfig } from '@lezer/markdown'
import { fenceBracketMath } from './markdown/maths'

/** `full` as written; `key` the point of each paragraph and the sentence after it; `brief` the point. */
export type FoldLevel = 'full' | 'key' | 'brief'
export const FOLD_LEVELS: readonly FoldLevel[] = ['full', 'key', 'brief']

/** The least a reply says, in English words, to be offered folded, and the least a fold hides. */
const LONG_REPLY = 150
const WORTH_HIDING = 0.25
/** Under this many words a sentence is a label rather than a point. */
const LABEL_WORDS = 4

/** A `$$` block, whose lines Markdown alone would read as text or lists. */
const mathBlock: MarkdownConfig = {
  defineNodes: [{ name: 'MathBlock', block: true }],
  parseBlock: [
    {
      name: 'MathBlock',
      before: 'FencedCode',
      parse(cx, line) {
        if (!line.text.startsWith('$$', line.pos)) return false
        const from = cx.lineStart + line.pos
        const base = line.baseIndent
        let to = cx.lineStart + line.text.length
        let closed = /\$\$.*\$\$\s*$/.test(line.text)
        // Left open, it ends with the list item or quote that holds it.
        while (cx.nextLine() && !closed && line.baseIndent >= base) {
          to = cx.lineStart + line.text.length
          closed = line.text.trimEnd().endsWith('$$')
        }
        cx.addElement(cx.elt('MathBlock', from, to))
        return true
      },
      endLeaf: (_cx, line) => line.text.startsWith('$$', line.pos),
    },
  ],
}
const markdown = parser.configure([GFM, mathBlock])
type SyntaxNode = ReturnType<typeof markdown.parse>['topNode']

/** A stretch of the source left out, and what stands in its place. */
interface Cut {
  from: number
  to: number
  insert: string
}

// The wide characters of Chinese and Japanese, their stops, and what may close a sentence.
const WIDE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff66-\uff9f]/g
const WIDE_END = /[\u3000-\u9fff\uff00-\uffef]$/
const WIDE_STOP = /[\u3002\uff01\uff1f]+[)"'\u201d\u2019\u300d\u300f\uff09\u3011\]]*/y
const STOP = /[.!?]+[*_~)"'\u201d\u2019\]]*(?=\s|$)/y
const ABBREVIATION =
  /(?:\b(?:e\.g|i\.e|etc|vs|cf|al|approx|dr|mr|ms|fig|eq|ref|no|ch|sec)|^\s*\d+)\.$/i

/** What a sentence never ends in: code, a formula, an escape, a link or a picture, an address. */
const WHOLE =
  /(`+)[^]*?[^`]\1(?!`)|\$(?=\S)[^$\n`]*?\S\$(?!\d)|\\\([^]+?\\\)|\\[^]|!?\[(?:[^[\]\\]|\\.|\[[^\]]*\])*\]\((?:[^()]|\([^()]*\))*\)|<[a-z][\w+.-]*:[^\s<>]*>|https?:\/\/[^\s<>\u3000-\u9fff\uff00-\uffef]*[^\s<>.,;:!?)\u3000-\u9fff\uff00-\uffef]/iy

const marksIn = (text: string, mark: string): number =>
  text.replace(/`+[^`]*`+/g, '').split(mark).length - 1

/** A paragraph's sentences as ranges of it. Replies keep their line breaks, so a line ends one too. */
function sentencesOf(text: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = []
  let from = 0
  const end = (to: number): void => {
    const said = text.slice(from, to)
    const lead = said.length - said.trimStart().length
    if (said.trim()) out.push({ from: from + lead, to: from + said.trimEnd().length })
    from = to
  }
  for (let i = 0; i < text.length;) {
    const char = text[i]!
    if ('`$\\[!<hH'.includes(char)) {
      WHOLE.lastIndex = i
      if (WHOLE.test(text)) {
        i = WHOLE.lastIndex
        continue
      }
    }
    if (char === '\n') {
      // Prose wrapped at a column goes on in lower case.
      if (!/^\s*\p{Ll}/u.test(text.slice(i + 1, i + 40))) end(i)
      i++
      continue
    }
    WIDE_STOP.lastIndex = i
    if (WIDE_STOP.test(text)) {
      i = WIDE_STOP.lastIndex
      // Marks after the stop close this sentence's emphasis, or open the next one's.
      const run = /^(?:\*\*|~~)/.exec(text.slice(i))?.[0]
      if (run && marksIn(text.slice(0, i), run) % 2 === 1) i += run.length
      end(i)
      continue
    }
    STOP.lastIndex = i
    if (STOP.test(text) && !ABBREVIATION.test(text.slice(from, i + 1))) {
      i = STOP.lastIndex
      end(i)
      continue
    }
    i++
  }
  end(text.length)
  return out
}

/** A sentence as read, its links' addresses and its marks taken off. */
const plain = (text: string): string =>
  text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`~]/g, '')
    .trim()

// A whole sentence an agent says around its answer: "Sure!", "Here's what I found:", "Hope this
// helps." and their Chinese, as "OK", "of course", "below is ...:" and "hope this helps".
const OPENING =
  /^(?:(?:sure|of course|certainly|absolutely|great question|okay|ok|got it)[!.,\s]*|(?:here(?:'s| is| are)|let me (?:explain|walk you through))\b[^.!?]{0,80}:|(?:\u597d\u7684|\u5f53\u7136(?:\u53ef\u4ee5)?|\u6ca1\u95ee\u9898|\u660e\u767d\u4e86?|\u6536\u5230)[\uff01!\u3002\uff0c,\s]*|(?:\u4e0b\u9762|\u4ee5\u4e0b|\u63a5\u4e0b\u6765)[^\u3002\uff01\uff1f]{0,30}[\uff1a:])$/i
const CLOSING =
  /^(?:(?:i )?hope (?:this|that|it) helps|let me know if|feel free to|don't hesitate to|\u5e0c\u671b(?:\u8fd9\u4e9b?|\u4ee5\u4e0a)?[^\u3002]{0,6}\u5e2e\u52a9|\u5982\u679c(?:\u4f60|\u60a8)?\u8fd8?\u6709[^\u3002]{0,8}(?:\u95ee\u9898|\u7591\u95ee))/i

// A Chinese paragraph often opens with its condition and reaches its point after it.
const CLAIM = new RegExp(
  [
    '\u56e0\u6b64', // therefore
    '\u6240\u4ee5', // so
    '\u5e94\u8be5', // should
    '\u5fc5\u987b', // must
    '\u8bf4\u660e', // shows
    '\u610f\u5473\u7740', // means
    '\u5728\u4e8e', // lies in
    '\u800c\u662f', // but rather
    '\u539f\u56e0\u662f', // the reason is
    '\u662f\u56e0\u4e3a', // is because
    '\u5173\u952e', // the key
    '\u7ed3\u8bba', // the conclusion
  ].join('|'),
)
// If, when, although, since and as; and it, this, that, the and the above, which lean on what came
// before.
const CONDITION =
  /^(?:\u5982\u679c|\u5047\u5982|\u5f53|\u867d\u7136|\u5c3d\u7ba1|\u7531\u4e8e|\u968f\u7740)/
const LEANING = /^(?:\u5b83|\u8fd9|\u90a3|\u8be5|\u6b64|\u5176|\u4e0a\u8ff0|\u4ee5\u4e0a)/

/** Which of a paragraph's first sentences reads most like its point: in English, the first. */
function pointAt(sentences: readonly string[]): number {
  const all = sentences.join('')
  if ((all.match(WIDE)?.length ?? 0) < all.length / 5) return 0
  let best = 0
  let bestScore = -Infinity
  for (const [i, sentence] of sentences.slice(0, 4).entries()) {
    const said = plain(sentence)
    if (said.length < 10) continue
    let score = -0.6 * i
    if (CLAIM.test(said)) score += 3
    if (/[:\uff1a]./.test(said)) score += 1.5
    if (CONDITION.test(said)) score -= 2.5
    if (i > 0 && LEANING.test(said)) score -= 2.5
    if (score > bestScore) {
      best = i
      bestScore = score
    }
  }
  return best
}

const ellipsisAfter = (text: string): string => (WIDE_END.test(text) ? '\u2026' : ' \u2026')

const KEPT_WHOLE = /^(?:FencedCode|CodeBlock|Table|MathBlock|HTMLBlock|Image|Blockquote)$/

/** Whether a node holds something that is never left out. */
function holdsKept(node: SyntaxNode): boolean {
  let found = false
  node.cursor().iterate((each) => {
    if (KEPT_WHOLE.test(each.name)) found = true
    return !found
  })
  return found
}

const isList = (node: SyntaxNode): boolean =>
  node.name === 'BulletList' || node.name === 'OrderedList'

class Folder {
  readonly cuts: Cut[] = []
  private readonly sentences = new Map<number, { from: number; to: number }[]>()

  constructor(
    private readonly source: string,
    private readonly level: 'key' | 'brief',
  ) {}

  private text(node: SyntaxNode): string {
    return this.source.slice(node.from, node.to)
  }

  private sentencesIn(node: SyntaxNode): { from: number; to: number }[] {
    let found = this.sentences.get(node.from)
    if (!found) this.sentences.set(node.from, (found = sentencesOf(this.text(node))))
    return found
  }

  /** Leaves out `from` to `to`, said by an ellipsis unless the words before it end in one. */
  private drop(from: number, to: number, said: boolean): void {
    this.cuts.push({
      from,
      to,
      insert: said ? '' : ellipsisAfter(this.source.slice(Math.max(0, from - 1), from)),
    })
  }

  /** Cuts a paragraph to its point; whether an ellipsis now ends it, or null when nothing is left. */
  private paragraph(node: SyntaxNode, first = false, last = false): boolean | null {
    const text = this.text(node)
    // A footnote, or a paragraph with a picture or a formula of its own.
    if (text.startsWith('[^') || text.includes('$$') || holdsKept(node)) return false
    const ranges = this.sentencesIn(node)
    const said = ranges.map(({ from, to }) => text.slice(from, to))
    let start = 0
    let stop = said.length
    if (first) while (start < stop && OPENING.test(plain(said[start]!))) start++
    if (last) while (stop > start && CLOSING.test(plain(said[stop - 1]!))) stop--
    if (start === stop) {
      this.cuts.push({ from: node.from, to: node.to, insert: '' })
      return null
    }
    // A task's checkbox leads its first sentence.
    const point = node.name === 'Task' ? start : start + pointAt(said.slice(start, stop))
    // "**Config loading.**" is a label, so it takes what it labels along.
    const label = readingLength(said[point]!) < LABEL_WORDS ? 1 : 0
    const through = Math.min(stop, point + (this.level === 'key' ? 2 : 1) + label)
    if (point === 0 && through === said.length) return false
    const from = ranges[point]!.from
    const to = ranges[through - 1]!.to
    const marks = ['**', '~~']
    const opened = marks.filter((mark) => marksIn(text.slice(0, from), mark) % 2 === 1)
    const left = marks.filter((mark) => marksIn(text.slice(0, to), mark) % 2 === 1)
    if (from > 0) {
      const lead = point > start ? '\u2026 ' : ''
      this.cuts.push({ from: node.from, to: node.from + from, insert: lead + opened.join('') })
    }
    if (to === text.length) return false
    const more = through < stop
    const tail = left.reverse().join('') + (more ? ellipsisAfter(text.slice(0, to)) : '')
    // What the reply ends by asking always shows.
    if (more && last && /[?\uff1f][*_]*$/.test(said[stop - 1]!)) {
      const asked = ranges[stop - 1]!
      this.cuts.push({ from: node.from + to, to: node.from + asked.from, insert: `${tail} ` })
      this.cuts.push({ from: node.from + asked.to, to: node.to, insert: '' })
      return false
    }
    this.cuts.push({ from: node.from + to, to: node.to, insert: tail })
    return more
  }

  private item(item: SyntaxNode): void {
    let lead: SyntaxNode | null = null
    let said = false
    for (let node = item.firstChild; node; node = node.nextSibling) {
      if (!lead && (node.name === 'Paragraph' || node.name === 'Task')) {
        lead = node
        said = this.paragraph(node) ?? false
      } else if (isList(node) || node.name === 'Paragraph') {
        if (this.level === 'brief' && lead && !holdsKept(node)) {
          // Nothing may follow the line that closes a code block or a formula.
          this.drop(node.prevSibling!.to, node.to, said || node.prevSibling!.from !== lead.from)
          said = true
        } else if (isList(node)) this.list(node)
        else this.paragraph(node)
      }
    }
  }

  private list(list: SyntaxNode): void {
    const items = list.getChildren('ListItem')
    // One item hidden behind a mark is no shorter to read.
    const keep = this.level === 'brief' && items.length >= 5 ? 3 : items.length
    const rest = items.slice(keep)
    const hidden = rest.length > 0 && !rest.some(holdsKept)
    for (const item of hidden ? items.slice(0, keep) : items) this.item(item)
    if (!hidden) return
    const mark = rest[0]!.getChild('ListMark')!
    this.cuts.push({ from: mark.to, to: list.to, insert: ' \u2026' })
  }

  /** A paragraph of one sentence that leads into nothing after it. */
  private isRemark(node: SyntaxNode): boolean {
    return (
      node.name === 'Paragraph' &&
      this.sentencesIn(node).length === 1 &&
      !/[:\uff1a][*_]*$/.test(this.text(node)) &&
      !holdsKept(node)
    )
  }

  fold(top: SyntaxNode): void {
    const blocks: SyntaxNode[] = []
    for (let node = top.firstChild; node; node = node.nextSibling) blocks.push(node)
    const keep = this.level === 'key' ? 2 : 1
    for (let i = 0; i < blocks.length; i++) {
      const node = blocks[i]!
      if (isList(node)) this.list(node)
      if (node.name !== 'Paragraph') continue
      const said = this.paragraph(node, i === 0, i === blocks.length - 1)
      if (said === null) continue
      // Some models write a sentence to a paragraph: the first of a run stands for the others.
      let end = i + 1
      while (end < blocks.length - 1 && this.isRemark(blocks[end]!)) end++
      const shown = Math.min(end, i + keep)
      if (end > shown) {
        this.drop(blocks[shown - 1]!.to, blocks[end - 1]!.to, said && shown === i + 1)
        i = end - 1
      }
    }
  }
}

/** A reply's Markdown at a level. */
export function foldReply(reply: string, level: FoldLevel): string {
  if (level === 'full') return reply
  const source = fenceBracketMath(reply, false)
  const folder = new Folder(source, level)
  folder.fold(markdown.parse(source).topNode)
  let out = ''
  let at = 0
  for (const cut of folder.cuts.sort((a, b) => a.from - b.from || a.to - b.to)) {
    out += source.slice(at, cut.from) + cut.insert
    at = cut.to
  }
  return (out + source.slice(at)).trim()
}

/** How long a text takes to read, in English words: a wide character is read as 1/1.6 of one. */
function readingLength(text: string): number {
  const prose = text.replace(/^( {0,3})(`{3,}|~{3,})[^]*?^\1\2/gm, ' ')
  const wide = prose.match(WIDE)?.length ?? 0
  const words = prose.replace(WIDE, ' ').match(/[A-Za-z0-9][\w'\u2019-]*/g)?.length ?? 0
  return words + wide / 1.6
}

/** The share of a reply's words a level shows, or null when it hides too little to be a choice. */
export function foldedShare(replies: readonly string[], level: FoldLevel): number | null {
  if (level === 'full') return 1
  const all = replies.reduce((sum, reply) => sum + readingLength(reply), 0)
  const shown = replies.reduce((sum, reply) => sum + readingLength(foldReply(reply, level)), 0)
  return all > 0 && 1 - shown / all >= WORTH_HIDING ? shown / all : null
}

/** Whether a reply is long enough to be offered folded, and folds to less. */
export function foldable(replies: readonly string[]): boolean {
  // A cheap bound first: most replies are short, and this runs for each one shown.
  if (replies.reduce((sum, reply) => sum + reply.length, 0) < LONG_REPLY * 1.6) return false
  if (replies.reduce((sum, reply) => sum + readingLength(reply), 0) < LONG_REPLY) return false
  return foldedShare(replies, 'brief') !== null
}
