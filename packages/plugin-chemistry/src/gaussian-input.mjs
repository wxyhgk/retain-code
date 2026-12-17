// Where the parts of a Gaussian input lie in its text, so that an edit replaces one of them and
// leaves every other character alone.

const LINK = /^\s*--link1--\s*$/i
const CHARGE = /^(\s*)([+-]?\d+)([\s,]+)(\d+)(?=[\s,!]|$)(?:[\s,]+[+-]?\d+)*\s*(?:!.*)?$/
/** The route says that title, charge and geometry all come from the checkpoint file. */
const FROM_CHECKPOINT = /\ballch(?:ec)?k/i

const isBlank = (line) => line.text.trim() === ''
const isComment = (line) => line.text.trimStart().startsWith('!')

function linesOf(source) {
  const lines = []
  for (const { 0: text, index } of source.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    if (text === '') break
    const shown = text.replace(/[\r\n]+$/, '')
    lines.push({ text: shown, from: index, to: index + shown.length, next: index + text.length })
  }
  return lines
}

/** A part of the text, from its first line to the end of its last one. */
const part = (first, last) => ({ from: first.from, to: last.to })

function readJob(lines, start, end) {
  let at = start
  while (at < end && (isBlank(lines[at]) || isComment(lines[at]) || /^\s*%/.test(lines[at].text))) {
    at += 1
  }
  if (at === end || !lines[at].text.trimStart().startsWith('#')) return { problem: 'noRoute' }
  const before = { from: lines[start].from, to: lines[at].from }
  const section = () => {
    const first = at
    while (at < end && !isBlank(lines[at])) at += 1
    return at > first ? part(lines[first], lines[at - 1]) : null
  }
  const job = { before, route: section(), title: null, charge: null, multiplicity: null }
  const written = lines.filter(({ from }) => from >= job.route.from && from < job.route.to)
  const rest = (index) => ({
    from: lines[index]?.from ?? lines[end - 1].next,
    to: lines[end - 1].next,
  })
  if (written.some(({ text }) => FROM_CHECKPOINT.test(text))) return { ...job, rest: rest(at) }
  at += 1
  job.title = section()
  if (!job.title) return { problem: 'noTitle' }
  at += 1
  while (at < end && isComment(lines[at])) at += 1
  const found = at < end ? CHARGE.exec(lines[at].text) : null
  if (!found) return { problem: 'noCharge' }
  const charge = lines[at].from + found[1].length
  const multiplicity = charge + found[2].length + found[3].length
  return {
    ...job,
    charge: { from: charge, to: charge + found[2].length },
    multiplicity: { from: multiplicity, to: multiplicity + found[4].length },
    rest: rest(at + 1),
  }
}

/**
 * The jobs of an input, each with the places of its parts: what stands before the route, the route,
 * the title, the charge, the multiplicity, and the rest, which is the geometry and what follows.
 * An input of another form gives the reason as `problem`.
 */
export function readGaussianInput(source) {
  const lines = linesOf(source)
  const jobs = []
  let start = 0
  for (let at = 0; at <= lines.length; at += 1) {
    if (at < lines.length && !LINK.test(lines[at].text)) continue
    // A last link with nothing after it starts no job.
    const empty = lines.slice(start, at).every(isBlank)
    if (!empty || jobs.length === 0) {
      const job = empty ? { problem: 'noRoute' } : readJob(lines, start, at)
      if (job.problem) return job
      jobs.push(job)
    } else if (at < lines.length) return { problem: 'noRoute' }
    start = at + 1
  }
  return { jobs }
}

export const textOf = (source, place) => source.slice(place.from, place.to)

/**
 * The input with the text of one part replaced, or null when it would then read as another input:
 * the number of jobs and every other part must stay as they were.
 */
export function replacePart(source, index, key, text) {
  const { jobs } = readGaussianInput(source)
  const place = jobs[index][key]
  const next = source.slice(0, place.from) + text + source.slice(place.to)
  const after = readGaussianInput(next).jobs
  if (after?.length !== jobs.length) return null
  const same = jobs.every((job, at) =>
    Object.keys(job).every((name) => {
      const now = after[at][name]
      if (!job[name] || !now) return job[name] === now
      return textOf(next, now) === (at === index && name === key ? text : textOf(source, job[name]))
    }),
  )
  return same ? next : null
}
