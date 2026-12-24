import * as OCL from "openchemlib";

import { isMetalAtomicNumber, isTransitionMetalAtomicNumber } from "../../domain/metals";
import { aromaticComponentIsCarbocyclic, metalBondsCutCopy } from "../ocl/oclTopology";
import { METAL_BOUND_KIND, type TypicalShiftNucleus } from "./kinds";

/**
 * Names the kind of an atom for the typical-shift estimates (docs/typical-shifts.md). It reads the
 * plugin's normalized OpenChemLib molecule (`normalizeStructure`, metal-ligand hydrogen counts
 * included) and nothing else; scripts/typical-shifts.ts calls the same function on every data
 * source, so a kind means the same atoms in the table and in a prediction.
 *
 * - ¹⁹F, ³¹P, ¹³C: `atom` is the fluorine, phosphorus or carbon atom.
 * - ¹H: `atom` is the heavy atom carrying the hydrogen (the plugin's ¹H host atom) or a drawn
 *   hydrogen atom, which is read as its host. A metal host or any drawn H in a hydrogen component
 *   bonded to a metal gives the hand-set kind `on-metal`.
 *
 * An atom bonded directly to a metal (for ¹H: a host atom bonded to a metal) is `metal-bound`,
 * except a CO on metals (hand-set kinds) and PR₃ on one transition metal (a table kind).
 */
export function classifyTypicalShiftAtom(molecule: OCL.Molecule, atom: number, nucleus: TypicalShiftNucleus): string {
  return classify(molecule, atom, nucleus, false);
}

/** The kind the atom would have without its direct metal bond, preserving its present hydrogen count. */
export function classifyTypicalShiftAtomWithoutMetal(molecule: OCL.Molecule, atom: number, nucleus: TypicalShiftNucleus): string {
  return classify(molecule, atom, nucleus, true);
}

function classify(molecule: OCL.Molecule, atom: number, nucleus: TypicalShiftNucleus, withoutMetal: boolean): string {
  molecule.ensureHelperArrays(OCL.Molecule.cHelperRings);
  if (!Number.isInteger(atom) || atom < 0 || atom >= molecule.getAllAtoms()) {
    throw new Error(`Atom ${atom} is not in the molecule.`);
  }
  switch (nucleus) {
    case "19F":
      requireElement(molecule, atom, 9);
      return fluorineKind(molecule, atom, withoutMetal);
    case "31P":
      requireElement(molecule, atom, 15);
      return phosphorusKind(molecule, atom, withoutMetal);
    case "13C":
      requireElement(molecule, atom, 6);
      return carbonKind(molecule, atom, withoutMetal);
    case "1H":
      return protonKind(molecule, atom, withoutMetal);
  }
}

function requireElement(molecule: OCL.Molecule, atom: number, atomicNo: number): void {
  if (molecule.getAtomicNo(atom) !== atomicNo) {
    throw new Error(`Atom ${atom} is ${molecule.getAtomLabel(atom)}, not atomic number ${atomicNo}.`);
  }
}

interface Neighbor {
  atom: number;
  atomicNo: number;
  /** Bond order; 0 for an OpenChemLib metal-ligand (dative) bond. */
  order: number;
  aromatic: boolean;
  metal: boolean;
}

/** Every neighbor: heavy atoms, drawn hydrogens and atoms joined by a dative metal-ligand bond. */
function neighbors(molecule: OCL.Molecule, atom: number): Neighbor[] {
  const list: Neighbor[] = [];
  for (let index = 0; index < molecule.getAllConnAtomsPlusMetalBonds(atom); index += 1) {
    const other = molecule.getConnAtom(atom, index);
    const bond = molecule.getConnBond(atom, index);
    const atomicNo = molecule.getAtomicNo(other);
    list.push({
      atom: other,
      atomicNo,
      order: molecule.getConnBondOrder(atom, index),
      aromatic: molecule.isAromaticBond(bond),
      metal: isMetalAtomicNumber(atomicNo)
    });
  }
  return list;
}

/** Drawn (any isotope) plus implicit hydrogens. */
function hydrogenCount(molecule: OCL.Molecule, atom: number): number {
  return molecule.getImplicitHydrogens(atom) + neighbors(molecule, atom).filter((n) => n.atomicNo === 1).length;
}

function heavyNeighbors(molecule: OCL.Molecule, atom: number): Neighbor[] {
  return neighbors(molecule, atom).filter((n) => n.atomicNo !== 1);
}

function bondedToMetal(molecule: OCL.Molecule, atom: number): boolean {
  return neighbors(molecule, atom).some((n) => n.metal);
}

function fluorineCount(molecule: OCL.Molecule, atom: number): number {
  return neighbors(molecule, atom).filter((n) => n.atomicNo === 9).length;
}

const HEAVY_HALOGENS = new Set([17, 35, 53]);
const HALOGENS = new Set([9, 17, 35, 53]);

/** Non-aromatic double or triple bonds. */
function multipleBonds(molecule: OCL.Molecule, atom: number): Neighbor[] {
  return neighbors(molecule, atom).filter((n) => !n.aromatic && n.order >= 2);
}

/** A single-bonded O⁻ with no other non-metal partner (no drawn hydrogen either). */
function isTerminalOxide(molecule: OCL.Molecule, n: Neighbor): boolean {
  return n.atomicNo === 8 && n.order === 1 && !n.aromatic && molecule.getAtomCharge(n.atom) === -1 &&
    neighbors(molecule, n.atom).filter((partner) => !partner.metal).length === 1;
}

/**
 * The amide resonance drawing O⁻–C=N⁺ of a neutral carbon: its O⁻ (the carbonyl oxygen it stands
 * for) and its N⁺, else `undefined`. Amidines and imines (no O⁻) are not changed.
 */
function amideResonance(molecule: OCL.Molecule, carbon: number): { oxygen: Neighbor; nitrogen: Neighbor } | undefined {
  if (molecule.getAtomicNo(carbon) !== 6 || molecule.getAtomCharge(carbon) !== 0 || molecule.isAromaticAtom(carbon)) return undefined;
  const multiple = multipleBonds(molecule, carbon);
  if (multiple.length !== 1 || multiple[0].order !== 2 || multiple[0].atomicNo !== 7 || molecule.getAtomCharge(multiple[0].atom) !== 1) return undefined;
  const oxygen = neighbors(molecule, carbon).find((n) => isTerminalOxide(molecule, n));
  return oxygen ? { oxygen, nitrogen: multiple[0] } : undefined;
}

/** The oxygen of a carbonyl carbon: a C=O, or the O⁻ of an O⁻–C=N⁺ drawing (`amideResonance`). */
function carbonylOxygen(molecule: OCL.Molecule, atom: number): Neighbor | undefined {
  if (molecule.getAtomicNo(atom) !== 6) return undefined;
  return multipleBonds(molecule, atom).find((n) => n.atomicNo === 8 && n.order === 2) ?? amideResonance(molecule, atom)?.oxygen;
}

function isCarbonylCarbon(molecule: OCL.Molecule, atom: number): boolean {
  return carbonylOxygen(molecule, atom) !== undefined;
}

/**
 * A carbon with two partners (heavy atoms and hydrogens), no hydrogen and no multiple bond: a
 * carbene center, drawn neutral (`[C]`, a radical flag) or charged. Not an sp³ carbon.
 */
function isCarbene(molecule: OCL.Molecule, atom: number, withoutMetal = false): boolean {
  return molecule.getAtomicNo(atom) === 6 && !molecule.isAromaticAtom(atom) &&
    multipleBonds(molecule, atom).filter((n) => !withoutMetal || !n.metal).length === 0 &&
    hydrogenCount(molecule, atom) === 0 && neighbors(molecule, atom).filter((n) => !withoutMetal || !n.metal).length === 2;
}

function isSp3(molecule: OCL.Molecule, atom: number, withoutMetal = false): boolean {
  return !molecule.isAromaticAtom(atom) &&
    multipleBonds(molecule, atom).filter((n) => !withoutMetal || !n.metal).length === 0 &&
    !isCarbene(molecule, atom, withoutMetal);
}

/**
 * The oxygens of a sulfur that count as S=O: each non-aromatic S=O, and, for a sulfur with a positive
 * charge, as many terminal S–O⁻ as that charge (the charge-separated drawing: S⁺–O⁻ for S=O,
 * S²⁺(–O⁻)₂ for a sulfonyl).
 */
function sulfurOxoOxygens(molecule: OCL.Molecule, sulfur: number): Neighbor[] {
  const all = neighbors(molecule, sulfur);
  const doubles = all.filter((n) => n.atomicNo === 8 && n.order === 2 && !n.aromatic);
  const charge = molecule.getAtomCharge(sulfur);
  const oxides = charge > 0 ? all.filter((n) => isTerminalOxide(molecule, n)).slice(0, charge) : [];
  return [...doubles, ...oxides];
}

/** True when an aromatic ring holding `atom` contains an atom other than carbon. */
function inHeteroaromaticRing(molecule: OCL.Molecule, atom: number): boolean {
  const rings = molecule.getRingSet();
  let found = false;
  for (let ring = 0; ring < rings.getSize(); ring += 1) {
    if (!rings.isAromatic(ring) || !rings.isAtomMember(ring, atom)) continue;
    found = true;
    if (rings.getRingAtoms(ring).some((member) => molecule.getAtomicNo(member) !== 6)) return true;
  }
  // An aromatic atom outside every small ring OpenChemLib lists: judge its aromatic system.
  return found ? false : !aromaticComponentIsCarbocyclic(molecule, atom);
}

/**
 * The size of the aromatic ring holding `atom`: `six-ring` when an aromatic six-membered ring holds
 * it (a fused atom in a six- and a five-membered ring counts as six), else `five-ring` when an
 * aromatic five-membered ring does. OpenChemLib marks only five- and six-membered rings aromatic;
 * an aromatic atom in neither counts as six.
 */
function aromaticRingSize(molecule: OCL.Molecule, atom: number): "six-ring" | "five-ring" {
  const rings = molecule.getRingSet();
  let five = false;
  for (let ring = 0; ring < rings.getSize(); ring += 1) {
    if (!rings.isAromatic(ring) || !rings.isAtomMember(ring, atom)) continue;
    if (rings.getRingSize(ring) === 6) return "six-ring";
    if (rings.getRingSize(ring) === 5) five = true;
  }
  return five ? "five-ring" : "six-ring";
}

// ---------------------------------------------------------------- ¹⁹F

function fluorineKind(molecule: OCL.Molecule, fluorine: number, withoutMetal = false): string {
  const partners = neighbors(molecule, fluorine).filter((n) => !withoutMetal || !n.metal);
  if (!withoutMetal && partners.some((n) => n.metal)) return METAL_BOUND_KIND;
  if (partners.length + molecule.getImplicitHydrogens(fluorine) !== 1) return "other"; // F⁻, bridging F
  if (partners.length === 0 || partners[0].atomicNo === 1) return "hetero-F/other"; // HF
  const host = partners[0].atom;
  if (partners[0].atomicNo !== 6) return heteroFluorineKind(molecule, host, withoutMetal);
  if (molecule.getAtomCharge(host) !== 0) return "other";

  const fluorines = fluorineCount(molecule, host);
  const hydrogens = hydrogenCount(molecule, host);
  if (molecule.isAromaticAtom(host)) {
    if (inHeteroaromaticRing(molecule, host)) {
      const nextToNitrogen = heavyNeighbors(molecule, host).some((n) => n.aromatic && n.atomicNo === 7);
      return `aryl-F/heteroaromatic/${aromaticRingSize(molecule, host)}/${nextToNitrogen ? "next-to-N" : "not-next-to-N"}`;
    }
    const orthoFluorine = heavyNeighbors(molecule, host).some((n) =>
      n.aromatic && n.atomicNo === 6 && fluorineCount(molecule, n.atom) > 0);
    return orthoFluorine ? "aryl-F/ortho-F" : "aryl-F/no-ortho-F";
  }
  if (isSp3(molecule, host, withoutMetal)) {
    const others = heavyNeighbors(molecule, host).filter((n) => n.atomicNo !== 9 && (!withoutMetal || !n.metal));
    if (fluorines === 3) return others.length === 1 ? trifluoromethylKind(molecule, others[0]) : "other";
    const group = fluorines === 2 ? (hydrogens === 0 ? "CF2" : hydrogens === 1 ? "CHF2" : undefined)
      : fluorines === 1 ? (hydrogens === 0 ? "CF-tertiary" : hydrogens === 1 ? "CHF" : hydrogens === 2 ? "CH2F" : undefined)
      : undefined;
    if (fluorines === 1 && hydrogens === 3) return "CH2F/CH3F"; // methyl fluoride, under CH₂F
    return group ? `${group}/${fluorinatedCarbonSplit(molecule, others)}` : "other";
  }
  if (isCarbonylCarbon(molecule, host)) {
    // The carbonyl carbon's partner besides O and this F: carbon (or H) versus a heteroatom.
    const oxygen = carbonylOxygen(molecule, host)!;
    const partner = heavyNeighbors(molecule, host).filter((n) =>
      n.atom !== fluorine && n.atom !== oxygen.atom && (!withoutMetal || !n.metal));
    return partner.some((n) => n.atomicNo !== 6) ? "acyl-F/on-hetero" : "acyl-F/on-C";
  }
  const doubles = multipleBonds(molecule, host).filter((n) => !withoutMetal || !n.metal);
  if (doubles.length === 1 && doubles[0].order === 2) {
    if (doubles[0].atomicNo !== 6) return "vinyl-F/other";
    const partnerBearsF = fluorineCount(molecule, doubles[0].atom) > 0;
    if (fluorines === 2) return `vinyl-F/=CF2/${partnerBearsF ? "partner-F" : "partner-no-F"}`;
    if (fluorines !== 1) return "vinyl-F/other";
    if (partnerBearsF) return "vinyl-F/=CF/partner-F";
    // The C–F carbon's third partner: O, N or S; a hydrogen (=CHF); anything else.
    const third = heavyNeighbors(molecule, host).filter((n) =>
      n.atom !== fluorine && n.atom !== doubles[0].atom && (!withoutMetal || !n.metal));
    if (third.some((n) => n.atomicNo === 7 || n.atomicNo === 8 || n.atomicNo === 16)) return "vinyl-F/=CF/partner-no-F/on-hetero";
    return third.length === 0 && hydrogens > 0 ? "vinyl-F/=CF/partner-no-F/=CHF" : "vinyl-F/=CF/partner-no-F/other";
  }
  return "other";
}

function trifluoromethylKind(molecule: OCL.Molecule, on: Neighbor): string {
  if (on.metal) return "CF3/on-other";
  switch (on.atomicNo) {
    case 6: {
      if (molecule.isAromaticAtom(on.atom)) return "CF3/on-C/aryl";
      if (isSp3(molecule, on.atom)) return fluorineCount(molecule, on.atom) >= 2 ? "CF3/on-CF2" : "CF3/on-C/sp3";
      if (isCarbonylCarbon(molecule, on.atom)) return "CF3/on-C/carbonyl";
      return "CF3/on-C/other";
    }
    case 7:
      return "CF3/on-N";
    case 8:
      return "CF3/on-O";
    case 16:
      return sulfurOxoOxygens(molecule, on.atom).length > 0 ? "CF3/on-S/sulfonyl" : "CF3/on-S/other";
    case 14:
      return "CF3/on-Si";
    default:
      return "CF3/on-other";
  }
}

/** The split of CF₂, CHF₂, CHF, CH₂F and tertiary CF by the carbon's other heavy neighbors. */
function fluorinatedCarbonSplit(molecule: OCL.Molecule, others: readonly Neighbor[]): string {
  if (others.some((n) => HEAVY_HALOGENS.has(n.atomicNo))) return "halogen";
  const nos = new Set(others.filter((n) => n.atomicNo === 7 || n.atomicNo === 8 || n.atomicNo === 16).map((n) => n.atomicNo));
  if (nos.size > 1) return "on-NOS/mixed";
  if (nos.has(8)) return "on-NOS/on-O";
  if (nos.has(16)) return "on-NOS/on-S";
  if (nos.has(7)) return "on-NOS/on-N";
  if (others.some((n) => n.atomicNo === 6 && fluorineCount(molecule, n.atom) > 0)) return "next-to-CF";
  if (others.some((n) => n.atomicNo !== 6)) return "on-other";
  return "plain";
}

function heteroFluorineKind(molecule: OCL.Molecule, host: number, withoutMetal = false): string {
  const fluorines = fluorineCount(molecule, host);
  const hostNeighbors = heavyNeighbors(molecule, host).filter((n) => !withoutMetal || !n.metal);
  switch (molecule.getAtomicNo(host)) {
    case 16: {
      if (fluorines === 5) return "hetero-F/SF5"; // SF₆ is S-other
      const oxo = sulfurOxoOxygens(molecule, host);
      if (oxo.length === 2) {
        const other = hostNeighbors.filter((n) => n.atomicNo !== 9 && !oxo.some((o) => o.atom === n.atom));
        if (fluorines !== 1) return "hetero-F/SO2F/other";
        if (other.length !== 1) return "hetero-F/SO2F/other";
        return other[0].atomicNo === 6 ? "hetero-F/SO2F/on-C"
          : other[0].atomicNo === 8 ? "hetero-F/SO2F/on-O"
          : other[0].atomicNo === 7 ? "hetero-F/SO2F/on-N"
          : "hetero-F/SO2F/other";
      }
      return "hetero-F/S-other";
    }
    case 5:
      if (fluorines === 4) return "hetero-F/BF4-";
      if (fluorines === 3 && molecule.getAtomCharge(host) === -1) return "hetero-F/BF3-";
      if (fluorines === 2) return "hetero-F/BF2";
      return "hetero-F/B-other";
    case 15:
      return fluorines === 6 ? "hetero-F/P-F/PF6-" : "hetero-F/P-F/other";
    case 7: {
      // A positively charged N; else a neutral N on a sulfonyl S (two S=O); else any other N.
      if (molecule.getAtomCharge(host) > 0) return "hetero-F/N-F/cationic";
      const onSulfonyl = molecule.getAtomCharge(host) === 0 && hostNeighbors.some((n) =>
        n.atomicNo === 16 && sulfurOxoOxygens(molecule, n.atom).length >= 2);
      return onSulfonyl ? "hetero-F/N-F/on-sulfonyl" : "hetero-F/N-F/other";
    }
    case 14:
      return "hetero-F/Si-F";
    default:
      return "hetero-F/other";
  }
}

// ---------------------------------------------------------------- ³¹P

function phosphorusKind(molecule: OCL.Molecule, phosphorus: number, withoutMetal = false): string {
  const all = neighbors(molecule, phosphorus);
  const metals = all.filter((n) => n.metal);
  const ligands = all.filter((n) => !n.metal);
  const implicitHydrogens = molecule.getImplicitHydrogens(phosphorus);
  const charge = molecule.getAtomCharge(phosphorus);
  if (!withoutMetal && metals.length > 0) {
    const phosphine = metals.length === 1 && isTransitionMetalAtomicNumber(metals[0].atomicNo) && charge === 0 &&
      ligands.length + implicitHydrogens === 3 &&
      ligands.every((n) => (n.atomicNo === 6 || n.atomicNo === 1) && n.order === 1 && !n.aromatic);
    return phosphine ? "PR3-on-transition-metal" : METAL_BOUND_KIND;
  }

  // A neutral P with only single bonds can carry at most valence 5. Drawn with five partners of
  // which one is a hydrogen (OpenChemLib adds it to a P drawn with four single bonds, and some
  // exports write it out), it is a four-coordinate P drawn without its double bond or charges: a
  // P=O, P=S or P=Se, a phosphine-borane, or a phosphonium. Read it so; one hydrogen is not counted.
  const hydrogens = implicitHydrogens + ligands.filter((n) => n.atomicNo === 1).length;
  const extraHydrogen = charge === 0 && hydrogens >= 1 && ligands.length + implicitHydrogens === 5 &&
    ligands.every((n) => n.order === 1 && !n.aromatic);

  const sigma = ligands.length + implicitHydrogens - (extraHydrogen ? 1 : 0);
  // Aromatic P with at most three neighbors (phosphinine, phosphole anion…); a four-coordinate P in
  // an aromatic ring (cyclophosphazene) is read by its Kekulé bonds below.
  if (molecule.isAromaticAtom(phosphorus) && sigma <= 3) return `aromatic-P/${aromaticRingSize(molecule, phosphorus)}`;
  // OpenChemLib does not mark a phospholide ([P-]1C=CC=C1, drawn with its Kekulé bonds) aromatic.
  if (isPhospholide(molecule, phosphorus, sigma, charge)) return "aromatic-P/five-ring";
  if (sigma >= 6) return "hexacoordinate";
  if (sigma === 5) return "pentacoordinate";
  const doubles = ligands.filter((n) => n.order >= 2);
  if (sigma === 4) {
    // P–B adduct: drawn P⁺–B⁻, with an arrow (dative) bond P→B, or with four single bonds (extra H).
    const boron = ligands.some((n) => n.atomicNo === 5);
    if (doubles.length === 0 && boron && (extraHydrogen || charge === 1 || ligands.some((n) => n.atomicNo === 5 && n.order === 0))) return "P-borane";
    let partner: Neighbor | undefined;
    if (doubles.length === 1 && doubles[0].order === 2) partner = doubles[0];
    else if (doubles.length === 0 && charge === 1) {
      // Charge-separated drawing: P⁺–O⁻, P⁺–S⁻, P⁺–Se⁻, P⁺–N⁻, P⁺–C⁻ (ylide). With several
      // negatively charged partners the element decides, in that order, never the atom order.
      const anions = ligands.filter((n) => molecule.getAtomCharge(n.atom) === -1);
      partner = [8, 16, 34, 7, 6].map((atomicNo) => anions.find((n) => n.atomicNo === atomicNo)).find((n) => n !== undefined) ?? anions[0];
      if (!partner) return "phosphonium";
    } else if (doubles.length === 0 && extraHydrogen) {
      const terminal = (atomicNo: number) => ligands.find((n) => n.atomicNo === atomicNo &&
        heavyNeighbors(molecule, n.atom).filter((partner) => !withoutMetal || !partner.metal).length === 1);
      partner = terminal(8) ?? terminal(16) ?? terminal(34);
      if (!partner) return "phosphonium";
    }
    if (!partner) return "other";
    const rest = ligands.filter((n) => n.atom !== partner.atom);
    switch (partner.atomicNo) {
      case 8:
        return phosphorylKind(rest);
      case 16:
        return "P=S";
      case 34:
        return "P=Se";
      case 7:
        return "P=N";
      case 6:
        return "ylide";
      default:
        return "other";
    }
  }
  if (sigma === 3 && doubles.length === 0 && charge === 0) {
    // A P–OH is drawn as the minor tautomer of a P(=O)–H (an H-phosphonate (RO)₂P(=O)H drawn as
    // (RO)₂P–OH, a secondary phosphine oxide drawn as R₂P–OH): read it as that P=O, the H counting as R.
    const hydroxy = ligands.find((n) => n.atomicNo === 8 && molecule.getAtomCharge(n.atom) === 0 &&
      heavyNeighbors(molecule, n.atom).filter((partner) => !withoutMetal || !partner.metal).length === 1 &&
      hydrogenCount(molecule, n.atom) > 0);
    if (hydroxy) return phosphorylKind(ligands.filter((n) => n.atom !== hydroxy.atom));
    const elements = ligands.map((n) => n.atomicNo);
    const halogens = elements.filter((z) => HALOGENS.has(z)).length;
    if (halogens > 0) return `P(III)/halogen/${halogens === 1 ? "one" : halogens === 2 ? "two" : "three"}`;
    const oxygens = elements.filter((z) => z === 8).length;
    const carbonOrHydrogen = elements.filter((z) => z === 6 || z === 1).length + implicitHydrogens;
    const nitrogens = elements.filter((z) => z === 7).length;
    if (nitrogens > 0) return `P(III)/N/${phosphorusAmineSplit(nitrogens, oxygens, carbonOrHydrogen)}`;
    if (oxygens + carbonOrHydrogen !== 3) return "P(III)/other";
    if (oxygens === 3) return "P(III)/phosphite";
    if (oxygens > 0) return "P(III)/phosphinite-phosphonite";
    const phosphorusHydrogens = hydrogenCount(molecule, phosphorus);
    if (phosphorusHydrogens === 1) return "P(III)/R2PH-RPH2/secondary";
    if (phosphorusHydrogens >= 2) return "P(III)/R2PH-RPH2/primary"; // PH₃ too
    const carbons = ligands.filter((n) => n.atomicNo === 6);
    if (carbons.every((n) => molecule.isAromaticAtom(n.atom))) return "P(III)/R3P/all-aryl";
    if (carbons.every((n) => isSp3(molecule, n.atom, withoutMetal))) return "P(III)/R3P/all-alkyl";
    return "P(III)/R3P/mixed";
  }
  return "other";
}

/**
 * A phospholide: a P⁻ with two partners, no hydrogen, in a five-membered ring whose other four
 * atoms are aromatic or have a double bond to another atom of that ring.
 */
function isPhospholide(molecule: OCL.Molecule, phosphorus: number, sigma: number, charge: number): boolean {
  if (charge !== -1 || sigma !== 2) return false;
  const rings = molecule.getRingSet();
  for (let ring = 0; ring < rings.getSize(); ring += 1) {
    if (rings.getRingSize(ring) !== 5 || !rings.isAtomMember(ring, phosphorus)) continue;
    const members = rings.getRingAtoms(ring);
    const others = members.filter((atom) => atom !== phosphorus);
    if (others.every((atom) => molecule.isAromaticAtom(atom) ||
      multipleBonds(molecule, atom).some((n) => n.order === 2 && members.includes(n.atom)))) return true;
  }
  return false;
}

/** P(III) with at least one N, by its three partners (H counts as C). */
function phosphorusAmineSplit(nitrogens: number, oxygens: number, carbonOrHydrogen: number): string {
  if (nitrogens === 3) return "three-N";
  if (nitrogens === 2) return "two-N";
  if (carbonOrHydrogen === 2) return "one-N-two-C";
  if (oxygens === 2) return "phosphoramidite";
  return "other";
}

/** P=O by its three other substituents (implicit H count as R). */
function phosphorylKind(rest: readonly Neighbor[]): string {
  const elements = rest.map((n) => n.atomicNo);
  if (elements.includes(7)) return "P=O/with-N";
  if (elements.some((z) => z !== 6 && z !== 1 && z !== 8)) return "P=O/other";
  switch (elements.filter((z) => z === 8).length) {
    case 0:
      return "P=O/phosphine-oxide";
    case 1:
      return "P=O/phosphinate";
    case 2:
      return "P=O/phosphonate";
    default:
      return "P=O/phosphate";
  }
}

// ---------------------------------------------------------------- ¹³C

function carbonKind(molecule: OCL.Molecule, carbon: number, withoutMetal = false): string {
  const all = neighbors(molecule, carbon);
  const metals = all.filter((n) => n.metal);
  if (!withoutMetal && metals.length > 0) {
    const ring = metalRingKind(molecule, carbon);
    if (ring) return ring;
    // A CO: one oxygen by a double or triple bond (C=O, C#O, [C-]#[O+]), no drawn hydrogen and only
    // metals besides. Implicit hydrogens are ignored, because OpenChemLib would give a carbonyl drawn
    // as M–C=O a hydrogen the user did not draw.
    const others = all.filter((n) => !n.metal);
    if (others.length === 1 && others[0].atomicNo === 8 && others[0].order >= 2) {
      return metals.length === 1 ? "metal-CO/terminal" : "metal-CO/bridging";
    }
    return METAL_BOUND_KIND;
  }
  return organicCarbonKind(molecule, carbon, withoutMetal);
}

// A molecule must not be edited after classification; this cache is keyed by object identity.
const ORGANIC_BY_MOLECULE = new WeakMap<OCL.Molecule, OCL.Molecule>();

function organicLigand(molecule: OCL.Molecule): OCL.Molecule {
  let organic = ORGANIC_BY_MOLECULE.get(molecule);
  if (!organic) ORGANIC_BY_MOLECULE.set(molecule, (organic = metalBondsCutCopy(molecule)));
  return organic;
}

function metalRingKind(molecule: OCL.Molecule, carbon: number): string | undefined {
  const organic = organicLigand(molecule);
  if (!organic.isRingAtom(carbon)) return undefined;
  const rings = organic.getRingSet();
  const transitionMetals = (atom: number): number[] => neighbors(molecule, atom)
    .filter((n) => n.order <= 1 && isTransitionMetalAtomicNumber(n.atomicNo)).map((n) => n.atom);

  // A fused atom can qualify through more than one ring or metal: five before six, iron first.
  for (const size of [5, 6] as const) {
    let otherMetal = false;
    for (let ring = 0; ring < rings.getSize(); ring += 1) {
      if (rings.getRingSize(ring) !== size || !rings.isAtomMember(ring, carbon)) continue;
      const members = rings.getRingAtoms(ring);
      if (members.some((atom) => molecule.getAtomicNo(atom) !== 6)) continue;
      const shared = transitionMetals(members[0]).filter((metal) =>
        members.every((atom) => transitionMetals(atom).includes(metal)));
      if (size === 5 && shared.some((metal) => molecule.getAtomicNo(metal) === 26)) return "metal-ring/five-iron";
      otherMetal ||= shared.length > 0;
    }
    if (otherMetal) return size === 5 ? "metal-ring/five" : "metal-ring/six";
  }
  return undefined;
}

function inMetalPiRing(molecule: OCL.Molecule, carbon: number): boolean {
  const organic = organicLigand(molecule);
  if (!organic.isRingAtom(carbon)) return false;
  const metals = neighbors(molecule, carbon).filter((n) => n.metal && n.order <= 1).map((n) => n.atom);
  const boundTo = (atom: number, metal: number): boolean =>
    neighbors(molecule, atom).some((n) => n.atom === metal && n.order <= 1);
  for (const metal of metals) {
    const members = new Set([carbon]);
    const pending = [carbon];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (let connection = 0; connection < organic.getConnAtoms(current); connection += 1) {
        const next = organic.getConnAtom(current, connection);
        if (organic.getAtomicNo(next) !== 6 || members.has(next) || !organic.isRingAtom(next)) continue;
        const bond = organic.getBond(current, next);
        if (bond < 0 || !organic.isRingBond(bond) || !boundTo(next, metal)) continue;
        members.add(next);
        pending.push(next);
      }
    }
    if (members.size >= 3) return true;
  }
  return false;
}

function organicCarbonKind(molecule: OCL.Molecule, carbon: number, withoutMetal = false): string {
  const hydrogens = hydrogenCount(molecule, carbon);
  if (withoutMetal && inMetalPiRing(molecule, carbon)) return hydrogens > 0 ? "aromatic/CH" : "aromatic/C";
  if (molecule.getAtomCharge(carbon) !== 0) return "other";
  if (molecule.isAromaticAtom(carbon)) return hydrogens > 0 ? "aromatic/CH" : "aromatic/C";
  if (isCarbene(molecule, carbon, withoutMetal)) return "other";
  const multiple = multipleBonds(molecule, carbon).filter((n) => !withoutMetal || !n.metal);
  const heavy = heavyNeighbors(molecule, carbon).filter((n) => !withoutMetal || !n.metal);
  const resonance = amideResonance(molecule, carbon);
  if (resonance) return carbonylKind(heavy.filter((n) => n.atom !== resonance.oxygen.atom), hydrogens);
  if (multiple.length === 1) {
    const [bond] = multiple;
    if (bond.order === 3) {
      // C≡N whose N has another non-metal partner is an isocyanide drawn without charges (C–N≡C),
      // like C[N+]#[C-]. A metal bonded through nitrogen leaves a nitrile.
      if (bond.atomicNo === 7) return neighbors(molecule, bond.atom).filter((n) => !n.metal).length === 1 ? "nitrile" : "other";
      return bond.atomicNo === 6 ? "alkyne" : "other";
    }
    if (bond.order !== 2) return "other";
    if (bond.atomicNo === 6) return "alkene";
    if (bond.atomicNo === 7) return "C=N";
    if (bond.atomicNo === 8) return carbonylKind(heavy.filter((n) => n.atom !== bond.atom), hydrogens);
    return "other";
  }
  if (multiple.length > 0) return "other"; // allene and ketene centers, cumulenes
  if (heavy.some((n) => n.atomicNo === 8)) return "sp3/on-O";
  if (heavy.some((n) => n.atomicNo === 7)) return "sp3/on-N";
  if (heavy.some((n) => HALOGENS.has(n.atomicNo))) return "sp3/on-halogen";
  switch (hydrogens) {
    case 0:
      return "sp3/C";
    case 1:
      return "sp3/CH";
    case 2:
      return "sp3/CH2";
    case 3:
      return "sp3/CH3";
    default:
      return "sp3/CH4"; // methane
  }
}

function carbonylKind(rest: readonly Neighbor[], hydrogens: number): string {
  const elements = rest.map((n) => n.atomicNo);
  const oxygens = elements.filter((z) => z === 8).length;
  const nitrogens = elements.filter((z) => z === 7).length;
  const carbons = elements.filter((z) => z === 6).length;
  if (oxygens + nitrogens + carbons !== elements.length) return "C=O/other";
  if (oxygens + nitrogens >= 2) return "C=O/carbamate-urea-carbonate";
  if (nitrogens === 1) return "C=O/amide";
  if (oxygens === 1) return "C=O/acid-ester";
  if (hydrogens > 0) return "C=O/aldehyde";
  return carbons === 2 ? "C=O/ketone" : "C=O/other";
}

// ---------------------------------------------------------------- ¹H

function protonKind(molecule: OCL.Molecule, atom: number, withoutMetal = false): string {
  let host = atom;
  if (molecule.getAtomicNo(atom) === 1) {
    const partners = neighbors(molecule, atom);
    const component = [atom];
    const visited = new Set(component);
    for (let index = 0; index < component.length; index += 1) {
      for (const partner of neighbors(molecule, component[index])) {
        if (partner.metal) return "on-metal";
        if (partner.atomicNo === 1 && !visited.has(partner.atom)) {
          visited.add(partner.atom);
          component.push(partner.atom);
        }
      }
    }
    if (partners.length !== 1) {
      // Shared between non-metal atoms: their common kind if they agree (O–H–O), else no kind of its own.
      const kinds = new Set(partners.map((partner) => partner.atomicNo === 1 ? "on-other" : protonKind(molecule, partner.atom, withoutMetal)));
      return kinds.size === 1 ? [...kinds][0] : "on-other";
    }
    host = partners[0].atom;
  }
  const hostAtomicNo = molecule.getAtomicNo(host);
  if (isMetalAtomicNumber(hostAtomicNo)) return "on-metal";
  if (!withoutMetal && hostAtomicNo === 6) {
    const ring = metalRingKind(molecule, host);
    if (ring) return ring;
  }
  if (!withoutMetal && bondedToMetal(molecule, host)) return METAL_BOUND_KIND;
  switch (hostAtomicNo) {
    case 6:
      return `on-C/${organicCarbonKind(molecule, host, withoutMetal)}`;
    case 7: {
      if (molecule.isAromaticAtom(host)) return "on-N/aromatic";
      return heavyNeighbors(molecule, host).filter((n) => !withoutMetal || !n.metal)
        .some((n) => isCarbonylCarbon(molecule, n.atom)) ? "on-N/amide" : "on-N/other";
    }
    case 8: {
      const heavy = heavyNeighbors(molecule, host).filter((n) => !withoutMetal || !n.metal);
      if (heavy.some((n) => isCarbonylCarbon(molecule, n.atom))) return "on-O/carboxylic-acid";
      if (heavy.some((n) => n.atomicNo === 6 && molecule.isAromaticAtom(n.atom))) return "on-O/phenol";
      return "on-O/other";
    }
    case 16:
      return "on-S";
    default:
      return "on-other";
  }
}
