// Reads the structure files into records: a molecule each, with the frames of a trajectory.
import { parseCube, parseFchk, parseMol } from '../vendor/fast-mol.mjs'
import { ELEMENT_SYMBOLS, elementSymbol } from './chem.mjs'

/** A file that cannot be shown for a reason the page has a text for. */
export class UnreadableError extends Error {
  /** @param {string} key */
  constructor(key) {
    super(key)
    this.key = key
  }
}

const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?`
const number = (text) => Number(text.replace(/[dD]/, 'e'))

/** The coordinates of atoms in a row, as the viewer takes them. */
export const coordinatesOf = (atoms) => Float32Array.from(atoms.flatMap(({ x, y, z }) => [x, y, z]))

/** The atoms of a frame, for what compares or counts them. */
export const atomsOf = (symbols, frame) =>
  symbols.map((symbol, index) => ({
    symbol,
    x: frame[index * 3],
    y: frame[index * 3 + 1],
    z: frame[index * 3 + 2],
  }))

function symbolOf(written) {
  if (/^\d+$/.test(written)) return ELEMENT_SYMBOLS[Number(written)] ?? null
  const letters = /^[A-Za-z]{1,2}/.exec(written)?.[0]
  return letters ? elementSymbol(letters) : null
}

// Only the forms of programs that write hartree: xtb, ORCA and CREST, whose comment is the energy
// alone. A bare number counts only as a total energy can look, not as the number of a frame.
const ENERGY = [
  new RegExp(String.raw`energy:\s*(${NUMBER})`),
  new RegExp(String.raw`\bE\s+(-${NUMBER})`),
  new RegExp(String.raw`^\s*(-\d+\.\d+)\b`),
]

function energyOf(comment) {
  for (const pattern of ENERGY) {
    const found = pattern.exec(comment)
    if (found) return number(found[1])
  }
  return null
}

// After RetainNote's parseXyzFrames, MIT, (c) 2026 Peng Yu Yan:
// https://github.com/wxyhgk/retain-note
function readXyz(text) {
  const lines = text.split(/\r?\n/)
  const frames = []
  let index = 0
  let cutOff = false
  while (index < lines.length) {
    const count = lines[index].trim()
    if (!count) {
      index += 1
      continue
    }
    if (!/^\d+$/.test(count)) break
    const atoms = []
    for (const line of lines.slice(index + 2, index + 2 + Number(count))) {
      const [written, ...values] = line.trim().split(/\s+/)
      const [x, y, z] = values.slice(0, 3).map(number)
      const symbol = symbolOf(written)
      if (!symbol || ![x, y, z].every(Number.isFinite)) break
      atoms.push({ symbol, x, y, z })
    }
    // The file of a job that still runs may end inside a frame.
    cutOff = atoms.length < Number(count)
    if (cutOff || atoms.length === 0) break
    const comment = (lines[index + 1] ?? '').trim()
    frames.push({ atoms, comment, energy: energyOf(comment) })
    index += 2 + atoms.length
  }
  if (frames.length === 0) throw new UnreadableError('noAtoms')
  const key = ({ atoms }) => atoms.map(({ symbol }) => symbol).join(' ')
  const trajectory = frames.every((frame) => key(frame) === key(frames[0]))
  const recordOf = (list) => ({
    title: list[0].comment,
    symbols: list[0].atoms.map(({ symbol }) => symbol),
    frames: list.map(({ atoms }) => coordinatesOf(atoms)),
    energies: list.map(({ energy }) => energy),
  })
  return {
    records: trajectory ? [recordOf(frames)] : frames.map((frame) => recordOf([frame])),
    cutOff,
  }
}

const recordOfStructure = ({ symbols, frames, bonds, comments }) => ({
  title: comments[0] ?? '',
  symbols,
  frames,
  bonds,
  energies: [],
})

function readMol(text) {
  const records = text
    .split(/^\$\$\$\$[^\S\n]*$/m)
    .map((record) => record.replace(/^\r?\n/, ''))
    .filter((record) => record.trim() !== '')
  if (records.length === 0) throw new UnreadableError('noAtoms')
  return { records: records.map((record) => recordOfStructure(parseMol(record))) }
}

function readFchk(text) {
  const structure = parseFchk(text)
  const value = (label) => {
    const found = new RegExp(String.raw`^${label}\s+[IR]\s+(${NUMBER})`, 'm').exec(text)
    return found ? number(found[1]) : null
  }
  return {
    records: [recordOfStructure(structure)],
    modes: structure.modes ?? [],
    route: (text.split(/\r?\n/, 2)[1] ?? '').trim().replace(/\s+/g, ' '),
    charge: value('Charge'),
    multiplicity: value('Multiplicity'),
    energy: value('SCF Energy'),
  }
}

// After RetainNote's gaussianToXyz, MIT, (c) 2026 Peng Yu Yan:
// https://github.com/wxyhgk/retain-note
function readGaussianInput(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^\s*[+-]?\d+[\s,]+\d+(?:[\s,]+[+-]?\d+)*\s*$/.test(line))
  if (start < 0) throw new UnreadableError('noCharge')
  const atoms = []
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) break
    const [written, ...rest] = line.trim().replaceAll(',', ' ').split(/\s+/)
    // A freeze code may stand before the coordinates and a layer of ONIOM after them.
    const values = rest.filter((value) => new RegExp(`^${NUMBER}$`).test(value))
    const at = values.findIndex((value) => /[.]/.test(value))
    const [x, y, z] = values.slice(Math.max(at, 0), Math.max(at, 0) + 3).map(number)
    const symbol = symbolOf(written)
    if (!symbol || z === undefined) throw new UnreadableError('zMatrix')
    atoms.push({ symbol, x, y, z })
  }
  if (atoms.length === 0) throw new UnreadableError('noAtoms')
  const route = /^\s*#[\s\S]*?(?=\r?\n\s*\r?\n)/m.exec(text)?.[0].trim().replace(/\s+/g, ' ')
  const [charge, multiplicity] = lines[start].trim().split(/[\s,]+/)
  return {
    records: [
      {
        title: '',
        symbols: atoms.map(({ symbol }) => symbol),
        frames: [coordinatesOf(atoms)],
        energies: [],
      },
    ],
    route: route ?? '',
    charge: Number(charge),
    multiplicity: Number(multiplicity),
  }
}

function readCube(text) {
  const cube = parseCube(text)
  return {
    records: [
      {
        title: cube.comments.join(' ').trim(),
        symbols: cube.atoms.map(({ symbol }) => symbol),
        frames: [coordinatesOf(cube.atoms)],
        energies: [],
      },
    ],
    cube: text,
  }
}

const READERS = {
  xyz: readXyz,
  mol: readMol,
  sdf: readMol,
  fchk: readFchk,
  fch: readFchk,
  gjf: readGaussianInput,
  com: readGaussianInput,
  cube: readCube,
  cub: readCube,
}

/** Reads a structure file by the extension of its name. */
export function readStructure(name, text) {
  const read = READERS[name.toLowerCase().replace(/^.*\./, '')] ?? readXyz
  return read(text)
}
