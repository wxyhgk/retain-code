/*!
 * fast-mol 0.1.0 without its themes, bundled by tools/build/plugin-chemistry.mjs.
 *
 * MIT License
 *
 * Copyright (c) 2026 wxyhgk
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
/** In periodic-table order, which is also a readable definition order. */
var ELEMENT_LIST = Object.values({
	H: {
		symbol: "H",
		Z: 1,
		name: "Hydrogen",
		mass: 1.008,
		cpk: [
			255,
			255,
			255
		],
		rCov: .31,
		rVdw: 1.1,
		valenceElectrons: 1,
		valence: 1
	},
	He: {
		symbol: "He",
		Z: 2,
		name: "Helium",
		mass: 4.0026,
		cpk: [
			217,
			255,
			255
		],
		rCov: .28,
		rVdw: 1.4,
		valenceElectrons: 2,
		valence: 0
	},
	Li: {
		symbol: "Li",
		Z: 3,
		name: "Lithium",
		mass: 6.94,
		cpk: [
			204,
			128,
			255
		],
		rCov: 1.28,
		rVdw: 1.81,
		valenceElectrons: 1,
		valence: 1
	},
	Be: {
		symbol: "Be",
		Z: 4,
		name: "Beryllium",
		mass: 9.0122,
		cpk: [
			194,
			255,
			0
		],
		rCov: .96,
		rVdw: 1.53,
		valenceElectrons: 2,
		valence: 2
	},
	B: {
		symbol: "B",
		Z: 5,
		name: "Boron",
		mass: 10.81,
		cpk: [
			255,
			181,
			181
		],
		rCov: .84,
		rVdw: 1.92,
		valenceElectrons: 3,
		valence: 3
	},
	C: {
		symbol: "C",
		Z: 6,
		name: "Carbon",
		mass: 12.011,
		cpk: [
			144,
			144,
			144
		],
		rCov: .76,
		rVdw: 1.7,
		valenceElectrons: 4,
		valence: 4
	},
	N: {
		symbol: "N",
		Z: 7,
		name: "Nitrogen",
		mass: 14.007,
		cpk: [
			48,
			80,
			248
		],
		rCov: .71,
		rVdw: 1.55,
		valenceElectrons: 5,
		valence: 3
	},
	O: {
		symbol: "O",
		Z: 8,
		name: "Oxygen",
		mass: 15.999,
		cpk: [
			255,
			13,
			13
		],
		rCov: .66,
		rVdw: 1.52,
		valenceElectrons: 6,
		valence: 2
	},
	F: {
		symbol: "F",
		Z: 9,
		name: "Fluorine",
		mass: 18.998,
		cpk: [
			144,
			224,
			80
		],
		rCov: .57,
		rVdw: 1.47,
		valenceElectrons: 7,
		valence: 1
	},
	Ne: {
		symbol: "Ne",
		Z: 10,
		name: "Neon",
		mass: 20.18,
		cpk: [
			179,
			227,
			245
		],
		rCov: .58,
		rVdw: 1.54,
		valenceElectrons: 8,
		valence: 0
	},
	Na: {
		symbol: "Na",
		Z: 11,
		name: "Sodium",
		mass: 22.99,
		cpk: [
			171,
			92,
			242
		],
		rCov: 1.66,
		rVdw: 2.27,
		valenceElectrons: 1,
		valence: 1
	},
	Mg: {
		symbol: "Mg",
		Z: 12,
		name: "Magnesium",
		mass: 24.305,
		cpk: [
			138,
			255,
			0
		],
		rCov: 1.41,
		rVdw: 1.73,
		valenceElectrons: 2,
		valence: 2
	},
	Al: {
		symbol: "Al",
		Z: 13,
		name: "Aluminium",
		mass: 26.982,
		cpk: [
			191,
			166,
			166
		],
		rCov: 1.21,
		rVdw: 1.84,
		valenceElectrons: 3,
		valence: 3
	},
	Si: {
		symbol: "Si",
		Z: 14,
		name: "Silicon",
		mass: 28.085,
		cpk: [
			240,
			200,
			160
		],
		rCov: 1.11,
		rVdw: 2.1,
		valenceElectrons: 4,
		valence: 4
	},
	P: {
		symbol: "P",
		Z: 15,
		name: "Phosphorus",
		mass: 30.974,
		cpk: [
			255,
			128,
			0
		],
		rCov: 1.07,
		rVdw: 1.8,
		valenceElectrons: 5,
		valence: 3
	},
	S: {
		symbol: "S",
		Z: 16,
		name: "Sulfur",
		mass: 32.06,
		cpk: [
			255,
			255,
			48
		],
		rCov: 1.05,
		rVdw: 1.8,
		valenceElectrons: 6,
		valence: 2
	},
	Cl: {
		symbol: "Cl",
		Z: 17,
		name: "Chlorine",
		mass: 35.45,
		cpk: [
			31,
			240,
			31
		],
		rCov: 1.02,
		rVdw: 1.75,
		valenceElectrons: 7,
		valence: 1
	},
	Ar: {
		symbol: "Ar",
		Z: 18,
		name: "Argon",
		mass: 39.95,
		cpk: [
			128,
			209,
			227
		],
		rCov: 1.06,
		rVdw: 1.88,
		valenceElectrons: 8,
		valence: 0
	},
	K: {
		symbol: "K",
		Z: 19,
		name: "Potassium",
		mass: 39.098,
		cpk: [
			143,
			64,
			212
		],
		rCov: 2.03,
		rVdw: 2.75,
		valenceElectrons: 1,
		valence: 1
	},
	Ca: {
		symbol: "Ca",
		Z: 20,
		name: "Calcium",
		mass: 40.078,
		cpk: [
			61,
			255,
			0
		],
		rCov: 1.76,
		rVdw: 2.31,
		valenceElectrons: 2,
		valence: 2
	},
	Sc: {
		symbol: "Sc",
		Z: 21,
		name: "Scandium",
		mass: 44.956,
		cpk: [
			230,
			230,
			230
		],
		rCov: 1.7,
		rVdw: 2.11,
		valenceElectrons: null,
		valence: null
	},
	Ti: {
		symbol: "Ti",
		Z: 22,
		name: "Titanium",
		mass: 47.867,
		cpk: [
			191,
			194,
			199
		],
		rCov: 1.6,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	V: {
		symbol: "V",
		Z: 23,
		name: "Vanadium",
		mass: 50.942,
		cpk: [
			166,
			166,
			171
		],
		rCov: 1.53,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Cr: {
		symbol: "Cr",
		Z: 24,
		name: "Chromium",
		mass: 51.996,
		cpk: [
			138,
			153,
			199
		],
		rCov: 1.39,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Mn: {
		symbol: "Mn",
		Z: 25,
		name: "Manganese",
		mass: 54.938,
		cpk: [
			156,
			122,
			199
		],
		rCov: 1.5,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Fe: {
		symbol: "Fe",
		Z: 26,
		name: "Iron",
		mass: 55.845,
		cpk: [
			224,
			102,
			51
		],
		rCov: 1.42,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Co: {
		symbol: "Co",
		Z: 27,
		name: "Cobalt",
		mass: 58.933,
		cpk: [
			240,
			144,
			160
		],
		rCov: 1.38,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Ni: {
		symbol: "Ni",
		Z: 28,
		name: "Nickel",
		mass: 58.693,
		cpk: [
			80,
			208,
			80
		],
		rCov: 1.24,
		rVdw: 1.63,
		valenceElectrons: null,
		valence: null
	},
	Cu: {
		symbol: "Cu",
		Z: 29,
		name: "Copper",
		mass: 63.546,
		cpk: [
			200,
			128,
			51
		],
		rCov: 1.32,
		rVdw: 1.4,
		valenceElectrons: null,
		valence: null
	},
	Zn: {
		symbol: "Zn",
		Z: 30,
		name: "Zinc",
		mass: 65.38,
		cpk: [
			125,
			128,
			176
		],
		rCov: 1.22,
		rVdw: 1.39,
		valenceElectrons: null,
		valence: 2
	},
	Ga: {
		symbol: "Ga",
		Z: 31,
		name: "Gallium",
		mass: 69.723,
		cpk: [
			194,
			143,
			143
		],
		rCov: 1.22,
		rVdw: 1.87,
		valenceElectrons: 3,
		valence: 3
	},
	Ge: {
		symbol: "Ge",
		Z: 32,
		name: "Germanium",
		mass: 72.63,
		cpk: [
			102,
			143,
			143
		],
		rCov: 1.2,
		rVdw: 2.11,
		valenceElectrons: 4,
		valence: 4
	},
	As: {
		symbol: "As",
		Z: 33,
		name: "Arsenic",
		mass: 74.922,
		cpk: [
			189,
			128,
			227
		],
		rCov: 1.19,
		rVdw: 1.85,
		valenceElectrons: 5,
		valence: 3
	},
	Se: {
		symbol: "Se",
		Z: 34,
		name: "Selenium",
		mass: 78.971,
		cpk: [
			255,
			161,
			0
		],
		rCov: 1.2,
		rVdw: 1.9,
		valenceElectrons: 6,
		valence: 2
	},
	Br: {
		symbol: "Br",
		Z: 35,
		name: "Bromine",
		mass: 79.904,
		cpk: [
			166,
			41,
			41
		],
		rCov: 1.2,
		rVdw: 1.85,
		valenceElectrons: 7,
		valence: 1
	},
	Kr: {
		symbol: "Kr",
		Z: 36,
		name: "Krypton",
		mass: 83.798,
		cpk: [
			92,
			184,
			209
		],
		rCov: 1.16,
		rVdw: 2.02,
		valenceElectrons: 8,
		valence: 0
	},
	Rb: {
		symbol: "Rb",
		Z: 37,
		name: "Rubidium",
		mass: 85.468,
		cpk: [
			112,
			46,
			176
		],
		rCov: 2.2,
		rVdw: 3.03,
		valenceElectrons: 1,
		valence: 1
	},
	Sr: {
		symbol: "Sr",
		Z: 38,
		name: "Strontium",
		mass: 87.62,
		cpk: [
			0,
			255,
			0
		],
		rCov: 1.95,
		rVdw: 2.49,
		valenceElectrons: 2,
		valence: 2
	},
	Y: {
		symbol: "Y",
		Z: 39,
		name: "Yttrium",
		mass: 88.906,
		cpk: [
			148,
			255,
			255
		],
		rCov: 1.9,
		rVdw: 2.3,
		valenceElectrons: null,
		valence: null
	},
	Zr: {
		symbol: "Zr",
		Z: 40,
		name: "Zirconium",
		mass: 91.224,
		cpk: [
			148,
			224,
			224
		],
		rCov: 1.75,
		rVdw: 2.3,
		valenceElectrons: null,
		valence: null
	},
	Nb: {
		symbol: "Nb",
		Z: 41,
		name: "Niobium",
		mass: 92.906,
		cpk: [
			115,
			194,
			201
		],
		rCov: 1.64,
		rVdw: 2.15,
		valenceElectrons: null,
		valence: null
	},
	Mo: {
		symbol: "Mo",
		Z: 42,
		name: "Molybdenum",
		mass: 95.95,
		cpk: [
			84,
			181,
			181
		],
		rCov: 1.54,
		rVdw: 2.1,
		valenceElectrons: null,
		valence: null
	},
	Tc: {
		symbol: "Tc",
		Z: 43,
		name: "Technetium",
		mass: 98,
		cpk: [
			59,
			158,
			158
		],
		rCov: 1.47,
		rVdw: 2.05,
		valenceElectrons: null,
		valence: null
	},
	Ru: {
		symbol: "Ru",
		Z: 44,
		name: "Ruthenium",
		mass: 101.07,
		cpk: [
			36,
			143,
			143
		],
		rCov: 1.46,
		rVdw: 2.05,
		valenceElectrons: null,
		valence: null
	},
	Rh: {
		symbol: "Rh",
		Z: 45,
		name: "Rhodium",
		mass: 102.91,
		cpk: [
			10,
			125,
			140
		],
		rCov: 1.42,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Pd: {
		symbol: "Pd",
		Z: 46,
		name: "Palladium",
		mass: 106.42,
		cpk: [
			0,
			105,
			133
		],
		rCov: 1.39,
		rVdw: 1.63,
		valenceElectrons: null,
		valence: null
	},
	Ag: {
		symbol: "Ag",
		Z: 47,
		name: "Silver",
		mass: 107.87,
		cpk: [
			192,
			192,
			192
		],
		rCov: 1.45,
		rVdw: 1.72,
		valenceElectrons: null,
		valence: null
	},
	Cd: {
		symbol: "Cd",
		Z: 48,
		name: "Cadmium",
		mass: 112.41,
		cpk: [
			255,
			217,
			143
		],
		rCov: 1.44,
		rVdw: 1.58,
		valenceElectrons: null,
		valence: 2
	},
	In: {
		symbol: "In",
		Z: 49,
		name: "Indium",
		mass: 114.82,
		cpk: [
			166,
			117,
			115
		],
		rCov: 1.42,
		rVdw: 1.93,
		valenceElectrons: 3,
		valence: 3
	},
	Sn: {
		symbol: "Sn",
		Z: 50,
		name: "Tin",
		mass: 118.71,
		cpk: [
			102,
			128,
			128
		],
		rCov: 1.39,
		rVdw: 2.17,
		valenceElectrons: 4,
		valence: 4
	},
	Sb: {
		symbol: "Sb",
		Z: 51,
		name: "Antimony",
		mass: 121.76,
		cpk: [
			158,
			99,
			181
		],
		rCov: 1.39,
		rVdw: 2.06,
		valenceElectrons: 5,
		valence: 3
	},
	Te: {
		symbol: "Te",
		Z: 52,
		name: "Tellurium",
		mass: 127.6,
		cpk: [
			212,
			122,
			0
		],
		rCov: 1.38,
		rVdw: 2.06,
		valenceElectrons: 6,
		valence: 2
	},
	I: {
		symbol: "I",
		Z: 53,
		name: "Iodine",
		mass: 126.9,
		cpk: [
			148,
			0,
			148
		],
		rCov: 1.39,
		rVdw: 1.98,
		valenceElectrons: 7,
		valence: 1
	},
	Xe: {
		symbol: "Xe",
		Z: 54,
		name: "Xenon",
		mass: 131.29,
		cpk: [
			66,
			158,
			176
		],
		rCov: 1.4,
		rVdw: 2.16,
		valenceElectrons: 8,
		valence: 0
	},
	Cs: {
		symbol: "Cs",
		Z: 55,
		name: "Caesium",
		mass: 132.91,
		cpk: [
			87,
			23,
			143
		],
		rCov: 2.44,
		rVdw: 3.43,
		valenceElectrons: 1,
		valence: 1
	},
	Ba: {
		symbol: "Ba",
		Z: 56,
		name: "Barium",
		mass: 137.33,
		cpk: [
			0,
			201,
			0
		],
		rCov: 2.15,
		rVdw: 2.68,
		valenceElectrons: 2,
		valence: 2
	},
	La: {
		symbol: "La",
		Z: 57,
		name: "Lanthanum",
		mass: 138.91,
		cpk: [
			112,
			212,
			255
		],
		rCov: 2.07,
		rVdw: 2.4,
		valenceElectrons: null,
		valence: null
	},
	Ce: {
		symbol: "Ce",
		Z: 58,
		name: "Cerium",
		mass: 140.12,
		cpk: [
			255,
			255,
			199
		],
		rCov: 2.04,
		rVdw: 2.35,
		valenceElectrons: null,
		valence: null
	},
	Hf: {
		symbol: "Hf",
		Z: 72,
		name: "Hafnium",
		mass: 178.49,
		cpk: [
			77,
			194,
			255
		],
		rCov: 1.75,
		rVdw: 2.25,
		valenceElectrons: null,
		valence: null
	},
	Ta: {
		symbol: "Ta",
		Z: 73,
		name: "Tantalum",
		mass: 180.95,
		cpk: [
			77,
			166,
			255
		],
		rCov: 1.7,
		rVdw: 2.2,
		valenceElectrons: null,
		valence: null
	},
	W: {
		symbol: "W",
		Z: 74,
		name: "Tungsten",
		mass: 183.84,
		cpk: [
			33,
			148,
			214
		],
		rCov: 1.62,
		rVdw: 2.1,
		valenceElectrons: null,
		valence: null
	},
	Re: {
		symbol: "Re",
		Z: 75,
		name: "Rhenium",
		mass: 186.21,
		cpk: [
			38,
			125,
			171
		],
		rCov: 1.51,
		rVdw: 2.05,
		valenceElectrons: null,
		valence: null
	},
	Os: {
		symbol: "Os",
		Z: 76,
		name: "Osmium",
		mass: 190.23,
		cpk: [
			38,
			102,
			150
		],
		rCov: 1.44,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Ir: {
		symbol: "Ir",
		Z: 77,
		name: "Iridium",
		mass: 192.22,
		cpk: [
			22,
			84,
			135
		],
		rCov: 1.41,
		rVdw: 2,
		valenceElectrons: null,
		valence: null
	},
	Pt: {
		symbol: "Pt",
		Z: 78,
		name: "Platinum",
		mass: 195.08,
		cpk: [
			229,
			238,
			255
		],
		rCov: 1.36,
		rVdw: 1.75,
		valenceElectrons: null,
		valence: null
	},
	Au: {
		symbol: "Au",
		Z: 79,
		name: "Gold",
		mass: 196.97,
		cpk: [
			255,
			209,
			35
		],
		rCov: 1.36,
		rVdw: 1.66,
		valenceElectrons: null,
		valence: null
	},
	Hg: {
		symbol: "Hg",
		Z: 80,
		name: "Mercury",
		mass: 200.59,
		cpk: [
			184,
			184,
			208
		],
		rCov: 1.32,
		rVdw: 1.55,
		valenceElectrons: null,
		valence: null
	},
	Tl: {
		symbol: "Tl",
		Z: 81,
		name: "Thallium",
		mass: 204.38,
		cpk: [
			166,
			84,
			77
		],
		rCov: 1.45,
		rVdw: 1.96,
		valenceElectrons: 3,
		valence: 1
	},
	Pb: {
		symbol: "Pb",
		Z: 82,
		name: "Lead",
		mass: 207.2,
		cpk: [
			87,
			89,
			97
		],
		rCov: 1.46,
		rVdw: 2.02,
		valenceElectrons: 4,
		valence: 2
	},
	Bi: {
		symbol: "Bi",
		Z: 83,
		name: "Bismuth",
		mass: 208.98,
		cpk: [
			158,
			79,
			181
		],
		rCov: 1.48,
		rVdw: 2.07,
		valenceElectrons: 5,
		valence: 3
	},
	Th: {
		symbol: "Th",
		Z: 90,
		name: "Thorium",
		mass: 232.04,
		cpk: [
			0,
			186,
			255
		],
		rCov: 2.06,
		rVdw: 2.4,
		valenceElectrons: null,
		valence: null
	},
	U: {
		symbol: "U",
		Z: 92,
		name: "Uranium",
		mass: 238.03,
		cpk: [
			0,
			143,
			255
		],
		rCov: 1.96,
		rVdw: 2.4,
		valenceElectrons: null,
		valence: null
	}
});
var registry = new Map(ELEMENT_LIST.map((e) => [e.symbol, e]));
Object.fromEntries(registry);
var UNKNOWN = Object.freeze({
	symbol: "?",
	Z: 0,
	name: "Unknown",
	mass: 0,
	cpk: [
		255,
		0,
		255
	],
	rCov: 1.5,
	rVdw: 2,
	valenceElectrons: null,
	valence: null
});
var warned$1 = /* @__PURE__ */ new Set();
/** Look up an element. Unknown symbols warn once, then render magenta. */
function element(symbol) {
	const e = registry.get(symbol);
	if (e) return e;
	if (!warned$1.has(symbol)) {
		warned$1.add(symbol);
		console.warn(`[molview] unknown element "${symbol}" — check your input file`);
	}
	return UNKNOWN;
}
/** "FE" | "fe" | "Fe1" | "C_2" → "Fe" | "C" */
function normalizeSymbol(raw) {
	const m = String(raw).trim().match(/^([A-Za-z]{1,2})/);
	if (!m) return raw;
	const s = m[1];
	return s[0].toUpperCase() + (s[1] || "").toLowerCase();
}
/** Whether a charge and multiplicity fit the electrons: same parity, no more unpaired than electrons. Null if they do. */
function spinStateProblem(symbols, charge, multiplicity) {
	if (!Number.isInteger(multiplicity) || multiplicity < 1) return `multiplicity ${multiplicity} is not a positive integer`;
	const electrons = symbols.reduce((sum, s) => sum + element(s).Z, 0) - charge;
	if (electrons < 0) return `charge ${charge} is more than the nuclear charge`;
	const unpaired = multiplicity - 1;
	if (unpaired > electrons) return `multiplicity ${multiplicity} needs ${unpaired} unpaired electrons; the system has ${electrons} electrons`;
	if ((electrons - unpaired) % 2 !== 0) return `${electrons} electrons (${electrons % 2 === 0 ? "even" : "odd"}) do not fit multiplicity ${multiplicity}`;
	return null;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/camera.ts
var rotX = (t) => {
	const c = Math.cos(t), s = Math.sin(t);
	return [
		1,
		0,
		0,
		0,
		c,
		-s,
		0,
		s,
		c
	];
};
var rotY = (t) => {
	const c = Math.cos(t), s = Math.sin(t);
	return [
		c,
		0,
		s,
		0,
		1,
		0,
		-s,
		0,
		c
	];
};
var mul = (a, b) => {
	const o = new Array(9);
	for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
	return o;
};
var HOME = () => mul(rotX(-.35), rotY(.5));
/** The orientation `radians` further round the screen's vertical axis: what a turntable shows. */
function turnedAbout(R, radians) {
	return mul(rotY(radians), R);
}
/**
* World → camera rotation for looking from the positive (or, with a minus,
* negative) end of an axis towards the centre. Rows are the camera's right,
* up and toward-the-viewer axes in world coordinates.
*/
function orientationAlong(axis) {
	switch (axis) {
		case "z": return [
			1,
			0,
			0,
			0,
			1,
			0,
			0,
			0,
			1
		];
		case "-z": return [
			-1,
			0,
			0,
			0,
			1,
			0,
			0,
			0,
			-1
		];
		case "x": return [
			0,
			0,
			-1,
			0,
			1,
			0,
			1,
			0,
			0
		];
		case "-x": return [
			0,
			0,
			1,
			0,
			1,
			0,
			-1,
			0,
			0
		];
		case "y": return [
			1,
			0,
			0,
			0,
			0,
			-1,
			0,
			1,
			0
		];
		case "-y": return [
			1,
			0,
			0,
			0,
			0,
			1,
			0,
			-1,
			0
		];
	}
}
function createCamera({ minZoom = .4, maxZoom = 6, onChange = () => {}, keep } = {}) {
	let R = HOME(), zoom = 1, panX = 0, panY = 0;
	/** Turn, then pan so that what `keep` points at has not moved on the canvas. */
	const turnKeeping = (next) => {
		const was = keep?.() ?? null;
		R = next();
		if (was && keep) {
			const now = keep();
			if (now) {
				panX += was[0] - now[0];
				panY += was[1] - now[1];
			}
		}
		onChange();
	};
	return {
		get rotation() {
			return R;
		},
		get zoom() {
			return zoom;
		},
		get pan() {
			return {
				x: panX,
				y: panY
			};
		},
		turn(dx, dy) {
			turnKeeping(() => mul(mul(rotX(dy), rotY(dx)), R));
		},
		spin(radians) {
			turnKeeping(() => mul(rotY(radians), R));
		},
		panBy(dx, dy) {
			panX += dx;
			panY += dy;
			onChange();
		},
		zoomBy(factor) {
			zoom = Math.min(maxZoom, Math.max(minZoom, zoom * factor));
			onChange();
		},
		setZoom(z) {
			zoom = Math.min(maxZoom, Math.max(minZoom, z));
			onChange();
		},
		set(s) {
			if (s.rotation && s.rotation.length === 9 && s.rotation.every(Number.isFinite)) R = [...s.rotation];
			if (s.zoom !== void 0 && Number.isFinite(s.zoom)) zoom = Math.min(maxZoom, Math.max(minZoom, s.zoom));
			if (s.pan && Number.isFinite(s.pan.x) && Number.isFinite(s.pan.y)) {
				panX = s.pan.x;
				panY = s.pan.y;
			}
			onChange();
		},
		reset() {
			R = HOME();
			zoom = 1;
			panX = 0;
			panY = 0;
			onChange();
		}
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/gestures/pan.ts
/** Right / middle / shift-drag pans. */
var panGesture = {
	name: "pan",
	cursor: "move",
	suppressContextMenu: true,
	match: (e) => e.button === 1 || e.button === 2 || e.button === 0 && e.shiftKey,
	move(ctx, p, prev) {
		const q = p;
		ctx.camera.panBy(q.x - prev.x, q.y - prev.y);
	}
};
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/gestures/rotate.ts
/** Left-drag orbits. */
var rotateGesture = {
	name: "rotate",
	cursor: "grabbing",
	match: (e) => e.button === 0 && !e.shiftKey,
	move(ctx, p, prev) {
		const q = p;
		ctx.camera.turn((q.x - prev.x) * ctx.dragK, (q.y - prev.y) * ctx.dragK);
	}
};
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/gestures/measure.ts
/**
* Orbit on drag, pick atoms to measure on click.
*
* Same shape as pickGesture (one gesture, because the dispatcher is
* first-match-wins) but for a viewer with no document: a click hands the atom
* to the viewer's measurement, and a click on nothing clears it.
*/
var CLICK_SLOP = 4;
var measureGesture = {
	name: "measure",
	cursor: "grabbing",
	match: (e) => e.button === 0 && !e.shiftKey,
	start(_ctx, p) {
		const q = p;
		this.d0 = q.x;
		this.z0 = q.y;
	},
	move(ctx, p, prev) {
		const q = p;
		ctx.camera.turn((q.x - prev.x) * ctx.dragK, (q.y - prev.y) * ctx.dragK);
	},
	end(ctx, p) {
		if (!p || !ctx.measurer) return;
		if (Math.hypot(p.x - (this.d0 ?? 0), p.y - (this.z0 ?? 0)) > CLICK_SLOP) return;
		ctx.measurer.pick(ctx.picker?.atom(p.event.clientX, p.event.clientY) ?? null);
	}
};
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/gestures/index.ts
/**
* Order is priority: the first gesture whose pointer count and match() agree
* claims the drag. Pan is ahead of rotate because it is the more specific of
* the two — it wants a modifier or a non-primary button.
*
* Pinch is deliberately absent. It only earns its listener when touch matters,
* and leaving it out is the cheapest demonstration that gesture sets compose.
*/
var DEFAULT_GESTURES = [panGesture, rotateGesture];
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/commands/view.ts
var resetViewCommand = {
	name: "resetView",
	label: "重置视角",
	run: (ctx) => ctx.camera.reset()
};
var zoomInCommand = {
	name: "zoomIn",
	label: "放大",
	run: (ctx) => ctx.camera.zoomBy(1.2)
};
var zoomOutCommand = {
	name: "zoomOut",
	label: "缩小",
	run: (ctx) => ctx.camera.zoomBy(1 / 1.2)
};
var turn = (dx, dy) => (ctx) => ctx.camera.turn(dx, dy);
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/commands/index.ts
/** What a toolbar or keymap UI enumerates. */
var DEFAULT_COMMANDS = [
	{
		name: "zoomByWheel",
		run: (ctx, e) => ctx.camera.zoomBy(Math.exp(-e.deltaY * .0012))
	},
	resetViewCommand,
	zoomInCommand,
	zoomOutCommand,
	{
		name: "turnLeft",
		label: "左转",
		run: turn(-.12, 0)
	},
	{
		name: "turnRight",
		label: "右转",
		run: turn(.12, 0)
	},
	{
		name: "turnUp",
		label: "上转",
		run: turn(0, -.12)
	},
	{
		name: "turnDown",
		label: "下转",
		run: turn(0, .12)
	}
];
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/triggers.ts
/**
* Every non-drag input, as one list. Adding a binding is adding a row, not a
* branch in the dispatcher — which is what previously let `dblclick` and
* `wheelZoom` drift apart from the keymap in how they could be configured.
*/
var DEFAULT_TRIGGERS = [
	{
		event: "wheel",
		command: "zoomByWheel",
		preventDefault: true,
		passive: false
	},
	{
		event: "dblclick",
		command: "resetView"
	},
	{
		event: "keydown",
		key: "Home",
		command: "resetView",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "ArrowLeft",
		command: "turnLeft",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "ArrowRight",
		command: "turnRight",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "ArrowUp",
		command: "turnUp",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "ArrowDown",
		command: "turnDown",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "+",
		command: "zoomIn",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "=",
		command: "zoomIn",
		preventDefault: true
	},
	{
		event: "keydown",
		key: "-",
		command: "zoomOut",
		preventDefault: true
	}
];
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/interaction/dispatch.ts
function attachInteractions(el, ctx, { gestures = DEFAULT_GESTURES, commands = DEFAULT_COMMANDS, triggers = DEFAULT_TRIGGERS } = {}) {
	const instantiate = (list) => list.map((g) => Object.create(g));
	let live = instantiate(gestures);
	let byName = new Map(commands.map((c) => [c.name, c]));
	const offs = [];
	const on = (t, type, fn, opts) => {
		t.addEventListener(type, fn, opts);
		offs.push(() => t.removeEventListener(type, fn, opts));
	};
	const run = (name, event) => {
		const c = byName.get(name);
		if (!c) return false;
		c.run(ctx, event);
		return true;
	};
	const pointers = /* @__PURE__ */ new Map();
	let active = null;
	let prev;
	const at = (e) => ({
		x: e.clientX,
		y: e.clientY,
		event: e
	});
	const pick = (e, count) => live.find((g) => (g.pointers ?? 1) === count && g.match(e, ctx)) ?? null;
	on(el, "pointerdown", ((e) => {
		try {
			el.setPointerCapture?.(e.pointerId);
		} catch {}
		pointers.set(e.pointerId, at(e));
		const points = [...pointers.values()];
		const next = pick(e, pointers.size);
		if (!next) return;
		active = next;
		prev = at(e);
		active.start?.(ctx, points.length > 1 ? points : prev);
		el.style.cursor = active.cursor ?? "";
	}));
	on(el, "pointermove", ((e) => {
		if (!pointers.has(e.pointerId) || !active) return;
		pointers.set(e.pointerId, at(e));
		const p = at(e);
		const wants = active.pointers ?? 1;
		active.move?.(ctx, wants > 1 ? [...pointers.values()] : p, prev);
		prev = p;
	}));
	const end = ((e) => {
		pointers.delete(e.pointerId);
		if (pointers.size > 0 || !active) return;
		active.end?.(ctx, prev);
		active = null;
		prev = void 0;
		el.style.cursor = "";
	});
	for (const ev of [
		"pointerup",
		"pointercancel",
		"lostpointercapture"
	]) on(el, ev, end);
	on(el, "contextmenu", ((e) => {
		if (live.some((g) => g.suppressContextMenu)) e.preventDefault();
	}));
	const cancel = () => {
		if (!active) return false;
		const g = active;
		active = null;
		prev = void 0;
		g.cancel?.(ctx);
		el.style.cursor = "";
		return true;
	};
	const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable=\"false\"]), [role=\"textbox\"], [role=\"combobox\"], [role=\"spinbutton\"]";
	const isForeignKey = (e) => {
		if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return true;
		const target = e.target;
		return !!target && target !== el && typeof target.closest === "function" && !!target.closest(EDITABLE);
	};
	on(el, "keydown", ((e) => {
		if (e.key !== "Escape" || isForeignKey(e)) return;
		if (cancel()) e.preventDefault();
	}));
	for (const t of triggers) on(el, t.event, ((e) => {
		if (t.event === "keydown" && isForeignKey(e)) return;
		if (t.key !== void 0 && e.key !== t.key) return;
		if (t.mods) {
			const k = e;
			if (!!t.mods.ctrl !== (k.ctrlKey || k.metaKey)) return;
			if (!!t.mods.shift !== k.shiftKey) return;
			if (!!t.mods.alt !== k.altKey) return;
		}
		if (run(t.command, e) && t.preventDefault) e.preventDefault();
	}), t.passive === void 0 ? void 0 : { passive: t.passive });
	return {
		/** Swap the active gesture set — this is how a tool mode changes. */
		setGestures(next) {
			live = instantiate(next);
			active = null;
			prev = void 0;
		},
		setCommands(next) {
			byName = new Map(next.map((c) => [c.name, c]));
		},
		/** Fire a command by name, e.g. from a toolbar button. */
		run,
		cancel,
		commands: () => [...byName.values()],
		detach() {
			for (const off of offs) off();
			offs.length = 0;
		}
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/look/color.ts
var mix = (a, b, t) => [
	a[0] + (b[0] - a[0]) * t,
	a[1] + (b[1] - a[1]) * t,
	a[2] + (b[2] - a[2]) * t
];
var css = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
var clamp01 = (x) => x < 0 ? 0 : x > 1 ? 1 : x;
/** Standard HSL, all channels 0-1. Compatible with THREE.Color.getHSL. */
function rgbToHsl(c) {
	const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
	const max = Math.max(r, g, b), min = Math.min(r, g, b);
	const l = (max + min) / 2;
	if (max === min) return [
		0,
		0,
		l
	];
	const d = max - min;
	const s = l > .5 ? d / (2 - max - min) : d / (max + min);
	let h = 0;
	if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
	else if (max === g) h = (b - r) / d + 2;
	else h = (r - g) / d + 4;
	return [
		h / 6,
		s,
		l
	];
}
/** Standard HSL to 0-255 RGB. Compatible with THREE.Color.setHSL. */
function hslToRgb(h, s, l) {
	const hue2 = (p, q, t) => {
		if (t < 0) t += 1;
		if (t > 1) t -= 1;
		if (t < 1 / 6) return p + (q - p) * 6 * t;
		if (t < 1 / 2) return q;
		if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
		return p;
	};
	let r, g, b;
	if (s === 0) r = g = b = l;
	else {
		const q = l < .5 ? l * (1 + s) : l + s - l * s;
		const p = 2 * l - q;
		r = hue2(p, q, h + 1 / 3);
		g = hue2(p, q, h);
		b = hue2(p, q, h - 1 / 3);
	}
	return [
		r * 255,
		g * 255,
		b * 255
	];
}
function liftDarkNeutral(rgb) {
	const [h, s, l] = rgbToHsl(rgb);
	if (s <= .18 && l < .62) return hslToRgb(h, s, .62);
	return [
		rgb[0],
		rgb[1],
		rgb[2]
	];
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/look/shading.ts
var norm = (v) => {
	const l = Math.hypot(v[0], v[1], v[2]) || 1;
	return [
		v[0] / l,
		v[1] / l,
		v[2] / l
	];
};
function litShader(id, p) {
	const lights = p.lights.map((l) => {
		const d = norm(l.dir);
		return {
			d,
			h: norm([
				d[0],
				d[1],
				d[2] + 1
			]),
			w: l.w,
			tint: l.tint ?? [
				1,
				1,
				1
			]
		};
	});
	const wsum = lights.reduce((s, l) => s + l.w, 0) || 1;
	const dpow = p.diffusePow ?? 1;
	return {
		id,
		shade(nx, ny, nz, rgb) {
			let r = p.ambient, g = p.ambient, b = p.ambient, spec = 0;
			for (let q = 0; q < lights.length; q++) {
				const L = lights[q];
				const d = Math.max(0, nx * L.d[0] + ny * L.d[1] + nz * L.d[2]);
				const k = p.diffuse * (L.w / wsum) * (dpow === 1 ? d : Math.pow(d, dpow));
				r += k * L.tint[0];
				g += k * L.tint[1];
				b += k * L.tint[2];
				if (q === 0 || p.specAll) {
					const h = Math.max(0, nx * L.h[0] + ny * L.h[1] + nz * L.h[2]);
					spec += (q === 0 ? 1 : L.w / wsum) * Math.pow(h, p.shininess);
				}
			}
			const s = p.specular * 255 * spec;
			return [
				Math.min(255, rgb[0] * r + s),
				Math.min(255, rgb[1] * g + s),
				Math.min(255, rgb[2] * b + s)
			];
		}
	};
}
var FASTMOL = {
	id: "fast-mol",
	label: "fast-mol 默认",
	group: "fast-mol",
	color: (_s, _z, cpk) => liftDarkNeutral(cpk),
	shader: litShader("fast-mol", {
		ambient: .36,
		diffuse: .92,
		lights: [{
			dir: [
				-8,
				-12,
				10
			],
			w: .7
		}, {
			dir: [
				10,
				4,
				-4
			],
			w: .22,
			tint: [
				221 / 255,
				238 / 255,
				1
			]
		}],
		specular: .14,
		shininess: 28
	}),
	bond: "split",
	outline: null,
	rings: null,
	fog: "background",
	background: null,
	radius: (_s, _z, rCov, atomScale) => atomScale * rCov,
	stick: .1,
	waist: 1,
	minBall: null
};
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/look/theme.ts
var byId = /* @__PURE__ */ new Map([[FASTMOL.id, FASTMOL]]);
var warned = /* @__PURE__ */ new Set();
/**
* A theme by id, or the theme itself if one is handed in; undefined gives
* the default. An id that is not registered warns once and gives the default
* too — the look falls back rather than the viewer failing.
*/
function themeById(theme) {
	if (typeof theme === "object" && theme) return theme;
	if (!theme) return FASTMOL;
	const t = byId.get(theme);
	if (t) return t;
	if (!warned.has(theme)) {
		warned.add(theme);
		console.warn(`[molview] no theme "${theme}" is registered, so the default is used. The ready-made styles are in 'fast-mol/themes': import { registerCatalogue } from 'fast-mol/themes'; registerCatalogue();`);
	}
	return FASTMOL;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/io/read.ts
function parseXYZ(text) {
	const lines = text.split(/\r?\n/);
	let i = 0;
	const frames = [], comments = [];
	let symbols = null;
	while (i < lines.length) {
		while (i < lines.length && lines[i].trim() === "") i++;
		if (i >= lines.length) break;
		const n = parseInt(lines[i].trim(), 10);
		if (!Number.isFinite(n) || n <= 0) throw new Error(`XYZ: expected atom count on line ${i + 1}, got "${lines[i]}"`);
		comments.push((lines[i + 1] ?? "").trim());
		const coords = new Float32Array(n * 3);
		const syms = [];
		for (let k = 0; k < n; k++) {
			const ln = lines[i + 2 + k];
			if (ln == null) throw new Error(`XYZ: file ends mid-frame (wanted ${n} atoms)`);
			const p = ln.trim().split(/\s+/);
			if (p.length < 4) throw new Error(`XYZ: bad atom line ${i + 3 + k}: "${ln}"`);
			syms.push(normalizeSymbol(p[0]));
			const x = Number(p[1]), y = Number(p[2]), z = Number(p[3]);
			if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) throw new Error(`XYZ: bad coordinate on line ${i + 3 + k}: "${ln.trim()}"`);
			coords[k * 3] = x;
			coords[k * 3 + 1] = y;
			coords[k * 3 + 2] = z;
		}
		if (symbols === null) symbols = syms;
		else if (syms.length !== symbols.length || syms.some((sym, k) => sym !== symbols[k])) throw new Error("XYZ: composition changes between frames — not a trajectory");
		frames.push(coords);
		i += 2 + n;
	}
	if (!frames.length || !symbols) throw new Error("XYZ: no frames found");
	return {
		symbols,
		frames,
		comments
	};
}
/**
* Normal-mode animation: expand one geometry + displacement vectors into a
* closed loop of frames, so a vibrational mode plays as a trajectory.
* `displacements` is Float32Array(n*3), same layout as coords.
*/
function modeToFrames(coords, displacements, { amplitude = .6, steps = 24 } = {}) {
	const frames = [];
	for (let s = 0; s < steps; s++) {
		const phase = Math.sin(s / steps * 2 * Math.PI) * amplitude;
		const f = new Float32Array(coords.length);
		for (let k = 0; k < coords.length; k++) f[k] = coords[k] + displacements[k] * phase;
		frames.push(f);
	}
	return frames;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/io/cube.ts
var BOHR$1 = .529177210903;
var SYMBOL_OF$1 = new Map(ELEMENT_LIST.map((e) => [e.Z, e.symbol]));
/** Grid size ceiling for anything that walks every cell. */
var CUBE_MAX_POINTS = 6e7;
function parseCube(text, { orbital = 0 } = {}) {
	const lines = text.split(/\r?\n/);
	if (lines.length < 7) throw new Error("cube: too short to be a cube file");
	const row = (n, want, what) => {
		const t = (lines[n] ?? "").trim().split(/\s+/).map(Number);
		if (t.length < want || t.slice(0, want).some((v) => !Number.isFinite(v))) throw new Error(`cube: line ${n + 1} is not ${what}: "${(lines[n] ?? "").trim()}"`);
		return t;
	};
	const head = row(2, 4, "the atom count and origin");
	const nAtomsRaw = Math.trunc(head[0]);
	const isOrbital = nAtomsRaw < 0, nAtoms = Math.abs(nAtomsRaw);
	const axes = [
		3,
		4,
		5
	].map((n) => row(n, 4, "a grid axis"));
	const unit = axes[0][0] < 0 ? 1 : BOHR$1;
	const dims = axes.map((a) => Math.abs(Math.trunc(a[0])));
	if (dims.some((d) => d < 2)) throw new Error(`cube: a grid of ${dims.join("×")} points has no surface to find`);
	const total = dims[0] * dims[1] * dims[2];
	if (total > 6e7) throw new Error(`cube: ${total} grid points is more than ${CUBE_MAX_POINTS}`);
	const atoms = [];
	for (let a = 0; a < nAtoms; a++) {
		const t = row(6 + a, 5, "an atom (Z, charge, x, y, z)");
		const Z = Math.trunc(t[0]);
		atoms.push({
			Z,
			symbol: SYMBOL_OF$1.get(Z) ?? (() => {
				throw new Error(`cube: no element with atomic number ${Z}`);
			})(),
			charge: t[1],
			x: t[2] * unit,
			y: t[3] * unit,
			z: t[4] * unit
		});
	}
	let next = 6 + nAtoms;
	let orbitals = null;
	if (isOrbital) {
		const t = (lines[next++] ?? "").trim().split(/\s+/).map(Number);
		const nmo = Math.trunc(t[0]);
		let idx = t.slice(1);
		while (idx.length < nmo && next < lines.length) idx = idx.concat((lines[next++] ?? "").trim().split(/\s+/).filter(Boolean).map(Number));
		if (!(nmo >= 1) || idx.length < nmo) throw new Error("cube: the orbital header line does not list its orbitals");
		orbitals = idx.slice(0, nmo).map(Math.trunc);
	}
	const nmo = orbitals?.length ?? 1;
	if (orbital < 0 || orbital >= nmo) throw new Error(`cube: orbital ${orbital} requested, the file has ${nmo}`);
	const data = new Float32Array(total);
	let n = 0, take = 0;
	outer: for (let l = next; l < lines.length; l++) {
		const s = lines[l];
		let p = 0;
		const len = s.length;
		while (p < len) {
			while (p < len && s.charCodeAt(p) <= 32) p++;
			if (p >= len) break;
			let q = p;
			while (q < len && s.charCodeAt(q) > 32) q++;
			if (take === orbital) {
				const v = Number(s.slice(p, q));
				if (!Number.isFinite(v)) throw new Error(`cube: "${s.slice(p, q)}" on line ${l + 1} is not a number`);
				data[n++] = v;
				if (n === total && nmo === 1) break outer;
			}
			take = (take + 1) % nmo;
			p = q;
		}
	}
	if (n < total) throw new Error(`cube: the grid is ${dims.join("×")} = ${total} points but the file has ${n}`);
	let min = Infinity, max = -Infinity;
	for (let i = 0; i < total; i++) {
		const v = data[i];
		if (v < min) min = v;
		if (v > max) max = v;
	}
	return {
		comments: [lines[0] ?? "", lines[1] ?? ""],
		origin: [
			head[1] * unit,
			head[2] * unit,
			head[3] * unit
		],
		dims,
		vectors: axes.map((a) => [
			a[1] * unit,
			a[2] * unit,
			a[3] * unit
		]),
		atoms,
		data,
		orbitals,
		orbital,
		min,
		max
	};
}
/**
* Trilinear sample of the field at a world point (Å). Outside the grid there
* is no value: NaN, which the callers treat as "not covered" rather than 0 —
* unless `clamp`, which takes the nearest edge value instead, what painting a
* surface that pokes a little past a coarser grid wants.
*/
function sampleCube(c, x, y, z, clamp = false) {
	const [a, b, d] = c.vectors;
	const det = a[0] * (b[1] * d[2] - b[2] * d[1]) - a[1] * (b[0] * d[2] - b[2] * d[0]) + a[2] * (b[0] * d[1] - b[1] * d[0]);
	if (Math.abs(det) < 1e-18) return NaN;
	const px = x - c.origin[0], py = y - c.origin[1], pz = z - c.origin[2];
	const fi = (px * (b[1] * d[2] - b[2] * d[1]) - py * (b[0] * d[2] - b[2] * d[0]) + pz * (b[0] * d[1] - b[1] * d[0])) / det;
	const fj = (a[0] * (py * d[2] - pz * d[1]) - a[1] * (px * d[2] - pz * d[0]) + a[2] * (px * d[1] - py * d[0])) / det;
	const fk = (a[0] * (b[1] * pz - b[2] * py) - a[1] * (b[0] * pz - b[2] * px) + a[2] * (b[0] * py - b[1] * px)) / det;
	const [nx, ny, nz] = c.dims;
	const eps = 1e-6;
	if (!clamp && (fi < -1e-6 || fj < -1e-6 || fk < -1e-6 || fi > nx - 1 + eps || fj > ny - 1 + eps || fk > nz - 1 + eps)) return NaN;
	return trilinear(c, Math.min(nx - 1, Math.max(0, fi)), Math.min(ny - 1, Math.max(0, fj)), Math.min(nz - 1, Math.max(0, fk)));
}
function trilinear(c, fi, fj, fk) {
	const [nx, ny, nz] = c.dims;
	const i0 = Math.min(nx - 2, Math.max(0, Math.floor(fi))), j0 = Math.min(ny - 2, Math.max(0, Math.floor(fj)));
	const k0 = Math.min(nz - 2, Math.max(0, Math.floor(fk)));
	const u = fi - i0, v = fj - j0, w = fk - k0;
	const g = c.data, s0 = ny * nz, s1 = nz;
	const at = (i, j, k) => g[i * s0 + j * s1 + k];
	const c00 = at(i0, j0, k0) * (1 - w) + at(i0, j0, k0 + 1) * w;
	const c01 = at(i0, j0 + 1, k0) * (1 - w) + at(i0, j0 + 1, k0 + 1) * w;
	const c10 = at(i0 + 1, j0, k0) * (1 - w) + at(i0 + 1, j0, k0 + 1) * w;
	const c11 = at(i0 + 1, j0 + 1, k0) * (1 - w) + at(i0 + 1, j0 + 1, k0 + 1) * w;
	return (c00 * (1 - v) + c01 * v) * (1 - u) + (c10 * (1 - v) + c11 * v) * u;
}
/**
* A starting isovalue for what the field looks like. A density (never
* negative) takes 0.001 a.u. — the usual van der Waals-like surface — or a
* tenth of its peak if that is below the field's range; an orbital (it has
* both signs) 0.03, bounded by a third of its largest value.
*/
function defaultIsovalue(c) {
	const peak = Math.max(Math.abs(c.min), Math.abs(c.max));
	if (!(peak > 0)) return .05;
	if (c.min >= -1e-9) return c.max > .005 ? .001 : peak * .1;
	return Math.min(.03, peak / 3);
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/io/calc.ts
/** The kinds of calculation a Gaussian route line asks for. */
function gaussianJobKinds(route) {
	const normalized = route.toLowerCase().replace(/^#[pnt]?/, "").replace(/\s*=\s*/g, "=").replace(/\(\s*/g, "(").replace(/\s*\)/g, ")").replace(/\s*,\s*/g, ",");
	const kinds = /* @__PURE__ */ new Set();
	for (const token of normalized.split(/\s+/)) {
		const [keyword = "", options = ""] = token.split(/[=(](.*)/s);
		if (keyword === "opt" || keyword === "optimization") {
			kinds.add("opt");
			if (/\b(ts|qst2|qst3|saddle=\d)\b/.test(options)) kinds.add("ts");
			if (/\bmodredundant\b/.test(options)) kinds.add("scan");
		}
		if (keyword === "freq" || keyword === "frequency") kinds.add("freq");
		if (keyword === "irc") kinds.add("irc");
		if (keyword === "scan") kinds.add("scan");
	}
	return [...kinds];
}
/** The kinds of calculation an ORCA `!` keyword line asks for. */
function orcaJobKinds(keywords) {
	const kinds = /* @__PURE__ */ new Set();
	for (const token of keywords.toLowerCase().split(/\s+/)) {
		if (token === "optts" || token === "scants") kinds.add("opt").add("ts");
		else if (/^(opt|tightopt|verytightopt|looseopt|copt|zopt|gdiis-opt|l-opt|l-copt)$/.test(token)) kinds.add("opt");
		if (/^(freq|numfreq|anfreq)$/.test(token)) kinds.add("freq");
		if (token === "irc") kinds.add("irc");
	}
	return [...kinds];
}
/** A job as the route says it, before the file says how it ended. Nothing declared is a single point. */
function newJob(kinds, route) {
	const job = {
		kinds: kinds.length ? kinds : ["sp"],
		termination: "incomplete"
	};
	if (route) job.route = route;
	if (kinds.includes("opt")) job.optimized = false;
	return job;
}
var GAUSSIAN_CONVERGENCE = /^\s*(Maximum Force|RMS\s+Force|Maximum Displacement|RMS\s+Displacement)\s+(\S+)\s+(\S+)\s+(YES|NO)\b/;
var ORCA_CONVERGENCE = /^\s*(Energy change|RMS gradient|MAX gradient|RMS step|MAX step)\s+(\S+)\s+(\S+)\s+(YES|NO)\b/;
/** A number as Fortran prints it (`1.0D-03`); NaN for what is not one (`********`). */
function fortranNumber(token) {
	return Number(token.replace(/[dD]/, "e"));
}
function convergenceItem(m) {
	return {
		name: m[1].replace(/\s+/g, " ").trim(),
		value: fortranNumber(m[2]),
		threshold: fortranNumber(m[3]),
		converged: m[4] === "YES"
	};
}
var GAUSSIAN_THERMO = [
	[/Zero-point correction=\s+(-?\d+\.\d+)/, "zeroPointEnergy"],
	[/Sum of electronic and zero-point Energies=\s+(-?\d+\.\d+)/, "electronicPlusZpe"],
	[/Sum of electronic and thermal Energies=\s+(-?\d+\.\d+)/, "internalEnergy"],
	[/Sum of electronic and thermal Enthalpies=\s+(-?\d+\.\d+)/, "enthalpy"],
	[/Sum of electronic and thermal Free Energies=\s+(-?\d+\.\d+)/, "gibbsFreeEnergy"]
];
var ORCA_THERMO = [
	[/^\s*Temperature\s+\.\.\.\s+(\d+\.\d+)\s+K/, "temperature"],
	[/^\s*Pressure\s+\.\.\.\s+(\d+\.\d+)\s+atm/, "pressure"],
	[/^\s*Zero point energy\s+\.\.\.\s+(-?\d+\.\d+)\s+Eh/, "zeroPointEnergy"],
	[/^\s*Total thermal energy\s+(?:\.\.\.\s+)?(-?\d+\.\d+)\s+Eh/, "internalEnergy"],
	[/^\s*Total Enthalpy\s+\.\.\.\s+(-?\d+\.\d+)\s+Eh/, "enthalpy"],
	[/^\s*Final Gibbs free energy\s+\.\.\.\s+(-?\d+\.\d+)\s+Eh/, "gibbsFreeEnergy"]
];
/**
* What the parts of a reading say against each other and against what the job promised. Warnings only: the data is
* left as read. `frequencies` is every real mode's wavenumber when the file had modes, undefined when it had none.
*/
function checkCalculation(c, lastSymbols, frequencies) {
	const warnings = [];
	const warn = (code, message) => warnings.push({
		code,
		message
	});
	const { jobs } = c;
	jobs.forEach((job, i) => {
		const label = jobs.length > 1 ? `job ${i + 1}` : "the calculation";
		if (job.termination === "error") warn("abnormal-termination", `${label} ended with an error`);
		if (job.termination === "incomplete") warn("incomplete-output", `${label} has no normal-termination line: it may still be running, or the file is cut short`);
		if (job.optimized === false && job.termination === "normal") warn("not-converged", `the geometry optimisation of ${label} did not converge`);
		if (job.kinds.includes("freq") && job.termination === "normal" && !frequencies) warn("missing-frequencies", `${label} asked for frequencies but the output has none`);
	});
	if (frequencies) {
		const imaginary = frequencies.filter((f) => f < 0);
		const list = imaginary.map((f) => `${f.toFixed(1)} cm⁻¹`).join(", ");
		if (jobs.some((j) => j.kinds.includes("ts"))) {
			if (imaginary.length !== 1) warn("imaginary-frequencies", `a transition state has exactly one imaginary frequency; this has ${imaginary.length}${list ? ` (${list})` : ""}`);
		} else if (imaginary.length) warn("imaginary-frequencies", `the structure has ${imaginary.length} imaginary frequenc${imaginary.length === 1 ? "y" : "ies"} (${list}): it is not a minimum`);
	}
	if (c.charge === void 0 || c.multiplicity === void 0) warn("missing-charge-multiplicity", "the output does not give the charge or the multiplicity");
	else if (lastSymbols) {
		const problem = spinStateProblem(lastSymbols, c.charge, c.multiplicity);
		if (problem) warn("multiplicity-mismatch", problem);
	}
	return warnings;
}
/** The last energy any step has. */
function lastEnergy(steps) {
	for (let i = steps.length - 1; i >= 0; i--) {
		const e = steps[i].energy;
		if (e !== null) return e;
	}
}
/** Whether two geometries of the same atoms are the same to a millionth of an ångström. */
function sameGeometry(a, b) {
	if (a.length !== b.length) return false;
	for (let k = 0; k < a.length; k++) if (Math.abs(a[k] - b[k]) >= 1e-6) return false;
	return true;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/io/structure.ts
var BOHR = .529177210903;
var SYMBOL_OF = new Map(ELEMENT_LIST.map((e) => [e.Z, e.symbol]));
function symbolOf(z, where) {
	const s = SYMBOL_OF.get(z);
	if (!s) throw new Error(`${where}: no element with atomic number ${z}`);
	return s;
}
var nums = (s) => s.trim().split(/\s+/).filter(Boolean).map(Number);
/** Frames of one composition; an optimisation that changes atom count is not one. */
function sameAtoms(frames, where) {
	const n = frames[0].symbols.length;
	frames.forEach((f, i) => {
		if (f.symbols.length !== n || f.symbols.some((s, k) => s !== frames[0].symbols[k])) throw new Error(`${where}: the atoms change between frame 1 and frame ${i + 1}`);
	});
}
var DASHES = /^\s*-{10,}\s*$/;
function parseGaussian(text) {
	const lines = text.split(/\r?\n/);
	const blocks = [];
	const jobs = [];
	const thermo = {};
	let version, charge, multiplicity;
	let open = [];
	const current = () => {
		if (!jobs.length) jobs.push(newJob([], void 0));
		return jobs[jobs.length - 1];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (version === void 0) {
			const v = /^\s*Gaussian (\d+):\s+(\S+)/.exec(line);
			if (v) version = `${v[1]} (${v[2]})`;
		}
		if (/^\s*#/.test(line) && i > 0 && DASHES.test(lines[i - 1])) {
			let route = "";
			let j = i;
			for (; j < lines.length && !DASHES.test(lines[j]); j++) {
				const segment = lines[j].replace(/^ /, "");
				route += segment.length >= 70 ? segment : `${segment} `;
			}
			route = route.replace(/\s+/g, " ").trim();
			jobs.push(newJob(gaussianJobKinds(route), route));
			open = [];
			i = j;
			continue;
		}
		if (charge === void 0) {
			const cm = /Charge\s*=\s*(-?\d+)\s+Multiplicity\s*=\s*(\d+)/.exec(line);
			if (cm) {
				charge = Number(cm[1]);
				multiplicity = Number(cm[2]);
			}
		}
		const scf = /SCF Done:\s+E\(\S+\)\s*=\s*(-?\d+\.\d+)/.exec(line);
		if (scf) {
			for (const b of open) if (b.energy === null) b.energy = Number(scf[1]);
			continue;
		}
		if (/Item\s+Value\s+Threshold\s+Converged\?/.test(line)) {
			const items = [];
			for (let j = i + 1; j < lines.length; j++) {
				const cm = GAUSSIAN_CONVERGENCE.exec(lines[j]);
				if (!cm) break;
				items.push(convergenceItem(cm));
				i = j;
			}
			if (items.length) for (const b of open) b.convergence ??= items;
			open = [];
			continue;
		}
		if (/Optimization completed|Stationary point found/.test(line)) {
			const job = current();
			if (job.kinds.includes("opt") || job.kinds.includes("ts")) job.optimized = true;
			continue;
		}
		if (/Normal termination of Gaussian/.test(line)) {
			current().termination = "normal";
			continue;
		}
		if (/Error termination/.test(line)) {
			current().termination = "error";
			continue;
		}
		const tp = /Temperature\s+(\d+\.\d+)\s+Kelvin\.\s+Pressure\s+(\d+\.\d+)\s+Atm/.exec(line);
		if (tp) {
			thermo.temperature = Number(tp[1]);
			thermo.pressure = Number(tp[2]);
			continue;
		}
		for (const [re, key] of GAUSSIAN_THERMO) {
			const tm = re.exec(line);
			if (tm) thermo[key] = Number(tm[1]);
		}
		const m = /^\s+(Standard|Input|Z-Matrix) orientation:/.exec(line);
		if (!m) continue;
		let j = i + 1;
		while (j < lines.length && !DASHES.test(lines[j])) j++;
		j += 4;
		const symbols = [], xyz = [];
		for (; j < lines.length && !DASHES.test(lines[j]); j++) {
			const t = lines[j].trim().split(/\s+/);
			if (t.length < 6) continue;
			const z = Number(t[1]);
			if (!(z > 0)) continue;
			symbols.push(symbolOf(z, "Gaussian log"));
			xyz.push(Number(t[3]), Number(t[4]), Number(t[5]));
		}
		if (symbols.length) {
			current();
			const block = {
				kind: m[1],
				symbols,
				xyz,
				job: jobs.length - 1,
				energy: null,
				convergence: null
			};
			blocks.push(block);
			open.push(block);
		}
	}
	if (!blocks.length) throw new Error("Gaussian log: no \"Standard orientation\" / \"Input orientation\" table — was the job run with output of geometries (it is by default)?");
	const kind = [
		"Standard",
		"Input",
		"Z-Matrix"
	].find((k) => blocks.some((b) => b.kind === k));
	const chosen = [];
	for (const b of blocks.filter((q) => q.kind === kind)) {
		const prev = chosen[chosen.length - 1];
		if (prev && prev.job === b.job && prev.symbols.length === b.symbols.length && sameGeometry(prev.xyz, b.xyz)) {
			prev.energy ??= b.energy;
			prev.convergence ??= b.convergence;
		} else chosen.push(b);
	}
	sameAtoms(chosen, "Gaussian log");
	const symbols = chosen[0].symbols, n = symbols.length;
	const out = {
		format: "gaussian",
		symbols,
		frames: chosen.map((b) => Float32Array.from(b.xyz)),
		comments: chosen.map((_, i) => `step ${i + 1}`)
	};
	const steps = chosen.map((b) => ({
		energy: b.energy,
		convergence: b.convergence,
		job: b.job
	}));
	let modes = [];
	for (let i = 0; i < lines.length; i++) {
		if (/Harmonic frequencies \(cm\*\*-1\)/.test(lines[i])) {
			modes = [];
			continue;
		}
		const f = /^\s*Frequencies -{2,3}\s+(.+)$/.exec(lines[i]);
		if (!f) continue;
		const freqs = nums(f[1]);
		const k = freqs.length;
		let inten = null, raman = null;
		let j = i + 1;
		for (; j < Math.min(lines.length, i + 12); j++) {
			const im = /^\s*IR Inten(?:sities)?\s+-{2,3}\s+(.+)$/.exec(lines[j]);
			if (im) inten = nums(im[1]);
			const rm = /^\s*Raman Activ(?:ities)?\s+-{2,3}\s+(.+)$/.exec(lines[j]);
			if (rm) raman = nums(rm[1]);
		}
		const disp = Array.from({ length: k }, () => new Float32Array(3 * n));
		for (j = i + 1; j < lines.length && j < i + 14 + 3 * n; j++) {
			if (/^\s*Atom\s+AN\s+X/.test(lines[j])) {
				for (let a = 0; a < n; a++) {
					const t = nums(lines[j + 1 + a] ?? "");
					for (let m = 0; m < k; m++) for (let c = 0; c < 3; c++) disp[m][a * 3 + c] = t[2 + m * 3 + c] ?? 0;
				}
				break;
			}
			if (/^\s*Coord\s+Atom\s+Element:/.test(lines[j])) {
				for (let r = 0; r < 3 * n; r++) {
					const t = (lines[j + 1 + r] ?? "").trim().split(/\s+/);
					const row = Number(t[0]) - 1;
					for (let m = 0; m < k; m++) disp[m][row] = Number(t[3 + m] ?? 0);
				}
				break;
			}
		}
		for (let m = 0; m < k; m++) modes.push({
			frequency: freqs[m],
			intensity: inten?.[m] ?? null,
			raman: raman?.[m] ?? null,
			displacements: disp[m]
		});
	}
	if (modes.length) out.modes = modes;
	out.calc = finishCalc("gaussian", version, charge, multiplicity, jobs, steps, thermo, symbols, modes);
	return out;
}
/** The calculation as read, with its warnings and its last energy. */
function finishCalc(program, version, charge, multiplicity, jobs, steps, thermo, symbols, modes) {
	const c = {
		program,
		jobs,
		steps
	};
	if (version) c.version = version;
	if (charge !== void 0) c.charge = charge;
	if (multiplicity !== void 0) c.multiplicity = multiplicity;
	if (Object.keys(thermo).length) c.thermochemistry = thermo;
	const energy = lastEnergy(steps);
	return {
		...c,
		...energy !== void 0 ? { energy } : {},
		warnings: checkCalculation(c, symbols, modes.length ? modes.map((m) => m.frequency) : void 0)
	};
}
/** The numbers of one fchk section; its data lines start with a space, headers do not. */
function fchkArray(lines, label) {
	const i = lines.findIndex((l) => l.startsWith(label) && /\sN=\s*\d+/.test(l));
	if (i < 0) return null;
	const out = [];
	for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]); j++) out.push(...nums(lines[j]));
	return out;
}
function parseFchk(text) {
	const lines = text.split(/\r?\n/);
	const zs = fchkArray(lines, "Atomic numbers");
	const xyz = fchkArray(lines, "Current cartesian coordinates");
	if (!zs || !xyz) throw new Error("fchk: no \"Atomic numbers\" / \"Current cartesian coordinates\" section");
	if (xyz.length !== 3 * zs.length) throw new Error(`fchk: ${zs.length} atoms but ${xyz.length} coordinates`);
	const symbols = zs.map((z) => symbolOf(z, "fchk"));
	const out = {
		format: "fchk",
		symbols,
		frames: [Float32Array.from(xyz, (v) => v * BOHR)],
		comments: [(lines[0] ?? "").trim()]
	};
	const vib = fchkArray(lines, "Vib-Modes"), e2 = fchkArray(lines, "Vib-E2");
	if (vib && e2 && vib.length % (3 * symbols.length) === 0) {
		const nm = vib.length / (3 * symbols.length);
		if (e2.length >= nm) out.modes = Array.from({ length: nm }, (_, m) => ({
			frequency: e2[m],
			intensity: e2.length >= 4 * nm ? e2[3 * nm + m] : null,
			raman: null,
			displacements: Float32Array.from(vib.slice(m * 3 * symbols.length, (m + 1) * 3 * symbols.length))
		}));
	}
	return out;
}
function parseOrca(text) {
	const lines = text.split(/\r?\n/);
	const row = /^\s*([A-Za-z]{1,2})[A-Za-z0-9_.:]*\s+(-?\d+\.\d+)\s+(-?\d+\.\d+)\s+(-?\d+\.\d+)\s*$/;
	const geoms = [];
	const thermo = {};
	const keywordLines = [];
	let version, charge, multiplicity;
	let optimized, termination = "incomplete";
	let scfTotal = null, tddft = false, input = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (version === void 0) {
			const v = /Program Version\s+(\S+)/.exec(line);
			if (v) version = v[1];
		}
		const echoed = /^\|\s*\d+>\s?(.*)$/.exec(line);
		if (echoed) {
			const content = echoed[1].trim();
			if (content.startsWith("!")) keywordLines.push(content.slice(1));
			input += ` ${content}`;
			continue;
		}
		if (charge === void 0) {
			const cm = /^\s*Total Charge\s+Charge\s+\.+\s+(-?\d+)/.exec(line);
			if (cm) charge = Number(cm[1]);
		}
		if (multiplicity === void 0) {
			const mm = /^\s*Multiplicity\s+Mult\s+\.+\s+(\d+)/.exec(line);
			if (mm) multiplicity = Number(mm[1]);
		}
		const st = /^Total Energy\s+:\s+(-?\d+\.\d+)\s+Eh/.exec(line);
		if (st) {
			scfTotal = Number(st[1]);
			continue;
		}
		if (/ORCA TD-DFT\/TDA CALCULATION|NOW LEAVING ORCA_CIS/.test(line)) {
			tddft = true;
			continue;
		}
		const fe = /^\s*FINAL SINGLE POINT ENERGY\s+(-?\d+\.\d+)/.exec(line);
		if (fe) {
			const g = geoms[geoms.length - 1];
			const ground = tddft && !/\biroot\b/i.test(input) && scfTotal !== null;
			if (g) g.energy = ground ? scfTotal : Number(fe[1]);
			continue;
		}
		if (/\|Geometry convergence\|/.test(line)) {
			const items = [];
			for (let j = i + 1; j < lines.length && j < i + 12; j++) {
				const cm = ORCA_CONVERGENCE.exec(lines[j]);
				if (cm) items.push(convergenceItem(cm));
			}
			const g = geoms[geoms.length - 1];
			if (g && items.length) g.convergence = items;
			continue;
		}
		if (/THE OPTIMIZATION HAS CONVERGED/.test(line)) optimized = true;
		else if (/The optimization did not converge/i.test(line)) optimized = false;
		else if (/ORCA TERMINATED NORMALLY/.test(line)) termination = "normal";
		else if (/ORCA finished by error termination|aborting the run/.test(line)) termination = "error";
		for (const [re, key] of ORCA_THERMO) {
			const tm = re.exec(line);
			if (tm) thermo[key] = Number(tm[1]);
		}
		if (line.trim() !== "CARTESIAN COORDINATES (ANGSTROEM)") continue;
		let j = i + 1;
		if (DASHES.test(lines[j] ?? "")) j++;
		const symbols = [], xyz = [];
		for (; j < lines.length; j++) {
			const m = row.exec(lines[j]);
			if (!m) break;
			symbols.push(normalizeSymbol(m[1]));
			xyz.push(Number(m[2]), Number(m[3]), Number(m[4]));
		}
		if (!symbols.length) continue;
		const prev = geoms[geoms.length - 1];
		if (prev && prev.xyz.length === xyz.length && prev.xyz.every((v, k) => v === xyz[k])) continue;
		geoms.push({
			symbols,
			xyz,
			energy: null,
			convergence: null
		});
	}
	if (!geoms.length) throw new Error("ORCA output: no \"CARTESIAN COORDINATES (ANGSTROEM)\" block");
	sameAtoms(geoms, "ORCA output");
	const symbols = geoms[0].symbols, n = symbols.length;
	const out = {
		format: "orca",
		symbols,
		frames: geoms.map((g) => Float32Array.from(g.xyz)),
		comments: geoms.map((_, i) => `step ${i + 1}`)
	};
	const steps = geoms.map((g) => ({
		energy: g.energy,
		convergence: g.convergence,
		job: 0
	}));
	const route = keywordLines.length ? keywordLines.join(" ").replace(/\s+/g, " ").trim() : void 0;
	const kinds = orcaJobKinds(route ?? "");
	const job = newJob(kinds, route);
	job.termination = termination;
	if (kinds.includes("opt")) job.optimized = optimized ?? false;
	let fi = -1, ni = -1;
	for (let k = lines.length - 1; k >= 0 && ni < 0; k--) if (lines[k].trim() === "NORMAL MODES") ni = k;
	for (let k = ni - 1; k >= 0 && ni >= 0 && fi < 0; k--) if (lines[k].trim() === "VIBRATIONAL FREQUENCIES") fi = k;
	if (fi >= 0 && ni > fi) {
		const freqs = [];
		for (let j = fi + 1; j < ni; j++) {
			const m = /^\s*(\d+):\s+(-?\d+\.\d+)\s+cm\*\*-1/.exec(lines[j]);
			if (m) freqs[Number(m[1])] = Number(m[2]);
		}
		const cols = 3 * n;
		const mat = Array.from({ length: cols }, () => []);
		let started = false;
		for (let j = ni + 1; j < lines.length; j++) {
			const l = lines[j];
			if (started && /^-{5,}/.test(l.trim())) break;
			const t = l.trim().split(/\s+/);
			if (!t[0] || !/^\d+$/.test(t[0])) continue;
			if (t.every((x) => /^\d+$/.test(x))) {
				started = true;
				continue;
			}
			if (!started || t.length < 2 || !t.slice(1).every((x) => /^-?\d+\.\d+$/.test(x))) continue;
			const r = Number(t[0]);
			if (r < cols) mat[r].push(...t.slice(1).map(Number));
		}
		const inten = /* @__PURE__ */ new Map();
		const si = lines.findIndex((l, k) => k > ni && l.trim() === "IR SPECTRUM");
		if (si >= 0) {
			const hdr = lines.slice(si + 1, si + 8).find((l) => /\bMode\b/.test(l)) ?? "";
			if (/\bInt\b/.test(hdr)) for (let j = si + 1; j < lines.length; j++) {
				const m = /^\s*(\d+):\s+-?\d+\.\d+\s+-?\d+\.\d+\s+(-?\d+\.\d+)/.exec(lines[j]);
				if (m) inten.set(Number(m[1]), Number(m[2]));
				else if (inten.size && lines[j].trim() === "") break;
			}
		}
		const ram = /* @__PURE__ */ new Map();
		const ri = lines.findIndex((l, k) => k > ni && l.trim() === "RAMAN SPECTRUM");
		if (ri >= 0) for (let j = ri + 1; j < lines.length; j++) {
			const m = /^\s*(\d+):\s+-?\d+\.\d+\s+(-?\d+\.\d+)/.exec(lines[j]);
			if (m) ram.set(Number(m[1]), Number(m[2]));
			else if (ram.size && lines[j].trim() === "") break;
		}
		if (mat.every((r) => r.length === cols) && freqs.length >= cols) {
			const modes = [];
			for (let m = 0; m < cols; m++) {
				if (Math.abs(freqs[m]) < .01) continue;
				modes.push({
					frequency: freqs[m],
					intensity: inten.get(m) ?? null,
					raman: ram.get(m) ?? null,
					displacements: Float32Array.from({ length: cols }, (_, r) => mat[r][m])
				});
			}
			if (modes.length) out.modes = modes;
		}
	}
	out.calc = finishCalc("orca", version, charge, multiplicity, [job], steps, thermo, symbols, out.modes ?? []);
	return out;
}
function parseMolRecord(rec, where) {
	const lines = rec.split(/\r?\n/);
	const counts = lines[3] ?? "";
	if (/V3000/.test(counts)) throw new Error(`${where}: V3000 molfiles are not supported (V2000 only)`);
	const na = parseInt(counts.slice(0, 3), 10), nb = parseInt(counts.slice(3, 6), 10);
	if (!Number.isFinite(na) || !Number.isFinite(nb) || na <= 0) throw new Error(`${where}: line 4 is not an MDL counts line ("${counts.trim()}")`);
	const symbols = [], xyz = [];
	for (let a = 0; a < na; a++) {
		const l = lines[4 + a] ?? "";
		const x = parseFloat(l.slice(0, 10)), y = parseFloat(l.slice(10, 20)), z = parseFloat(l.slice(20, 30));
		if (![
			x,
			y,
			z
		].every(Number.isFinite)) throw new Error(`${where}: atom ${a + 1} has no coordinates`);
		symbols.push(normalizeSymbol(l.slice(31, 34).trim()));
		xyz.push(x, y, z);
	}
	const bonds = [];
	for (let b = 0; b < nb; b++) {
		const l = lines[4 + na + b] ?? "";
		const i = parseInt(l.slice(0, 3), 10) - 1, j = parseInt(l.slice(3, 6), 10) - 1, t = parseInt(l.slice(6, 9), 10);
		if (!(i >= 0 && j >= 0 && i < na && j < na)) throw new Error(`${where}: bond ${b + 1} names a missing atom`);
		bonds.push([
			i,
			j,
			t === 4 ? 1.5 : t >= 1 && t <= 3 ? t : 1
		]);
	}
	return {
		symbols,
		xyz,
		bonds,
		title: (lines[0] ?? "").trim()
	};
}
function parseMol(text, sdf = false) {
	const where = sdf ? "SDF" : "MOL";
	const records = text.split(/^\$\$\$\$\s*$/m).map((r) => r.replace(/^\r?\n/, "")).filter((r) => r.trim() !== "");
	if (!records.length) throw new Error(`${where}: empty file`);
	const mols = (sdf ? records : records.slice(0, 1)).map((r, i) => parseMolRecord(r, `${where} record ${i + 1}`));
	sameAtoms(mols, where);
	return {
		format: sdf ? "sdf" : "mol",
		symbols: mols[0].symbols,
		frames: mols.map((m) => Float32Array.from(m.xyz)),
		comments: mols.map((m, i) => m.title || `record ${i + 1}`),
		bonds: mols[0].bonds
	};
}
var BY_EXTENSION = {
	xyz: "xyz",
	fchk: "fchk",
	fch: "fchk",
	mol: "mol",
	sdf: "sdf",
	sd: "sdf",
	cub: "cube",
	cube: "cube",
	log: "sniff",
	out: "sniff",
	lis: "sniff",
	g16: "sniff",
	g09: "sniff",
	txt: "sniff"
};
Object.keys(BY_EXTENSION);
/** Which format a text is, from its extension if that decides, else from what it says. */
function detectFormat(text, hint) {
	const by = BY_EXTENSION[(hint ?? "").toLowerCase().replace(/^.*\./, "")];
	if (by && by !== "sniff") return by;
	if (hint && !by) throw new Error(`cannot read "${hint}" — formats: ${Object.keys(BY_EXTENSION).join(", ")}`);
	const head = text.slice(0, 2e4);
	if (/Entering Gaussian System|Gaussian, Inc\.|Standard orientation:|Input orientation:/.test(text)) return "gaussian";
	if (/O\s+R\s+C\s+A|CARTESIAN COORDINATES \(ANGSTROEM\)/.test(text)) return "orca";
	const l = head.split(/\r?\n/);
	if ((l[2] ?? "").startsWith("Number of atoms")) return "fchk";
	if (/V2000|V3000/.test(l[3] ?? "")) return /^\$\$\$\$/m.test(text) ? "sdf" : "mol";
	const num4 = (s, intFirst) => new RegExp(`^\\s*-?\\d+${intFirst ? "" : "(?:\\.\\d*)?"}(?:\\s+[-+]?\\d*\\.?\\d+(?:[eE][-+]?\\d+)?){3}\\s*$`).test(s ?? "");
	if (num4(l[2], false) && num4(l[3], true) && num4(l[4], true) && num4(l[5], true)) return "cube";
	if (/^\s*\d+\s*$/.test(l.find((x) => x.trim() !== "") ?? "")) return "xyz";
	throw new Error(hint ? `cannot read "${hint}": not recognisably Gaussian, ORCA, fchk, MOL/SDF or XYZ` : "cannot tell what kind of file this is (Gaussian, ORCA, fchk, MOL/SDF or XYZ)");
}
/**
* Read a structure from file text. `hint` is a format name, an extension or a
* file name; the text decides when the hint does not.
*/
function parseStructure(text, hint) {
	switch (detectFormat(text, hint)) {
		case "xyz": return {
			format: "xyz",
			...parseXYZ(text)
		};
		case "gaussian": return parseGaussian(text);
		case "fchk": return parseFchk(text);
		case "orca": return parseOrca(text);
		case "mol": return parseMol(text);
		case "sdf": return parseMol(text, true);
		case "cube": {
			const c = parseCube(text);
			const xyz = new Float32Array(c.atoms.length * 3);
			c.atoms.forEach((a, i) => {
				xyz[3 * i] = a.x;
				xyz[3 * i + 1] = a.y;
				xyz[3 * i + 2] = a.z;
			});
			return {
				format: "cube",
				symbols: c.atoms.map((a) => a.symbol),
				frames: [xyz],
				comments: [c.comments.join(" ").trim()]
			};
		}
	}
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/loop.ts
function createLoop(autoSpeed, initialAutoRotate, hooks) {
	let frameIdx = 0;
	let playing = false;
	let autoRotate = initialAutoRotate;
	let running = false, raf = 0, lastT = 0, visible = true, playT = 0, fps = 20;
	function frame(dt) {
		if (autoRotate) hooks.spin(autoSpeed * dt);
		const n = hooks.frameCount();
		if (playing && n > 1) {
			playT += dt;
			if (playT > 1 / fps) {
				playT = 0;
				frameIdx = (frameIdx + 1) % n;
				hooks.onFrame(frameIdx);
			}
		}
		hooks.render();
	}
	function tick(now) {
		raf = 0;
		if (!running) return;
		const dt = lastT ? Math.min(.1, (now - lastT) / 1e3) : 1 / 60;
		lastT = now;
		frame(dt);
		raf = requestAnimationFrame(tick);
	}
	function start() {
		if (typeof requestAnimationFrame !== "function") return;
		if (running || !visible || hooks.isHidden() || !hooks.hasContent()) return;
		if (!autoRotate && !playing) return;
		running = true;
		lastT = 0;
		raf = requestAnimationFrame(tick);
	}
	function stop() {
		running = false;
		if (raf) cancelAnimationFrame(raf);
		raf = 0;
	}
	return {
		get frameCount() {
			return hooks.frameCount();
		},
		get running() {
			return running;
		},
		get frame() {
			return frameIdx;
		},
		set frame(i) {
			const was = frameIdx;
			frameIdx = Math.max(0, Math.min(hooks.frameCount() - 1, i | 0));
			hooks.render();
			if (frameIdx !== was) hooks.onFrame(frameIdx);
		},
		get playing() {
			return playing;
		},
		set playing(v) {
			playing = !!v;
			v ? start() : autoRotate || stop();
		},
		get fps() {
			return fps;
		},
		set fps(v) {
			fps = Math.max(1, Math.min(60, Number(v) || 20));
		},
		get autoRotate() {
			return autoRotate;
		},
		set autoRotate(v) {
			autoRotate = !!v;
			v ? start() : playing || stop();
		},
		reset() {
			frameIdx = 0;
		},
		start,
		stop,
		setVisible(v) {
			visible = v;
			if (visible) start();
			else stop();
		},
		handleVisibilityChange() {
			if (hooks.isHidden()) stop();
			else start();
		}
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/bonds.ts
/** Samples across the width. Ramps have narrow highlights; 13 catches them. */
var STOPS = 13;
/** Stick width in px at a projection factor, for a stick `stick` Å wide. */
function bondWidthFor(k, stick = .1) {
	return Math.max(.9, stick * k);
}
function lanesFor(ord) {
	if (ord <= 0) return [];
	if (ord < 1) return [{
		at: 0,
		dashed: true
	}];
	if (ord === 1.5) return [{
		at: -.5,
		dashed: false
	}, {
		at: .5,
		dashed: true
	}];
	if (ord >= 3) return [
		{
			at: -1,
			dashed: false
		},
		{
			at: 0,
			dashed: false
		},
		{
			at: 1,
			dashed: false
		}
	];
	if (ord >= 2) return [{
		at: -.5,
		dashed: false
	}, {
		at: .5,
		dashed: false
	}];
	return [{
		at: 0,
		dashed: false
	}];
}
function drawBond(ctx, g, i, j, ord, ci, cj, fade, shader, dpr, lane = null, multi = true, waist = 1) {
	const { px, py, pz, drawnR } = g;
	const k = g.scale * g.D / (g.D - (pz[i] + pz[j]) * .5);
	const bw = bondWidthFor(k, g.stick);
	const dx = px[j] - px[i], dy = py[j] - py[i], dz = (pz[j] - pz[i]) * k;
	const L = Math.hypot(dx, dy, dz);
	const lt = Math.hypot(dx, dy);
	if (L < 1e-6 || lt < .5) return;
	const ax = dx / L, ay = dy / L, az = dz / L;
	const tx = dx / lt, ty = dy / lt;
	const ux = -ty, uy = tx;
	const lanes = multi ? lanesFor(ord) : ord > 0 ? [{
		at: 0,
		dashed: ord < 1
	}] : [];
	if (!lanes.length) return;
	const rl = (lanes.length > 1 ? Math.max(.8, bw * .72) : lanes[0].dashed ? Math.max(.8, bw * .5) : bw) / 2;
	const sep = Math.max(1.4, bw * 1.6);
	const [lx, ly, lz] = lane ? [
		lane[0] * sep,
		-lane[1] * sep,
		lane[2] * sep
	] : [
		ux * sep,
		uy * sep,
		0
	];
	const split = ci[0] !== cj[0] || ci[1] !== cj[1] || ci[2] !== cj[2];
	const entry = (R, off) => Math.sqrt(Math.max(0, R * R - rl * rl - off * off));
	const ends = lanes.map((ln) => {
		const off = Math.abs(ln.at) * Math.hypot(lx, ly, lz);
		const ei = entry(drawnR[i], off), ej = entry(drawnR[j], off);
		const ox = lx * ln.at, oy = ly * ln.at;
		return {
			ln,
			z: lz * ln.at,
			hidden: ei + ej >= L,
			ei,
			ej,
			sx: px[i] + ax * ei + ox,
			sy: py[i] + ay * ei + oy,
			ex: px[j] - ax * ej + ox,
			ey: py[j] - ay * ej + oy
		};
	}).filter((e) => !e.hidden);
	if (!ends.length) return;
	ends.sort((p, q) => p.z - q.z);
	const period = Math.max(4, rl * 5), dash = period * .55;
	if (rl < .75 || typeof ctx.ellipse !== "function") {
		ctx.lineWidth = rl * 2;
		for (const e of ends) {
			const mx = (e.sx + e.ex) / 2, my = (e.sy + e.ey) / 2;
			const runs = split ? [[
				ci,
				e.sx,
				e.sy,
				mx,
				my
			], [
				cj,
				mx,
				my,
				e.ex,
				e.ey
			]] : [[
				ci,
				e.sx,
				e.sy,
				e.ex,
				e.ey
			]];
			if (e.ln.dashed) ctx.setLineDash?.([dash, period - dash]);
			for (const [c, x0, y0, x1, y1] of runs) {
				ctx.strokeStyle = css(mix(c, fade.rgb, fade.a));
				ctx.beginPath();
				ctx.moveTo(x0, y0);
				ctx.lineTo(x1, y1);
				ctx.stroke();
			}
			if (e.ln.dashed) ctx.setLineDash?.([]);
		}
		return;
	}
	const rx = Math.max(.01, rl * Math.abs(az));
	const fillFor = (c) => shader && rl >= 1 && gradientFor(ctx, shader, c, tx, ty, az, fade) || css(mix(c, fade.rgb, fade.a));
	const fi = fillFor(ci), fj = split ? fillFor(cj) : fi;
	for (const e of ends) {
		const len = Math.hypot(e.ex - e.sx, e.ey - e.sy);
		const mid = len / 2;
		ctx.setTransform(dpr * tx, dpr * ty, dpr * rl * ux, dpr * rl * uy, dpr * e.sx, dpr * e.sy);
		if (e.ln.dashed) {
			const count = Math.max(1, Math.floor((len - dash) / period) + 1);
			const start = (len - ((count - 1) * period + dash)) / 2;
			for (let q = 0; q < count; q++) {
				const x0 = start + q * period, x1 = x0 + dash;
				ctx.fillStyle = (x0 + x1) / 2 < mid ? fi : fj;
				ctx.beginPath();
				ctx.moveTo(x0, 1);
				ctx.lineTo(x1, 1);
				ctx.lineTo(x1, -1);
				ctx.lineTo(x0, -1);
				ctx.closePath();
				ctx.fill();
			}
			continue;
		}
		const w = ends.length === 1 ? waist : 1;
		const half = L / 2;
		const rS = 1 - (1 - w) * Math.min(1, e.ei / half), rE = 1 - (1 - w) * Math.min(1, e.ej / half);
		const m = (Math.max(rS, rE) + w) / 2, ys = rS / m, yE = rE / m, ym = w / m;
		const ye = ys;
		if (m !== 1) ctx.setTransform(dpr * tx, dpr * ty, dpr * rl * m * ux, dpr * rl * m * uy, dpr * e.sx, dpr * e.sy);
		if (!split) {
			ctx.fillStyle = fi;
			ctx.beginPath();
			ctx.moveTo(0, ye);
			ctx.lineTo(mid, ym);
			ctx.lineTo(len, yE);
			ctx.ellipse(len, 0, rx * rE, yE, 0, Math.PI / 2, -Math.PI / 2, true);
			ctx.lineTo(mid, -ym);
			ctx.lineTo(0, -ye);
			ctx.ellipse(0, 0, rx * rS, ys, 0, -Math.PI / 2, -Math.PI * 1.5, true);
			ctx.closePath();
			ctx.fill();
			continue;
		}
		const over = ym + (ys - ym) * (.5 / Math.max(mid, 1));
		ctx.fillStyle = fi;
		ctx.beginPath();
		ctx.moveTo(0, ye);
		ctx.lineTo(mid + .5, over);
		ctx.lineTo(mid + .5, -over);
		ctx.lineTo(0, -ye);
		ctx.ellipse(0, 0, rx * rS, ys, 0, -Math.PI / 2, -Math.PI * 1.5, true);
		ctx.closePath();
		ctx.fill();
		ctx.fillStyle = fj;
		ctx.beginPath();
		ctx.moveTo(mid, ym);
		ctx.lineTo(len, yE);
		ctx.ellipse(len, 0, rx * rE, yE, 0, Math.PI / 2, -Math.PI / 2, true);
		ctx.lineTo(mid, -ym);
		ctx.closePath();
		ctx.fill();
	}
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
var ROT_STEPS = 120;
var AZ_STEPS = 24;
var FOG_STEPS = 16;
var caches = /* @__PURE__ */ new WeakMap();
function gradientFor(ctx, shader, colour, tx, ty, az, fade) {
	if (typeof ctx.createLinearGradient !== "function") return null;
	let c = caches.get(ctx);
	if (!c) {
		c = /* @__PURE__ */ new Map();
		caches.set(ctx, c);
	}
	const qr = (Math.round(Math.atan2(ty, tx) / (2 * Math.PI) * ROT_STEPS) % ROT_STEPS + ROT_STEPS) % ROT_STEPS;
	const qz = Math.round((az + 1) / 2 * AZ_STEPS);
	const qf = Math.round(fade.a * FOG_STEPS);
	const key = `${shader.id}|${colour[0] | 0},${colour[1] | 0},${colour[2] | 0}|${fade.rgb[0] | 0},${fade.rgb[1] | 0},${fade.rgb[2] | 0}|${qr}|${qz}|${qf}`;
	const hit = c.get(key);
	if (hit) return hit;
	const rot = qr / ROT_STEPS * 2 * Math.PI;
	const t0 = Math.cos(rot), t1 = Math.sin(rot);
	const az0 = qz / AZ_STEPS * 2 - 1, lt = Math.sqrt(Math.max(0, 1 - az0 * az0));
	const f = qf / FOG_STEPS;
	const ux = -t1, uy = t0;
	let wx = -az0 * t0, wy = -az0 * t1, wz = lt;
	if (wz < 0) {
		wx = -wx;
		wy = -wy;
		wz = -wz;
	}
	const g = ctx.createLinearGradient(0, -1, 0, 1);
	if (!g || typeof g.addColorStop !== "function") return null;
	for (let q = 0; q < STOPS; q++) {
		const s = q / 12 * 2 - 1;
		const cs = Math.sqrt(1 - s * s);
		const col = shader.shade(s * ux + cs * wx, s * uy + cs * wy, cs * wz, colour);
		g.addColorStop(q / 12, css(mix(col, fade.rgb, f)));
	}
	if (c.size >= 8192) c.clear();
	c.set(key, g);
	return g;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/measure.ts
var at = (c, i) => [
	c[3 * i],
	c[3 * i + 1],
	c[3 * i + 2]
];
var sub = (p, q) => [
	p[0] - q[0],
	p[1] - q[1],
	p[2] - q[2]
];
var dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
var crs = (p, q) => [
	p[1] * q[2] - p[2] * q[1],
	p[2] * q[0] - p[0] * q[2],
	p[0] * q[1] - p[1] * q[0]
];
var len = (p) => Math.sqrt(dot(p, p));
var deg = (r) => r * 180 / Math.PI;
function distanceOf(c, i, j) {
	return len(sub(at(c, j), at(c, i)));
}
/** Degrees, 0–180, at `j`. NaN if either leg has no length. */
function angleOf(c, i, j, k) {
	const u = sub(at(c, i), at(c, j)), v = sub(at(c, k), at(c, j));
	const d = len(u) * len(v);
	if (!(d > 1e-12)) return NaN;
	return deg(Math.acos(Math.max(-1, Math.min(1, dot(u, v) / d))));
}
/** Degrees, signed (IUPAC: clockwise looking down j→k is positive). NaN if j,k coincide or a leg is collinear with the axis. */
function dihedralOf(c, i, j, k, l) {
	const b1 = sub(at(c, j), at(c, i)), b2 = sub(at(c, k), at(c, j)), b3 = sub(at(c, l), at(c, k));
	const n1 = crs(b1, b2), n2 = crs(b2, b3);
	const lb = len(b2);
	if (!(lb > 1e-12) || !(len(n1) > 1e-12) || !(len(n2) > 1e-12)) return NaN;
	const m1 = crs(n1, [
		b2[0] / lb,
		b2[1] / lb,
		b2[2] / lb
	]);
	return deg(Math.atan2(dot(m1, n2), dot(n1, n2)));
}
/** −0.0 and "-0.0°" read as noise; a torsion of 180 also comes out as −180 half the time. */
var fixed = (v, d) => {
	const s = v.toFixed(d);
	return Number(s) === 0 ? 0 .toFixed(d) : s;
};
/**
* What 2, 3 or 4 atoms measure, or null for any other count, an index
* outside the structure, a repeated atom, or a degenerate geometry.
*/
function measureAtoms(coords, atoms, symbols = []) {
	const n = atoms.length;
	if (n < 2 || n > 4) return null;
	const count = coords.length / 3;
	if (new Set(atoms).size !== n || atoms.some((i) => !Number.isInteger(i) || i < 0 || i >= count)) return null;
	const name = (i) => `${symbols[i] ?? ""}${i + 1}`;
	const list = atoms.map(name).join("–");
	const [a, b, c, d] = atoms;
	if (n === 2) {
		const v = distanceOf(coords, a, b);
		return {
			kind: "distance",
			value: v,
			unit: "Å",
			atoms: [...atoms],
			title: `键长 ${list}`,
			text: `${fixed(v, 3)} Å`
		};
	}
	if (n === 3) {
		const v = angleOf(coords, a, b, c);
		return Number.isNaN(v) ? null : {
			kind: "angle",
			value: v,
			unit: "°",
			atoms: [...atoms],
			title: `键角 ${list}`,
			text: `${fixed(v, 1)}°`
		};
	}
	const v = dihedralOf(coords, a, b, c, d);
	return Number.isNaN(v) ? null : {
		kind: "dihedral",
		value: v,
		unit: "°",
		atoms: [...atoms],
		title: `二面角 ${list}`,
		text: `φ ${fixed(v, 1)}°`
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/overlays.ts
var bondKey = (i, j) => i < j ? `${i},${j}` : `${j},${i}`;
var ORANGE = [
	255,
	103,
	0
];
var overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
var LIVE = {
	line: ORANGE,
	inkLight: [
		224,
		86,
		0
	],
	inkDark: [
		255,
		160,
		96
	]
};
var PINNED = {
	line: [
		0,
		130,
		170
	],
	inkLight: [
		0,
		105,
		140
	],
	inkDark: [
		110,
		205,
		235
	]
};
/**
* Selection and hover as ONE silhouette behind the scene. Selected atoms
* grow a disc and selected bonds a capsule, both in the same opaque
* colour, so the outline hugs the balls and sticks as a single body. A
* ring per atom plus a separate bond line read as parts glued on.
* Drawn before the atoms, so it only shows where it sticks out past them.
*/
function drawSelectionUnderlay(ctx, b, ov, bg) {
	const { px, py, pz, drawnR, bonds } = b;
	const kOf = (i) => b.scale * b.D / (b.D - pz[i]);
	const extraOf = (i) => Math.max(2.5, .09 * kOf(i));
	const ok = (i) => px[i] !== void 0 && drawnR[i] > 0;
	const disc = (i, col) => {
		ctx.fillStyle = col;
		ctx.beginPath();
		ctx.arc(px[i], py[i], drawnR[i] + extraOf(i), 0, Math.PI * 2);
		ctx.fill();
	};
	const capsule = (i, j, col) => {
		const k = b.scale * b.D / (b.D - (pz[i] + pz[j]) * .5);
		ctx.strokeStyle = col;
		ctx.lineWidth = bondWidthFor(k, b.stick) + 2 * Math.max(2.5, .09 * k);
		ctx.beginPath();
		ctx.moveTo(px[i], py[i]);
		ctx.lineTo(px[j], py[j]);
		ctx.stroke();
	};
	const sel = css(ORANGE);
	const hov = css(mix(ORANGE, bg, .6));
	ctx.lineCap = "round";
	if (ov.hover !== null && ok(ov.hover) && !ov.selection.has(ov.hover)) disc(ov.hover, hov);
	if (ov.hoverBond && ok(ov.hoverBond[0]) && ok(ov.hoverBond[1]) && !(ov.selection.has(ov.hoverBond[0]) && ov.selection.has(ov.hoverBond[1])) && (ov.bondMarks === null || ov.bondMarks.has(bondKey(ov.hoverBond[0], ov.hoverBond[1])))) capsule(ov.hoverBond[0], ov.hoverBond[1], hov);
	for (const [i, j] of bonds) if (ov.selection.has(i) && ov.selection.has(j) && ok(i) && ok(j)) capsule(i, j, sel);
	for (const i of ov.selection) if (ok(i)) disc(i, sel);
}
function drawOverlays(ctx, b, ov, bg) {
	const { px, py, drawnR } = b;
	const kOf = (i) => b.scale * b.D / (b.D - b.pz[i]);
	if (ov.frozen.size) {
		ctx.save();
		ctx.setLineDash([2, 2]);
		for (const i of ov.frozen) {
			if (px[i] === void 0 || !(drawnR[i] > 0)) continue;
			const k = kOf(i);
			ctx.beginPath();
			ctx.arc(px[i], py[i], drawnR[i] + Math.max(1.5, .05 * k), 0, Math.PI * 2);
			ctx.lineWidth = 1.6;
			ctx.strokeStyle = css([
				40,
				110,
				170
			], .85);
			ctx.stroke();
		}
		ctx.restore();
	}
	const markBond = (i, j, stroke, width) => {
		if (px[i] === void 0 || px[j] === void 0) return;
		const dx = px[j] - px[i], dy = py[j] - py[i];
		const L = Math.hypot(dx, dy);
		if (L < 1e-6) return;
		const ux = dx / L, uy = dy / L;
		const a = Math.min(drawnR[i] * .8, L * .4);
		const c = Math.min(drawnR[j] * .8, L * .4);
		ctx.beginPath();
		ctx.moveTo(px[i] + ux * a, py[i] + uy * a);
		ctx.lineTo(px[j] - ux * c, py[j] - uy * c);
		ctx.lineWidth = width;
		ctx.strokeStyle = stroke;
		ctx.stroke();
	};
	ctx.lineCap = "round";
	if (ov.hoverBond && !(ov.selection.has(ov.hoverBond[0]) && ov.selection.has(ov.hoverBond[1]))) {
		const [i, j] = ov.hoverBond;
		const usable = ov.bondMarks === null || ov.bondMarks.has(bondKey(i, j));
		ctx.save();
		if (!usable) ctx.setLineDash([3, 3]);
		if (!usable) markBond(i, j, css([
			130,
			130,
			130
		], .5), 4);
		ctx.restore();
	}
	if (ov.pending && px[ov.pending.from] !== void 0) {
		const tx = ov.pending.to !== void 0 ? px[ov.pending.to] : ov.pending.x;
		const ty = ov.pending.to !== void 0 ? py[ov.pending.to] : ov.pending.y;
		ctx.save();
		ctx.setLineDash([5, 4]);
		ctx.lineWidth = 2;
		ctx.strokeStyle = ov.pending.valid ? css([
			255,
			103,
			0
		], .95) : css([
			150,
			150,
			150
		], .7);
		ctx.beginPath();
		ctx.moveTo(px[ov.pending.from], py[ov.pending.from]);
		ctx.lineTo(tx, ty);
		ctx.stroke();
		ctx.restore();
	}
	if (ov.marquee) {
		const { x0, y0, x1, y1 } = ov.marquee;
		ctx.save();
		ctx.fillStyle = css([
			255,
			103,
			0
		], .08);
		ctx.strokeStyle = css([
			255,
			103,
			0
		], .7);
		ctx.lineWidth = 1;
		ctx.setLineDash([4, 3]);
		ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
		ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
		ctx.restore();
	}
	const taken = [];
	for (const at of ov.pinned) if (at.length >= 2 && at.length <= 4 && at.every((i) => px[i] !== void 0)) drawMeasure(ctx, b, at, bg, PINNED, taken);
	if (ov.measure && ov.measure.length >= 2 && ov.measure.length <= 4 && ov.measure.every((i) => px[i] !== void 0)) drawMeasure(ctx, b, ov.measure, bg, LIVE, taken);
}
function drawMeasure(ctx, b, at, bg, tone, taken) {
	const { px, py, drawnR, coords } = b;
	const m = measureAtoms(coords, at);
	if (!m) return;
	const reading = m.text;
	const ink = css((bg[0] + bg[1] + bg[2]) / 3 < 100 ? tone.inkDark : tone.inkLight);
	const line = css(tone.line, .9);
	ctx.save();
	ctx.lineCap = "butt";
	ctx.setLineDash([4, 4]);
	ctx.strokeStyle = line;
	ctx.lineWidth = 1.6;
	for (let q = 0; q + 1 < at.length; q++) {
		const i = at[q], j = at[q + 1];
		const dx = px[j] - px[i], dy = py[j] - py[i], L = Math.hypot(dx, dy);
		const a = drawnR[i] + 2, c = drawnR[j] + 2;
		if (L <= a + c) continue;
		ctx.beginPath();
		ctx.moveTo(px[i] + dx / L * a, py[i] + dy / L * a);
		ctx.lineTo(px[j] - dx / L * c, py[j] - dy / L * c);
		ctx.stroke();
	}
	ctx.setLineDash([]);
	let text = "", lx = 0, ly = 0;
	if (at.length === 2) {
		const [i, j] = at;
		text = reading;
		let nx = -(py[j] - py[i]), ny = px[j] - px[i];
		const nl = Math.hypot(nx, ny) || 1;
		nx /= nl;
		ny /= nl;
		if (ny > 0) {
			nx = -nx;
			ny = -ny;
		}
		const off = 14 + Math.max(0, Math.min(drawnR[i], drawnR[j]) * .35);
		lx = (px[i] + px[j]) / 2 + nx * off;
		ly = (py[i] + py[j]) / 2 + ny * off;
	} else if (at.length === 3) {
		const [i, j, k] = at;
		text = reading;
		const a1 = Math.atan2(py[i] - py[j], px[i] - px[j]);
		let sweep = Math.atan2(py[k] - py[j], px[k] - px[j]) - a1;
		while (sweep > Math.PI) sweep -= 2 * Math.PI;
		while (sweep < -Math.PI) sweep += 2 * Math.PI;
		const legs = Math.min(Math.hypot(px[i] - px[j], py[i] - py[j]), Math.hypot(px[k] - px[j], py[k] - py[j]));
		const rho = Math.max(drawnR[j] + 7, Math.min(legs * .5, drawnR[j] + 26));
		ctx.lineWidth = 1.6;
		ctx.beginPath();
		ctx.arc(px[j], py[j], rho, a1, a1 + sweep, sweep < 0);
		ctx.stroke();
		const mid = a1 + sweep / 2;
		lx = px[j] + Math.cos(mid) * (rho + 14);
		ly = py[j] + Math.sin(mid) * (rho + 14);
	} else {
		const [i, j, k, l] = at;
		text = reading;
		let nx = -(py[k] - py[j]), ny = px[k] - px[j];
		const nl = Math.hypot(nx, ny) || 1;
		nx /= nl;
		ny /= nl;
		if (ny > 0) {
			nx = -nx;
			ny = -ny;
		}
		const off = 14 + Math.max(0, Math.min(drawnR[j], drawnR[k]) * .35);
		lx = (px[j] + px[k]) / 2 + nx * off;
		ly = (py[j] + py[k]) / 2 + ny * off;
	}
	ctx.font = "600 12px ui-sans-serif, system-ui, sans-serif";
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	const tw = typeof ctx.measureText === "function" ? ctx.measureText(text).width : text.length * 7;
	const box = (x, y) => ({
		x0: x - tw / 2 - 2,
		x1: x + tw / 2 + 2,
		y0: y - 8,
		y1: y + 8
	});
	for (let k = 0; k < 8; k++) {
		const dy = Math.ceil(k / 2) * 16 * (k % 2 ? -1 : 1);
		if (!taken.some((t) => overlaps(box(lx, ly + dy), t))) {
			ly += dy;
			break;
		}
	}
	taken.push(box(lx, ly));
	ctx.lineJoin = "round";
	ctx.lineWidth = 4;
	ctx.strokeStyle = css(bg, .92);
	ctx.strokeText(text, lx, ly);
	ctx.fillStyle = ink;
	ctx.fillText(text, lx, ly);
	ctx.restore();
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/perceive.ts
/** Å added to the sum of covalent radii. Mirrors the viewer default. */
var DEFAULT_BOND_TOLERANCE = .45;
/** The order a metal–ligand contact is given when it is drawn apart from the covalent bonds: a dashed line. */
var COORDINATION_ORDER = .5;
/** Elements that behave as metals here: everything but the non-metals and metalloids, which bond covalently. */
var NON_METAL = /* @__PURE__ */ new Set([
	1,
	2,
	5,
	6,
	7,
	8,
	9,
	10,
	14,
	15,
	16,
	17,
	18,
	32,
	33,
	34,
	35,
	36,
	51,
	52,
	53,
	54,
	85,
	86
]);
var isMetal = (Z) => Z > 0 && !NON_METAL.has(Z);
function radiiOf(symbols, metalOrder) {
	const rcov = symbols.map((s) => element(s).rCov);
	return {
		rcov,
		maxR: rcov.reduce((a, b) => Math.max(a, b), 0),
		metal: metalOrder !== void 0 && metalOrder !== 1 ? symbols.map((s) => isMetal(element(s).Z)) : null
	};
}
/** The pair's key in `PerceiveOptions.keep`. */
var pairKey = (i, j, n) => i < j ? i * n + j : j * n + i;
function perceiveBonds(symbols, coords, tolerance = DEFAULT_BOND_TOLERANCE, o = {}) {
	const n = symbols.length;
	const { rcov, metal, maxR } = o.radii ?? radiiOf(symbols, o.metalOrder);
	const stretch = o.keep ? o.hysteresis ?? .2 : 0;
	const cell = 2 * maxR + tolerance + stretch;
	const grid = /* @__PURE__ */ new Map();
	const key = (a, b, c) => ((a + 4096) * 8192 + (b + 4096)) * 8192 + (c + 4096);
	const cellOf = (i) => [
		Math.floor(coords[i * 3] / cell),
		Math.floor(coords[i * 3 + 1] / cell),
		Math.floor(coords[i * 3 + 2] / cell)
	];
	for (let i = 0; i < n; i++) {
		const k = key(...cellOf(i));
		let b = grid.get(k);
		if (!b) grid.set(k, b = []);
		b.push(i);
	}
	const bonds = [];
	for (let i = 0; i < n; i++) {
		const [cx, cy, cz] = cellOf(i);
		for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
			const b = grid.get(key(cx + dx, cy + dy, cz + dz));
			if (!b) continue;
			for (const j of b) {
				if (j <= i) continue;
				const ex = coords[i * 3] - coords[j * 3];
				const ey = coords[i * 3 + 1] - coords[j * 3 + 1];
				const ez = coords[i * 3 + 2] - coords[j * 3 + 2];
				const d2 = ex * ex + ey * ey + ez * ez;
				const was = o.keep?.has(pairKey(i, j, n)) ? stretch : 0;
				const lim = rcov[i] + rcov[j] + tolerance + was;
				if (d2 < lim * lim && d2 > .16) bonds.push([
					i,
					j,
					metal && metal[i] !== metal[j] ? o.metalOrder : 1
				]);
			}
		}
	}
	return bonds;
}
/** Normalise caller-supplied bonds to the internal triple form. */
function normaliseBonds(raw) {
	return raw.map((b) => Array.isArray(b) ? [
		b[0],
		b[1],
		b[2] ?? 1
	] : [
		b.a,
		b.b,
		b.order ?? 1
	]);
}
function createBondTrack(symbols, frames, tolerance, metalOrder) {
	const n = symbols.length;
	const found = [];
	const radii = radiiOf(symbols, metalOrder);
	return { at(frame) {
		const f = Math.max(0, Math.min(frames.length - 1, frame | 0));
		while (found.length <= f) {
			const k = found.length;
			const keep = k === 0 ? void 0 : new Set(found[k - 1].map(([i, j]) => pairKey(i, j, n)));
			found.push(perceiveBonds(symbols, frames[k], tolerance, {
				keep,
				metalOrder,
				radii
			}));
		}
		return found[f];
	} };
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/validate.ts
function checkStructure(symbols, frames, bonds) {
	const n = symbols.length;
	if (n > 0 && frames.length === 0) throw new Error(`fast-mol: ${n} atoms but no frames of coordinates`);
	for (let f = 0; f < frames.length; f++) {
		const c = frames[f];
		if (c.length !== 3 * n) throw new Error(`fast-mol: frame ${f + 1} has ${c.length} numbers; ${n} atoms need ${3 * n} (x, y, z each)`);
		for (let k = 0; k < c.length; k++) if (!Number.isFinite(c[k])) {
			const a = Math.floor(k / 3);
			throw new Error(`fast-mol: atom ${a + 1} (${symbols[a]}) has a coordinate that is not a number, in frame ${f + 1}`);
		}
	}
	if (bonds) for (let b = 0; b < bonds.length; b++) {
		const raw = bonds[b];
		const i = Array.isArray(raw) ? raw[0] : raw.a, j = Array.isArray(raw) ? raw[1] : raw.b;
		if (!Number.isInteger(i) || !Number.isInteger(j) || i < 0 || j < 0 || i >= n || j >= n) throw new Error(`fast-mol: bond ${b + 1} joins atoms ${i} and ${j}, but there are ${n} atoms (numbered from 0 in a bond list)`);
		if (i === j) throw new Error(`fast-mol: bond ${b + 1} joins atom ${i} to itself`);
	}
}
/** Modes a caller hands over: a frequency, and 3n finite displacements each. Counted from 1, like the file's own list. */
function checkModes(modes, atomCount) {
	modes.forEach((m, i) => {
		if (!Number.isFinite(m.frequency)) throw new Error(`fast-mol: mode ${i + 1} has a frequency that is not a number`);
		const d = m.displacements;
		if (!d || d.length !== 3 * atomCount) throw new Error(`fast-mol: mode ${i + 1} has ${d ? d.length : 0} displacements; ${atomCount} atoms need ${3 * atomCount}`);
		for (let k = 0; k < d.length; k++) if (!Number.isFinite(d[k])) throw new Error(`fast-mol: mode ${i + 1} has a displacement that is not a number, at atom ${Math.floor(k / 3) + 1}`);
	});
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/frames.ts
function pickFrames(total, count, include = []) {
	if (total <= 0) return [];
	const want = Math.max(1, Math.min(total, Math.round(count)));
	const picked = /* @__PURE__ */ new Set();
	if (want >= total) for (let i = 0; i < total; i++) picked.add(i);
	else if (want === 1) picked.add(0);
	else for (let i = 0; i < want; i++) picked.add(Math.round(i * (total - 1) / (want - 1)));
	for (const f of include) if (Number.isInteger(f) && f >= 0 && f < total) picked.add(f);
	return [...picked].sort((a, b) => a - b);
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/canvas.ts
function resolveCanvas(target) {
	const doc = globalThis.document;
	const el = typeof target === "string" ? doc?.querySelector(target) ?? null : target;
	if (!el) throw new Error(`fast-mol: no element matches "${String(target)}"`);
	if (typeof el.getContext === "function") return {
		canvas: el,
		owned: false
	};
	if (!doc) throw new Error("fast-mol: a container needs a document to create its canvas in");
	const canvas = doc.createElement("canvas");
	canvas.style.cssText = "display:block;width:100%;touch-action:none;outline:none";
	canvas.style.height = el.clientHeight > 0 ? "100%" : "360px";
	canvas.tabIndex = 0;
	el.appendChild(canvas);
	return {
		canvas,
		owned: true
	};
}
/** Largest side an exported image may have, in pixels. */
var MAX_EXPORT = 8192;
/**
* A PNG of a W×H view drawn `scale` times larger (capped at MAX_EXPORT a
* side). `draw` paints into the context it is handed at the pixel ratio it is
* handed — the viewer's own render, pointed somewhere else.
*/
function renderPng(W, H, scale, draw) {
	const k = Math.max(.25, Math.min(scale, MAX_EXPORT / Math.max(W, H)));
	const w = Math.round(W * k), h = Math.round(H * k);
	const doc = globalThis.document;
	const out = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : doc && typeof doc.createElement === "function" ? doc.createElement("canvas") : null;
	if (!out) return Promise.reject(/* @__PURE__ */ new Error("molview: no canvas to export into"));
	out.width = w;
	out.height = h;
	const c = out.getContext("2d");
	if (!c) return Promise.reject(/* @__PURE__ */ new Error("molview: no 2D context to export into"));
	draw(c, k);
	if ("convertToBlob" in out) return out.convertToBlob({ type: "image/png" });
	return new Promise((resolve, reject) => {
		out.toBlob((b) => b ? resolve(b) : reject(/* @__PURE__ */ new Error("molview: export failed")), "image/png");
	});
}
/**
* Draw `total` frames, one after another, into a W×H canvas at `scale` times
* its size and hand back each one's pixels. Yields to the browser between
* frames so a page can show progress and stay responsive.
*/
async function captureFrames(W, H, scale, total, draw, onProgress) {
	const k = Math.max(.25, Math.min(scale, MAX_EXPORT / Math.max(W, H)));
	const w = Math.round(W * k), h = Math.round(H * k);
	if (w * h * total > 4e7) throw new Error(`fast-mol: ${total} frames of ${w}×${h} is ${(w * h * total / 1e6).toFixed(0)} million pixels, more than the ${MAX_RECORD_PIXELS / 1e6} million a recording may hold in memory. Use a smaller scale or fewer frames.`);
	const doc = globalThis.document;
	const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(w, h) : doc && typeof doc.createElement === "function" ? doc.createElement("canvas") : null;
	if (!canvas) throw new Error("fast-mol: no canvas to record into");
	canvas.width = w;
	canvas.height = h;
	const c = canvas.getContext("2d", { willReadFrequently: true });
	if (!c) throw new Error("fast-mol: no 2D context to record into");
	const out = [];
	for (let i = 0; i < total; i++) {
		draw(c, k, i);
		const img = c.getImageData(0, 0, w, h);
		out.push({
			width: w,
			height: h,
			data: img.data
		});
		onProgress?.(i + 1, total);
		await new Promise((r) => setTimeout(r, 0));
	}
	return out;
}
/** The most pixels (all frames together) a recording may hold before it is encoded: about 160 MB of RGBA. */
var MAX_RECORD_PIXELS = 4e7;
/** Container types worth trying for a recording, best first. */
var VIDEO_TYPES = [
	"video/webm;codecs=vp9",
	"video/webm;codecs=vp8",
	"video/webm",
	"video/mp4"
];
/**
* A video of `total` frames drawn into a W×H canvas at `scale`, at `fps`.
* The browser's MediaRecorder timestamps frames as they arrive, so this
* takes as long as the video does.
*/
async function recordVideoFrames(W, H, scale, total, fps, draw, onProgress) {
	const doc = globalThis.document;
	const Recorder = globalThis.MediaRecorder;
	if (!doc || !Recorder) throw new Error("fast-mol: this browser cannot record video (no MediaRecorder); use capture.gif");
	const mimeType = VIDEO_TYPES.find((t) => Recorder.isTypeSupported(t));
	if (!mimeType) throw new Error("fast-mol: this browser can record no video format it can name; use capture.gif");
	const k = Math.max(.25, Math.min(scale, MAX_EXPORT / Math.max(W, H)));
	const canvas = doc.createElement("canvas");
	canvas.width = Math.max(2, Math.round(W * k) & -2);
	canvas.height = Math.max(2, Math.round(H * k) & -2);
	const c = canvas.getContext("2d");
	if (!c) throw new Error("fast-mol: no 2D context to record into");
	const stream = canvas.captureStream(0);
	const track = stream.getVideoTracks()[0];
	const rec = new Recorder(stream, {
		mimeType,
		videoBitsPerSecond: 8e6
	});
	const chunks = [];
	rec.ondataavailable = (e) => {
		if (e.data.size) chunks.push(e.data);
	};
	const stopped = new Promise((r) => {
		rec.onstop = () => r();
	});
	rec.start();
	for (let i = 0; i < total; i++) {
		draw(c, k, i);
		track.requestFrame?.();
		onProgress?.(i + 1, total);
		await new Promise((r) => setTimeout(r, 1e3 / fps));
	}
	rec.stop();
	await stopped;
	return new Blob(chunks, { type: mimeType.split(";")[0] });
}
/** Hand a blob to the browser as a download. */
function saveBlob(blob, filename) {
	const doc = globalThis.document;
	if (!doc) throw new Error("fast-mol: downloading needs a document");
	const a = doc.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.download = filename;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1e3);
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/gif.ts
/** 15-bit colour key: five bits a channel. */
var key15 = (r, g, b) => r >> 3 << 10 | g >> 3 << 5 | b >> 3;
function buildPalette(frames) {
	const exact = /* @__PURE__ */ new Map();
	let overflow = false;
	scan: for (const f of frames) {
		const d = f.data, n = f.width * f.height;
		for (let p = 0; p < n; p++) {
			const k = d[4 * p] << 16 | d[4 * p + 1] << 8 | d[4 * p + 2];
			if (!exact.has(k)) {
				if (exact.size === 256) {
					overflow = true;
					break scan;
				}
				exact.set(k, exact.size);
			}
		}
	}
	if (!overflow) {
		const size = Math.max(2, exact.size);
		const colors = new Uint8Array(size * 3);
		for (const [k, i] of exact) {
			colors[3 * i] = k >> 16;
			colors[3 * i + 1] = k >> 8 & 255;
			colors[3 * i + 2] = k & 255;
		}
		return {
			colors,
			size,
			index: (r, g, b) => exact.get(r << 16 | g << 8 | b) ?? 0
		};
	}
	const count = /* @__PURE__ */ new Float64Array(32768), sr = /* @__PURE__ */ new Float64Array(32768), sg = /* @__PURE__ */ new Float64Array(32768), sb = /* @__PURE__ */ new Float64Array(32768);
	const total = frames.reduce((a, f) => a + f.width * f.height, 0);
	const stride = Math.max(1, Math.floor(total / 4e5));
	for (const f of frames) {
		const d = f.data, n = f.width * f.height;
		for (let p = 0; p < n; p += stride) {
			const r = d[4 * p], g = d[4 * p + 1], b = d[4 * p + 2], k = key15(r, g, b);
			count[k]++;
			sr[k] += r;
			sg[k] += g;
			sb[k] += b;
		}
	}
	const keys = [];
	for (let k = 0; k < 32768; k++) if (count[k] > 0) keys.push(k);
	const weight = (ks) => ks.reduce((a, k) => a + count[k], 0);
	const channel = (k, c) => (c === 0 ? sr[k] : c === 1 ? sg[k] : sb[k]) / count[k];
	const boxes = [{
		keys,
		n: weight(keys)
	}];
	while (boxes.length < 256) {
		let best = -1;
		for (let i = 0; i < boxes.length; i++) if (boxes[i].keys.length > 1 && (best < 0 || boxes[i].n > boxes[best].n)) best = i;
		if (best < 0) break;
		const box = boxes[best];
		let widest = 0, span = -1;
		for (let c = 0; c < 3; c++) {
			let lo = 255, hi = 0;
			for (const k of box.keys) {
				const v = channel(k, c);
				if (v < lo) lo = v;
				if (v > hi) hi = v;
			}
			if (hi - lo > span) {
				span = hi - lo;
				widest = c;
			}
		}
		box.keys.sort((a, b) => channel(a, widest) - channel(b, widest));
		let acc = 0, cut = 0;
		for (; cut < box.keys.length - 2; cut++) {
			acc += count[box.keys[cut]];
			if (acc >= box.n / 2) break;
		}
		const left = box.keys.slice(0, cut + 1), right = box.keys.slice(cut + 1);
		boxes[best] = {
			keys: left,
			n: weight(left)
		};
		boxes.push({
			keys: right,
			n: weight(right)
		});
	}
	const colors = /* @__PURE__ */ new Uint8Array(768);
	boxes.forEach((box, i) => {
		let r = 0, g = 0, b = 0, n = 0;
		for (const k of box.keys) {
			r += sr[k];
			g += sg[k];
			b += sb[k];
			n += count[k];
		}
		colors[3 * i] = Math.round(r / n);
		colors[3 * i + 1] = Math.round(g / n);
		colors[3 * i + 2] = Math.round(b / n);
	});
	const used = boxes.length;
	const memo = (/* @__PURE__ */ new Int16Array(32768)).fill(-1);
	return {
		colors,
		size: 256,
		index(r, g, b) {
			const k = key15(r, g, b);
			let m = memo[k];
			if (m < 0) {
				let bestD = Infinity;
				for (let i = 0; i < used; i++) {
					const dr = colors[3 * i] - r, dg = colors[3 * i + 1] - g, db = colors[3 * i + 2] - b;
					const dd = dr * dr + dg * dg + db * db;
					if (dd < bestD) {
						bestD = dd;
						m = i;
					}
				}
				memo[k] = m;
			}
			return m;
		}
	};
}
/** Growing byte sink. */
var Bytes = class {
	buf = /* @__PURE__ */ new Uint8Array(65536);
	length = 0;
	push(...v) {
		for (const x of v) this.byte(x);
	}
	byte(x) {
		if (this.length === this.buf.length) {
			const n = new Uint8Array(this.buf.length * 2);
			n.set(this.buf);
			this.buf = n;
		}
		this.buf[this.length++] = x;
	}
	u16(x) {
		this.byte(x & 255);
		this.byte(x >> 8);
	}
	bytes(v) {
		for (let i = 0; i < v.length; i++) this.byte(v[i]);
	}
	done() {
		return this.buf.slice(0, this.length);
	}
};
/** GIF's variable-width LZW of palette indices, in sub-blocks of at most 255 bytes. */
function lzw(out, indices, minCode) {
	const clear = 1 << minCode, end = clear + 1;
	const block = [];
	let acc = 0, bits = 0;
	const flushBlock = () => {
		if (block.length) {
			out.byte(block.length);
			out.bytes(block);
			block.length = 0;
		}
	};
	const emit = (code, width) => {
		acc |= code << bits;
		bits += width;
		while (bits >= 8) {
			block.push(acc & 255);
			acc >>>= 8;
			bits -= 8;
			if (block.length === 255) flushBlock();
		}
	};
	out.byte(minCode);
	let width = minCode + 1, next = end + 1;
	let dict = /* @__PURE__ */ new Map();
	emit(clear, width);
	let prefix = indices[0];
	for (let i = 1; i < indices.length; i++) {
		const c = indices[i], k = prefix * 256 + c;
		const hit = dict.get(k);
		if (hit !== void 0) {
			prefix = hit;
			continue;
		}
		emit(prefix, width);
		if (next < 4096) {
			dict.set(k, next++);
			if (next - 1 === 1 << width && width < 12) width++;
		} else {
			emit(clear, width);
			dict = /* @__PURE__ */ new Map();
			width = minCode + 1;
			next = end + 1;
		}
		prefix = c;
	}
	emit(prefix, width);
	emit(end, width);
	if (bits > 0) block.push(acc & 255);
	flushBlock();
	out.byte(0);
}
function encodeGif(frames, { fps = 20, loop = 0 } = {}) {
	if (!frames.length) throw new Error("fast-mol: a GIF needs at least one frame");
	const { width: W, height: H } = frames[0];
	if (frames.some((f) => f.width !== W || f.height !== H)) throw new Error("fast-mol: every GIF frame must be the same size");
	if (W > 65535 || H > 65535) throw new Error("fast-mol: a GIF cannot be larger than 65535 pixels a side");
	const pal = buildPalette(frames);
	let bitsPerColor = 1;
	while (1 << bitsPerColor < pal.size) bitsPerColor++;
	const delay = Math.max(2, Math.round(100 / Math.max(1, fps)));
	const out = new Bytes();
	out.bytes([
		71,
		73,
		70,
		56,
		57,
		97
	]);
	out.u16(W);
	out.u16(H);
	out.byte(128 | bitsPerColor - 1 << 4 | bitsPerColor - 1);
	out.push(0, 0);
	const table = new Uint8Array((1 << bitsPerColor) * 3);
	table.set(pal.colors);
	out.bytes(table);
	out.push(33, 255, 11, ...[..."NETSCAPE2.0"].map((c) => c.charCodeAt(0)), 3, 1);
	out.u16(loop);
	out.byte(0);
	let previous = null;
	for (const f of frames) {
		const idx = new Uint8Array(W * H);
		for (let p = 0; p < W * H; p++) idx[p] = pal.index(f.data[4 * p], f.data[4 * p + 1], f.data[4 * p + 2]);
		let x0 = 0, y0 = 0, x1 = W - 1, y1 = H - 1;
		if (previous) {
			x0 = W;
			y0 = H;
			x1 = -1;
			y1 = -1;
			for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (idx[y * W + x] !== previous[y * W + x]) {
				if (x < x0) x0 = x;
				if (x > x1) x1 = x;
				if (y < y0) y0 = y;
				if (y > y1) y1 = y;
			}
			if (x1 < 0) {
				x0 = 0;
				y0 = 0;
				x1 = 0;
				y1 = 0;
			}
		}
		const w = x1 - x0 + 1, h = y1 - y0 + 1;
		const crop = new Uint8Array(w * h);
		for (let y = 0; y < h; y++) crop.set(idx.subarray((y0 + y) * W + x0, (y0 + y) * W + x0 + w), y * w);
		out.push(33, 249, 4, 4, delay & 255, delay >> 8, 0, 0);
		out.byte(44);
		out.u16(x0);
		out.u16(y0);
		out.u16(w);
		out.u16(h);
		out.byte(0);
		lzw(out, crop, Math.max(2, bitsPerColor));
		previous = idx;
	}
	out.byte(59);
	return out.done();
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/defaults.ts
/**
* The camera distance, in bounding radii, a viewer is allowed. At 1 the camera
* is on the molecule's surface and the far atoms are behind it: nearer than
* that the projection divides by zero or by a negative number, and balls turn
* inside out. 1.2 is already an extreme wide-angle.
*/
var MIN_PERSPECTIVE = 1.2;
function clampPerspective(p) {
	return typeof p === "number" && Number.isFinite(p) ? Math.max(MIN_PERSPECTIVE, p) : 3.5;
}
var DEFAULTS = {
	background: [
		243,
		238,
		232
	],
	fog: .45,
	autoRotate: true,
	autoSpeed: .16,
	dragK: .0075,
	bondTolerance: DEFAULT_BOND_TOLERANCE,
	atomScale: .38,
	style: "cpk",
	monoInk: [
		29,
		6,
		1
	],
	maxAtoms: 4e3,
	perspective: 3.5,
	maxPixelRatio: 2,
	bondsPerFrame: false,
	metalBonds: "solid",
	shading: true,
	minBall: 2,
	theme: "fast-mol",
	labels: "none",
	hydrogens: true,
	representation: "ball-stick",
	projection: "perspective",
	recenter: "always",
	autoFit: "always"
};
var IDENTITY = [
	1,
	0,
	0,
	0,
	1,
	0,
	0,
	0,
	1
];
/** Licorice stick width, Å; its atoms are exactly as wide, so joints are smooth. */
var LICORICE = .3;
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/picking.ts
function pickAtomIndex(px, py, pz, drawnR, count, x, y) {
	let best = null, bestZ = -Infinity;
	for (let i = 0; i < count; i++) {
		if (!(drawnR[i] > 0)) continue;
		if (Math.hypot(px[i] - x, py[i] - y) > drawnR[i] + 4) continue;
		if (pz[i] > bestZ) {
			best = i;
			bestZ = pz[i];
		}
	}
	return best;
}
function pickBondIndex(px, py, pz, drawnR, bonds, x, y) {
	let best = null, bestZ = -Infinity;
	for (const [i, j] of bonds) {
		if (!(drawnR[i] > 0) || !(drawnR[j] > 0)) continue;
		const ax = px[i], ay = py[i], bx = px[j], by = py[j];
		const dx = bx - ax, dy = by - ay;
		const l2 = dx * dx + dy * dy;
		if (l2 < 1e-9) continue;
		const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
		if (Math.hypot(ax + dx * t - x, ay + dy * t - y) > Math.max(5, .2 * (drawnR[i] + drawnR[j]))) continue;
		const z = (pz[i] + pz[j]) * .5;
		if (z > bestZ) {
			best = [i, j];
			bestZ = z;
		}
	}
	return best;
}
function atomsInRectIndices(px, py, drawnR, count, x0, y0, x1, y1) {
	const out = [];
	for (let i = 0; i < count; i++) {
		if (!(drawnR[i] > 0)) continue;
		if (px[i] >= x0 && px[i] <= x1 && py[i] >= y0 && py[i] <= y1) out.push(i);
	}
	return out;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/projection.ts
function centreFrames(count, frames, centre, recenter) {
	const reuse = recenter === "never" || recenter === "first" && centre !== null;
	return {
		centred: frames.map((f) => {
			let cx = 0, cy = 0, cz = 0;
			if (count > 0) {
				for (let i = 0; i < count; i++) {
					cx += f[i * 3];
					cy += f[i * 3 + 1];
					cz += f[i * 3 + 2];
				}
				cx /= count;
				cy /= count;
				cz /= count;
			}
			if (reuse && centre) [cx, cy, cz] = centre;
			else if (recenter === "never") {
				cx = 0;
				cy = 0;
				cz = 0;
			}
			if (count > 0) centre = [
				cx,
				cy,
				cz
			];
			const out = new Float32Array(count * 3);
			for (let i = 0; i < count; i++) {
				out[i * 3] = f[i * 3] - cx;
				out[i * 3 + 1] = f[i * 3 + 1] - cy;
				out[i * 3 + 2] = f[i * 3 + 2] - cz;
			}
			return out;
		}),
		centre
	};
}
/** Bounding radius over ALL frames, so a trajectory does not breathe. */
function boundingRadius(centred, count) {
	let r2 = 0;
	for (const f of centred) for (let i = 0; i < count; i++) {
		const d2 = f[i * 3] ** 2 + f[i * 3 + 1] ** 2 + f[i * 3 + 2] ** 2;
		if (d2 > r2) r2 = d2;
	}
	return Math.sqrt(r2) || 1;
}
/**
* Rotate into camera space and perspective-divide into the screen buffers.
*/
function projectCoords(coords, n, rotation, scale, D, cx, cy, px, py, pz) {
	const R = rotation;
	for (let i = 0; i < n; i++) {
		const x = coords[i * 3], y = coords[i * 3 + 1], z = coords[i * 3 + 2];
		const X = R[0] * x + R[1] * y + R[2] * z;
		const Y = R[3] * x + R[4] * y + R[5] * z;
		const Z = R[6] * x + R[7] * y + R[8] * z;
		const k = scale * D / (D - Z);
		px[i] = cx + X * k;
		py[i] = cy - Y * k;
		pz[i] = Z;
	}
}
/**
* Undo the projection, then the rotation, for a screen-space drag.
*
* Dragging in 3D with a 2D pointer means moving in the plane parallel to
* the screen at that atom's depth; `z` supplies the depth, since perspective
* makes a pixel worth more Ångström further away. R is orthonormal, so its
* inverse is its transpose.
*/
function worldDelta(dx, dy, z, scale, D, rotation) {
	const k = scale * D / (D - z);
	const X = dx / k, Y = -dy / k;
	const R = rotation;
	return [
		R[0] * X + R[3] * Y,
		R[1] * X + R[4] * Y,
		R[2] * X + R[5] * Y
	];
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/atoms.ts
var sprites = /* @__PURE__ */ new Map();
var MAX_SPRITES = 1024;
function makeCanvas(w, h) {
	if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(w, h);
	const d = globalThis.document;
	if (d && typeof d.createElement === "function") {
		const c = d.createElement("canvas");
		if (c && typeof c.getContext === "function") {
			c.width = w;
			c.height = h;
			return c;
		}
	}
	return null;
}
/**
* Sprite radii are bucketed so a rotating molecule, whose perspective
* nudges every radius each frame, reuses sprites instead of minting one
* per frame. Half-pixel steps up close, two-pixel steps once large.
*/
var bucket = (r) => r <= 48 ? Math.ceil(r * 2) / 2 : Math.ceil(r / 2) * 2;
function sprite(shader, rgb, rDev) {
	const r = bucket(rDev);
	const key = `${shader.id}|${rgb[0] | 0},${rgb[1] | 0},${rgb[2] | 0}|${r}`;
	const hit = sprites.get(key);
	if (hit) return hit;
	const size = Math.ceil(r * 2) + 2;
	const cv = makeCanvas(size, size);
	const g = cv && cv.getContext("2d");
	if (!cv || !g || typeof g.createImageData !== "function") return null;
	const img = g.createImageData(size, size);
	if (!img || !img.data) return null;
	const px = img.data;
	const c = size / 2;
	for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
		const dx = x + .5 - c, dy = y + .5 - c;
		const dist = Math.hypot(dx, dy);
		const cover = Math.min(1, Math.max(0, r - dist + .5));
		if (cover <= 0) continue;
		let nx, ny, nz;
		if (dist < r) {
			nx = dx / r;
			ny = dy / r;
			nz = Math.sqrt(1 - nx * nx - ny * ny);
		} else {
			nx = dx / dist;
			ny = dy / dist;
			nz = 0;
		}
		const col = shader.shade(nx, ny, nz, rgb);
		const o = (y * size + x) * 4;
		px[o] = col[0];
		px[o + 1] = col[1];
		px[o + 2] = col[2];
		px[o + 3] = Math.round(cover * 255);
	}
	g.putImageData(img, 0, 0);
	if (sprites.size >= MAX_SPRITES) sprites.clear();
	const s = {
		img: cv,
		size,
		r
	};
	sprites.set(key, s);
	return s;
}
function drawAtomBody(ctx, x, y, rad, rgb, fade, shader, outline, dpr) {
	const s = shader && rad * dpr >= 2 && typeof ctx.drawImage === "function" ? sprite(shader, rgb, rad * dpr) : null;
	if (s) {
		const w = s.size * (rad / s.r);
		ctx.drawImage(s.img, x - w / 2, y - w / 2, w, w);
		if (fade.a > .004) {
			ctx.fillStyle = css(fade.rgb, fade.a);
			ctx.beginPath();
			ctx.arc(x, y, rad, 0, Math.PI * 2);
			ctx.fill();
		}
	} else {
		ctx.fillStyle = css(mix(rgb, fade.rgb, fade.a));
		ctx.beginPath();
		ctx.arc(x, y, rad, 0, Math.PI * 2);
		ctx.fill();
	}
	if (outline && rad >= 2) {
		const lw = Math.max(1, rad * (1 - Math.sqrt(1 - outline.band * outline.band)));
		ctx.strokeStyle = css(mix(outline.rgb, fade.rgb, fade.a));
		ctx.lineWidth = lw;
		ctx.beginPath();
		ctx.arc(x, y, rad - lw / 2, 0, Math.PI * 2);
		ctx.stroke();
	}
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/labels.ts
/** The text for one atom; numbering is 1-based, the order of the file. */
function labelText(mode, symbol, index) {
	return mode === "element" ? symbol : mode === "index" ? String(index + 1) : mode === "both" ? `${symbol}${index + 1}` : "";
}
var FONT = "ui-sans-serif, system-ui, -apple-system, \"Segoe UI\", sans-serif";
function drawAtomLabel(ctx, x, y, rad, text, ball, fade) {
	if (!text || rad < 5) return;
	let size = Math.min(18, rad * .95);
	ctx.font = `600 ${size}px ${FONT}`;
	const w = typeof ctx.measureText === "function" ? ctx.measureText(text).width : 0;
	if (w > rad * 1.6) {
		size *= rad * 1.6 / w;
		ctx.font = `600 ${size}px ${FONT}`;
	}
	if (size < 7) return;
	const ink = (.299 * ball[0] + .587 * ball[1] + .114 * ball[2]) / 255 > .55 ? [
		20,
		20,
		20
	] : [
		255,
		255,
		255
	];
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.fillStyle = css(mix(ink, fade.rgb, fade.a));
	ctx.fillText(text, x, y + size * .04);
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/straddle.ts
/** Samples across the longer side of the footprint for the first look, then for the mask. */
var COARSE = 9;
var FINE = 72;
/** A ball: its disc, and the hemisphere facing the viewer. `rWorld` is its radius in the depth's own units. */
function ballFootprint(px, py, rPx, pz, rWorld) {
	return {
		x0: px - rPx,
		y0: py - rPx,
		x1: px + rPx,
		y1: py + rPx,
		z: (x, y) => {
			const u = rPx > 0 ? Math.min(1, ((x - px) * (x - px) + (y - py) * (y - py)) / (rPx * rPx)) : 0;
			return pz + rWorld * Math.sqrt(1 - u);
		},
		on: (x, y) => (x - px) * (x - px) + (y - py) * (y - py) <= rPx * rPx
	};
}
/** A bond: its axis between two projected centres, `halfPx` either side, nearer by `rWorld` than its axis. */
function bondFootprint(ax, ay, az, bx, by, bz, halfPx, rWorld) {
	const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
	const t = (x, y) => len2 > 1e-12 ? Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
	return {
		x0: Math.min(ax, bx) - halfPx,
		y0: Math.min(ay, by) - halfPx,
		x1: Math.max(ax, bx) + halfPx,
		y1: Math.max(ay, by) + halfPx,
		z: (x, y) => az + t(x, y) * (bz - az) + rWorld,
		on: (x, y) => {
			const u = t(x, y), qx = ax + u * dx, qy = ay + u * dy;
			return (x - qx) * (x - qx) + (y - qy) * (y - qy) <= halfPx * halfPx;
		}
	};
}
/** True where the thing is in front of the surface at the point; a point with no surface under it is "behind" (nothing to cover it). */
var inFront = (f, d, x, y) => {
	const s = d(x, y);
	return s > -Infinity && f.z(x, y) > s;
};
/**
* Which side of the surface a footprint lies on: one side wholly, or both with
* the rectangles of each. A first look at a coarse grid settles the common
* case, a thing clear of the surface, for a handful of samples.
*/
function sideOf(f, d, dpr = 1) {
	const w = f.x1 - f.x0, h = f.y1 - f.y0;
	if (!(w > 0 && h > 0)) return inFront(f, d, f.x0, f.y0) ? "front" : "behind";
	let seenFront = false, seenBehind = false;
	const cx = Math.max(1, Math.min(COARSE, Math.ceil(w))), cy = Math.max(1, Math.min(COARSE, Math.ceil(h)));
	for (let j = 0; j < cy && !(seenFront && seenBehind); j++) for (let i = 0; i < cx; i++) {
		const x = f.x0 + (i + .5) / cx * w, y = f.y0 + (j + .5) / cy * h;
		if (!f.on(x, y)) continue;
		if (inFront(f, d, x, y)) seenFront = true;
		else seenBehind = true;
		if (seenFront && seenBehind) break;
	}
	if (!seenFront) return "behind";
	if (!seenBehind) return "front";
	const u = 1 / Math.max(1, dpr);
	const gx0 = Math.floor(f.x0 / u) * u, gy0 = Math.floor(f.y0 / u) * u;
	const gw = Math.ceil((f.x1 - gx0) / u) * u, gh = Math.ceil((f.y1 - gy0) / u) * u;
	const cell = Math.max(1, Math.ceil(Math.max(gw, gh) / FINE / u)) * u;
	const nx = Math.ceil(gw / cell - 1e-9), ny = Math.ceil(gh / cell - 1e-9);
	const behind = [], front = [];
	for (let j = 0; j < ny; j++) {
		const y = gy0 + j * cell, yc = y + cell / 2, hh = Math.min(cell, gy0 + gh - y);
		let runStart = 0, runFront = false, open = false;
		const close = (end) => {
			if (!open) return;
			(runFront ? front : behind).push({
				x: gx0 + runStart * cell,
				y,
				w: Math.min(end * cell, gw) - runStart * cell,
				h: hh
			});
		};
		for (let i = 0; i < nx; i++) {
			const here = inFront(f, d, gx0 + (i + .5) * cell, yc);
			if (!open) {
				open = true;
				runStart = i;
				runFront = here;
			} else if (here !== runFront) {
				close(i);
				runStart = i;
				runFront = here;
			}
		}
		close(nx);
	}
	return {
		behind,
		front
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/render.ts
var BLACK = [
	0,
	0,
	0
];
var unit = (v) => {
	const l = Math.hypot(v[0], v[1], v[2]) || 1;
	return [
		v[0] / l,
		v[1] / l,
		v[2] / l
	];
};
var cross$1 = (p, q) => [
	p[1] * q[2] - p[2] * q[1],
	p[2] * q[0] - p[0] * q[2],
	p[0] * q[1] - p[1] * q[0]
];
var RINGS = (() => {
	const c = unit([
		-.22,
		.28,
		.93
	]);
	const a0 = unit(cross$1(c, [
		1,
		0,
		0
	]));
	const b0 = cross$1(c, a0);
	const t = 20 * Math.PI / 180;
	const turn = (n) => {
		const k = cross$1(c, n);
		return unit(n.map((x, i) => x * Math.cos(t) + k[i] * Math.sin(t)));
	};
	return [turn(a0), turn(b0)].map((n) => {
		const u = unit(cross$1(Math.abs(n[2]) < .9 ? [
			0,
			0,
			1
		] : [
			1,
			0,
			0
		], n));
		const v = cross$1(n, u);
		return [
			...u,
			...v,
			...n
		];
	});
})();
var RING_SEGS = 48;
function renderScene(ctx, dpr, s, style, ov) {
	const BG = style.background;
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	if (style.transparent) ctx.clearRect(0, 0, s.W, s.H);
	else {
		ctx.fillStyle = css(BG);
		ctx.fillRect(0, 0, s.W, s.H);
	}
	if (!s.n) return;
	const { coords, n, px, py, pz, drawnR, radA, rgb, bonds, labels, hidden } = s;
	ctx.lineCap = "round";
	for (let i = 0; i < n; i++) {
		const k = s.scale * s.D / (s.D - pz[i]);
		drawnR[i] = hidden?.[i] ? 0 : Math.max(1.2, radA[i] * k, style.minBall * bondWidthFor(k, style.stick));
	}
	const ob = {
		px,
		py,
		pz,
		drawnR,
		bonds: style.bonds ? bonds : [],
		coords,
		scale: s.scale,
		D: s.D,
		stick: style.stick
	};
	drawSelectionUnderlay(ctx, ob, ov, BG);
	const NONE = {
		rgb: BG,
		a: 0
	};
	const fadeAt = (z) => {
		if (style.fogMode === "none" || style.transparent && style.fogMode === "background") return NONE;
		if (style.fogMode === "darken") return {
			rgb: BLACK,
			a: .27 * clamp01(.5 * (1 - z / s.radius))
		};
		return {
			rgb: BG,
			a: style.fog * clamp01((4 - z) / 18)
		};
	};
	const ringW = style.rings ?? 0;
	const rings = style.rings ? RINGS : null;
	const ringInk = (BG[0] + BG[1] + BG[2]) / 3 < 100 ? [
		200,
		210,
		230
	] : [
		13,
		13,
		13
	];
	const m = bonds.length;
	const key = new Float64Array(n + m);
	for (let i = 0; i < n; i++) key[i] = pz[i];
	for (let b = 0; b < m; b++) key[n + b] = (pz[bonds[b][0]] + pz[bonds[b][1]]) * .5 - 1e-6;
	const prims = [];
	for (let q = 0; q < n + m; q++) {
		if (q >= n && !style.bonds) break;
		if (hidden && (q < n ? hidden[q] : hidden[bonds[q - n][0]] || hidden[bonds[q - n][1]])) continue;
		prims.push(q);
	}
	prims.sort((a, b) => key[a] - key[b]);
	const geom = {
		px,
		py,
		pz,
		drawnR,
		scale: s.scale,
		D: s.D,
		stick: style.stick
	};
	const Rc = s.rotation;
	const laneOf = (b) => {
		const d = s.lanes?.[b];
		if (!d) return null;
		return [
			Rc[0] * d[0] + Rc[1] * d[1] + Rc[2] * d[2],
			Rc[3] * d[0] + Rc[4] * d[1] + Rc[5] * d[2],
			Rc[6] * d[0] + Rc[7] * d[1] + Rc[8] * d[2]
		];
	};
	const drawPrim = (q, region, label = true) => {
		if (region) {
			ctx.save();
			ctx.beginPath();
			for (const r of region) ctx.rect(r.x, r.y, r.w, r.h);
			ctx.clip();
		}
		if (q < n) {
			const fade = fadeAt(pz[q]);
			drawAtomBody(ctx, px[q], py[q], drawnR[q], rgb[q], fade, style.shader, style.outline, dpr);
			if (rings && drawnR[q] > 7) drawRings(ctx, px[q], py[q], drawnR[q], rings, ringW, css(mix(ringInk, fade.rgb, fade.a)));
			if (region) ctx.restore();
			if (labels && label) drawAtomLabel(ctx, px[q], py[q], drawnR[q], labels[q], rgb[q], fade);
		} else {
			const [i, j, ord] = bonds[q - n];
			const ci = style.bond === "split" ? rgb[i] : style.bond;
			const cj = style.bond === "split" ? rgb[j] : style.bond;
			drawBond(ctx, geom, i, j, ord, ci, cj, fadeAt(key[q]), style.shader, dpr, laneOf(q - n), style.multi, style.waist);
			if (region) ctx.restore();
		}
	};
	if (s.surface) {
		const surface = s.surface;
		const behind = [], infront = [];
		for (const q of prims) {
			let foot;
			if (q < n) {
				const k = s.scale * s.D / (s.D - pz[q]);
				foot = ballFootprint(px[q], py[q], drawnR[q], pz[q], drawnR[q] / k);
			} else {
				const [i, j, ord] = bonds[q - n];
				const half = bondWidthFor(s.scale * s.D / (s.D - key[q]), style.stick) * (ord > 1 ? 1.6 : .5);
				foot = bondFootprint(px[i], py[i], pz[i], px[j], py[j], pz[j], half, style.stick / 2);
			}
			const side = sideOf(foot, (x, y) => surface.depthAt(x, y), dpr);
			if (side === "behind") behind.push([
				q,
				void 0,
				true
			]);
			else if (side === "front") infront.push([
				q,
				void 0,
				true
			]);
			else {
				const under = q < n ? surface.depthAt(px[q], py[q]) : -Infinity;
				const centreFront = q < n && under > -Infinity && pz[q] > under;
				behind.push([
					q,
					side.behind,
					!centreFront
				]);
				infront.push([
					q,
					side.front,
					centreFront
				]);
			}
		}
		for (const [q, region, label] of behind) drawPrim(q, region, label);
		surface.draw(ctx);
		for (const [q, region, label] of infront) drawPrim(q, region, label);
	} else for (const q of prims) drawPrim(q);
	if (s.arrows) drawArrows(ctx, s.arrows, px, py, hidden, bondWidthFor(s.scale, style.stick), BG);
	drawOverlays(ctx, ob, ov, BG);
}
/** Vibrational displacement arrows: a shaft from each atom and a head at its tip. */
function drawArrows(ctx, a, px, py, hidden, bw, bg) {
	const lw = Math.max(1.8, bw * .5);
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	for (let pass = 0; pass < 2; pass++) {
		ctx.strokeStyle = pass === 0 ? css(bg, .75) : css(a.color);
		ctx.fillStyle = ctx.strokeStyle;
		const extra = pass === 0 ? 2.4 : 0;
		for (let i = 0; i < px.length; i++) {
			if (hidden?.[i]) continue;
			const dx = a.px[i] - px[i], dy = a.py[i] - py[i], len = Math.hypot(dx, dy);
			if (len < 5) continue;
			const ux = dx / len, uy = dy / len;
			const head = Math.min(len * .5, Math.max(8, lw * 4.2));
			const half = head * .42 + extra * .6;
			const bx = a.px[i] - ux * head, by = a.py[i] - uy * head;
			ctx.lineWidth = lw + extra;
			ctx.beginPath();
			ctx.moveTo(px[i], py[i]);
			ctx.lineTo(bx + ux * 1.5, by + uy * 1.5);
			ctx.stroke();
			ctx.beginPath();
			ctx.moveTo(a.px[i] + ux * extra * .5, a.py[i] + uy * extra * .5);
			ctx.lineTo(bx - uy * half, by + ux * half);
			ctx.lineTo(bx + uy * half, by - ux * half);
			ctx.closePath();
			ctx.fill();
			if (extra) ctx.stroke();
		}
	}
	ctx.restore();
}
/**
* Each ring's visible band on the ball: the strip between the two circles
* N = √(1-w²)(u cos t + v sin t) ± w n, on the front hemisphere. The band
* stops a hair short of the limb instead of being clipped to the disc —
* a clip per ball cost more than everything else on it put together.
* Segments scale with the ball: a 10-pixel ball does not need 48.
*/
function drawRings(ctx, x, y, rad, rings, width, ink) {
	const RING_W = width * .85;
	const c = Math.sqrt(1 - RING_W * RING_W);
	const segs = Math.max(12, Math.min(RING_SEGS, Math.round(rad * 1.2)));
	ctx.fillStyle = ink;
	for (const b of rings) {
		let open = false;
		const inner = [];
		for (let k = 0; k <= segs + 1; k++) {
			const t = Math.min(k, segs) / segs * 2 * Math.PI, ct = Math.cos(t), st = Math.sin(t);
			const X = b[0] * ct + b[3] * st, Y = b[1] * ct + b[4] * st, Z = b[2] * ct + b[5] * st;
			if (k <= segs && Z >= .06 + RING_W * .5) {
				const ox = x + (c * X + RING_W * b[6]) * rad, oy = y - (c * Y + RING_W * b[7]) * rad;
				if (!open) {
					ctx.beginPath();
					ctx.moveTo(ox, oy);
					open = true;
				} else ctx.lineTo(ox, oy);
				inner.push(x + (c * X - RING_W * b[6]) * rad, y - (c * Y - RING_W * b[7]) * rad);
			} else if (open) {
				for (let q = inner.length - 2; q >= 0; q -= 2) ctx.lineTo(inner[q], inner[q + 1]);
				ctx.closePath();
				ctx.fill();
				open = false;
				inner.length = 0;
			}
		}
	}
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/draw/lanes.ts
function laneDirections(coords, n, bonds) {
	const adj = Array.from({ length: n }, () => []);
	for (const [a, b] of bonds) {
		adj[a].push(b);
		adj[b].push(a);
	}
	/** Shortest path from `from` to `to` avoiding `skip`, up to `max` steps. */
	const reaches = (from, to, skip, max) => {
		let frontier = [from];
		const seen = /* @__PURE__ */ new Set([from, skip]);
		for (let d = 1; d <= max && frontier.length; d++) {
			const next = [];
			for (const u of frontier) for (const w of adj[u]) {
				if (w === to) return true;
				if (!seen.has(w)) {
					seen.add(w);
					next.push(w);
				}
			}
			frontier = next;
		}
		return false;
	};
	const P = (i) => [
		coords[i * 3],
		coords[i * 3 + 1],
		coords[i * 3 + 2]
	];
	return bonds.map(([a, b, ord]) => {
		if (ord === 1 || ord < 1) return null;
		const pa = P(a), pb = P(b);
		const ax = [
			pb[0] - pa[0],
			pb[1] - pa[1],
			pb[2] - pa[2]
		];
		const al = Math.hypot(ax[0], ax[1], ax[2]) || 1;
		const u = ax.map((x) => x / al);
		const cands = [];
		for (const [end, other] of [[a, b], [b, a]]) for (const k of adj[end]) if (k !== other) cands.push([k, end]);
		cands.sort((p, q) => Number(reaches(q[0], q[1] === a ? b : a, q[1], 6)) - Number(reaches(p[0], p[1] === a ? b : a, p[1], 6)));
		for (const [k, end] of cands) {
			const pe = P(end), pk = P(k);
			const v = [
				pk[0] - pe[0],
				pk[1] - pe[1],
				pk[2] - pe[2]
			];
			const d = v[0] * u[0] + v[1] * u[1] + v[2] * u[2];
			const w = [
				v[0] - d * u[0],
				v[1] - d * u[1],
				v[2] - d * u[2]
			];
			const wl = Math.hypot(w[0], w[1], w[2]);
			if (wl > .001) return [
				w[0] / wl,
				w[1] / wl,
				w[2] / wl
			];
		}
		return null;
	});
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/layers/measure-tool.ts
function createMeasureTool(host) {
	let on = false;
	/** The atoms picked, in order; one is not yet a measurement. */
	let picked = [];
	const read = () => host.marks.measure ? measureAtoms(host.coords(), host.marks.measure, host.symbols()) : null;
	/** The kept measurements, as atom lists; host.marks.pinned is this array. */
	let kept = [];
	const readPinned = () => kept.flatMap((at) => measureAtoms(host.coords(), at, host.symbols()) ?? []);
	const setKept = (next) => {
		kept = next;
		host.marks.pinned = kept;
		tool.onPinned(readPinned());
		host.redraw();
	};
	function clear() {
		const had = host.marks.measure !== null;
		picked = [];
		host.marks.measure = null;
		if (on) host.marks.selection = /* @__PURE__ */ new Set();
		if (had) tool.onChange(null);
	}
	const tool = {
		get on() {
			return on;
		},
		set on(v) {
			if (v === on) return;
			on = v;
			host.gestures(v);
			if (!v) {
				const had = host.marks.measure !== null;
				picked = [];
				host.marks.measure = null;
				host.marks.selection = /* @__PURE__ */ new Set();
				host.marks.hover = null;
				host.marks.hoverBond = null;
				if (had) tool.onChange(null);
			}
			host.redraw();
		},
		onChange: () => {},
		get measurement() {
			return read();
		},
		pick(index) {
			if (!on) return;
			if (index === null) {
				clear();
				host.redraw();
				return;
			}
			const list = [...picked];
			const at = list.indexOf(index);
			if (at >= 0) list.splice(at, 1);
			else if (list.length >= 4) list.splice(0, list.length, index);
			else list.push(index);
			picked = list;
			host.marks.measure = list.length >= 2 ? list : null;
			host.marks.selection = new Set(list);
			tool.onChange(read());
			host.redraw();
		},
		show(atoms) {
			host.marks.measure = atoms && atoms.length >= 2 && atoms.length <= 4 ? [...atoms] : null;
			host.redraw();
		},
		structureChanged(next, previous) {
			if (!picked.length && !kept.length) return;
			if (next.length !== previous.length || next.some((s, i) => s !== previous[i])) {
				if (picked.length) clear();
				if (kept.length) setKept([]);
			}
		},
		frame() {
			if (host.marks.measure) tool.onChange(read());
			if (kept.length) tool.onPinned(readPinned());
		},
		get pinned() {
			return readPinned();
		},
		onPinned: () => {},
		pin(atoms) {
			const list = atoms ? [...atoms] : [...picked];
			const m = measureAtoms(host.coords(), list, host.symbols());
			if (!m) return null;
			if (!atoms) clear();
			setKept([...kept, list]);
			return m;
		},
		remove(index) {
			if (index < 0 || index >= kept.length) return;
			setKept(kept.filter((_, i) => i !== index));
		},
		clearPinned() {
			if (kept.length) setKept([]);
		},
		undo() {
			if (picked.length) {
				picked = picked.slice(0, -1);
				host.marks.measure = picked.length >= 2 ? picked : null;
				host.marks.selection = new Set(picked);
				tool.onChange(read());
				host.redraw();
			} else if (kept.length) setKept(kept.slice(0, -1));
		},
		cancel() {
			if (picked.length || host.marks.measure) {
				clear();
				host.redraw();
			}
		}
	};
	return tool;
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/layers/arrows.ts
/** Red, the default: a displacement is a thing to look at. */
var ARROW_COLOR = [
	205,
	50,
	40
];
function createArrowLayer() {
	let vec = null;
	let tip = null;
	let tipX = null, tipY = null, tipZ = null;
	return {
		on: true,
		color: ARROW_COLOR,
		set(v) {
			vec = v;
		},
		project(coords, n, R, scale, D, cx, cy) {
			if (!vec || !this.on || vec.length !== coords.length) return null;
			if (!tip || tip.length !== coords.length) {
				tip = new Float32Array(coords.length);
				tipX = new Float32Array(n);
				tipY = new Float32Array(n);
				tipZ = new Float32Array(n);
			}
			for (let k = 0; k < coords.length; k++) tip[k] = coords[k] + vec[k];
			projectCoords(tip, n, R, scale, D, cx, cy, tipX, tipY, tipZ);
			return {
				px: tipX,
				py: tipY,
				color: this.color
			};
		}
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/volume/raster.ts
var SIZE = 128;
var lutCache = /* @__PURE__ */ new Map();
/**
* Every theme shader is affine in the base colour (out = base·m + add, clamped),
* so two probes give m and add at a normal, and the table works for any colour
* — including a different colour at every vertex.
*/
function shadeLut(shader) {
	const hit = lutCache.get(shader.id);
	if (hit) return hit;
	const t = /* @__PURE__ */ new Float32Array(98304);
	const lo = [
		0,
		0,
		0
	], hi = [
		50,
		50,
		50
	];
	for (let j = 0; j < SIZE; j++) for (let i = 0; i < SIZE; i++) {
		let nx = (i + .5) / SIZE * 2 - 1, ny = (j + .5) / SIZE * 2 - 1;
		const r2 = nx * nx + ny * ny;
		if (r2 > 1) {
			const r = Math.sqrt(r2);
			nx /= r;
			ny /= r;
		}
		const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
		const a = shader.shade(nx, ny, nz, lo), b = shader.shade(nx, ny, nz, hi);
		const o = (j * SIZE + i) * 6;
		for (let c = 0; c < 3; c++) {
			t[o + c] = (b[c] - a[c]) / 50;
			t[o + 3 + c] = a[c];
		}
	}
	const lut = {
		id: shader.id,
		t
	};
	if (lutCache.size > 16) lutCache.clear();
	lutCache.set(shader.id, lut);
	return lut;
}
var NEG = -Infinity;
var SurfaceRaster = class {
	w = 0;
	h = 0;
	/** Device pixels per CSS pixel the buffers were last drawn at. */
	rs = 1;
	z1 = /* @__PURE__ */ new Float32Array(0);
	z2 = /* @__PURE__ */ new Float32Array(0);
	c1 = /* @__PURE__ */ new Uint32Array(0);
	c2 = /* @__PURE__ */ new Uint32Array(0);
	vx = /* @__PURE__ */ new Float32Array(0);
	vy = /* @__PURE__ */ new Float32Array(0);
	vz = /* @__PURE__ */ new Float32Array(0);
	nx = /* @__PURE__ */ new Float32Array(0);
	ny = /* @__PURE__ */ new Float32Array(0);
	nz = /* @__PURE__ */ new Float32Array(0);
	/** Lit colour at each vertex, for the quick draw. */
	vr = /* @__PURE__ */ new Float32Array(0);
	vg = /* @__PURE__ */ new Float32Array(0);
	vb = /* @__PURE__ */ new Float32Array(0);
	out = /* @__PURE__ */ new Uint32Array(0);
	size(w, h) {
		const n = w * h;
		if (this.z1.length < n) {
			this.z1 = new Float32Array(n);
			this.z2 = new Float32Array(n);
			this.c1 = new Uint32Array(n);
			this.c2 = new Uint32Array(n);
			this.out = new Uint32Array(n);
		}
		this.w = w;
		this.h = h;
		this.z1.fill(NEG, 0, n);
		this.z2.fill(NEG, 0, n);
	}
	/**
	* Rasterise `parts` into a w×h buffer at `rs` device pixels per CSS pixel.
	* `gap` (Å) is how far behind the nearest layer a fragment must be to
	* count as a second surface rather than the same one seen twice.
	*
	* `quick` lights each vertex once and blends the colours across the triangle, instead of lighting every pixel from
	* its own interpolated normal: close to the same picture at a fraction of the cost, for a view that is moving and
	* will be drawn properly the moment it stops.
	*/
	render(parts, view, cssW, cssH, rs, lut, gap, quick = false) {
		this.begin(cssW, cssH, rs);
		this.fill(parts, view, lut, gap, quick, 0, this.h);
	}
	/** Size the buffers for a w×h picture at `rs` samples per CSS pixel and clear them: the start of a picture drawn in bands. */
	begin(cssW, cssH, rs) {
		this.size(Math.max(1, Math.round(cssW * rs)), Math.max(1, Math.round(cssH * rs)));
		this.rs = rs;
	}
	/**
	* Rasterise `parts` into rows `rowFrom` up to (not including) `rowTo` of the picture `begin` set up. Every pixel is
	* decided by the same triangles in the same order whatever the rows asked for, so a picture drawn in bands is, byte
	* for byte, the picture drawn at once — a long draw can be cut into pieces short enough not to hold the page up.
	*/
	fill(parts, view, lut, gap, quick, rowFrom, rowTo) {
		const { w, h, rs } = this;
		const { R, scale, D } = view;
		const cx = view.cx * rs, cy = view.cy * rs;
		const [shx, shy, shz] = view.shift ?? [
			0,
			0,
			0
		];
		const { z1, z2, c1, c2 } = this;
		const T = lut.t;
		const lineW = Math.max(1, Math.round(1.2 * rs)), lineHalf = lineW - 1 >> 1;
		const half = SIZE / 2 - .001;
		for (const part of parts) {
			const { positions: P, normals: N, indices: I } = part.mesh;
			const nv = P.length / 3;
			if (!nv || !I.length) continue;
			if (this.vx.length < nv) {
				this.vx = new Float32Array(nv);
				this.vy = new Float32Array(nv);
				this.vz = new Float32Array(nv);
				this.nx = new Float32Array(nv);
				this.ny = new Float32Array(nv);
				this.nz = new Float32Array(nv);
				this.vr = new Float32Array(nv);
				this.vg = new Float32Array(nv);
				this.vb = new Float32Array(nv);
			}
			const { vx, vy, vz, nx, ny, nz, vr, vg, vb } = this;
			for (let v = 0; v < nv; v++) {
				const x = P[3 * v] - shx, y = P[3 * v + 1] - shy, z = P[3 * v + 2] - shz;
				const X = R[0] * x + R[1] * y + R[2] * z, Y = R[3] * x + R[4] * y + R[5] * z, Z = R[6] * x + R[7] * y + R[8] * z;
				const k = scale * D / (D - Z) * rs;
				vx[v] = cx + X * k;
				vy[v] = cy - Y * k;
				vz[v] = Z;
				const a = N[3 * v], b = N[3 * v + 1], c = N[3 * v + 2];
				nx[v] = R[0] * a + R[1] * b + R[2] * c;
				ny[v] = -(R[3] * a + R[4] * b + R[5] * c);
				nz[v] = R[6] * a + R[7] * b + R[8] * c;
			}
			const col = part.color;
			const unlit = part.unlit === true, alpha = part.opaque ? 0 : 255, bias = part.bias ?? 0;
			const perVertex = col instanceof Float32Array;
			const cr = perVertex ? 0 : col[0], cg = perVertex ? 0 : col[1], cb = perVertex ? 0 : col[2];
			if (quick) for (let v = 0; v < nv; v++) {
				let r = cr, g = cg, bl = cb;
				if (perVertex) {
					const q = col;
					r = q[3 * v];
					g = q[3 * v + 1];
					bl = q[3 * v + 2];
				}
				if (!unlit) {
					let sx = nx[v], sy = ny[v];
					if (nz[v] < 0) {
						sx = -sx;
						sy = -sy;
					}
					const o = ((sy * half + SIZE / 2 | 0) * SIZE + (sx * half + SIZE / 2 | 0)) * 6;
					r = r * T[o] + T[o + 3];
					g = g * T[o + 1] + T[o + 4];
					bl = bl * T[o + 2] + T[o + 5];
				}
				vr[v] = r;
				vg[v] = g;
				vb[v] = bl;
			}
			/** The quick draw's fragment: the vertices' lit colours blended, nothing looked up per pixel. */
			const emitQuick = (i, slot, z, f1, w0, w1, w2, a, b, c) => {
				let R8 = w0 * vr[a] + w1 * vr[b] + w2 * vr[c] | 0, G8 = w0 * vg[a] + w1 * vg[b] + w2 * vg[c] | 0, B8 = w0 * vb[a] + w1 * vb[b] + w2 * vb[c] | 0;
				R8 = R8 < 0 ? 0 : R8 > 255 ? 255 : R8;
				G8 = G8 < 0 ? 0 : G8 > 255 ? 255 : G8;
				B8 = B8 < 0 ? 0 : B8 > 255 ? 255 : B8;
				const packed = (alpha << 24 | B8 << 16 | G8 << 8 | R8) >>> 0;
				if (slot === 3) {
					z2[i] = z;
					c2[i] = packed;
					return;
				}
				if (slot === 1) {
					z2[i] = f1;
					c2[i] = c1[i];
				}
				z1[i] = z;
				c1[i] = packed;
			};
			/** A fragment that is kept (the depth test passed): shade it and put it in its layer. */
			const emitFine = (i, slot, z, f1, w0, w1, w2, a, b, c) => {
				let sx = w0 * nx[a] + w1 * nx[b] + w2 * nx[c];
				let sy = w0 * ny[a] + w1 * ny[b] + w2 * ny[c];
				const sz = w0 * nz[a] + w1 * nz[b] + w2 * nz[c];
				const unit = 1 / (Math.sqrt(sx * sx + sy * sy + sz * sz) || 1);
				sx *= unit;
				sy *= unit;
				if (sz < 0) {
					sx = -sx;
					sy = -sy;
				}
				const o = ((sy * half + SIZE / 2 | 0) * SIZE + (sx * half + SIZE / 2 | 0)) * 6;
				let r = cr, g = cg, bl = cb;
				if (perVertex) {
					const q = col;
					r = w0 * q[3 * a] + w1 * q[3 * b] + w2 * q[3 * c];
					g = w0 * q[3 * a + 1] + w1 * q[3 * b + 1] + w2 * q[3 * c + 1];
					bl = w0 * q[3 * a + 2] + w1 * q[3 * b + 2] + w2 * q[3 * c + 2];
				}
				let R8, G8, B8;
				if (unlit) {
					R8 = r | 0;
					G8 = g | 0;
					B8 = bl | 0;
				} else {
					R8 = r * T[o] + T[o + 3] | 0;
					G8 = g * T[o + 1] + T[o + 4] | 0;
					B8 = bl * T[o + 2] + T[o + 5] | 0;
				}
				R8 = R8 < 0 ? 0 : R8 > 255 ? 255 : R8;
				G8 = G8 < 0 ? 0 : G8 > 255 ? 255 : G8;
				B8 = B8 < 0 ? 0 : B8 > 255 ? 255 : B8;
				const packed = (alpha << 24 | B8 << 16 | G8 << 8 | R8) >>> 0;
				if (slot === 3) {
					z2[i] = z;
					c2[i] = packed;
					return;
				}
				if (slot === 1) {
					z2[i] = f1;
					c2[i] = c1[i];
				}
				z1[i] = z;
				c1[i] = packed;
			};
			const emit = quick ? emitQuick : emitFine;
			if (part.wire) {
				const seen = /* @__PURE__ */ new Set();
				for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) {
					const a = I[t + e], b = I[t + (e + 1) % 3], c = I[t + (e + 2) % 3];
					const lo = a < b ? a : b, hi = a < b ? b : a, key = lo * nv + hi;
					if (seen.has(key)) continue;
					seen.add(key);
					const x0 = vx[a], y0 = vy[a], x1 = vx[b], y1 = vy[b];
					const n = Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)));
					if (!(n < 4 * (w + h))) continue;
					const za = vz[a], zb = vz[b];
					for (let s = 0; s <= n; s++) {
						const u = n ? s / n : 0;
						const fx = x0 + (x1 - x0) * u, fy = y0 + (y1 - y0) * u, z = za + (zb - za) * u + bias;
						for (let oy = 0; oy < lineW; oy++) for (let ox = 0; ox < lineW; ox++) {
							const px = Math.round(fx) - lineHalf + ox, py = Math.round(fy) - lineHalf + oy;
							if (px < 0 || py < rowFrom || px >= w || py >= rowTo) continue;
							const i = py * w + px, f1 = z1[i];
							let slot = 0;
							if (z > f1) slot = z - f1 > gap || f1 === NEG ? 1 : 2;
							else if (f1 - z > gap && z > z2[i]) slot = 3;
							else continue;
							emit(i, slot, z, f1, 1 - u, u, 0, a, b, c);
						}
					}
				}
				continue;
			}
			for (let t = 0; t < I.length; t += 3) {
				const a = I[t], b = I[t + 1], c = I[t + 2];
				const x0 = vx[a], y0 = vy[a], x1 = vx[b], y1 = vy[b], x2 = vx[c], y2 = vy[c];
				const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
				if (area < 1e-6 && area > -1e-6) continue;
				const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2) - .5)), maxX = Math.min(w - 1, Math.ceil(Math.max(x0, x1, x2) - .5));
				const minY = Math.max(rowFrom, Math.floor(Math.min(y0, y1, y2) - .5)), maxY = Math.min(rowTo - 1, Math.ceil(Math.max(y0, y1, y2) - .5));
				if (minX > maxX || minY > maxY) continue;
				const inv = 1 / area, za = vz[a], zb = vz[b], zc = vz[c];
				for (let py = minY; py <= maxY; py++) {
					const qy = py + .5;
					const row = py * w;
					for (let px = minX; px <= maxX; px++) {
						const qx = px + .5;
						const w0 = ((x1 - qx) * (y2 - qy) - (x2 - qx) * (y1 - qy)) * inv;
						const w1 = ((x2 - qx) * (y0 - qy) - (x0 - qx) * (y2 - qy)) * inv;
						const w2 = 1 - w0 - w1;
						if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
						const z = w0 * za + w1 * zb + w2 * zc;
						const i = row + px;
						const f1 = z1[i];
						let slot = 0;
						if (z > f1) slot = z - f1 > gap || f1 === NEG ? 1 : 2;
						else if (f1 - z > gap && z > z2[i]) slot = 3;
						else continue;
						emit(i, slot, z, f1, w0, w1, w2, a, b, c);
					}
				}
			}
		}
	}
	/** Depth of the nearest surface at a CSS-pixel position, or −∞ where there is none. */
	depthAt(x, y) {
		const ix = Math.floor(x * this.rs), iy = Math.floor(y * this.rs);
		if (ix < 0 || iy < 0 || ix >= this.w || iy >= this.h) return NEG;
		return this.z1[iy * this.w + ix];
	}
	/**
	* The two layers as one RGBA image (not premultiplied), each layer at
	* `opacity`, the far one dimmed by `backDim` so the lobe reads as having
	* a back. Valid until the next call.
	*/
	composite(opacity, backDim = .82) {
		const n = this.w * this.h, { z1, z2, c1, c2, out } = this;
		const a = Math.min(1, Math.max(0, opacity));
		for (let i = 0; i < n; i++) {
			if (z1[i] === NEG) {
				out[i] = 0;
				continue;
			}
			const f = c1[i];
			const fr = f & 255, fg = f >> 8 & 255, fb = f >> 16 & 255;
			if (f >>> 24 === 0) {
				out[i] = (255 << 24 | fb << 16 | fg << 8 | fr) >>> 0;
				continue;
			}
			if (z2[i] === NEG || a >= .999) {
				out[i] = (Math.round(a * 255) << 24 | fb << 16 | fg << 8 | fr) >>> 0;
				continue;
			}
			const b = c2[i];
			if (b >>> 24 === 0) {
				const sr = b & 255, sg = b >> 8 & 255, sb = b >> 16 & 255;
				out[i] = (255 << 24 | Math.min(255, Math.round(fb * a + sb * (1 - a))) << 16 | Math.min(255, Math.round(fg * a + sg * (1 - a))) << 8 | Math.min(255, Math.round(fr * a + sr * (1 - a)))) >>> 0;
				continue;
			}
			const br = (b & 255) * backDim, bg = (b >> 8 & 255) * backDim, bb = (b >> 16 & 255) * backDim;
			const A = a + a * (1 - a), wf = a / A, wb = a * (1 - a) / A;
			out[i] = (Math.round(A * 255) << 24 | Math.min(255, Math.round(fb * wf + bb * wb)) << 16 | Math.min(255, Math.round(fg * wf + bg * wb)) << 8 | Math.min(255, Math.round(fr * wf + br * wb))) >>> 0;
		}
		return new Uint8ClampedArray(out.buffer, 0, n * 4);
	}
};
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/volume/colormap.ts
/** Blue at 0, white at ½, red at 1. */
function bwr(t) {
	return t < .5 ? [
		510 * t,
		510 * t,
		255
	] : [
		255,
		510 * (1 - t),
		510 * (1 - t)
	];
}
/** Hue from blue (0) round to red (1), full saturation and value. */
function rainbow(t) {
	const h = (1 - t) * 4;
	const x = Math.min(1, Math.max(0, 1 - Math.abs(h % 2 - 1)));
	const seg = Math.floor(h);
	const [r, g, b] = seg === 0 ? [
		1,
		x,
		0
	] : seg === 1 ? [
		x,
		1,
		0
	] : seg === 2 ? [
		0,
		1,
		x
	] : [
		0,
		x,
		1
	];
	return [
		r * 255,
		g * 255,
		b * 255
	];
}
/** The colour of position `t` (0–1, clamped) in the map. */
function colormap(name, t) {
	const u = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : .5;
	if (name === "bwr") return bwr(u);
	if (name === "rainbow") return rainbow(u);
	if (name === "gaussview") return rainbow(1 - u);
	return bwr(1 - u);
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/volume/marching.ts
/** Corner offsets, in the usual numbering: 0–3 round the bottom, 4–7 above them. */
var CORNER = [
	[
		0,
		0,
		0
	],
	[
		1,
		0,
		0
	],
	[
		1,
		1,
		0
	],
	[
		0,
		1,
		0
	],
	[
		0,
		0,
		1
	],
	[
		1,
		0,
		1
	],
	[
		1,
		1,
		1
	],
	[
		0,
		1,
		1
	]
];
/** The twelve edges as corner pairs. */
var EDGE = [
	[0, 1],
	[1, 2],
	[2, 3],
	[3, 0],
	[4, 5],
	[5, 6],
	[6, 7],
	[7, 4],
	[0, 4],
	[1, 5],
	[2, 6],
	[3, 7]
];
/** The six faces as cycles of corners. */
var FACE = [
	[
		0,
		1,
		2,
		3
	],
	[
		4,
		5,
		6,
		7
	],
	[
		0,
		1,
		5,
		4
	],
	[
		3,
		2,
		6,
		7
	],
	[
		0,
		3,
		7,
		4
	],
	[
		1,
		2,
		6,
		5
	]
];
var edgeBetween = (a, b) => EDGE.findIndex(([p, q]) => p === a && q === b || p === b && q === a);
/** CASES[c]: the loops of edge indices the surface makes in a cell whose inside corners are the bits of c. */
var CASES = (() => {
	const out = [];
	for (let c = 0; c < 256; c++) {
		const inside = (k) => (c >> k & 1) === 1;
		const adj = /* @__PURE__ */ new Map();
		const link = (a, b) => {
			(adj.get(a) ?? adj.set(a, []).get(a)).push(b);
			(adj.get(b) ?? adj.set(b, []).get(b)).push(a);
		};
		for (const face of FACE) {
			const edges = face.map((k, i) => edgeBetween(k, face[(i + 1) % 4]));
			const crossed = face.map((k, i) => inside(k) !== inside(face[(i + 1) % 4]));
			const n = crossed.filter(Boolean).length;
			if (n === 2) {
				const [a, b] = edges.filter((_, i) => crossed[i]);
				link(a, b);
			} else if (n === 4) face.forEach((k, i) => {
				if (inside(k)) link(edges[(i + 3) % 4], edges[i]);
			});
		}
		const loops = [];
		const seen = /* @__PURE__ */ new Set();
		for (const start of adj.keys()) {
			if (seen.has(start)) continue;
			const loop = [start];
			seen.add(start);
			let prev = -1, cur = start;
			for (;;) {
				const nb = adj.get(cur);
				const nxt = nb[0] !== prev ? nb[0] : nb[1];
				if (nxt === start || seen.has(nxt)) break;
				loop.push(nxt);
				seen.add(nxt);
				prev = cur;
				cur = nxt;
			}
			loops.push(loop);
		}
		out.push(loops);
	}
	return out;
})();
var EMPTY_MESH = {
	positions: /* @__PURE__ */ new Float32Array(0),
	normals: /* @__PURE__ */ new Float32Array(0),
	grid: /* @__PURE__ */ new Float32Array(0),
	indices: /* @__PURE__ */ new Uint32Array(0)
};
/** The finest stride that leaves at most `maxPoints` grid points. */
function strideFor(dims, maxPoints) {
	const total = dims[0] * dims[1] * dims[2];
	return total <= maxPoints ? 1 : Math.ceil(Math.cbrt(total / maxPoints));
}
/** Cells per block edge in the skip table below. */
var BLOCK = 8;
var blockCache = /* @__PURE__ */ new WeakMap();
function blocksOf(cube, step, nx, ny, nz) {
	const key = `${cube.dims.join(",")}|${step}`;
	let byStep = blockCache.get(cube.data);
	if (!byStep) blockCache.set(cube.data, byStep = /* @__PURE__ */ new Map());
	const hit = byStep.get(key);
	if (hit) return hit;
	const [NX, NY, NZ] = cube.dims, src = cube.data, s0 = NY * NZ, s1 = NZ;
	const bx = Math.ceil((nx - 1) / BLOCK), by = Math.ceil((ny - 1) / BLOCK), bz = Math.ceil((nz - 1) / BLOCK);
	const min = new Float32Array(bx * by * bz).fill(Infinity), max = new Float32Array(bx * by * bz).fill(-Infinity);
	const span = BLOCK * step;
	for (let a = 0; a < bx; a++) for (let b = 0; b < by; b++) for (let c = 0; c < bz; c++) {
		const i1 = Math.min(NX - 1, (a + 1) * span), j1 = Math.min(NY - 1, (b + 1) * span), k1 = Math.min(NZ - 1, (c + 1) * span);
		let lo = Infinity, hi = -Infinity;
		for (let i = a * span; i <= i1; i++) for (let j = b * span; j <= j1; j++) {
			const row = i * s0 + j * s1;
			for (let k = c * span; k <= k1; k++) {
				const v = src[row + k];
				if (v < lo) lo = v;
				if (v > hi) hi = v;
			}
		}
		min[(a * by + b) * bz + c] = lo;
		max[(a * by + b) * bz + c] = hi;
	}
	const made = {
		bx,
		by,
		bz,
		min,
		max
	};
	byStep.set(key, made);
	return made;
}
var Growable = class {
	a;
	n = 0;
	constructor(cap) {
		this.a = new Float32Array(cap);
	}
	push3(x, y, z) {
		if (this.n + 3 > this.a.length) {
			const b = new Float32Array(this.a.length * 2);
			b.set(this.a);
			this.a = b;
		}
		this.a[this.n++] = x;
		this.a[this.n++] = y;
		this.a[this.n++] = z;
	}
	done() {
		return this.a.slice(0, this.n);
	}
};
/**
* The surface where the field equals `level`. A negative level is the
* surface of the negative lobe: the field is negated and the same code run.
* Returns an empty mesh when the level lies outside the field's range.
*/
function isosurface(cube, level, o = {}) {
	const sign = level < 0 ? -1 : 1, L = Math.abs(level);
	const [NX, NY, NZ] = cube.dims;
	const step = o.step && o.step > 0 ? Math.trunc(o.step) : strideFor(cube.dims, o.maxPoints ?? 22e5);
	const nx = Math.floor((NX - 1) / step) + 1, ny = Math.floor((NY - 1) / step) + 1, nz = Math.floor((NZ - 1) / step) + 1;
	if (nx < 2 || ny < 2 || nz < 2) return EMPTY_MESH;
	const src = cube.data, s0 = NY * NZ, s1 = NZ;
	const f = (i, j, k) => sign * src[i * step * s0 + j * step * s1 + k * step];
	const [va, vb, vd] = cube.vectors;
	const A = [
		va[0] * step,
		va[1] * step,
		va[2] * step
	], B = [
		vb[0] * step,
		vb[1] * step,
		vb[2] * step
	], C = [
		vd[0] * step,
		vd[1] * step,
		vd[2] * step
	];
	const det = A[0] * (B[1] * C[2] - B[2] * C[1]) - A[1] * (B[0] * C[2] - B[2] * C[0]) + A[2] * (B[0] * C[1] - B[1] * C[0]);
	const inv = Math.abs(det) < 1e-18 ? null : [
		[
			(B[1] * C[2] - B[2] * C[1]) / det,
			(B[2] * C[0] - B[0] * C[2]) / det,
			(B[0] * C[1] - B[1] * C[0]) / det
		],
		[
			(C[1] * A[2] - C[2] * A[1]) / det,
			(C[2] * A[0] - C[0] * A[2]) / det,
			(C[0] * A[1] - C[1] * A[0]) / det
		],
		[
			(A[1] * B[2] - A[2] * B[1]) / det,
			(A[2] * B[0] - A[0] * B[2]) / det,
			(A[0] * B[1] - A[1] * B[0]) / det
		]
	];
	const grad = (i, j, k, out) => {
		const ip = Math.min(nx - 1, i + 1), im = Math.max(0, i - 1);
		const jp = Math.min(ny - 1, j + 1), jm = Math.max(0, j - 1);
		const kp = Math.min(nz - 1, k + 1), km = Math.max(0, k - 1);
		const gi = (f(ip, j, k) - f(im, j, k)) / (ip - im), gj = (f(i, jp, k) - f(i, jm, k)) / (jp - jm), gk = (f(i, j, kp) - f(i, j, km)) / (kp - km);
		if (!inv) {
			out[0] = gi;
			out[1] = gj;
			out[2] = gk;
			return;
		}
		for (let r = 0; r < 3; r++) out[r] = inv[0][r] * gi + inv[1][r] * gj + inv[2][r] * gk;
	};
	const pos = new Growable(12288), nor = new Growable(12288), grd = new Growable(12288);
	const idx = [];
	let nv = 0;
	const edgeVert = /* @__PURE__ */ new Map();
	const blocks = blocksOf(cube, step, nx, ny, nz);
	const live = new Uint8Array(blocks.min.length);
	for (let b = 0; b < live.length; b++) {
		const lo = sign > 0 ? blocks.min[b] : -blocks.max[b], hi = sign > 0 ? blocks.max[b] : -blocks.min[b];
		live[b] = hi >= L && lo < L ? 1 : 0;
	}
	const OFF = CORNER.map(([dx, dy, dz]) => step * (dx * s0 + dy * s1 + dz));
	const g0 = [
		0,
		0,
		0
	], g1 = [
		0,
		0,
		0
	];
	const o0 = cube.origin;
	const addVertex = (i, j, k, axis) => {
		const p = (i * ny + j) * nz + k;
		const cached = edgeVert.get(3 * p + axis);
		if (cached !== void 0) return cached;
		const i2 = i + (axis === 0 ? 1 : 0), j2 = j + (axis === 1 ? 1 : 0), k2 = k + (axis === 2 ? 1 : 0);
		const fa = f(i, j, k), fb = f(i2, j2, k2);
		const t = fb === fa ? .5 : (L - fa) / (fb - fa);
		const gi = i + (i2 - i) * t, gj = j + (j2 - j) * t, gk = k + (k2 - k) * t;
		pos.push3(o0[0] + gi * A[0] + gj * B[0] + gk * C[0], o0[1] + gi * A[1] + gj * B[1] + gk * C[1], o0[2] + gi * A[2] + gj * B[2] + gk * C[2]);
		grd.push3(gi * step, gj * step, gk * step);
		grad(i, j, k, g0);
		grad(i2, j2, k2, g1);
		let nxv = -(g0[0] + (g1[0] - g0[0]) * t), nyv = -(g0[1] + (g1[1] - g0[1]) * t), nzv = -(g0[2] + (g1[2] - g0[2]) * t);
		const m = Math.hypot(nxv, nyv, nzv) || 1;
		nxv /= m;
		nyv /= m;
		nzv /= m;
		nor.push3(nxv, nyv, nzv);
		edgeVert.set(3 * p + axis, nv);
		return nv++;
	};
	const EDGE_BASE = EDGE.map(([a, b]) => {
		const ca = CORNER[a], cb = CORNER[b];
		const lo = ca[0] + ca[1] * 2 + ca[2] * 4 < cb[0] + cb[1] * 2 + cb[2] * 4 ? ca : cb;
		const axis = ca[0] !== cb[0] ? 0 : ca[1] !== cb[1] ? 1 : 2;
		return [
			lo[0],
			lo[1],
			lo[2],
			axis
		];
	});
	const edgeV = (i, j, k, e) => {
		const [dx, dy, dz, ax] = EDGE_BASE[e];
		return addVertex(i + dx, j + dy, k + dz, ax);
	};
	for (let i = 0; i < nx - 1; i++) for (let j = 0; j < ny - 1; j++) {
		const row = ((i / BLOCK | 0) * blocks.by + (j / BLOCK | 0)) * blocks.bz;
		for (let k = 0; k < nz - 1; k++) {
			if (!live[row + (k / BLOCK | 0)]) {
				k |= 7;
				continue;
			}
			const base = i * step * s0 + j * step * s1 + k * step;
			let c = 0;
			for (let q = 0; q < 8; q++) if (sign * src[base + OFF[q]] >= L) c |= 1 << q;
			if (c === 0 || c === 255) continue;
			for (const loop of CASES[c]) {
				const v = loop.map((e) => edgeV(i, j, k, e));
				if (v.length === 3) {
					idx.push(v[0], v[1], v[2]);
					continue;
				}
				if (v.length === 4) {
					idx.push(v[0], v[1], v[2], v[0], v[2], v[3]);
					continue;
				}
				let cx = 0, cy = 0, cz = 0, ngx = 0, ngy = 0, ngz = 0, gix = 0, giy = 0, giz = 0;
				for (const vi of v) {
					cx += pos.a[3 * vi];
					cy += pos.a[3 * vi + 1];
					cz += pos.a[3 * vi + 2];
					ngx += nor.a[3 * vi];
					ngy += nor.a[3 * vi + 1];
					ngz += nor.a[3 * vi + 2];
					gix += grd.a[3 * vi];
					giy += grd.a[3 * vi + 1];
					giz += grd.a[3 * vi + 2];
				}
				const nn = v.length, mm = Math.hypot(ngx, ngy, ngz) || 1;
				pos.push3(cx / nn, cy / nn, cz / nn);
				nor.push3(ngx / mm, ngy / mm, ngz / mm);
				grd.push3(gix / nn, giy / nn, giz / nn);
				const ctr = nv++;
				for (let q = 0; q < nn; q++) idx.push(ctr, v[q], v[(q + 1) % nn]);
			}
		}
	}
	if (!nv) return EMPTY_MESH;
	const normals = nor.done();
	const positions = pos.done();
	for (let t = 0; t < idx.length; t += 3) {
		const a = idx[t], b = idx[t + 1], c2 = idx[t + 2];
		const ux = positions[3 * b] - positions[3 * a], uy = positions[3 * b + 1] - positions[3 * a + 1], uz = positions[3 * b + 2] - positions[3 * a + 2];
		const wx = positions[3 * c2] - positions[3 * a], wy = positions[3 * c2 + 1] - positions[3 * a + 1], wz = positions[3 * c2 + 2] - positions[3 * a + 2];
		const fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
		if (fx * (normals[3 * a] + normals[3 * b] + normals[3 * c2]) + fy * (normals[3 * a + 1] + normals[3 * b + 1] + normals[3 * c2 + 1]) + fz * (normals[3 * a + 2] + normals[3 * b + 2] + normals[3 * c2 + 2]) < 0) {
			idx[t + 1] = c2;
			idx[t + 2] = b;
		}
	}
	return {
		positions,
		normals,
		grid: grd.done(),
		indices: Uint32Array.from(idx)
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/volume/slice.ts
var DEFAULT_SLICE = {
	axis: 2,
	position: .5,
	colormap: "rwb",
	invert: false,
	contours: 6,
	range: null
};
var DIVERGING$1 = /* @__PURE__ */ new Set(["rwb", "bwr"]);
var MAX_SIDE = 240;
var darker = (c, k = .55) => [
	c[0] * k,
	c[1] * k,
	c[2] * k
];
function buildSlice(cube, s, phase) {
	const a = s.axis, u = a === 0 ? 1 : 0, v = a === 2 ? 1 : 2;
	const N = cube.dims, Na = N[a], Nu = N[u], Nv = N[v];
	if (Na < 2 || Nu < 2 || Nv < 2) return null;
	const stride = Math.max(1, Math.ceil(Math.max(Nu, Nv) / MAX_SIDE));
	const nu = Math.floor((Nu - 1) / stride) + 1, nv = Math.floor((Nv - 1) / stride) + 1;
	const fk = Math.min(1, Math.max(0, s.position)) * (Na - 1);
	const k0 = Math.min(Na - 2, Math.floor(fk)), t = fk - k0;
	const strideOf = [
		N[1] * N[2],
		N[2],
		1
	];
	const base0 = k0 * strideOf[a], base1 = (k0 + 1) * strideOf[a];
	const su = strideOf[u] * stride, sv = strideOf[v] * stride;
	const data = cube.data;
	const val = new Float32Array(nu * nv);
	let lo = Infinity, hi = -Infinity;
	for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
		const off = i * su + j * sv;
		const x = data[base0 + off] * (1 - t) + data[base1 + off] * t;
		val[i * nv + j] = x;
		if (x < lo) lo = x;
		if (x > hi) hi = x;
	}
	const [va, vb, vc] = cube.vectors, vec = [
		va,
		vb,
		vc
	], o = cube.origin;
	const at = (gi, gj) => [
		o[0] + fk * vec[a][0] + gi * stride * vec[u][0] + gj * stride * vec[v][0],
		o[1] + fk * vec[a][1] + gi * stride * vec[u][1] + gj * stride * vec[v][1],
		o[2] + fk * vec[a][2] + gi * stride * vec[u][2] + gj * stride * vec[v][2]
	];
	let cLo, cHi;
	if (s.range !== null && s.range > 0) {
		cLo = -s.range;
		cHi = s.range;
	} else if (DIVERGING$1.has(s.colormap)) {
		const m = Math.max(Math.abs(lo), Math.abs(hi)) || 1e-9;
		cLo = -m;
		cHi = m;
	} else {
		cLo = lo;
		cHi = hi;
	}
	if (!(cHi > cLo)) {
		cLo -= 1e-9;
		cHi += 1e-9;
	}
	const positions = new Float32Array(nu * nv * 3), normals = new Float32Array(nu * nv * 3), colours = new Float32Array(nu * nv * 3);
	const nrm = cross(vec[u], vec[v]);
	const nl = Math.hypot(nrm[0], nrm[1], nrm[2]) || 1;
	for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
		const p = i * nv + j, w = at(i, j);
		positions[3 * p] = w[0];
		positions[3 * p + 1] = w[1];
		positions[3 * p + 2] = w[2];
		normals[3 * p] = nrm[0] / nl;
		normals[3 * p + 1] = nrm[1] / nl;
		normals[3 * p + 2] = nrm[2] / nl;
		const x = (val[p] - cLo) / (cHi - cLo);
		const c = colormap(s.colormap, s.invert ? 1 - x : x);
		colours[3 * p] = c[0];
		colours[3 * p + 1] = c[1];
		colours[3 * p + 2] = c[2];
	}
	const indices = new Uint32Array((nu - 1) * (nv - 1) * 6);
	let q = 0;
	for (let i = 0; i < nu - 1; i++) for (let j = 0; j < nv - 1; j++) {
		const p00 = i * nv + j, p01 = p00 + 1, p10 = p00 + nv, p11 = p10 + 1;
		indices[q++] = p00;
		indices[q++] = p10;
		indices[q++] = p11;
		indices[q++] = p00;
		indices[q++] = p11;
		indices[q++] = p01;
	}
	const parts = [{
		mesh: {
			positions,
			normals,
			grid: /* @__PURE__ */ new Float32Array(0),
			indices
		},
		color: colours,
		unlit: true,
		opaque: true
	}];
	if (s.contours > 0) {
		const top = Math.max(Math.abs(cLo), Math.abs(cHi));
		const levels = [];
		for (let m = 1; m <= s.contours; m++) {
			const L = top * m / (s.contours + 1);
			if (hi > L) levels.push({
				level: L,
				colour: darker(phase.positive)
			});
			if (lo < -L) levels.push({
				level: -L,
				colour: darker(phase.negative)
			});
		}
		if (lo < 0 && hi > 0) levels.push({
			level: 0,
			colour: [
				70,
				70,
				70
			]
		});
		const lp = [], lc = [], li = [];
		for (const { level, colour } of levels) for (let i = 0; i < nu - 1; i++) for (let j = 0; j < nv - 1; j++) cell(val, nv, i, j, level, (ax, ay, bx, by) => {
			const p = at(ax, ay), r = at(bx, by), n = lp.length / 3;
			lp.push(p[0], p[1], p[2], r[0], r[1], r[2]);
			lc.push(colour[0], colour[1], colour[2], colour[0], colour[1], colour[2]);
			li.push(n, n + 1, n + 1);
		});
		if (li.length) {
			const nn = new Float32Array(lp.length);
			for (let k = 0; k < nn.length; k += 3) {
				nn[k] = nrm[0] / nl;
				nn[k + 1] = nrm[1] / nl;
				nn[k + 2] = nrm[2] / nl;
			}
			parts.push({
				mesh: {
					positions: Float32Array.from(lp),
					normals: nn,
					grid: /* @__PURE__ */ new Float32Array(0),
					indices: Uint32Array.from(li)
				},
				color: Float32Array.from(lc),
				wire: true,
				unlit: true,
				opaque: true,
				bias: .03
			});
		}
	}
	return {
		parts,
		range: [cLo, cHi],
		span: [lo, hi]
	};
}
function cross(p, q) {
	return [
		p[1] * q[2] - p[2] * q[1],
		p[2] * q[0] - p[0] * q[2],
		p[0] * q[1] - p[1] * q[0]
	];
}
/**
* Marching squares in one cell: the segments where the field crosses `level`,
* in sample coordinates (i along the first axis, j along the second), by
* straight interpolation along the cell's edges. Two segments at a saddle,
* joined the way the cell's centre value says.
*/
function cell(val, nv, i, j, level, seg) {
	const v00 = val[i * nv + j], v10 = val[(i + 1) * nv + j], v11 = val[(i + 1) * nv + j + 1], v01 = val[i * nv + j + 1];
	const code = (v00 > level ? 1 : 0) | (v10 > level ? 2 : 0) | (v11 > level ? 4 : 0) | (v01 > level ? 8 : 0);
	if (code === 0 || code === 15) return;
	const f = (p, q) => q === p ? .5 : (level - p) / (q - p);
	const eB = () => [i + f(v00, v10), j];
	const eR = () => [i + 1, j + f(v10, v11)];
	const eT = () => [i + f(v01, v11), j + 1];
	const eL = () => [i, j + f(v00, v01)];
	const go = (p, q) => seg(p[0], p[1], q[0], q[1]);
	switch (code) {
		case 1:
		case 14:
			go(eL(), eB());
			break;
		case 2:
		case 13:
			go(eB(), eR());
			break;
		case 3:
		case 12:
			go(eL(), eR());
			break;
		case 4:
		case 11:
			go(eR(), eT());
			break;
		case 6:
		case 9:
			go(eB(), eT());
			break;
		case 7:
		case 8:
			go(eL(), eT());
			break;
		case 5:
		case 10: {
			const centre = (v00 + v10 + v11 + v01) / 4 > level;
			if (code === 5 === centre) {
				go(eL(), eT());
				go(eB(), eR());
			} else {
				go(eL(), eB());
				go(eR(), eT());
			}
			break;
		}
	}
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/volume/scene.ts
/** a.u., what a Gaussian cube holds, and MolStudio's default window for an ESP map. */
var DEFAULT_ESP_RANGE = .03;
/** A grid step for a mesh display: the finest that leaves roughly a hundred thousand grid points. */
function autoMeshStep(dims) {
	return Math.max(1, Math.round(Math.cbrt(dims[0] * dims[1] * dims[2] / 1e5)));
}
var VolumeScene = class {
	cube = null;
	esp = null;
	style = {
		mode: "orbital",
		iso: .03,
		opacity: .65,
		positive: [
			70,
			130,
			230
		],
		negative: [
			235,
			110,
			60
		],
		showPositive: true,
		showNegative: true,
		colormap: "rwb",
		vmin: -.03,
		vmax: DEFAULT_ESP_RANGE,
		autoRange: false,
		invert: false,
		display: "solid",
		meshStep: 0,
		slice: null
	};
	/** The opacity a solid surface had, to give back when a mesh is switched off. */
	solidOpacity = null;
	sliceKey = "";
	sliceParts = [];
	/** What the slice is drawn with: the colour range, and the field's lowest and highest value on the plane. */
	sliceInfo = null;
	pos = EMPTY_MESH;
	neg = EMPTY_MESH;
	meshKey = "";
	espVals = null;
	espKey = "";
	espColors = null;
	colorKey = "";
	/** The range of potential found on the surface, once an ESP map is built. */
	espSpan = null;
	get loaded() {
		return this.cube !== null;
	}
	/** The range the colour map is spread over right now (resolves autoRange). */
	get colorRange() {
		const s = this.style;
		if (!s.autoRange || !this.espVals?.length) return [s.vmin, s.vmax];
		if (s.colormap !== "rainbow" && s.colormap !== "gaussview") {
			const m = this.espVals.reduce((a, v) => Math.max(a, Math.abs(v)), 0) || 1e-6;
			return [-m, m];
		}
		const sorted = Float32Array.from(this.espVals).sort();
		let lo = sorted[Math.floor(.02 * (sorted.length - 1))], hi = sorted[Math.ceil(.98 * (sorted.length - 1))];
		if (hi - lo < 1e-9) {
			lo = sorted[0];
			hi = sorted[sorted.length - 1];
		}
		if (hi - lo < 1e-9) {
			lo -= .001;
			hi += .001;
		}
		return [lo, hi];
	}
	setCube(c) {
		this.cube = c;
		this.esp = null;
		this.meshKey = this.espKey = this.colorKey = "";
		this.espSpan = null;
		if (!c) return;
		this.style = {
			...this.style,
			mode: "orbital",
			iso: defaultIsovalue(c),
			showPositive: true,
			showNegative: c.min < -1e-9
		};
		this.style.opacity = c.min < -1e-9 ? .65 : .9;
	}
	/** Paint the surface with a second field, and switch to the potential-map reading. */
	setEsp(e) {
		this.esp = e;
		this.espKey = this.colorKey = "";
		this.espSpan = null;
		if (e) {
			const peak = Math.max(Math.abs(e.min), Math.abs(e.max));
			const w = peak > 0 ? Math.min(DEFAULT_ESP_RANGE, peak) : DEFAULT_ESP_RANGE;
			this.style = {
				...this.style,
				mode: "esp",
				vmin: -w,
				vmax: w,
				opacity: 1,
				autoRange: true
			};
		} else if (this.style.mode === "esp") this.style = {
			...this.style,
			mode: "orbital"
		};
	}
	set(patch) {
		const before = this.style;
		const { slice, ...rest } = patch;
		this.style = {
			...before,
			...rest
		};
		if (slice === null) this.style.slice = null;
		else if (slice !== void 0) {
			const s = {
				...DEFAULT_SLICE,
				...before.slice ?? {},
				...slice
			};
			s.position = Math.min(1, Math.max(0, Number.isFinite(s.position) ? s.position : .5));
			s.contours = Math.max(0, Math.min(40, Math.round(Number.isFinite(s.contours) ? s.contours : 0)));
			if (s.axis !== 0 && s.axis !== 1 && s.axis !== 2) s.axis = before.slice?.axis ?? DEFAULT_SLICE.axis;
			this.style.slice = s;
		}
		if (patch.display === "mesh" && before.display !== "mesh" && patch.opacity === void 0) {
			this.solidOpacity = before.opacity;
			this.style.opacity = 1;
		} else if (patch.display === "solid" && before.display === "mesh" && patch.opacity === void 0 && this.solidOpacity !== null) {
			this.style.opacity = this.solidOpacity;
			this.solidOpacity = null;
		}
		if (patch.mode === "esp" && !this.esp) this.style.mode = before.mode;
		if (!(this.style.iso > 0)) this.style.iso = before.iso;
	}
	build() {
		const c = this.cube, s = this.style;
		if (!c) {
			this.pos = this.neg = EMPTY_MESH;
			return;
		}
		const wantNeg = s.mode === "orbital" && s.showNegative && c.min < 0;
		const wantPos = s.mode === "esp" || s.showPositive;
		const step = s.display === "mesh" ? s.meshStep > 0 ? Math.trunc(s.meshStep) : autoMeshStep(c.dims) : 0;
		const key = `${s.iso}|${wantPos}|${wantNeg}|${step}`;
		if (key !== this.meshKey) {
			this.meshKey = key;
			const o = step > 1 ? { step } : {};
			this.pos = wantPos ? isosurface(c, s.iso, o) : EMPTY_MESH;
			this.neg = wantNeg ? isosurface(c, -s.iso, o) : EMPTY_MESH;
			this.espKey = this.colorKey = "";
		}
		if (s.mode === "esp" && this.esp) {
			const ek = `${s.iso}`;
			if (ek !== this.espKey) {
				this.espKey = ek;
				const P = this.pos.positions, n = P.length / 3;
				const vals = new Float32Array(n);
				let lo = Infinity, hi = -Infinity;
				for (let v = 0; v < n; v++) {
					const x = sampleCube(this.esp, P[3 * v], P[3 * v + 1], P[3 * v + 2], true);
					vals[v] = x;
					if (x < lo) lo = x;
					if (x > hi) hi = x;
				}
				this.espVals = vals;
				this.espSpan = n ? [lo, hi] : null;
				this.colorKey = "";
			}
			const [vmin, vmax] = this.colorRange;
			const ck = `${s.colormap}|${vmin}|${vmax}|${s.invert}`;
			if (ck !== this.colorKey && this.espVals) {
				this.colorKey = ck;
				const vals = this.espVals, out = new Float32Array(vals.length * 3);
				const span = vmax - vmin || 1e-9;
				for (let v = 0; v < vals.length; v++) {
					const t = (vals[v] - vmin) / span;
					const col = colormap(s.colormap, s.invert ? 1 - t : t);
					out[3 * v] = col[0];
					out[3 * v + 1] = col[1];
					out[3 * v + 2] = col[2];
				}
				this.espColors = out;
			}
		}
	}
	/** What to rasterise now. Empty if nothing is loaded or the level is outside the field. */
	parts() {
		if (!this.cube) return [];
		this.build();
		const s = this.style;
		const out = [];
		const wire = s.display === "mesh";
		if (this.pos.indices.length) out.push({
			mesh: this.pos,
			color: s.mode === "esp" && this.espColors ? this.espColors : s.positive,
			wire
		});
		if (this.neg.indices.length) out.push({
			mesh: this.neg,
			color: s.negative,
			wire
		});
		out.push(...this.slice());
		return out;
	}
	/** The plane and its contours, rebuilt only when what they depend on changed. */
	slice() {
		const s = this.style, sl = s.slice;
		if (!sl || !this.cube) {
			this.sliceKey = "";
			this.sliceInfo = null;
			return [];
		}
		const field = s.mode === "esp" && this.esp ? this.esp : this.cube;
		const key = `${s.mode === "esp" && this.esp ? "esp" : "cube"}|${field.min}|${field.max}|${JSON.stringify(sl)}|${s.positive}|${s.negative}`;
		if (key !== this.sliceKey) {
			this.sliceKey = key;
			const r = buildSlice(field, sl, {
				positive: s.positive,
				negative: s.negative
			});
			this.sliceParts = r?.parts ?? [];
			this.sliceInfo = r ? {
				range: r.range,
				span: r.span
			} : null;
		}
		return this.sliceParts;
	}
	/** Triangles in the current surface — to say what it costs. */
	get triangles() {
		return (this.pos.indices.length + this.neg.indices.length) / 3;
	}
};
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/layers/volume-layer.ts
function pictureKey(view, ratio, shader, parts) {
	const refs = [];
	for (const p of parts) refs.push(p.mesh, p.color, p.wire, p.unlit, p.opaque, p.bias);
	return {
		nums: [
			...Array.from(view.R),
			view.scale,
			view.D,
			view.cx,
			view.cy,
			view.W,
			view.H,
			...view.shift ?? [
				0,
				0,
				0
			],
			ratio
		],
		shader: shader?.id ?? "",
		refs
	};
}
function samePicture(a, b) {
	return a !== null && a.shader === b.shader && a.nums.length === b.nums.length && a.refs.length === b.refs.length && a.nums.every((v, i) => v === b.nums[i]) && a.refs.every((v, i) => v === b.refs[i]);
}
/** How long one band of the sharp picture may take, ms. */
var BAND_MS = 10;
/**
* Samples per CSS pixel to rasterise a surface at rest: at least two a pixel (what smooths its edge) and never fewer
* than the device has. 1 → 2, 1.5 → 2, 2 → 2, 3 → 3.
*/
function surfaceScale(ratio, fast) {
	return fast ? Math.max(1, ratio / 2) : Math.max(ratio, 2);
}
/** The coarsest a turning surface is drawn: one sample for every two pixels across. Below this it reads as a smear. */
var MOTION_FLOOR = .5;
/**
* Samples per CSS pixel for a frame of a view that is turning. The cost of drawing a surface goes with the pixels it
* covers, which go with the square of this, so the resolution that fits `budget` is
* √(budget ÷ what one unit of it cost lately). A light surface is drawn at the device's own resolution; a heavy one
* gives up sharpness, which is not missed while it moves, rather than frames, which are. `msPerArea` is 0 until a frame
* has been timed.
*/
function motionScale(ratio, msPerArea, budget = 14) {
	const top = Math.max(MOTION_FLOOR, ratio);
	if (!(msPerArea > 0)) return Math.min(top, 1);
	return Math.min(top, Math.max(MOTION_FLOOR, Math.round(Math.sqrt(budget / msPerArea) * 10) / 10));
}
/** Shades by colour alone: what the surface wears when the viewer has shading off. */
var FLAT = {
	id: "flat",
	shade: (_x, _y, _z, c) => [
		c[0],
		c[1],
		c[2]
	]
};
/** `onSettled` is called when the view has stopped moving long enough for the fine draw. */
function createVolumeLayer(onSettled) {
	const scene = new VolumeScene();
	const raster = new SurfaceRaster();
	let canvas = null;
	let fastUntil = 0;
	/** What a frame cost lately per unit of samples-per-pixel squared, ms, smoothed; 0 before the first. */
	let msPerArea = 0;
	let timer;
	/** What the latest frame was asked to draw, which is what the sharp picture is drawn of once the view is still. */
	let last = null;
	/** What the rasteriser's buffers hold once a sharp picture is complete in them; null while they hold anything else. */
	let held = null;
	let job = null;
	let jobTimer;
	let reach = 0;
	let orbitalText = null;
	function measureReach(centre) {
		let r2 = 0;
		const [x0, y0, z0] = centre ?? [
			0,
			0,
			0
		];
		for (const part of scene.parts()) {
			const P = part.mesh.positions;
			for (let v = 0; v < P.length; v += 3) {
				const dx = P[v] - x0, dy = P[v + 1] - y0, dz = P[v + 2] - z0;
				r2 = Math.max(r2, dx * dx + dy * dy + dz * dz);
			}
		}
		reach = Math.sqrt(r2) * 1.04;
	}
	function cancelJob() {
		clearTimeout(jobTimer);
		job = null;
	}
	/** Draw rows of the job until `until` (or the end); true once it is complete. */
	function drawBand(j, until) {
		raster.fill(j.parts, j.view, j.lut, .12, false, j.row, until);
		j.row = until;
		return until >= raster.h;
	}
	function finishJob() {
		const j = job;
		if (!j) return;
		drawBand(j, raster.h);
		held = j.key;
		cancelJob();
	}
	/** The view is still: draw the sharp picture in bands, then ask for it to be shown. */
	function settle() {
		const l = last;
		if (!l || !scene.loaded) {
			onSettled();
			return;
		}
		const parts = scene.parts();
		if (!parts.length) {
			onSettled();
			return;
		}
		const key = pictureKey(l.view, l.ratio, l.shader, parts);
		if (samePicture(held, key)) {
			onSettled();
			return;
		}
		const rs = surfaceScale(l.ratio, false);
		raster.begin(l.view.W, l.view.H, rs);
		const { R, scale, D, cx, cy, shift } = l.view;
		job = {
			key,
			parts,
			view: {
				R: Array.from(R),
				scale,
				D,
				cx,
				cy,
				shift
			},
			lut: shadeLut(l.shader ?? FLAT),
			row: 0,
			chunk: Math.max(8, raster.h >> 4)
		};
		held = null;
		const step = () => {
			const j = job;
			if (!j) return;
			const t = performance.now();
			if (drawBand(j, Math.min(raster.h, j.row + j.chunk))) {
				held = j.key;
				cancelJob();
				onSettled();
				return;
			}
			j.chunk = Math.min(raster.h, Math.max(8, Math.round(j.chunk * BAND_MS / Math.max(.5, performance.now() - t))));
			jobTimer = setTimeout(step, 0);
		};
		jobTimer = setTimeout(step, 0);
	}
	return {
		scene,
		get loaded() {
			return scene.loaded;
		},
		get reach() {
			return reach;
		},
		get orbitalText() {
			return orbitalText;
		},
		parse(text, orbital) {
			const cube = parseCube(text, { orbital });
			if (!cube.atoms.length) throw new Error("fast-mol: this cube has no atoms, so there is no structure to frame it with");
			const coords = new Float32Array(cube.atoms.length * 3);
			cube.atoms.forEach((a, i) => {
				coords[3 * i] = a.x;
				coords[3 * i + 1] = a.y;
				coords[3 * i + 2] = a.z;
			});
			return {
				cube,
				symbols: cube.atoms.map((a) => a.symbol),
				coords
			};
		},
		show(cube, text, iso, centre) {
			scene.setCube(cube);
			orbitalText = cube.orbitals && cube.orbitals.length > 1 ? text : null;
			if (iso !== void 0) scene.set({ iso });
			measureReach(centre);
		},
		project(text, centre) {
			if (!scene.cube) throw new Error("fast-mol: load the cube that gives the surface (a density) before its potential");
			scene.setEsp(parseCube(text));
			measureReach(centre);
		},
		drop() {
			cancelJob();
			held = null;
			last = null;
			scene.setCube(null);
			orbitalText = null;
			reach = 0;
			clearTimeout(timer);
		},
		turned() {
			if (!scene.loaded) return;
			fastUntil = performance.now() + 200;
			cancelJob();
			held = null;
			clearTimeout(timer);
			timer = setTimeout(settle, 220);
		},
		surface(view, ratio, ui, shader) {
			const parts = scene.loaded ? scene.parts() : [];
			if (!parts.length) return null;
			const t0 = performance.now();
			const fast = ui && t0 < fastUntil;
			const rs = fast ? motionScale(ratio, msPerArea) : surfaceScale(ratio, false);
			last = {
				view,
				ratio,
				shader
			};
			if (fast) {
				cancelJob();
				held = null;
				raster.render(parts, {
					R: view.R,
					scale: view.scale,
					D: view.D,
					cx: view.cx,
					cy: view.cy,
					shift: view.shift
				}, view.W, view.H, rs, shadeLut(shader ?? FLAT), .12, true);
			} else {
				const key = pictureKey(view, ratio, shader, parts);
				if (!samePicture(held, key)) {
					if (job && samePicture(job.key, key)) finishJob();
					else {
						cancelJob();
						raster.render(parts, {
							R: view.R,
							scale: view.scale,
							D: view.D,
							cx: view.cx,
							cy: view.cy,
							shift: view.shift
						}, view.W, view.H, rs, shadeLut(shader ?? FLAT), .12, false);
						held = key;
					}
				}
			}
			const rasterMs = performance.now() - t0;
			const opacity = scene.style.opacity;
			return {
				depthAt: (x, y) => raster.depthAt(x, y),
				draw(c) {
					const d0 = performance.now();
					const img = raster.composite(opacity);
					const doc = globalThis.document;
					if (!canvas || canvas.width !== raster.w || canvas.height !== raster.h) {
						canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(raster.w, raster.h) : doc && typeof doc.createElement === "function" ? doc.createElement("canvas") : null;
						if (canvas) {
							canvas.width = raster.w;
							canvas.height = raster.h;
						}
					}
					const sc = canvas?.getContext("2d");
					if (!sc || typeof sc.putImageData !== "function" || typeof ImageData === "undefined") return;
					sc.putImageData(new ImageData(img, raster.w, raster.h), 0, 0);
					c.drawImage(canvas, 0, 0, view.W, view.H);
					if (fast) {
						const per = (rasterMs + performance.now() - d0) / (rs * rs);
						msPerArea = msPerArea > 0 ? .5 * msPerArea + .5 * per : per;
					}
				}
			};
		},
		info() {
			scene.parts();
			const c = scene.cube, e = scene.esp;
			return {
				loaded: scene.loaded,
				hasEsp: e !== null,
				style: { ...scene.style },
				field: c ? {
					min: c.min,
					max: c.max,
					dims: c.dims,
					orbitals: c.orbitals,
					orbital: c.orbital,
					title: c.comments.join(" ").trim()
				} : null,
				espField: e ? {
					min: e.min,
					max: e.max
				} : null,
				espSpan: scene.espSpan,
				colorRange: scene.colorRange,
				triangles: scene.triangles
			};
		},
		dispose() {
			clearTimeout(timer);
			cancelJob();
		}
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/layers/atom-values.ts
/** A map with a middle is centred on zero; the rainbows are not. */
var DIVERGING = /* @__PURE__ */ new Set(["rwb", "bwr"]);
function createAtomValues() {
	let vals = null;
	let cmap = "rwb";
	let lo = 0, hi = 1, invert = false, name = "", precision = 3, count = 0;
	return {
		get active() {
			return vals !== null;
		},
		set(values, atoms, o = {}) {
			if (values.length !== atoms) throw new Error(`fast-mol: ${values.length} values for ${atoms} atoms: give exactly one number per atom (NaN for none)`);
			const v = Float64Array.from(values);
			let min = Infinity, max = -Infinity, n = 0;
			for (const x of v) if (Number.isFinite(x)) {
				n++;
				if (x < min) min = x;
				if (x > max) max = x;
			}
			cmap = o.colormap ?? "rwb";
			if (DIVERGING.has(cmap)) {
				const m = n ? Math.max(Math.abs(min), Math.abs(max)) : 1;
				lo = o.min ?? -m;
				hi = o.max ?? m;
			} else {
				lo = o.min ?? (n ? min : 0);
				hi = o.max ?? (n ? max : 1);
			}
			if (lo === hi) {
				lo -= 1e-6;
				hi += 1e-6;
			}
			invert = o.invert ?? false;
			name = o.name ?? "";
			precision = o.precision ?? 3;
			count = n;
			vals = v;
		},
		clear() {
			vals = null;
			count = 0;
		},
		colour(i) {
			if (!vals) return null;
			const x = vals[i];
			if (x === void 0 || !Number.isFinite(x)) return null;
			const t = (x - lo) / (hi - lo);
			return colormap(cmap, invert ? 1 - t : t);
		},
		text(i) {
			const x = vals?.[i];
			if (x === void 0 || !Number.isFinite(x)) return "";
			const s = x.toFixed(precision);
			return Number(s) === 0 ? 0 .toFixed(precision) : s;
		},
		info() {
			return vals ? {
				name,
				colormap: cmap,
				min: lo,
				max: hi,
				invert,
				count
			} : null;
		}
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/viewer/layers/modes.ts
/**
* The atom that moves most moves `amplitude` Å at the peak of the swing.
* @throws if the mode and the geometry have different atom counts, or the mode has no displacement.
*/
function swingMode(base, mode, { amplitude, steps }) {
	if (mode.displacements.length !== base.length) throw new Error("fast-mol: the mode and the structure have different atom counts");
	let peak = 0;
	for (let a = 0; a < base.length / 3; a++) peak = Math.max(peak, Math.hypot(mode.displacements[a * 3], mode.displacements[a * 3 + 1], mode.displacements[a * 3 + 2]));
	if (!(peak > 0)) throw new Error("fast-mol: that mode has no displacement");
	const scaled = Float32Array.from(mode.displacements, (v) => v / peak);
	return {
		frames: modeToFrames(Float32Array.from(base), scaled, {
			amplitude,
			steps
		}),
		arrowVectors: scaled
	};
}
//#endregion
//#region ../../../../../private/tmp/claude-501/s/338172476793/scratchpad/fm/src/molview.ts
function createViewer(target, options = {}) {
	const { canvas, owned } = resolveCanvas(target);
	const opt = {
		...DEFAULTS,
		...options
	};
	opt.perspective = clampPerspective(opt.perspective);
	opt.maxPixelRatio = Math.max(1, Number.isFinite(opt.maxPixelRatio) ? opt.maxPixelRatio : 2);
	let theme = themeById(opt.theme);
	const ctx2d = canvas.getContext("2d", { alpha: false });
	if (!ctx2d) throw new Error("molview: no 2D context");
	const ctx = ctx2d;
	const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
	let symbols = [];
	let frames = [];
	let bonds = [];
	let centred = [];
	let centre = null;
	/** The point the view turns about, in the coordinates the structure was given in; null: the centre it is framed on. */
	let pivot = null;
	let fitted = false;
	let radius = 1;
	let px, py, pz;
	let drawnR;
	let radA;
	let rgb;
	let labelMode = opt.labels;
	let showH = opt.hydrogens;
	/** Per-atom label text and hidden flags; null when unused. */
	let labelTexts = null;
	let hidden = null;
	let representation = opt.representation;
	let projection = opt.projection;
	/** The bonds of each frame, when they are perceived per frame; null when one set serves them all. */
	let track = null;
	/** Bonds the file or caller gave; they are never perceived over. */
	let givenBonds;
	/** Lane directions of multiple bonds, per frame (geometry moves them). */
	let lanesByFrame = /* @__PURE__ */ new Map();
	let modes = [];
	let loaded = null;
	let modeIndex = -1;
	const arrows = createArrowLayer();
	/** A number per atom, shown as colour (and, in 'value' label mode, as text). */
	const atomValues = createAtomValues();
	let comments = [];
	let onLoad = () => {};
	/** The cube field being shown, if any: an isosurface drawn between the molecule's far and near parts. */
	const volume = createVolumeLayer(() => render());
	let W = 0, H = 0, dpr = 1;
	const camera = createCamera({
		keep: () => pivotOnScreen(),
		onChange: () => {
			volume.turned();
			if (!loop.running) render();
		}
	});
	const loop = createLoop(opt.autoSpeed, opt.autoRotate && !reduced, {
		hasContent: () => symbols.length > 0,
		spin: (radians) => camera.spin(radians),
		render: () => render(),
		frameCount: () => frames.length,
		onFrame: (i) => {
			onFrame(i);
			measureTool.frame();
		},
		isHidden: () => document.hidden
	});
	/** What the picture marks beyond the molecule: selection, hover, frozen atoms, the reading being drawn. */
	const marks = {
		selection: /* @__PURE__ */ new Set(),
		hover: null,
		hoverBond: null,
		frozen: /* @__PURE__ */ new Set(),
		bondMarks: null,
		marquee: null,
		pending: null,
		measure: null,
		pinned: []
	};
	/** What an exported picture shows of the marks: none, except the measurements kept on it. */
	const QUIET = {
		selection: /* @__PURE__ */ new Set(),
		hover: null,
		hoverBond: null,
		frozen: /* @__PURE__ */ new Set(),
		bondMarks: null,
		marquee: null,
		pending: null,
		measure: null,
		pinned: []
	};
	const measureTool = createMeasureTool({
		marks,
		coords: () => centred[loop.frame] ?? [],
		symbols: () => symbols,
		redraw: () => render(),
		gestures(on) {
			if (on) {
				controls.setGestures([panGesture, measureGesture]);
				ictx.measurer = measureApi;
				ictx.picker ??= pickApi;
			} else controls.setGestures(opt.interaction?.gestures ?? DEFAULT_GESTURES);
		}
	});
	/**
	* Where the structure sits and how big the view is to be: the centroid it is centred on
	* and the radius it is framed to. Separate from load() so that "fit to window" can redo
	* this alone, without starting the structure over (frame, modes, comments).
	*/
	function frameStructure(syms, fr) {
		if (!syms.length) {
			centre = null;
			fitted = false;
		}
		const c = centreFrames(syms.length, fr, centre, opt.recenter);
		centred = c.centred;
		centre = c.centre;
		const previousRadius = radius;
		radius = Math.max(boundingRadius(centred, syms.length), 2);
		if (fitted && opt.autoFit !== "always") radius = previousRadius;
		if (syms.length) fitted = true;
	}
	/**
	* The bonds of the structure on screen: the given ones, or perceived from the geometry — once, or
	* (bondsPerFrame) per frame, tracked. Re-run when an option that changes the perception changes.
	*/
	function findBonds(frame) {
		const metalOrder = opt.metalBonds === "dashed" ? COORDINATION_ORDER : void 0;
		track = !givenBonds && opt.bondsPerFrame && frames.length > 1 ? createBondTrack(symbols, centred, opt.bondTolerance, metalOrder) : null;
		bonds = normaliseBonds(givenBonds ?? (track ? track.at(frame) : perceiveBonds(symbols, centred[0], opt.bondTolerance, { metalOrder })));
		lanesByFrame = /* @__PURE__ */ new Map();
	}
	/** An option that changes how bonds are perceived: find them again and redraw. */
	function rebond() {
		if (!symbols.length || givenBonds) return;
		findBonds(loop.frame);
		render();
		onLoad();
	}
	function load({ symbols: syms, frames: fr, bonds: explicitBonds, modes: givenModes }) {
		checkStructure(syms, fr, explicitBonds);
		if (givenModes?.length) checkModes(givenModes, syms.length);
		if (syms.length > opt.maxAtoms) throw new Error(`molview: ${syms.length} atoms exceeds maxAtoms=${opt.maxAtoms}. This renderer is for small systems; use a WebGL viewer instead.`);
		measureTool.structureChanged(syms, symbols);
		if (atomValues.active && (syms.length !== symbols.length || syms.some((s, i) => s !== symbols[i]))) atomValues.clear();
		symbols = syms;
		frames = fr;
		loop.reset();
		modes = [];
		loaded = null;
		modeIndex = -1;
		comments = [];
		if (givenModes?.length) {
			modes = givenModes.map((m) => ({
				frequency: m.frequency,
				intensity: m.intensity ?? null,
				raman: m.raman ?? null,
				displacements: Float32Array.from(m.displacements)
			}));
			loaded = {
				symbols: syms,
				frames: fr,
				bonds: explicitBonds
			};
		}
		frameStructure(syms, fr);
		givenBonds = explicitBonds;
		findBonds(0);
		arrows.set(null);
		const n = syms.length;
		px = new Float32Array(n);
		py = new Float32Array(n);
		pz = new Float32Array(n);
		drawnR = new Float32Array(n);
		paint();
		render();
	}
	/** Colours and ball sizes, from the theme. Re-run when it changes. */
	function paint() {
		radA = symbols.map((s) => {
			const e = element(s);
			return representation === "spacefill" ? e.rVdw : representation === "stick" ? LICORICE / 2 : theme.radius(s, e.Z, e.rCov, opt.atomScale);
		});
		rgb = symbols.map((s, i) => {
			const v = atomValues.colour(i);
			if (v) return v;
			const e = element(s);
			return opt.style === "mono" ? opt.monoInk : theme.color(s, e.Z, e.cpk);
		});
		decorate();
	}
	/** Labels and hidden atoms: what is shown, not how it looks. */
	function decorate() {
		labelTexts = labelMode === "none" ? null : labelMode === "value" ? symbols.map((_, i) => atomValues.text(i)) : symbols.map((s, i) => labelText(labelMode, s, i));
		hidden = showH ? null : Uint8Array.from(symbols, (s) => s === "H" ? 1 : 0);
	}
	function sceneStyle() {
		return {
			background: theme.background ?? opt.background,
			fog: opt.fog,
			fogMode: theme.fog,
			shader: opt.shading ? theme.shader : null,
			bond: representation === "stick" ? "split" : theme.bond,
			outline: theme.outline,
			rings: representation === "ball-stick" ? theme.rings : null,
			waist: representation === "ball-stick" ? theme.waist : 1,
			stick: representation === "stick" ? LICORICE : theme.stick,
			minBall: representation === "ball-stick" ? theme.minBall ?? opt.minBall : 0,
			bonds: representation !== "spacefill",
			multi: representation === "ball-stick"
		};
	}
	function render() {
		renderTo(ctx, dpr, true, false);
	}
	/**
	* One frame into any context: the canvas itself, or an image being
	* exported at another pixel ratio. `ui` adds selection, hover and the
	* rest of the overlays.
	*/
	function renderTo(target, ratio, ui, transparent, view = {}) {
		const frame = view.frame ?? loop.frame;
		const overlays = ui ? marks : view.measurements === false ? QUIET : {
			...QUIET,
			pinned: marks.pinned
		};
		const style = {
			...sceneStyle(),
			transparent
		};
		if (!symbols.length) {
			const empty = /* @__PURE__ */ new Float32Array(0);
			renderScene(target, ratio, {
				n: 0,
				coords: empty,
				px: empty,
				py: empty,
				pz: empty,
				drawnR: empty,
				surface: null,
				arrows: null,
				radA: [],
				rgb: [],
				bonds: [],
				labels: null,
				hidden: null,
				rotation: IDENTITY,
				lanes: null,
				radius,
				scale: 1,
				D: 1,
				W,
				H
			}, style, overlays);
			return;
		}
		const coords = centred[frame];
		const n = symbols.length;
		const frameBonds = track ? track.at(frame) : bonds;
		if (track && frame === loop.frame) bonds = frameBonds;
		const R = view.rotation ?? camera.rotation;
		const { x: panX, y: panY } = camera.pan;
		const scale = fitPixels() / fitRadius();
		const D = cameraDistance();
		const cx = W * .5 + panX, cy = H * .5 + panY;
		projectCoords(coords, n, R, scale, D, cx, cy, px, py, pz);
		const arrowTips = arrows.project(coords, n, R, scale, D, cx, cy);
		renderScene(target, ratio, {
			surface: volume.surface({
				R,
				scale,
				D,
				cx,
				cy,
				shift: centre ?? [
					0,
					0,
					0
				],
				W,
				H
			}, ratio, ui, opt.shading ? theme.shader : null),
			arrows: arrowTips,
			n,
			coords,
			px,
			py,
			pz,
			drawnR,
			radA,
			rgb,
			bonds: frameBonds,
			labels: labelTexts,
			hidden,
			rotation: R,
			lanes: lanesFor(frame, frameBonds),
			radius,
			scale,
			D,
			W,
			H
		}, style, overlays);
	}
	/**
	* Where the pivot is on the canvas now, in CSS pixels, or null with no pivot or nothing loaded. The camera asks before
	* and after a turn and moves the pan by the difference, so the pivot stays put under the pointer: a pan moves every
	* atom by the same pixels, which is why this is exact under perspective where re-centring on the pivot is not.
	*/
	function pivotOnScreen() {
		if (!pivot || !centre || !symbols.length) return null;
		const at = new Float32Array([
			pivot[0] - centre[0],
			pivot[1] - centre[1],
			pivot[2] - centre[2]
		]);
		const x = /* @__PURE__ */ new Float32Array(1), y = /* @__PURE__ */ new Float32Array(1), z = /* @__PURE__ */ new Float32Array(1);
		const { x: panX, y: panY } = camera.pan;
		projectCoords(at, 1, camera.rotation, fitPixels() / fitRadius(), cameraDistance(), W * .5 + panX, H * .5 + panY, x, y, z);
		return [x[0], y[0]];
	}
	function cameraDistance() {
		return projection === "orthographic" ? 1e6 * fitRadius() : opt.perspective * fitRadius();
	}
	function fitPixels() {
		return .42 * Math.min(W, H) * camera.zoom;
	}
	function fitRadius() {
		const atoms = representation !== "spacefill" || !radA?.length ? radius : radius + Math.max(...radA);
		return Math.max(atoms, volume.reach);
	}
	function lanesFor(frame, frameBonds) {
		let l = lanesByFrame.get(frame);
		if (!l) {
			l = laneDirections(centred[frame], symbols.length, frameBonds);
			lanesByFrame.set(frame, l);
		}
		return l;
	}
	function exportImage({ scale = 3, transparent = false, overlays = false, measurements = true } = {}) {
		return renderPng(W, H, scale, (c, k) => renderTo(c, k, overlays, transparent, { measurements }));
	}
	/**
	* What a recording draws: the loaded frames one after another, or the
	* current frame turning once round the vertical axis. A structure with
	* several frames is recorded as frames unless told otherwise.
	*/
	function planRecording(o) {
		if (!symbols.length) throw new Error("fast-mol: nothing is loaded to record");
		const overlays = o.overlays ?? false, measurements = o.measurements ?? true;
		if ((o.source ?? (frames.length > 1 ? "frames" : "turn")) === "turn") {
			const total = Math.max(2, Math.round(o.frames ?? 60));
			const at = loop.frame, R = camera.rotation;
			return {
				total,
				fps: o.fps ?? 20,
				draw: (c, k, i) => renderTo(c, k, overlays, false, {
					frame: at,
					rotation: turnedAbout(R, 2 * Math.PI * i / total),
					measurements
				})
			};
		}
		const shown = pickFrames(frames.length, o.frames ?? 150, o.include);
		return {
			total: shown.length,
			fps: o.fps ?? loop.fps,
			draw: (c, k, i) => renderTo(c, k, overlays, false, {
				frame: shown[i],
				measurements
			})
		};
	}
	async function recordGif(o = {}) {
		const p = planRecording(o);
		try {
			const shots = await captureFrames(W, H, o.scale ?? 1, p.total, p.draw, o.onProgress);
			return new Blob([encodeGif(shots, { fps: p.fps })], { type: "image/gif" });
		} finally {
			render();
		}
	}
	async function recordVideo(o = {}) {
		const p = planRecording(o);
		try {
			return await recordVideoFrames(W, H, o.scale ?? 1, p.total, p.fps, p.draw, o.onProgress);
		} finally {
			render();
		}
	}
	function resize() {
		const r = canvas.getBoundingClientRect();
		W = Math.max(1, Math.round(r.width));
		H = Math.max(1, Math.round(r.height));
		dpr = Math.min(opt.maxPixelRatio, window.devicePixelRatio || 1);
		canvas.width = Math.round(W * dpr);
		canvas.height = Math.round(H * dpr);
		render();
	}
	let onFrame = () => {};
	const ictx = {
		camera,
		dragK: opt.dragK,
		...opt.interaction?.context ?? {}
	};
	const controls = attachInteractions(canvas, ictx, {
		...opt.interaction?.gestures ? { gestures: opt.interaction.gestures } : {},
		...opt.interaction?.commands ? { commands: opt.interaction.commands } : {},
		...opt.interaction?.triggers ? { triggers: opt.interaction.triggers } : {}
	});
	const cleanups = [() => controls.detach()];
	const on = (target, type, fn, opts) => {
		target.addEventListener(type, fn, opts);
		cleanups.push(() => target.removeEventListener(type, fn, opts));
	};
	on(canvas, "pointermove", ((e) => {
		if (!opt.hover && !measureTool.on) return;
		const next = e.buttons === 0 ? pickApi.atom(e.clientX, e.clientY) : null;
		const nextBond = opt.hover && next === null && e.buttons === 0 ? pickApi.bond(e.clientX, e.clientY) : null;
		if (next === marks.hover && nextBond?.[0] === marks.hoverBond?.[0] && nextBond?.[1] === marks.hoverBond?.[1]) return;
		marks.hover = next;
		marks.hoverBond = nextBond;
		canvas.style.cursor = next === null && !nextBond ? "" : "pointer";
		render();
	}));
	on(canvas, "pointerleave", (() => {
		marks.hover = null;
		marks.hoverBond = null;
		render();
	}));
	on(canvas, "keydown", ((e) => {
		if (!measureTool.on) return;
		if (e.key === "Enter") {
			if (measureTool.pin()) e.preventDefault();
		} else if (e.key === "Backspace" || e.key === "Delete") {
			measureTool.undo();
			e.preventDefault();
		} else if (e.key === "Escape") measureTool.cancel();
	}));
	if ("IntersectionObserver" in window) {
		const io = new IntersectionObserver((en) => {
			loop.setVisible(en[0].isIntersecting);
		}, { threshold: .05 });
		io.observe(canvas);
		cleanups.push(() => io.disconnect());
	}
	on(document, "visibilitychange", () => loop.handleVisibilityChange());
	if ("ResizeObserver" in window) {
		const ro = new ResizeObserver(resize);
		ro.observe(canvas);
		cleanups.push(() => ro.disconnect());
	} else on(window, "resize", resize);
	resize();
	if (typeof matchMedia === "function") {
		let mq = null;
		const onRatio = () => {
			watchRatio();
			resize();
		};
		const watchRatio = () => {
			mq?.removeEventListener?.("change", onRatio);
			mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
			mq.addEventListener?.("change", onRatio);
		};
		watchRatio();
		cleanups.push(() => mq?.removeEventListener?.("change", onRatio));
	}
	function loadCube(text, o = {}) {
		const { cube, symbols: syms, coords } = volume.parse(text, o.orbital ?? 0);
		load({
			symbols: syms,
			frames: [coords]
		});
		comments = [cube.comments.join(" ").trim()];
		volume.show(cube, text, o.iso, centre);
		render();
		onLoad();
	}
	function loadText(text, format) {
		if (detectFormat(text, format) === "cube") {
			loadCube(text);
			return;
		}
		const st = parseStructure(text, format);
		volume.drop();
		load({
			symbols: st.symbols,
			frames: st.frames,
			bonds: st.bonds
		});
		comments = st.comments;
		loaded = {
			symbols: st.symbols,
			frames: st.frames,
			bonds: st.bonds
		};
		modes = st.modes ?? [];
		render();
		onLoad();
	}
	/** Any CSS colour as red, green, blue (0–255), by letting the canvas normalise it; null if it is not a colour. */
	function parseColor(color) {
		const read = (from) => {
			ctx.fillStyle = from;
			ctx.fillStyle = color;
			return ctx.fillStyle;
		};
		const a = read("#010203"), b = read("#030201");
		if (typeof a !== "string" || a !== b) return null;
		const m = a.startsWith("#") ? [
			1,
			3,
			5
		].map((i) => parseInt(a.slice(i, i + 2), 16)) : (a.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
		return m.length === 3 && m.every(Number.isFinite) ? m : null;
	}
	/** Any CSS colour in; the fog mixes toward the background, so it is kept as numbers. */
	function setBackground(color) {
		const c = parseColor(color);
		if (c) opt.background = c;
		render();
	}
	const displayApi = {
		get theme() {
			return theme.id;
		},
		set theme(t) {
			theme = themeById(t);
			paint();
			render();
		},
		get representation() {
			return representation;
		},
		set representation(r) {
			representation = r;
			paint();
			render();
		},
		get labels() {
			return labelMode;
		},
		set labels(mode) {
			labelMode = mode;
			decorate();
			render();
		},
		get hydrogens() {
			return showH;
		},
		set hydrogens(show) {
			showH = show;
			decorate();
			render();
		},
		get projection() {
			return projection;
		},
		set projection(p) {
			projection = p;
			render();
		},
		get background() {
			return `rgb(${opt.background.map(Math.round).join(", ")})`;
		},
		set background(color) {
			setBackground(color);
		},
		get autoRotate() {
			return loop.autoRotate;
		},
		set autoRotate(v) {
			loop.autoRotate = v;
		},
		get metalBonds() {
			return opt.metalBonds;
		},
		set metalBonds(m) {
			if (m === opt.metalBonds) return;
			opt.metalBonds = m;
			rebond();
		},
		get bondsPerFrame() {
			return opt.bondsPerFrame;
		},
		set bondsPerFrame(on) {
			if (on === opt.bondsPerFrame) return;
			opt.bondsPerFrame = on;
			rebond();
		}
	};
	const playbackApi = {
		get frameCount() {
			return loop.frameCount;
		},
		get frame() {
			return loop.frame;
		},
		set frame(i) {
			loop.frame = i;
		},
		get playing() {
			return loop.playing;
		},
		set playing(v) {
			loop.playing = v;
		},
		get fps() {
			return loop.fps;
		},
		set fps(v) {
			loop.fps = v;
		},
		get comments() {
			return comments;
		},
		get onChange() {
			return onFrame;
		},
		set onChange(fn) {
			onFrame = fn;
		}
	};
	const modesApi = {
		get list() {
			return modes.map(({ frequency, intensity, raman }) => ({
				frequency,
				intensity,
				raman
			}));
		},
		get current() {
			return modeIndex;
		},
		get arrows() {
			return arrows.on;
		},
		get arrowColor() {
			return `rgb(${arrows.color.map(Math.round).join(", ")})`;
		},
		set arrowColor(color) {
			const c = parseColor(color);
			if (c) {
				arrows.color = c;
				render();
			}
		},
		set arrows(on) {
			arrows.on = on;
			render();
		},
		show(index, o = {}) {
			if (!loaded) throw new Error("fast-mol: no structure loaded to show a mode of");
			const keep = {
				modes,
				loaded,
				comments
			};
			if (index === null || index < 0) {
				load({
					symbols: loaded.symbols,
					frames: loaded.frames,
					bonds: loaded.bonds
				});
				modes = keep.modes;
				loaded = keep.loaded;
				comments = keep.comments;
				modeIndex = -1;
				render();
				onLoad();
				return;
			}
			const m = modes[index];
			if (!m) throw new Error(`fast-mol: no mode ${index} (there are ${modes.length})`);
			const swing = swingMode(loaded.frames[loaded.frames.length - 1], m, {
				amplitude: o.amplitude ?? .5,
				steps: o.steps ?? 24
			});
			load({
				symbols: loaded.symbols,
				frames: swing.frames,
				bonds: loaded.bonds ?? bonds
			});
			modes = keep.modes;
			loaded = keep.loaded;
			comments = keep.comments;
			modeIndex = index;
			arrows.set(swing.arrowVectors);
			if (o.arrows !== void 0) arrows.on = o.arrows;
			loop.playing = true;
			render();
			onLoad();
		}
	};
	const volumeApi = {
		get info() {
			return volume.info();
		},
		load: loadCube,
		loadEsp(text) {
			volume.project(text, centre);
			render();
			onLoad();
		},
		setOrbital(index) {
			const text = volume.orbitalText;
			if (!text) throw new Error("fast-mol: the loaded cube does not hold several orbitals");
			const keep = volume.scene.style;
			loadCube(text, {
				orbital: index,
				iso: keep.iso
			});
			volume.scene.set({
				opacity: keep.opacity,
				positive: keep.positive,
				negative: keep.negative
			});
			render();
		},
		set(patch) {
			volume.scene.set(patch);
			render();
			onLoad();
		},
		clear() {
			volume.drop();
			render();
			onLoad();
		}
	};
	const valuesApi = {
		set(values, options) {
			if (values === null) atomValues.clear();
			else atomValues.set(values, symbols.length, options);
			if (symbols.length) paint();
			render();
			onLoad();
		},
		get info() {
			return atomValues.info();
		}
	};
	const measureApi = {
		get mode() {
			return measureTool.on;
		},
		set mode(on) {
			measureTool.on = on;
		},
		get current() {
			return measureTool.measurement;
		},
		show(atoms) {
			measureTool.show(atoms);
		},
		pick(index) {
			measureTool.pick(index);
		},
		pin(atoms) {
			return measureTool.pin(atoms);
		},
		remove(index) {
			measureTool.remove(index);
		},
		clear() {
			measureTool.clearPinned();
		},
		get pinned() {
			return measureTool.pinned;
		},
		get onChange() {
			return measureTool.onChange;
		},
		set onChange(fn) {
			measureTool.onChange = fn;
		},
		get onPinned() {
			return measureTool.onPinned;
		},
		set onPinned(fn) {
			measureTool.onPinned = fn;
		}
	};
	const captureApi = {
		image: exportImage,
		gif: recordGif,
		video: recordVideo,
		async downloadImage(filename = "molecule.png", options) {
			saveBlob(await exportImage(options), filename);
		},
		async downloadAnimation(filename = "molecule.gif", options) {
			saveBlob(await (/\.(webm|mp4)$/i.test(filename) ? recordVideo(options) : recordGif(options)), filename);
		}
	};
	const pickApi = {
		atom(clientX, clientY) {
			if (!symbols.length) return null;
			const r = canvas.getBoundingClientRect();
			return pickAtomIndex(px, py, pz, drawnR, symbols.length, clientX - r.left, clientY - r.top);
		},
		bond(clientX, clientY) {
			if (!bonds.length || representation === "spacefill") return null;
			const r = canvas.getBoundingClientRect();
			return pickBondIndex(px, py, pz, drawnR, bonds, clientX - r.left, clientY - r.top);
		},
		atomsInRect(x0, y0, x1, y1) {
			return atomsInRectIndices(px, py, drawnR, symbols.length, x0, y0, x1, y1);
		},
		worldDelta(dx, dy, atomIndex) {
			if (!symbols.length) return [
				0,
				0,
				0
			];
			const scale = fitPixels() / fitRadius();
			const D = cameraDistance();
			return worldDelta(dx, dy, pz[atomIndex] ?? 0, scale, D, camera.rotation);
		}
	};
	const viewerApi = {
		get canvas() {
			return canvas;
		},
		load(input) {
			volume.drop();
			load(input);
			onLoad();
		},
		loadText,
		async loadURL(url, format) {
			const res = await fetch(url);
			if (!res.ok) throw new Error(`fast-mol: ${url} → HTTP ${res.status}`);
			const ext = format ?? url.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i)?.[1];
			loadText(await res.text(), ext);
		},
		get onLoad() {
			return onLoad;
		},
		set onLoad(fn) {
			onLoad = fn;
		},
		get atomCount() {
			return symbols.length;
		},
		get bonds() {
			return bonds;
		},
		render,
		resize,
		set(o) {
			if (o.theme !== void 0) theme = themeById(o.theme);
			if (o.representation !== void 0) representation = o.representation;
			if (o.labels !== void 0) labelMode = o.labels;
			if (o.hydrogens !== void 0) showH = o.hydrogens;
			if (o.projection !== void 0) projection = o.projection;
			if (o.autoRotate !== void 0) loop.autoRotate = o.autoRotate;
			if (symbols.length) paint();
			if (o.background !== void 0) setBackground(o.background);
			else render();
		},
		dispose() {
			loop.stop();
			volume.dispose();
			for (const off of cleanups) off();
			cleanups.length = 0;
			if (owned) canvas.remove();
		},
		camera,
		get pivot() {
			return pivot ? [...pivot] : null;
		},
		set pivot(p) {
			if (p !== null && !(Array.isArray(p) && p.length === 3 && p.every(Number.isFinite))) throw new Error("molview: pivot must be [x, y, z] or null");
			pivot = p ? [
				p[0],
				p[1],
				p[2]
			] : null;
		},
		get view() {
			return {
				rotation: [...camera.rotation],
				zoom: camera.zoom,
				pan: { ...camera.pan }
			};
		},
		set view(s) {
			camera.set(s);
		},
		orient(axis) {
			camera.set({
				rotation: orientationAlong(axis),
				pan: {
					x: 0,
					y: 0
				}
			});
		},
		resetView: () => {
			fitted = false;
			centre = null;
			if (symbols.length) {
				frameStructure(symbols, frames);
				lanesByFrame = /* @__PURE__ */ new Map();
			}
			camera.reset();
		},
		display: displayApi,
		playback: playbackApi,
		modes: modesApi,
		volume: volumeApi,
		values: valuesApi,
		measure: measureApi,
		capture: captureApi,
		pick: pickApi,
		marks: {
			get selection() {
				return marks.selection;
			},
			setSelection(indices) {
				marks.selection = new Set(indices);
				render();
			},
			setFrozen(indices) {
				marks.frozen = new Set(indices);
				render();
			},
			setBonds(pairs) {
				marks.bondMarks = pairs === null ? null : new Set([...pairs].map(([i, j]) => bondKey(i, j)));
				render();
			},
			setMarquee(rect) {
				marks.marquee = rect;
				render();
			},
			setPendingBond(bond) {
				marks.pending = bond;
				render();
			}
		},
		interaction: {
			run: controls.run,
			commands: controls.commands,
			setCommands: (commands) => controls.setCommands(commands),
			setGestures: controls.setGestures,
			context: ictx
		}
	};
	if (opt.measure) measureTool.on = true;
	return viewerApi;
}
//#endregion
export { createViewer, defaultIsovalue, parseCube, parseFchk, parseMol, perceiveBonds };
