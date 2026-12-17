// From RetainNote, MIT, (c) 2026 Peng Yu Yan: https://github.com/wxyhgk/retain-note
import { ELEMENTS, NUMBER, toNumber } from './common.mjs'

const orientation = /^\s+(Input|Standard|Z-Matrix) orientation:/u
const scfEnergy = new RegExp(String.raw`^\s+SCF Done:\s+E\(\S+\)\s*=\s*(${NUMBER})`, 'u')
const netCoordinate = new RegExp(
  String.raw`^\s+NET REACTION COORDINATE UP TO THIS POINT\s*=\s*(${NUMBER})`,
  'u',
)
const endEnergy = new RegExp(String.raw`^\s+Corrected End Point Energy\s*=\s*(${NUMBER})`, 'u')
const scanDefinition = new RegExp(
  String.raw`^\s+!\s+\w+\s+([RAD]\([^)]*\))\s+${NUMBER}\s+Scan\s+!`,
  'u',
)
const scanValue = new RegExp(String.raw`^\s+!\s+\w+\s+([RAD]\([^)]*\))\s+(${NUMBER})\s`, 'u')
const correctedGeometry = /^\s+Cartesian Coordinates \(Ang\):/u
const ircPoint = /^\s+Point Number:\s+(\d+)\s+Path Number:/u
const ircBranch = /^\s+Point Number\s+(\d+) in (FORWARD|REVERSE) path direction\./u
const optimizerStep =
  /^\s+Step number\s+(\d+)(?:\s+out of a maximum of\s+\d+)(?:\s+on scan point\s+(\d+))?/u
const jobEnd = /^\s+(?:Link1:|Normal termination of Gaussian|Error termination)/u

/** A complete Gaussian orientation or IRC point table, in atom order. */
export function orientationAt(lines, at, width = 6) {
  const atoms = []
  for (let index = at + 5; index < lines.length; index += 1) {
    const cells = lines[index].trim().split(/\s+/u)
    if (/^-{5,}$/u.test(cells[0])) return atoms.length ? atoms : null
    if (
      cells.length !== width ||
      Number(cells[0]) !== atoms.length + 1 ||
      !/^-?\d+$/u.test(cells[1])
    )
      return null
    const [x, y, z] = cells.slice(-3).map(toNumber)
    if (x === null || y === null || z === null) return null
    atoms.push({ symbol: ELEMENTS[Number(cells[1])] ?? 'X', x, y, z })
  }
  return null
}

/** Prefer the input orientation for animation, which avoids symmetry-axis flips between steps. */
function readOrientation(line, lines, index, pending) {
  const kind = orientation.exec(line)?.[1]
  if (!kind || (kind !== 'Input' && pending.input)) return
  pending.atoms = orientationAt(lines, index)
  pending.input = kind === 'Input' && Boolean(pending.atoms)
}

function pendingPoint() {
  return { atoms: null, input: false, energy: null }
}

/** The TS is printed before the first point. A branch then reports each accepted
 * point with its corrected geometry and signed branch distance. */
function ircPath(lines) {
  const points = []
  let pending = pendingPoint()
  let direction = 1
  let step = null
  let completed = false
  let corrected = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (jobEnd.test(line) || /Summary of reaction path following/u.test(line)) {
      if (points.length || step !== null) break
      pending = pendingPoint()
      continue
    }
    readOrientation(line, lines, index, pending)
    const energy = toNumber(scfEnergy.exec(line)?.[1])
    if (energy !== null) pending.energy = energy
    const point = ircPoint.exec(line)
    if (point?.[1] === '0' && !points.length && pending.energy !== null && pending.atoms) {
      points.push({ x: 0, energy: pending.energy, atoms: pending.atoms })
    }
    const branch = ircBranch.exec(line)
    if (branch) {
      step = Number(branch[1])
      direction = branch[2] === 'REVERSE' ? -1 : 1
      pending = pendingPoint()
      completed = false
      corrected = null
    }
    if (step === null) continue
    if (point && Number(point[1]) === step) completed = true
    const correction = toNumber(endEnergy.exec(line)?.[1])
    if (correction !== null) corrected = correction
    if (completed && corrected !== null && correctedGeometry.test(line)) {
      pending.atoms = orientationAt(lines, index, 5)
      // The corrected coordinates and energy belong to each other.
      pending.energy = corrected
    }
    const coordinate = toNumber(netCoordinate.exec(line)?.[1])
    if (!completed || coordinate === null) continue
    if (pending.energy !== null && pending.atoms)
      points.push({
        x: direction * Math.abs(coordinate),
        energy: pending.energy,
        atoms: pending.atoms,
      })
    step = null
  }
  return points.length > 1
    ? { kind: 'irc', coordinate: null, points: points.sort((left, right) => left.x - right.x) }
    : null
}

/** @param {string[]} lines
 * @param {string[]} jobs
 * @returns {import('./qc.mjs').QcPath | null} */
export function gaussianPath(lines, jobs) {
  if (jobs.includes('irc')) return ircPath(lines)
  if (!jobs.includes('opt') && !jobs.includes('scan')) return null
  const points = []
  const scanPoints = []
  const scanned = new Set()
  let pending = pendingPoint()
  let currentScan = null
  let accepted = null
  let readingParameters = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (jobEnd.test(line)) {
      if (points.length || scanPoints.length) break
      pending = pendingPoint()
      scanned.clear()
      continue
    }
    const definition = scanDefinition.exec(line)
    if (definition) scanned.add(definition[1])
    readOrientation(line, lines, index, pending)
    const energy = toNumber(scfEnergy.exec(line)?.[1])
    if (energy !== null) pending.energy = energy
    const step = optimizerStep.exec(line)
    if (step) {
      const point =
        pending.atoms && pending.energy !== null
          ? { x: Number(step[1]), energy: pending.energy, atoms: pending.atoms }
          : null
      if (step[2]) {
        currentScan = point
        accepted = null
        readingParameters = false
      } else if (point) {
        points.push(point)
      }
      pending = pendingPoint()
    }
    if (!step && currentScan && /^\s+Optimization completed\./u.test(line)) {
      accepted = { ...currentScan, x: null }
      scanPoints.push(accepted)
      currentScan = null
    }
    if (accepted && /!\s+Optimized Parameters\s+!/u.test(line)) readingParameters = true
    if (readingParameters && scanned.size === 1) {
      const value = scanValue.exec(line)
      if (value && scanned.has(value[1])) {
        accepted.x = toNumber(value[2])
        readingParameters = false
      }
    }
  }
  if (scanPoints.length) {
    const name = scanned.size === 1 ? [...scanned][0] : null
    const coordinate = name ? name + (name.startsWith('R(') ? ' (\u00c5)' : ' (\u00b0)') : null
    if (!coordinate) for (const point of scanPoints) point.x = null
    return { kind: 'scan', coordinate, points: scanPoints }
  }
  return points.length ? { kind: 'opt', coordinate: null, points } : null
}
