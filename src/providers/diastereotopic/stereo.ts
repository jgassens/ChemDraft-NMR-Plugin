/**
 * Stereo helpers for the diastereotopic CH2 split (diastereotopicSplit.ts). Ported from the ChemDraft
 * NMR game (jgassens/ChemDraft-NMR-Game @ c7ad5a5, games/nmr-game/src/puzzles/stereo.ts); only the
 * parts the split needs are kept (no mirror images, identities or puzzle hashing).
 *
 * Everything here applies to plain drawings only (isPlainSource and isPlainDrawing). Anything else is declined, not
 * handled: such a structure is never split.
 */
import * as OCL from "openchemlib";

import { normalizeMetalLigands } from "../../application/normalizeStructure";
import type { ChemicalStructureInput } from "../../domain/contracts";
import { countedMetalAtoms } from "../../domain/metals";

/** Parse a structure exactly as the predictors do (normalizeStructure), so atom indices and, next to
 *  a metal, hydrogen counts agree. */
export function parseStructure(source: ChemicalStructureInput): OCL.Molecule {
  const molecule = source.format === "smiles" ? OCL.Molecule.fromSmiles(source.value) : OCL.Molecule.fromMolfile(source.value);
  if (countedMetalAtoms(molecule).length > 0) normalizeMetalLigands(molecule);
  return molecule;
}

/**
 * Whether the source text itself carries nothing OpenChemLib would silently drop on parsing, so that the
 * parsed molecule (isPlainDrawing) tells the whole story. OpenChemLib ignores, without a trace on the
 * molecule:
 * - CXSMILES enhanced stereo groups (`&n:` AND and `on:` OR groups, e.g. `CC[C@H](C)O |&1:2|`);
 * - CXSMILES conformer coordinates (`|(x,y,z;…)|`), so a nonzero z never reaches getAtomZ;
 * - the dimension code of a molfile header (V2000 and V3000 alike, columns 21–22 of line 2): a
 *   structure marked 3D is a conformer even when its coordinates happen to be planar. Without a code,
 *   a "3D" token anywhere in that line is taken as one.
 * V3000 enhanced stereo collections (MDLV30/STERAC, MDLV30/STEREL) are declined here as well, whatever
 * OpenChemLib makes of them. Anything this cannot read is declined: a doubt only suppresses a split.
 */
export function isPlainSource(source: ChemicalStructureInput): boolean {
  return source.format === "smiles" ? isPlainSmilesSource(source.value) : isPlainMolfileSource(source.value);
}

function isPlainSmilesSource(value: string): boolean {
  const text = value.trim();
  const start = text.search(/\s\|/);
  if (start < 0) return !text.includes("|");
  const extension = text.slice(start).trim();
  // One extension block, `|…|`, and nothing after it but an optional name.
  const end = extension.indexOf("|", 1);
  if (end < 0) return false;
  const body = extension.slice(1, end);
  // Atom labels and values ($…$) may contain anything; they say nothing about stereo or geometry.
  const fields = body.replace(/\$[^$]*\$/g, "");
  // Enhanced stereo: &n:… (AND) and on:… (OR) groups, and the all-relative flag r. Absolute groups (a:…)
  // are what a plain drawing is.
  if (/&\d/.test(fields) || /(?:^|[,\s])o\d+\s*:/.test(fields) || /(?:^|,)\s*r\s*(?:,|$)/.test(fields)) return false;
  // Conformer coordinates: (x,y,z;x,y,z;…). Flat only when every z is 0.
  const coordinates = fields.match(/\(([^)]*)\)/g) ?? [];
  for (const group of coordinates) {
    for (const atom of group.slice(1, -1).split(";")) {
      if (atom.trim() === "") continue;
      const parts = atom.split(",");
      if (parts.length < 3) continue;
      const z = parts[2].trim();
      if (z === "") continue;
      const number = Number(z);
      if (!Number.isFinite(number) || number !== 0) return false;
    }
  }
  return true;
}

function isPlainMolfileSource(value: string): boolean {
  const lines = value.split(/\r?\n/);
  // Header line 2 (V2000 and V3000 share the header block): IIPPPPPPPPMMDDYYHHmmdd…, the dimension
  // code in columns 21–22. Where that code is given it decides, so a program name containing "3D"
  // (columns 3–10) does not decline a 2D drawing. Only without a code is any "3D" token a doubt.
  const header = lines[1] ?? "";
  const dimension = header.slice(20, 22).toUpperCase();
  const marked3d = dimension === "2D" ? false : dimension === "3D" || /\b3D\b/i.test(header);
  if (marked3d) return false;
  if (/MDLV30\/STE(?:RAC|REL)\d/i.test(value)) return false;
  return true;
}

/**
 * Whether a structure is a plain drawing: one connected molecule, flat (every z coordinate 0), no isotope
 * label on any atom ([1H] and [2H] included), and every configuration absolute (no enhanced stereo AND or
 * OR group; OpenChemLib also reads a V2000 molfile with wedges but without the chiral flag as one AND
 * group). Any other structure gets no diastereotopic split.
 */
export function isPlainDrawing(molecule: OCL.Molecule): boolean {
  molecule.ensureHelperArrays(OCL.Molecule.cHelperParities);
  const atoms = molecule.getAllAtoms();
  if (molecule.getFragmentNumbers(Array<number>(atoms).fill(0), false, true) !== 1) return false;
  for (let atom = 0; atom < atoms; atom++) {
    if (
      molecule.getAtomZ(atom) !== 0 ||
      molecule.getAtomMass(atom) !== 0 ||
      molecule.getAtomESRType(atom) !== OCL.Molecule.cESRTypeAbs
    ) {
      return false;
    }
  }
  for (let bond = 0; bond < molecule.getAllBonds(); bond++) {
    if (molecule.getBondESRType(bond) !== OCL.Molecule.cESRTypeAbs) return false;
  }
  return true;
}

/**
 * Every stereo element OpenChemLib perceives in a molecule (heavy atoms and bonds only), split into
 * those with a configuration and those left unknown. Atom elements include ring relative configuration
 * (OpenChemLib's pseudo parities, e.g. cis/trans 1,4-disubstituted cyclohexane), which
 * `isAtomStereoCenter` does not report. Bond elements are E/Z double bonds and stereo axes. Meaningful
 * for a plain drawing only (isPlainDrawing): enhanced stereo groups are not looked at.
 */
export interface StereoSurvey {
  specifiedAtoms: number[];
  unknownAtoms: number[];
  specifiedBonds: number[];
  unknownBonds: number[];
}

export function stereoSurvey(molecule: OCL.Molecule): StereoSurvey {
  molecule.ensureHelperArrays(OCL.Molecule.cHelperParities);
  const survey: StereoSurvey = { specifiedAtoms: [], unknownAtoms: [], specifiedBonds: [], unknownBonds: [] };
  for (let atom = 0; atom < molecule.getAtoms(); atom++) {
    const parity = molecule.getAtomParity(atom);
    if (parity === OCL.Molecule.cAtomParityNone) continue;
    const configured = parity === OCL.Molecule.cAtomParity1 || parity === OCL.Molecule.cAtomParity2;
    (configured ? survey.specifiedAtoms : survey.unknownAtoms).push(atom);
  }
  for (let bond = 0; bond < molecule.getBonds(); bond++) {
    const parity = molecule.getBondParity(bond);
    if (parity === OCL.Molecule.cBondParityEor1 || parity === OCL.Molecule.cBondParityZor2) survey.specifiedBonds.push(bond);
    else if (parity === OCL.Molecule.cBondParityUnknown) survey.unknownBonds.push(bond);
  }
  return survey;
}

/**
 * The plain drawing with the given unknown stereo atoms set to the given parities (1 or 2), drawn as
 * wedges so every later OpenChemLib step reads them. Undefined when the result does not carry exactly
 * those configurations (nothing is assumed on any doubt).
 */
export function withAtomParities(
  molecule: OCL.Molecule,
  atoms: readonly number[],
  parities: readonly number[]
): OCL.Molecule | undefined {
  const filled = molecule.getCompactCopy();
  filled.ensureHelperArrays(OCL.Molecule.cHelperParities);
  atoms.forEach((atom, index) => filled.setAtomParity(atom, parities[index], filled.isAtomParityPseudo(atom)));
  filled.setParitiesValid(0);
  filled.setStereoBondsFromParity();
  filled.invalidateHelperArrays(OCL.Molecule.cHelperAll);
  filled.ensureHelperArrays(OCL.Molecule.cHelperParities);
  for (const atom of atoms) {
    const parity = filled.getAtomParity(atom);
    if (parity !== OCL.Molecule.cAtomParity1 && parity !== OCL.Molecule.cAtomParity2) return undefined;
  }
  return filled;
}

/** Most unknown stereo atoms whose every configuration is enumerated: 2^3 = 8 stereoisomers. */
export const MAX_ENUMERATED_STEREO_ATOMS = 3;

/**
 * Every stereoisomer a plain drawing with unknown configuration allows, as molecules with those atoms
 * filled in, or undefined when that cannot be enumerated: too many unknown atoms, an unknown E/Z or axial
 * bond, or a fill OpenChemLib does not carry through. A drawing with no unknown atom gives itself.
 */
export function stereoisomerFills(molecule: OCL.Molecule): OCL.Molecule[] | undefined {
  const survey = stereoSurvey(molecule);
  if (survey.unknownBonds.length > 0 || survey.unknownAtoms.length > MAX_ENUMERATED_STEREO_ATOMS) return undefined;
  const atoms = survey.unknownAtoms;
  if (atoms.length === 0) return [molecule];
  const fills: OCL.Molecule[] = [];
  for (let mask = 0; mask < 1 << atoms.length; mask++) {
    const parities = atoms.map((_, index) => ((mask >> index) & 1 ? OCL.Molecule.cAtomParity2 : OCL.Molecule.cAtomParity1));
    const filled = withAtomParities(molecule, atoms, parities);
    if (!filled) return undefined;
    fills.push(filled);
  }
  return fills;
}
