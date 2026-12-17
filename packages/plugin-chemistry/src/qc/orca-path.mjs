// From RetainNote, MIT, (c) 2026 Peng Yu Yan: https://github.com/wxyhgk/retain-note
import { NUMBER, lastLine, linesOf, toNumber } from './common.mjs'

const cartesianTitle = /^CARTESIAN COORDINATES \(ANGSTROEM\)/u
const optimizationCycle = /\bGEOMETRY OPTIMIZATION CYCLE\s+(\d+)\s/u
const optimizationEnd =
  /THE OPTIMIZATION HAS CONVERGED|The optimization did not converge|FINAL ENERGY EVALUATION AT THE STATIONARY POINT|ORCA TERMINATED/u
const scanStep = /\bRELAXED SURFACE SCAN STEP\s+\d+\b/u
const ircSummary = /\bIRC PATH SUMMARY\b/u
const finalEnergy = new RegExp(String.raw`^FINAL SINGLE POINT ENERGY\s+(${NUMBER})`, 'u')
const scanCoordinate = new RegExp(
  String.raw`^\s*\*\s*(Bond|Angle|Dihedral)\s*\(([\d,\s]+)\)\s*:\s*(${NUMBER})`,
  'u',
)
const ircRow = new RegExp(
  String.raw`^\s*(\d+)\s+(${NUMBER})\s+${NUMBER}\s+${NUMBER}\s+${NUMBER}\s*(<= TS)?\s*$`,
  'u',
)
const trajectoryEnergy = new RegExp(
  String.raw`^Coordinates from ORCA-job .* E\s+(${NUMBER})\s*$`,
  'u',
)

/** @param {string[]} lines
 * @param {number} start
 * @param {number} [count]
 * @returns {import('./qc.mjs').Atom[] | null} */
export function cartesianAtomsAt(lines, start, count) {
  const atoms = []
  for (
    let index = start;
    index < lines.length && (count === undefined || atoms.length < count);
    index += 1
  ) {
    const [symbol, ...coordinates] = lines[index].trim().split(/\s+/u)
    if (!symbol) break
    if (!/^[A-Z][a-z]?$/u.test(symbol) || coordinates.length !== 3) return null
    const [x, y, z] = coordinates.map(toNumber)
    if (x === null || y === null || z === null) return null
    atoms.push({ symbol, x, y, z })
  }
  return atoms.length && (count === undefined || atoms.length === count) ? atoms : null
}

/** ORCA prints the IRC energy summary, but writes geometries to its XYZ companion. */
function ircPath(lines, trajectory) {
  if (!trajectory) return null
  const start = lines.findIndex((line) => ircSummary.test(line))
  if (start < 0) return null
  const structure = lastLine(lines, cartesianTitle, start)
  const reference = structure < 0 ? null : cartesianAtomsAt(lines, structure + 2)
  const summary = []
  let origin = -1
  for (let index = start + 1; index < lines.length; index += 1) {
    const row = ircRow.exec(lines[index])
    if (!row) {
      if (summary.length) break
      continue
    }
    if (Number(row[1]) !== summary.length + 1) return null
    if (row[3]) {
      if (origin >= 0) return null
      origin = summary.length
    }
    summary.push(toNumber(row[2]))
  }
  if (origin < 0 || summary.length < 2) return null
  const frames = linesOf(trajectory)
  const points = []
  let cursor = 0
  while (cursor < frames.length) {
    if (!frames[cursor].trim()) {
      cursor += 1
      continue
    }
    const count = Number(frames[cursor])
    if (!Number.isSafeInteger(count) || count < 1 || count > frames.length - cursor - 2) return null
    const energy = toNumber(trajectoryEnergy.exec(frames[cursor + 1])?.[1])
    const atoms = cartesianAtomsAt(frames, cursor + 2, count)
    const point = points.length
    const expected = summary[point]
    // XYZ energies carry more digits than the printed summary. Match each at the latter's precision.
    if (energy === null || !atoms || expected == null || Math.abs(energy - expected) > 0.00000051)
      return null
    const atomOrder = reference ?? points[0]?.atoms
    if (
      atomOrder &&
      (atoms.length !== atomOrder.length ||
        atoms.some((atom, index) => atom.symbol !== atomOrder[index].symbol))
    )
      return null
    points.push({ x: point - origin, energy, atoms })
    cursor += count + 2
  }
  return points.length === summary.length ? { kind: 'irc', coordinate: 'IRC step', points } : null
}

/** @param {string[]} lines
 * @param {string[]} jobs
 * @param {string | undefined} trajectory
 * @returns {import('./qc.mjs').QcPath | null} */
export function orcaPath(lines, jobs, trajectory) {
  if (jobs.includes('scan') && lines.some((line) => scanStep.test(line))) return scanPath(lines)
  if (jobs.includes('irc')) {
    const irc = ircPath(lines, trajectory)
    if (irc) return irc
  }
  if (!jobs.includes('opt')) return null
  const points = []
  let step = null
  let atoms = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const cycle = optimizationCycle.exec(line)
    if (cycle) {
      step = Number(cycle[1])
      atoms = null
    }
    if (optimizationEnd.test(line) && points.length) break
    if (step === null) continue
    if (cartesianTitle.test(line)) atoms = cartesianAtomsAt(lines, index + 2)
    const energy = toNumber(finalEnergy.exec(line)?.[1])
    if (energy === null) continue
    if (atoms) points.push({ x: step, energy, atoms })
    step = null
  }
  return points.length ? { kind: 'opt', coordinate: null, points } : null
}

function scanPath(lines) {
  const points = []
  const axes = new Set()
  let coordinates = []
  let atoms = null
  let atStationaryPoint = false
  let inScan = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (scanStep.test(line)) {
      inScan = true
      coordinates = []
      atoms = null
      atStationaryPoint = false
    }
    if (!inScan) continue
    const position = scanCoordinate.exec(line)
    if (position && !atStationaryPoint) {
      const [type, indexes] = [
        position[1],
        position[2]
          .trim()
          .split(/\s*,\s*/u)
          .map((value) => Number(value) + 1),
      ]
      const symbol = { Bond: 'B', Angle: 'A', Dihedral: 'D' }[type]
      axes.add(
        symbol + '(' + indexes.join(',') + ')' + (type === 'Bond' ? ' (\u00c5)' : ' (\u00b0)'),
      )
      coordinates.push(toNumber(position[3]))
    }
    if (/FINAL ENERGY EVALUATION AT THE STATIONARY POINT/u.test(line)) atStationaryPoint = true
    if (!atStationaryPoint) continue
    if (cartesianTitle.test(line)) atoms = cartesianAtomsAt(lines, index + 2)
    const energy = toNumber(finalEnergy.exec(line)?.[1])
    if (energy === null) continue
    if (atoms) points.push({ x: coordinates.length === 1 ? coordinates[0] : null, energy, atoms })
    inScan = false
  }
  if (!points.length) return null
  const coordinate = axes.size === 1 ? [...axes][0] : null
  if (!coordinate) for (const point of points) point.x = null
  return { kind: 'scan', coordinate, points }
}
