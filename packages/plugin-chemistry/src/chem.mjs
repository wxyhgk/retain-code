// From RetainNote, MIT, (c) 2026 Peng Yu Yan: https://github.com/wxyhgk/retain-note

/** Element symbols by atomic number, through oganesson; 0 is `X`, a dummy atom (as Gaussian writes one). */
export const ELEMENT_SYMBOLS = Object.freeze([
  'X',
  'H',
  'He',
  'Li',
  'Be',
  'B',
  'C',
  'N',
  'O',
  'F',
  'Ne',
  'Na',
  'Mg',
  'Al',
  'Si',
  'P',
  'S',
  'Cl',
  'Ar',
  'K',
  'Ca',
  'Sc',
  'Ti',
  'V',
  'Cr',
  'Mn',
  'Fe',
  'Co',
  'Ni',
  'Cu',
  'Zn',
  'Ga',
  'Ge',
  'As',
  'Se',
  'Br',
  'Kr',
  'Rb',
  'Sr',
  'Y',
  'Zr',
  'Nb',
  'Mo',
  'Tc',
  'Ru',
  'Rh',
  'Pd',
  'Ag',
  'Cd',
  'In',
  'Sn',
  'Sb',
  'Te',
  'I',
  'Xe',
  'Cs',
  'Ba',
  'La',
  'Ce',
  'Pr',
  'Nd',
  'Pm',
  'Sm',
  'Eu',
  'Gd',
  'Tb',
  'Dy',
  'Ho',
  'Er',
  'Tm',
  'Yb',
  'Lu',
  'Hf',
  'Ta',
  'W',
  'Re',
  'Os',
  'Ir',
  'Pt',
  'Au',
  'Hg',
  'Tl',
  'Pb',
  'Bi',
  'Po',
  'At',
  'Rn',
  'Fr',
  'Ra',
  'Ac',
  'Th',
  'Pa',
  'U',
  'Np',
  'Pu',
  'Am',
  'Cm',
  'Bk',
  'Cf',
  'Es',
  'Fm',
  'Md',
  'No',
  'Lr',
  'Rf',
  'Db',
  'Sg',
  'Bh',
  'Hs',
  'Mt',
  'Ds',
  'Rg',
  'Cn',
  'Nh',
  'Fl',
  'Mc',
  'Lv',
  'Ts',
  'Og',
])

/** One hartree, in eV and in kcal/mol. */
export const HARTREE_IN_EV = 27.211386245988
export const HARTREE_IN_KCAL = 627.509474

/** A symbol as it is written (`c`, `CL`): as elements are (`C`, `Cl`). */
export function elementSymbol(written) {
  const text = String(written ?? '')
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase()
}

/**
 * The sum formula of atoms, in Hill order: carbon, hydrogen, then the rest by symbol (`C2H6O`); with no carbon, all by
 * symbol (`H2O`). Symbols written in another case are the same element (`c` is `C`).
 */
export function formulaOf(atoms) {
  const counts = new Map()
  for (const { symbol } of atoms) {
    const name = elementSymbol(symbol)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const first = counts.has('C') ? ['C', 'H'].filter((name) => counts.has(name)) : []
  const names = [...first, ...[...counts.keys()].filter((name) => !first.includes(name)).sort()]
  return names.map((name) => `${name}${counts.get(name) === 1 ? '' : counts.get(name)}`).join('')
}
