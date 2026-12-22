import * as OCL from "openchemlib";

import type { ChemicalStructureInput, NormalizedMolecule } from "../domain/contracts";
import { NmrError, NmrErrorCodes } from "../domain/errors";
import { nmrWarning, NmrWarningCodes, type NmrPredictionWarning } from "../domain/warnings";
import { countedMetalAtoms, isMetalAtomicNumber, joinElementList, METAL_NOTICE_PREFIX } from "../domain/metals";
import { isDeuterium } from "../providers/ocl/hydrogenIsotopes";

/** normalizeStructure's output: the internal OpenChemLib molecule (never serialized/sent out) plus a
 *  serializable summary. Providers read `molecule`; the worker sends only `normalized` across. */
export interface NormalizedStructure {
  molecule: OCL.Molecule;
  normalized: NormalizedMolecule;
  /** Only for a structure with a metal: the structure as parsed, before the metal-ligand
   *  normalization changed `molecule`. Same atom and bond numbers; used for the picture only. */
  drawnMolecule?: OCL.Molecule;
}

// Elements represented by the bundled reference corpus and the provider's documented coarse rules.
// Silicon is intentionally absent: OCL can parse it, but this predictor has no supported Si model.
const SUPPORTED_ATOMIC_NUMBERS = new Set([1, 5, 6, 7, 8, 9, 15, 16, 17, 35, 53]);

/**
 * Convert a generic snapshot's (format, value) into the narrower {@link ChemicalStructureInput},
 * rejecting "unknown" and empty payloads before any prediction. This is the boundary the plan
 * requires: a snapshot may report "unknown", but a request must not.
 */
export function toChemicalStructureInput(format: string, value: string): ChemicalStructureInput {
  if (format !== "smiles" && format !== "molfile-v2000" && format !== "molfile-v3000") {
    throw new NmrError(
      NmrErrorCodes.UnsupportedStructureFormat,
      `NMR prediction does not support the "${format}" structure format.`,
      { format }
    );
  }
  if (value.trim() === "") {
    throw new NmrError(NmrErrorCodes.EmptyStructure, "The selected structure has no structure payload.");
  }
  return { format, value };
}

/**
 * Parse and normalize a structure with the OpenChemLib that ChemDraft already ships. The normalized
 * OCL molecule is the primary internal object; a molfile round-trip is not forced. Aromaticity/ring
 * perception is materialized (`cHelperRings`) so downstream environment generation is stable.
 */
export function normalizeStructure(input: ChemicalStructureInput): NormalizedStructure {
  if (input.value.trim() === "") {
    throw new NmrError(NmrErrorCodes.EmptyStructure, "The selected structure has no structure payload.");
  }

  let molecule: OCL.Molecule;
  try {
    molecule =
      input.format === "smiles"
        ? OCL.Molecule.fromSmiles(input.value)
        : OCL.Molecule.fromMolfile(input.value);
  } catch (cause) {
    throw new NmrError(NmrErrorCodes.StructureParseFailed, `Could not parse the ${input.format} structure.`, {
      cause: cause instanceof Error ? cause.message : String(cause)
    });
  }

  if (molecule.getAllAtoms() === 0) {
    throw new NmrError(NmrErrorCodes.StructureParseFailed, `The ${input.format} structure parsed to zero atoms.`);
  }

  molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);

  // Everything metal-specific is behind this test: a structure without a metal is parsed exactly as
  // before. The source SMILES is taken before the metal-ligand normalization changes the copy.
  const metalAtoms = countedMetalAtoms(molecule);
  const sourceSmiles = metalAtoms.length > 0 ? safeIsomericSmiles(molecule) : undefined;
  let drawnMolecule: OCL.Molecule | undefined;
  if (metalAtoms.length > 0) {
    drawnMolecule = new OCL.Molecule(0, 0);
    molecule.copyMolecule(drawnMolecule);
    drawnMolecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
    normalizeMetalLigands(molecule);
  }

  const warnings: NmrPredictionWarning[] = [];
  const chargedAtoms = collectAtoms(
    molecule,
    (atom) => molecule.getAtomCharge(atom) !== 0 && !isCanonicalNitroChargeAtom(molecule, atom)
  );
  if (chargedAtoms.length > 0) {
    warnings.push(
      nmrWarning(
        NmrWarningCodes.ChargedStructure,
        "Formal charges are preserved, but charge effects are outside the bounded prediction model.",
        { severity: "warning", atomIndices: chargedAtoms }
      )
    );
  }

  const deuteriumAtoms = collectAtoms(molecule, (atom) => isDeuterium(molecule, atom));
  if (deuteriumAtoms.length > 0) {
    warnings.push(
      nmrWarning(
        NmrWarningCodes.DeuteriumShiftNotModelled,
        "Deuterium is treated as hydrogen for database environment matching and rule estimates; isotope shifts are not modelled (first-order). D is excluded from ¹H counts. H–D couplings are typical first-order estimates; geminal H–D is omitted because this model has no geminal H–H constant.",
        { atomIndices: deuteriumAtoms }
      )
    );
  }

  const isotopeAtoms = collectAtoms(
    molecule,
    (atom) => molecule.getAtomMass(atom) !== 0 && !isDeuterium(molecule, atom)
  );
  if (isotopeAtoms.length > 0) {
    warnings.push(
      nmrWarning(
        NmrWarningCodes.IsotopeNotSupported,
        "Explicit isotope labels are preserved, but isotope-dependent shifts are not modeled.",
        { severity: "warning", atomIndices: isotopeAtoms }
      )
    );
  }

  const radicalAtoms = collectAtoms(
    molecule,
    (atom) => molecule.getAtomRadical(atom) !== OCL.Molecule.cAtomRadicalStateNone
  );
  if (radicalAtoms.length > 0) {
    warnings.push(
      nmrWarning(
        NmrWarningCodes.RadicalNotSupported,
        "Radical state is preserved, but radical-induced shifts are not modeled.",
        { severity: "warning", atomIndices: radicalAtoms }
      )
    );
  }

  const unsupportedAtoms = collectAtoms(
    molecule,
    (atom) => !SUPPORTED_ATOMIC_NUMBERS.has(molecule.getAtomicNo(atom))
  );
  if (unsupportedAtoms.length > 0) {
    const elements = [...new Set(unsupportedAtoms.map((atom) => molecule.getAtomLabel(atom)))].sort();
    warnings.push(
      nmrWarning(
        NmrWarningCodes.UnsupportedElement,
        unsupportedElementMessage(molecule, elements, metalAtoms),
        { severity: "warning", atomIndices: unsupportedAtoms, details: { elements } }
      )
    );
  }

  const normalized: NormalizedMolecule = {
    sourceFormat: input.format,
    canonicalSmiles: metalAtoms.length > 0 ? sourceSmiles : safeIsomericSmiles(molecule),
    providerAtomCount: (drawnMolecule ?? molecule).getAllAtoms(),
    warnings
  };

  return drawnMolecule ? { molecule, normalized, drawnMolecule } : { molecule, normalized };
}

/**
 * One notice for every unsupported element. Metals that count (see `domain/metals.ts`) get the metal
 * sentence; any other unsupported element (Si, Se, or a plain counter-ion such as Na⁺) keeps the
 * general sentence. Without a counted metal the general sentence is the whole notice, as before.
 */
function unsupportedElementMessage(molecule: OCL.Molecule, elements: readonly string[], metalAtoms: readonly number[]): string {
  const general = (list: readonly string[]): string =>
    `Unsupported element(s) ${list.join(", ")} are preserved, but shifts involving them are omitted unless a database match exists.`;
  if (metalAtoms.length === 0) return general(elements);
  const metals = [...new Set(metalAtoms.map((atom) => molecule.getAtomLabel(atom)))].sort();
  const others = elements.filter((element) => !metals.includes(element));
  const list = joinElementList(metals);
  const amine = metalBoundAmine(molecule) ? ` ${AMINE_NOTICE}` : "";
  const metalSentence = `${METAL_NOTICE_PREFIX}${list} compounds. Signals near ${list} are less reliable.${amine}`;
  return others.length > 0 ? `${metalSentence} ${general(others)}` : metalSentence;
}

export const AMINE_NOTICE = "Hydrogens on an amine bound to the metal may be missing; draw them as atoms to include them.";

/**
 * A plain and a dative metal-nitrogen bond arrive alike, so NH3 or R2NH on a metal may have lost a
 * hydrogen. True when a neutral, non-radical nitrogen outside an aromatic ring has a plain bond to a
 * metal, only single bonds, and exactly 2 for its non-metal neighbors plus its hydrogens.
 */
function metalBoundAmine(molecule: OCL.Molecule): boolean {
  return collectAtoms(molecule, (atom) => {
    if (molecule.getAtomicNo(atom) !== 7 || molecule.getAtomCharge(atom) !== 0 || molecule.isAromaticAtom(atom) ||
      molecule.getAtomRadical(atom) !== OCL.Molecule.cAtomRadicalStateNone) return false;
    let metalBonds = 0;
    for (let connection = 0; connection < molecule.getAllConnAtoms(atom); connection += 1) {
      const bond = molecule.getConnBond(atom, connection);
      if (molecule.getBondOrder(bond) !== 1 || molecule.isDelocalizedBond(bond)) return false;
      if (isMetalAtomicNumber(molecule.getAtomicNo(molecule.getConnAtom(atom, connection)))) metalBonds += 1;
    }
    // All bonds are single: non-metal bonds (drawn hydrogens included) plus implicit hydrogens.
    return metalBonds > 0 && molecule.getAllConnAtoms(atom) - metalBonds + molecule.getImplicitHydrogens(atom) === 2;
  }).length > 0;
}

/** Valences a neutral donor atom may have, lowest first (P, As, Sb; S, Se, Te). */
const DONOR_VALENCES: ReadonlyMap<number, readonly number[]> = new Map([
  [15, [3, 5]], [33, [3, 5]], [51, [3, 5]],
  [16, [2, 4, 6]], [34, [2, 4, 6]], [52, [2, 4, 6]]
]);

/**
 * Hydrogen counts of donor atoms on a metal, on the plugin's own copy of a structure with a metal.
 * Heavy atoms, their bonds and the picture (drawn from `drawnMolecule`) are unchanged.
 *
 * A V2000 molfile has no dative bond, so R3P or R2S on a metal arrives with one single bond more than
 * the free ligand, and OpenChemLib gives the donor its next valence with an invented hydrogen. A
 * neutral P, As, Sb, S, Se or Te with a plain bond to a metal keeps an implicit hydrogen only if it
 * needs one with one metal bond counted as dative (further metal bonds count as covalent, as in a
 * bridging phosphide or thiolate): covalent = ligand valence + metal valence - 1, and the count is the
 * smaller of the present count and what the next allowed valence above the covalent one needs. The
 * count is only ever lowered, so R2P on a metal stays without a hydrogen (phosphide or HPR2 is
 * ambiguous). Left as parsed: a valence the user set, a radical, a charged atom, and an atom bonded to
 * a metal only by an OpenChemLib metal-ligand bond (SMILES `->`, molfile bond type 9).
 *
 * A hydrogen the user drew on a corrected atom counts as a ligand bond and stays a hydrogen of that
 * atom, but as part of its fixed count instead of an atom: OpenChemLib's removal of drawn hydrogens
 * (done on every lookup and feature copy) raises a set valence by one per removed hydrogen. Drawn
 * hydrogens are the last atoms, so no heavy atom is renumbered.
 *
 * Carbons of a π ring drawn with a plain bond to the metal get their hydrogens back (`addPiRingCarbons`).
 */
export function normalizeMetalLigands(molecule: OCL.Molecule): void {
  molecule.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
  const counts = new Map<number, number>();
  const drawnHydrogens: number[] = [];
  for (let atom = 0; atom < molecule.getAtoms(); atom += 1) {
    const allowed = DONOR_VALENCES.get(molecule.getAtomicNo(atom));
    if (!allowed || molecule.getAtomCharge(atom) !== 0 || molecule.getAtomAbnormalValence(atom) !== -1 ||
      molecule.getAtomRadical(atom) !== OCL.Molecule.cAtomRadicalStateNone) continue;
    let ligandValence = 0;
    let metalValence = 0;
    const drawn: number[] = [];
    for (let connection = 0; connection < molecule.getAllConnAtoms(atom); connection += 1) {
      const neighbor = molecule.getConnAtom(atom, connection);
      const order = molecule.getConnBondOrder(atom, connection);
      if (isMetalAtomicNumber(molecule.getAtomicNo(neighbor))) metalValence += order;
      else ligandValence += order;
      if (neighbor >= molecule.getAtoms()) drawn.push(neighbor);
    }
    if (metalValence === 0) continue;
    const covalent = ligandValence + metalValence - 1;
    const needed = (allowed.find((valence) => valence >= covalent) ?? covalent) - covalent;
    if (needed >= molecule.getImplicitHydrogens(atom)) continue;
    counts.set(atom, drawn.length + needed);
    drawnHydrogens.push(...drawn);
  }
  addPiRingCarbons(molecule, counts);
  if (counts.size === 0) return;

  if (drawnHydrogens.length > 0) {
    const heavyAtoms = molecule.getAtoms();
    for (const hydrogen of drawnHydrogens) molecule.markAtomForDeletion(hydrogen);
    const map = molecule.deleteMarkedAtomsAndBonds() as number[] | null;
    molecule.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
    for (let atom = 0; atom < heavyAtoms; atom += 1) {
      if (map && map[atom] !== atom) throw new Error(`Folding drawn hydrogens renumbered heavy atom ${atom}.`);
    }
  }
  for (const [atom, count] of counts) {
    // Occupied valence and the implicit hydrogen count treat aromatic bonds differently, so set the
    // valence, read the hydrogen count back and correct by the difference.
    const parsed = molecule.getAtomAbnormalValence(atom);
    let valence = molecule.getOccupiedValence(atom) + count;
    let reached = false;
    for (let attempt = 0; attempt < 3 && !reached; attempt += 1) {
      molecule.setAtomAbnormalValence(atom, valence);
      molecule.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
      const difference = count - molecule.getImplicitHydrogens(atom);
      if (difference === 0) reached = true;
      else valence += difference;
    }
    if (!reached) {
      molecule.setAtomAbnormalValence(atom, parsed);
      molecule.ensureHelperArrays(OCL.Molecule.cHelperNeighbours);
    }
  }
  molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
}

/**
 * A π ring drawn with a plain bond from the metal to each carbon (ferrocene, an arene on Ru, a
 * cyclooctatetraene on Fe). Rings are those of the structure with every metal bond cut, of any size.
 * A run is three or more atoms joined by ring bonds, each with a plain single bond to the same metal
 * and two or more ring neighbors; a run with a hetero atom (pyrrolyl bonded through N) is left as
 * parsed. Those metal bonds use up no valence: a run carbon with exactly two heavy non-metal
 * neighbors gets the hydrogens it has as drawn without its bonds to its own runs' metals (same charge
 * and ring bond orders), at most one. A substituted or sp3 cage carbon, a drawn hydrogen (OpenChemLib
 * keeps it), a radical or a set valence leaves that carbon as parsed, not the rest of its run.
 */
function addPiRingCarbons(molecule: OCL.Molecule, counts: Map<number, number>): void {
  const isMetal = (atom: number): boolean => isMetalAtomicNumber(molecule.getAtomicNo(atom));
  const neighbors = (mol: OCL.Molecule, atom: number, count: number): number[] =>
    Array.from({ length: count }, (_, connection) => mol.getConnAtom(atom, connection));
  // A copy whose `cut` bonds are type 9 bonds, which OpenChemLib counts as no neighbor and no ring bond.
  const withCut = (cut: (first: number, second: number) => boolean): OCL.Molecule => {
    const copy = new OCL.Molecule(0, 0);
    molecule.copyMolecule(copy);
    for (let bond = 0; bond < molecule.getAllBonds(); bond += 1) {
      const [first, second] = [molecule.getBondAtom(0, bond), molecule.getBondAtom(1, bond)];
      if (cut(first, second) || cut(second, first)) copy.setBondType(bond, OCL.Molecule.cBondTypeMetalLigand);
    }
    copy.ensureHelperArrays(OCL.Molecule.cHelperRings);
    return copy;
  };
  const organic = withCut((first) => isMetal(first));
  const heavy = (atom: number): number[] => neighbors(organic, atom, organic.getConnAtoms(atom));
  const ringNeighbors = (atom: number): number[] => heavy(atom).filter((other) => organic.isRingBond(organic.getBond(atom, other)));
  const runs: { metal: number; run: number[] }[] = [];
  for (let metal = 0; metal < molecule.getAtoms(); metal += 1) {
    const bound = new Set(isMetal(metal) ? neighbors(molecule, metal, molecule.getAllConnAtoms(metal)).filter((atom) =>
      molecule.getBondOrder(molecule.getBond(atom, metal)) === 1 && ringNeighbors(atom).length >= 2) : []);
    for (const start of bound) {
      const run = [start];
      bound.delete(start);
      for (const atom of run) for (const next of ringNeighbors(atom)) if (bound.delete(next)) run.push(next);
      if (run.length >= 3 && run.every((atom) => molecule.getAtomicNo(atom) === 6)) runs.push({ metal, run });
    }
  }
  if (runs.length === 0) return;
  const members = new Set(runs.flatMap(({ run }) => run));
  // Only the bonds that made a run: a run carbon σ-bound to another run's metal keeps that bond.
  const runBonds = new Set(runs.flatMap(({ metal, run }) => run.map((atom) => `${atom}:${metal}`)));
  const free = withCut((first, second) => runBonds.has(`${first}:${second}`));
  for (const carbon of members) {
    if (heavy(carbon).length !== 2 || molecule.getAtomAbnormalValence(carbon) !== -1 ||
      molecule.getAtomRadical(carbon) !== OCL.Molecule.cAtomRadicalStateNone ||
      molecule.getAllConnAtoms(carbon) !== molecule.getConnAtoms(carbon)) continue; // a drawn hydrogen
    const count = Math.min(1, free.getAllHydrogens(carbon));
    if (count > molecule.getImplicitHydrogens(carbon)) counts.set(carbon, count);
  }
}

function collectAtoms(molecule: OCL.Molecule, predicate: (atom: number) => boolean): number[] {
  const atoms: number[] = [];
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    if (predicate(atom)) {
      atoms.push(atom);
    }
  }
  return atoms;
}

/** Ordinary nitro groups are represented as N+/O- resonance forms in SMILES. That formal-charge
 * pair is part of the explicit NO2 increment-table class, so it must not trigger the broad
 * "charged chemistry is unsupported" warning used for salts and genuinely ionic structures. */
function isCanonicalNitroChargeAtom(molecule: OCL.Molecule, atom: number): boolean {
  const candidateNitrogens: number[] = [];
  if (molecule.getAtomicNo(atom) === 7) {
    candidateNitrogens.push(atom);
  } else if (molecule.getAtomicNo(atom) === 8) {
    for (let index = 0; index < molecule.getConnAtoms(atom); index += 1) {
      const neighbor = molecule.getConnAtom(atom, index);
      if (molecule.getAtomicNo(neighbor) === 7) candidateNitrogens.push(neighbor);
    }
  }

  return candidateNitrogens.some((nitrogen) => {
    if (molecule.getAtomCharge(nitrogen) !== 1) return false;
    const oxygens: number[] = [];
    for (let index = 0; index < molecule.getConnAtoms(nitrogen); index += 1) {
      const neighbor = molecule.getConnAtom(nitrogen, index);
      if (molecule.getAtomicNo(neighbor) === 8) oxygens.push(neighbor);
    }
    if (oxygens.length !== 2 || ![nitrogen, ...oxygens].includes(atom)) return false;
    return oxygens.filter((oxygen) => molecule.getAtomCharge(oxygen) === -1).length === 1 &&
      oxygens.filter((oxygen) => molecule.getAtomCharge(oxygen) === 0).length === 1;
  });
}

function safeIsomericSmiles(molecule: OCL.Molecule): string | undefined {
  try {
    return molecule.toIsomericSmiles();
  } catch {
    return undefined;
  }
}
