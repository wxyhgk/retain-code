// From RetainNote, MIT, (c) 2026 Peng Yu Yan: https://github.com/wxyhgk/retain-note

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const difference = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const vectorOf = ({ x, y, z }) => [x, y, z]

function centered(atoms) {
  const sum = [0, 0, 0]
  for (const { x, y, z } of atoms) {
    sum[0] += x
    sum[1] += y
    sum[2] += z
  }
  const center = [sum[0] / atoms.length, sum[1] / atoms.length, sum[2] / atoms.length]
  return atoms.map((atom) => difference(vectorOf(atom), center))
}

/** Largest eigenvector of a symmetric 4 by 4 matrix, using Jacobi rotations. */
function largestEigenvector(matrix) {
  const vectors = Array.from({ length: 4 }, (_, row) =>
    Array.from({ length: 4 }, (_, column) => Number(row === column)),
  )
  const scale = Math.max(...matrix.flat().map(Math.abs))
  for (let step = 0; step < 64; step += 1) {
    let p = 0
    let q = 1
    for (let row = 0; row < 4; row += 1) {
      for (let column = row + 1; column < 4; column += 1) {
        if (Math.abs(matrix[row][column]) > Math.abs(matrix[p][q])) [p, q] = [row, column]
      }
    }
    const offDiagonal = matrix[p][q]
    if (Math.abs(offDiagonal) <= 1e-14 * scale) break
    const angle = 0.5 * Math.atan2(2 * offDiagonal, matrix[q][q] - matrix[p][p])
    const cosine = Math.cos(angle)
    const sine = Math.sin(angle)
    matrix[p][p] -= (sine / cosine) * offDiagonal
    matrix[q][q] += (sine / cosine) * offDiagonal
    matrix[p][q] = matrix[q][p] = 0
    for (let row = 0; row < 4; row += 1) {
      if (row !== p && row !== q) {
        const left = matrix[row][p]
        const right = matrix[row][q]
        matrix[row][p] = matrix[p][row] = cosine * left - sine * right
        matrix[row][q] = matrix[q][row] = sine * left + cosine * right
      }
      const left = vectors[row][p]
      const right = vectors[row][q]
      vectors[row][p] = cosine * left - sine * right
      vectors[row][q] = sine * left + cosine * right
    }
  }
  let largest = 0
  for (let column = 1; column < 4; column += 1)
    if (matrix[column][column] > matrix[largest][largest]) largest = column
  return vectors.map((row) => row[largest])
}

/** Horn's quaternion solution of the proper-rotation least-squares alignment (the Kabsch objective). */
export function alignStructures(reference, comparison) {
  const first = centered(reference)
  const second = centered(comparison)
  const covariance = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  for (let index = 0; index < first.length; index += 1) {
    for (let row = 0; row < 3; row += 1) {
      for (let column = 0; column < 3; column += 1)
        covariance[row][column] += second[index][row] * first[index][column]
    }
  }
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = covariance
  const [w, x, y, z] = largestEigenvector([
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, -xx - yy + zz],
  ])
  const rotation = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
    [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
    [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
  ]
  let squareError = 0
  const aligned = second.map((position, index) => {
    const turned = [
      dot(rotation[0], position),
      dot(rotation[1], position),
      dot(rotation[2], position),
    ]
    const error = difference(turned, first[index])
    squareError += dot(error, error)
    return turned
  })

  return { reference: first, aligned, rmsd: Math.sqrt(squareError / first.length) }
}

export const BOND_CHANGE_THRESHOLD = 0.1

/** Compare pairs perceived as bonded in either endpoint, including a bond that formed or broke. */
export function changedBonds(reference, comparison, referenceBonds, comparisonBonds) {
  const pairs = new Map()
  for (const [a, b] of [...referenceBonds, ...comparisonBonds]) {
    const first = Math.min(a, b)
    const second = Math.max(a, b)
    pairs.set(`${first},${second}`, [first, second])
  }
  return [...pairs.values()]
    .map(([first, second]) => {
      const before = Math.hypot(...difference(reference[first], reference[second]))
      const after = Math.hypot(...difference(comparison[first], comparison[second]))
      return { first, second, before, after, delta: after - before }
    })
    .filter(({ delta }) => Math.abs(delta) > BOND_CHANGE_THRESHOLD + 1e-12)
    .sort(
      (a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.first - b.first || a.second - b.second,
    )
}
