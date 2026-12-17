# Chemistry

A Kettu plugin of file editors for computational chemistry. It runs offline in the sandbox of the
Files pane and needs no script. Structures and calculations are shown and never changed; inputs and
energy diagrams can be edited.

- **Structure** opens `.xyz`, `.mol`, `.sdf`, `.fchk`, `.cube` and `.cub` files, and Gaussian's `.gjf`
  and `.com` inputs when picked under "Open with". It plays the frames of a trajectory, draws the
  energies their comments give, compares two frames by RMSD and changed bonds, measures distances and
  angles, and draws the isosurface of a cube.
- **Calculation** opens the outputs of Gaussian and ORCA. Other `.log` and `.out` files stay as they
  are. It shows the SCF energy, the thermochemistry, the frontier orbitals, the convergence, the IR
  spectrum with its modes in motion, the UV-Vis spectrum, and the path of an optimization, a relaxed
  scan or an IRC.
- **Gaussian input** opens `.gjf` and `.com` files as a form for the route, title, charge and
  multiplicity, one job of a `--Link1--` input at a time. It writes only the part you edit; the
  geometry and everything else stay as they are. An input that does not fit the form opens as text.
- **Energy diagram** opens `.energy` files: a table of the species and their energies beside the
  drawing.

## Energy diagrams

A `.energy` file is plain text, the same as an `energy` block of RetainNote:

```text
title: Hydrolysis
y: ΔG / kcal·mol⁻¹
# Stepwise
Reactants 0
TS1 12.3
Products -15.2
# Concerted
Reactants 0
TS 18.5
Products -15.2
```

A line is a species and its energy, and `#` starts another path. A species of the same name in two
paths shares a column. The energy is `?` while it is not known. An edit in the table rewrites only
its own line.

## Limits

Not read: correlated energies such as MP2 and CCSD(T), `Freq=HPModes`, rigid scans, ONIOM, excited
states of ORCA 5 and older, the IRC geometries ORCA writes to a file of its own, Z-matrix inputs, and
PDB, CIF and MOL2 files. A file may be up to 32 MB and a structure up to 4,000 atoms.

## Building

The pages in `sh.kettu/editors/` are built from `src/` and committed, since a plugin is installed as
it is. After a change in `src/` run:

```bash
node tools/build/plugin-chemistry.mjs
```

`vendor/fast-mol.mjs` is fast-mol's viewer without its themes; `--fast-mol <checkout>` renews it.

## License

MIT; see `LICENSE` and `THIRD-PARTY-NOTICES.md`.
