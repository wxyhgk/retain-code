// A snapshot's file: one HTML page with everything in it. It runs no script and may load nothing,
// which its own policy says as well, so whatever slipped into it would still do nothing.

import { sha256 } from '@noble/hashes/sha2.js'
import type { SnapshotPart } from '@shared/snapshot'
import { drawCode, drawDiagram, drawMath } from './draw'
import { escapeHtml, markdownPieces } from './markdown'
import { snapshotStyle } from './style'
import type { SnapshotPictures } from './pictures'

/** The words of the file in the interface language, by their key under `snapshot.page`. */
export type PageWord = (key: string, values?: Record<string, string | number>) => string

export interface PageTools {
  word: PageWord
  time: (at: number) => string
  pictures: Pick<SnapshotPictures, 'url'>
}

export interface PageFacts {
  title: string
  language: string
  /** The agent, the model and the dates, in one line. */
  facts: readonly string[]
}

const SPACE = /^\s*$/

async function markdownHtml(
  markdown: string,
  from: 'reply' | 'message',
  { word }: PageTools,
): Promise<string> {
  const drawn: string[] = []
  for (const piece of markdownPieces(markdown, from)) {
    if (typeof piece === 'string') drawn.push(piece)
    else if (piece.type === 'math') drawn.push(drawMath(piece.tex, piece.display))
    else if (piece.type === 'picture') {
      const { name } = piece
      const text = name ? word('pictureNamed', { name }) : word('picture')
      drawn.push(`<span class="note">[${escapeHtml(text)}]</span>`)
    } else if (piece.language === 'mermaid') {
      drawn.push(await drawDiagram(piece.code, word('diagram')))
    } else drawn.push(await drawCode(piece.code, piece.language))
  }
  return drawn.join('')
}

const note = (text: string): string => `<p class="note">${escapeHtml(text)}</p>`

type Said = Extract<SnapshotPart, { kind: 'message' | 'reply' }>

async function saidHtml(part: Said, tools: PageTools): Promise<string> {
  const { word } = tools
  const markdown = SPACE.test(part.markdown)
    ? ''
    : await markdownHtml(part.markdown, part.kind, tools)
  const images: string[] = []
  for (const image of part.images) {
    const url = await tools.pictures.url(image)
    const alt = escapeHtml(image.name || word('picture'))
    images.push(
      url && /^data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+$/.test(url)
        ? `<figure class="photo"><img alt="${alt}" src="${url}"></figure>`
        : note(image.name ? word('pictureLeftNamed', { name: image.name }) : word('pictureLeft')),
    )
  }
  const files =
    part.files.length > 0 ? note(word('files', { names: part.files.join(word('comma')) })) : ''
  if (part.kind === 'reply') return `<div class="reply">${markdown}${images.join('')}${files}</div>`
  const at = part.at === null ? '' : `<time>${escapeHtml(tools.time(part.at))}</time>`
  const who = `<p class="who"><span>${escapeHtml(word(`from.${part.from}`))}</span>${at}</p>`
  return `<article class="ask">${who}${markdown}${images.join('')}${files}</article>`
}

type Step = Extract<SnapshotPart, { kind: 'step' }>

function stepHtml(step: Step, { word }: PageTools): string {
  const target = step.target.replace(/\s+/g, ' ').trim()
  const label = step.step === 'other' ? '' : `${escapeHtml(word(`step.${step.step}`))} `
  const state =
    step.state === 'done'
      ? ''
      : ` <span class="bad">${escapeHtml(word(`state.${step.state}`))}</span>`
  const summary = `${label}<code>${escapeHtml(target)}</code>${state}`
  const command = step.step === 'run' && step.target.includes('\n') ? step.target : ''
  const inside = [command, step.input, step.output]
    .filter((text) => !SPACE.test(text))
    .map((text) => `<pre class="wrap">${escapeHtml(text)}</pre>`)
  if (step.cut) inside.push(note(word(step.output === '' ? 'secretFile' : 'cut')))
  if (inside.length === 0) return `<p class="note">${summary}</p>`
  return `<details><summary>${summary}</summary>${inside.join('')}</details>`
}

const LINE_CLASS: Record<string, string> = { '+': 'add', '-': 'del', '@': 'at' }

type Change = Extract<SnapshotPart, { kind: 'change' }>

/** Longer changes start folded, so that the answers stay in sight. */
const OPEN_LINES = 60

function changeHtml(change: Change, { word }: PageTools): string {
  const lines = change.patch === '' ? [] : change.patch.split('\n')
  const body = lines
    .map((line) => {
      const name = LINE_CLASS[line[0] ?? '']
      return `<span${name ? ` class="${name}"` : ''}>${escapeHtml(line)}</span>`
    })
    .join('')
  const counts =
    ` <span class="plus">+${change.added}</span> <span class="minus">-${change.removed}</span>` +
    (change.deleted ? ` ${escapeHtml(word('deleted'))}` : '')
  const left = change.left ? note(word(change.left === 'secret' ? 'secretFile' : 'cut')) : ''
  const open = lines.length > 0 && lines.length <= OPEN_LINES ? ' open' : ''
  return (
    `<details${open}><summary><code>${escapeHtml(change.path)}</code>${counts}</summary>` +
    `${body ? `<pre><code>${body}</code></pre>` : ''}${left}</details>`
  )
}

/** One turn's HTML; steps that follow each other are folded into one. */
export async function turnHtml(parts: readonly SnapshotPart[], tools: PageTools): Promise<string> {
  const { word } = tools
  let html = ''
  let steps: string[] = []
  let changes: string[] = []
  const flush = (): void => {
    if (steps.length > 0) {
      const summary = escapeHtml(word('steps', { count: steps.length }))
      html += `<details class="steps"><summary>${summary}</summary>${steps.join('')}</details>`
    }
    if (changes.length > 0) html += `<section class="changes">${changes.join('')}</section>`
    steps = []
    changes = []
  }
  for (const part of parts) {
    if (part.kind === 'step') {
      steps.push(stepHtml(part, tools))
      continue
    }
    if (part.kind === 'change') {
      if (steps.length > 0) flush()
      changes.push(changeHtml(part, tools))
      continue
    }
    flush()
    if (part.kind === 'answers') {
      const rows = part.answers.map(
        ({ question, answer }) =>
          `<dt>${escapeHtml(question)}</dt><dd>${escapeHtml(answer ?? word('noAnswer'))}</dd>`,
      )
      html += `<dl class="reply">${rows.join('')}</dl>`
    } else html += await saidHtml(part, tools)
  }
  flush()
  return `<section class="turn">${html}</section>`
}

export function pageHtml(
  { title, language, facts }: PageFacts,
  turns: readonly string[],
  word: PageWord,
): string {
  const style = snapshotStyle()
  const hash = btoa(String.fromCharCode(...sha256(new TextEncoder().encode(style))))
  const policy =
    `default-src 'none'; img-src data:; style-src 'sha256-${hash}'; ` +
    `base-uri 'none'; form-action 'none'`
  const name = escapeHtml(title)
  return [
    '<!doctype html>',
    `<html lang="${escapeHtml(language)}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="robots" content="noindex">',
    `<title>${name}</title>`,
    `<style>${style}</style>`,
    '</head>',
    '<body>',
    '<main>',
    `<header><h1>${name}</h1><p class="facts">${facts.map(escapeHtml).join(' \u00b7 ')}</p></header>`,
    ...turns,
    `<footer>${escapeHtml(word('footer'))}</footer>`,
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
