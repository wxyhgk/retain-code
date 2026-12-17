// An energy diagram's text as a list of its lines, so that an edit rewrites only its own line and
// every other stays as it is. The format is the `energy` block of RetainNote, MIT, (c) 2026 Peng Yu
// Yan: https://github.com/wxyhgk/retain-note
//
//   title: Hydrolysis
//   y: dG / kcal/mol
//   # Stepwise
//   Reactants 0
//   TS1 12.3
//   Products -15.2
//
// A `#` line starts another path. A level is its name and then its energy, which is `?` while it is
// not known; what follows as `@path` is kept.

const NUMBER = /^[+\-−–]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+\-−–]?\d+)?$/
const OPTION = /^(y|title)\s*[:：]\s*(.*)$/i
const REFERENCE = /\s+@\S+$/

/** The number an energy is written as, or null for none. */
export function energyValue(written) {
  if (!NUMBER.test(written)) return null
  const value = Number(written.replace(/[−–]/g, '-'))
  return Number.isFinite(value) ? value : null
}

/** Whether a level may have this name: no line of another kind starts so. */
export const isLevelName = (name) => !name.startsWith('#') && !OPTION.test(name)

function readLine(text) {
  const line = text.trim()
  if (line === '') return { kind: 'blank' }
  const option = OPTION.exec(line)
  if (option) {
    return { kind: option[1].toLowerCase() === 'y' ? 'axis' : 'title', value: option[2] }
  }
  if (line.startsWith('#')) return { kind: 'path', name: line.replace(/^#+/, '').trim() }
  const reference = REFERENCE.exec(line)?.[0] ?? ''
  const words = line.slice(0, line.length - reference.length)
  const [, name, last] = /^(.*\S)\s+(\S+)$/.exec(words) ?? []
  if (last === '?') return { kind: 'level', name, energy: '', reference }
  if (energyValue(last ?? '') !== null) return { kind: 'level', name, energy: last, reference }
  // A line that is no level is one without an energy, which shows it and lets it be mended.
  return energyValue(words) === null
    ? { kind: 'level', name: words, energy: '', reference }
    : { kind: 'level', name: '', energy: words, reference }
}

function writeLine(line) {
  if (line.kind === 'axis') return `y: ${line.value}`.trim()
  if (line.kind === 'title') return `title: ${line.value}`.trim()
  if (line.kind === 'path') return `# ${line.name}`.trim()
  if (line.name === '' && line.energy === '') return line.reference.trim()
  return `${line.name} ${line.energy || '?'}`.trim() + line.reference
}

/** The lines of a diagram's text, each with how it is written and the line break after it. */
export function readEnergyText(source) {
  const parts = source.split(/(\r\n|\r|\n)/)
  const lines = []
  for (let i = 0; i < parts.length; i += 2) {
    const end = parts[i + 1] ?? ''
    if (end === '' && parts[i] === '') continue
    lines.push({ ...readLine(parts[i]), text: parts[i], end })
  }
  return lines
}

export const writeEnergyText = (lines) => lines.map(({ text, end }) => text + end).join('')

/** Changes a line, which is then written anew. */
export function changeLine(line, patch) {
  Object.assign(line, patch)
  line.text = writeLine(line)
}

/** Puts a new line at `index` and gives it back. */
export function insertLine(lines, index, what) {
  const lineBreak = lines.find(({ end }) => end !== '')?.end ?? '\n'
  const line = { reference: '', ...what, end: lineBreak }
  line.text = writeLine(line)
  const before = lines[index - 1]
  // The file's last line has no break of its own when the file ends without one.
  if (before?.end === '') [before.end, line.end] = [lineBreak, '']
  lines.splice(index, 0, line)
  return line
}

/** The paths in order: the line that names each, null for levels before any, and its levels. */
export function pathsOf(lines) {
  const paths = []
  for (const line of lines) {
    if (line.kind === 'path') paths.push({ heading: line, levels: [] })
    else if (line.kind === 'level') {
      if (paths.length === 0) paths.push({ heading: null, levels: [] })
      paths.at(-1).levels.push(line)
    }
  }
  return paths
}

/** What an option says: the last of its lines counts. */
export const optionLine = (lines, kind) => lines.findLast((line) => line.kind === kind)
