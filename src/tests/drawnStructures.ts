/** Structures as drawn graphs, with their nuclei counted here by valence rules and never by the plugin. */
export type Bond = readonly [first: number, second: number, order: number];

export interface Drawing {
  /** Element symbols, with D and T for the hydrogen isotopes; atoms are zero-based. */
  atoms: readonly string[];
  bonds: readonly Bond[];
  charges?: Readonly<Record<number, number>>;
}

const METALS = new Set(["Li", "Cr", "Fe", "Cu", "Ru", "Pd"]);
const VALENCE: Readonly<Record<string, number>> = { B: 3, C: 4, N: 3, O: 2, F: 1, Si: 4, P: 3, Cl: 1 };
const isHydrogen = (element: string): boolean => ["H", "D", "T"].includes(element);

export function molfileOf({ atoms, bonds, charges = {} }: Drawing): string {
  const fixed = (value: number) => value.toFixed(4).padStart(10);
  const pad = (value: number) => String(value).padStart(3);
  return [
    "fixture", "  hand-written      2D", "",
    `${pad(atoms.length)}${pad(bonds.length)}  0  0  0  0  0  0  0  0999 V2000`,
    ...atoms.map((element, index) => `${fixed(index * 1.2)}${fixed((index % 2) * 0.7)}${fixed(0)} ${element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`),
    ...bonds.map(([a, b, order]) => `${pad(a + 1)}${pad(b + 1)}${pad(order)}  0`),
    ...Object.entries(charges).map(([atom, charge]) => `M  CHG  1${String(Number(atom) + 1).padStart(4)}${String(charge).padStart(4)}`),
    "M  END"
  ].join("\n");
}

export function neighborsOf({ atoms, bonds }: Drawing, atom: number): { atom: number; element: string; order: number }[] {
  return bonds.flatMap(([a, b, order]) => (a === atom ? [b] : b === atom ? [a] : []).map((other) => ({ atom: other, element: atoms[other], order })));
}

/** One entry per ¹H of the drawing: the heavy atoms it is bonded to, and its own index when it is drawn. */
export function protonsOf(drawing: Drawing): { hosts: number[]; drawn?: number }[] {
  return drawing.atoms.flatMap((element, atom) => {
    const neighbors = neighborsOf(drawing, atom);
    if (element === "H") {
      return [{ hosts: neighbors.filter((next) => !isHydrogen(next.element)).map((next) => next.atom), drawn: atom }];
    }
    if (VALENCE[element] === undefined) return [];
    // A parser may add one to M–C=O; the drawing has none there.
    if (element === "C" && neighbors.some((next) => METALS.has(next.element)) && neighbors.some((next) => next.element === "O")) return [];
    const charge = drawing.charges?.[atom] ?? 0;
    const valence = VALENCE[element] + (element === "C" ? -Math.abs(charge) : element === "B" ? -charge : charge);
    const open = Math.max(0, valence - neighbors.reduce((sum, next) => sum + next.order, 0));
    return Array.from({ length: open }, () => ({ hosts: [atom] }));
  });
}

/** Builds a drawing atom by atom; `add` returns the new atom's index. */
class Sketch {
  readonly atoms: string[] = [];
  readonly bonds: Bond[] = [];

  add(element: string, to?: number, order = 1): number {
    const atom = this.atoms.push(element) - 1;
    if (to !== undefined) this.bonds.push([to, atom, order]);
    return atom;
  }

  phenyl(to: number): number[] {
    const ring = [this.add("C", to)];
    for (let index = 1; index < 6; index += 1) ring.push(this.add("C", ring[index - 1], index % 2 === 1 ? 2 : 1));
    this.bonds.push([ring[5], ring[0], 1]);
    return ring;
  }

  triphenylphosphine(to?: number): number {
    const phosphorus = this.add("P", to);
    for (let ring = 0; ring < 3; ring += 1) this.phenyl(phosphorus);
    return phosphorus;
  }
}

function sketch(draw: (canvas: Sketch) => void): Drawing {
  const canvas = new Sketch();
  draw(canvas);
  return canvas;
}

const carbonyls = (metal: string, count: number, formyl = false): Drawing => sketch((canvas) => {
  const center = canvas.add(metal);
  for (let arm = 0; arm < count; arm += 1) canvas.add("O", canvas.add("C", center), 2);
  if (formyl) canvas.add("H", 1);
});

const BH4: readonly Bond[] = [[1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 1]];
const DIBORANE: Drawing = {
  atoms: ["B", "B", "H", "H", "H", "H", "H", "H"],
  bonds: [[0, 2, 1], [1, 2, 1], [0, 3, 1], [1, 3, 1], [0, 4, 1], [0, 5, 1], [1, 6, 1], [1, 7, 1]]
};

/** Hydrogens with one bond come last, where OpenChemLib puts them, so that a result's atom indices are the drawing's. */
export const DRAWINGS = {
  "Cu(κ2-BH4)(PPh3)2": sketch((canvas) => {
    canvas.add("Cu"); canvas.add("B");
    canvas.bonds.push([0, canvas.add("H", 1), 1], [0, canvas.add("H", 1), 1]);
    canvas.triphenylphosphine(0); canvas.triphenylphosphine(0);
    canvas.add("H", 1); canvas.add("H", 1);
  }),
  "Ru(κ2-H2BH2)": { atoms: ["Ru", "B", "H", "H", "H", "H"], bonds: [...BH4, [0, 2, 1], [0, 3, 1]] },
  "RuH(κ2-H2BH2)": { atoms: ["Ru", "B", "H", "H", "H", "H", "H"], bonds: [...BH4, [0, 2, 1], [0, 3, 1], [0, 6, 1]] },
  "Ru-H-BH3": { atoms: ["Ru", "B", "H", "H", "H", "H"], bonds: [...BH4, [0, 2, 1]] },
  "Li-H-BH3": { atoms: ["Li", "B", "H", "H", "H", "H"], bonds: [...BH4, [0, 2, 1]] },
  "agostic Pd": sketch((canvas) => {
    canvas.add("Pd"); canvas.add("Cl", 0);
    const ring = canvas.phenyl(0);
    canvas.bonds.push([0, canvas.add("H", ring[1]), 1]);
  }),
  "Ru-H-Ru": { atoms: ["Ru", "H", "Ru"], bonds: [[0, 1, 1], [1, 2, 1]] },
  "Ru-D-Ru": { atoms: ["Ru", "D", "Ru"], bonds: [[0, 1, 1], [1, 2, 1]] },
  "Ru-T-Ru": { atoms: ["Ru", "T", "Ru"], bonds: [[0, 1, 1], [1, 2, 1]] },
  "Ru-D-H": { atoms: ["Ru", "D", "H"], bonds: [[0, 1, 1], [1, 2, 1]] },
  "Ru-D-H-H": { atoms: ["Ru", "H", "D", "H"], bonds: [[0, 2, 1], [2, 1, 1], [1, 3, 1]] },
  "Ru-H-H-Ru": { atoms: ["Ru", "H", "H", "Ru"], bonds: [[0, 1, 1], [1, 2, 1], [2, 3, 1]] },
  H2: { atoms: ["H", "H"], bonds: [[0, 1, 1]] },
  "Na+ H-": { atoms: ["Na", "H"], bonds: [], charges: { 0: 1, 1: -1 } },
  "Li+ H-": { atoms: ["Li", "H"], bonds: [], charges: { 0: 1, 1: -1 } },
  "K+ H-": { atoms: ["K", "H"], bonds: [], charges: { 0: 1, 1: -1 } },
  "Ca2+ H- H-": { atoms: ["Ca", "H", "H"], bonds: [], charges: { 0: 2, 1: -1, 2: -1 } },
  "H+ Cl-": { atoms: ["H", "Cl"], bonds: [], charges: { 0: 1, 1: -1 } },
  "Na+ D-": { atoms: ["Na", "D"], bonds: [], charges: { 0: 1, 1: -1 } },
  "Na+ T-": { atoms: ["Na", "T"], bonds: [], charges: { 0: 1, 1: -1 } },
  bifluoride: { atoms: ["F", "H", "F"], bonds: [[0, 1, 1], [1, 2, 1]], charges: { 2: -1 } },
  "H5O2+": {
    atoms: ["O", "H", "O", "H", "H", "H", "H"],
    bonds: [[0, 1, 1], [1, 2, 1], [0, 3, 1], [0, 4, 1], [2, 5, 1], [2, 6, 1]], charges: { 0: 1 }
  },
  diborane: DIBORANE,
  "charge-separated diborane": { ...DIBORANE, charges: { 0: -1, 1: -1 } },
  "Cr(CO)6": carbonyls("Cr", 6),
  "bridging CO": { atoms: ["O", "C", "Fe", "Fe"], bonds: [[0, 1, 2], [1, 2, 1], [2, 3, 1], [1, 3, 1]] },
  "Fe(CO)4(CHO)": carbonyls("Fe", 5, true),
  "CF3+": { atoms: ["F", "C", "F", "F"], bonds: [[0, 1, 1], [1, 2, 1], [1, 3, 1]], charges: { 1: 1 } },
  CT3CH2CH2OH: { atoms: ["T", "C", "T", "T", "C", "C", "O"], bonds: [[0, 1, 1], [1, 2, 1], [1, 3, 1], [1, 4, 1], [4, 5, 1], [5, 6, 1]] },
  CT4: { atoms: ["C", "T", "T", "T", "T"], bonds: [[0, 1, 1], [0, 2, 1], [0, 3, 1], [0, 4, 1]] },
  "4-fluorobenzotrifluoride": sketch((canvas) => {
    const carbon = canvas.add("C");
    for (let index = 0; index < 3; index += 1) canvas.add("F", carbon);
    canvas.add("F", canvas.phenyl(carbon)[3]);
  }),
  fluorobenzene: sketch((canvas) => { canvas.phenyl(canvas.add("F")); }),
  PPh3: sketch((canvas) => { canvas.triphenylphosphine(); }),
  "PdCl2(PPh3)2": sketch((canvas) => {
    const palladium = canvas.add("Pd");
    canvas.add("Cl", palladium); canvas.add("Cl", palladium);
    canvas.triphenylphosphine(palladium); canvas.triphenylphosphine(palladium);
  }),
  "2-butanol": { atoms: ["C", "C", "C", "C", "O"], bonds: [[0, 1, 1], [1, 2, 1], [2, 3, 1], [2, 4, 1]] },
  dimethylsilane: { atoms: ["C", "Si", "C"], bonds: [[0, 1, 1], [1, 2, 1]] },
  ethanol: { atoms: ["C", "C", "O"], bonds: [[0, 1, 1], [1, 2, 1]] }
} satisfies Record<string, Drawing>;
