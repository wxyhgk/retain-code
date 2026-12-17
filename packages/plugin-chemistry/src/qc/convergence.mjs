// What an optimizer checks at each step, as the last step printed it.

const NUMBER = String.raw`(-?\d+\.\d+(?:[eEdD][+-]?\d+)?)`
const ROWS = {
  gaussian: new RegExp(
    String.raw`^ (Maximum Force|RMS {5}Force|Maximum Displacement|RMS {5}Displacement)\s+${NUMBER}\s+${NUMBER}\s+(YES|NO)`,
  ),
  orca: new RegExp(
    String.raw`^\s+(Energy change|RMS gradient|MAX gradient|RMS step|MAX step)\s+${NUMBER}\s+${NUMBER}\s+(YES|NO)`,
  ),
}
const START = {
  gaussian: /Item\s+Value\s+Threshold\s+Converged\?/,
  orca: /\|Geometry convergence\|/,
}
// Gaussian prints the table once more in the frequency job that follows an optimization.
const JOB_END = /^ Normal termination of Gaussian/

/**
 * The rows of the optimization's last convergence table; none without one.
 * @param {string} text
 * @param {'gaussian' | 'orca'} program
 */
export function convergenceOf(text, program) {
  let table = []
  for (const line of text.split('\n')) {
    if (START[program].test(line)) {
      table = []
      continue
    }
    if (JOB_END.test(line) && table.length > 0) break
    const row = ROWS[program].exec(line)
    if (!row) continue
    table.push({
      name: row[1].replace(/\s+/g, ' '),
      value: Number(row[2].replace(/d/i, 'e')),
      threshold: Number(row[3].replace(/d/i, 'e')),
      met: row[4] === 'YES',
    })
  }
  return table
}
