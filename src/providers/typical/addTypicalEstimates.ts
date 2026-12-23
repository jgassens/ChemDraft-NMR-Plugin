import type * as OCL from "openchemlib";

import { renderNotices, type PredictionDraft } from "../../application/coverageNotices";
import type { NmrNucleus, NmrPredictionResult, NmrResonance } from "../../domain/contracts";
import { isMetalAtomicNumber, METAL_BOUND_ESTIMATE_FLAG } from "../../domain/metals";
import { protonCount } from "../ocl/hydrogenIsotopes";
import type { ProductionLookupContext } from "../ocl/productionLookup";
import { classifyTypicalShiftAtom, classifyTypicalShiftAtomWithoutMetal } from "./classifyAtom";
import { METAL_BOUND_KIND, type TypicalShiftNucleus } from "./kinds";
import { metalBoundTypicalShiftEstimate, typicalShiftEstimate, type TypicalShiftEstimate } from "./typicalShiftEstimate";

export const TYPICAL_ESTIMATE_FLAG = "typical-estimated";
export const TYPICAL_ESTIMATOR_ID = "chemdraft.typical-shift-values";

const DIRECT_METAL_KINDS = new Set([METAL_BOUND_KIND, "metal-CO/terminal", "metal-CO/bridging", "on-metal", "PR3-on-transition-metal"]);

/** The last step of every prediction: fill the gaps with typical-value estimates, then write the notices. */
export function finishPrediction(
  { result, notices }: PredictionDraft,
  molecule: OCL.Molecule,
  context: ProductionLookupContext,
  nuclei: readonly NmrNucleus[],
  typicalEstimates = true
): NmrPredictionResult {
  const { resonances, suppressedHosts } = typicalEstimates
    ? withTypicalEstimates(result.resonances, molecule, context, nuclei)
    : { resonances: result.resonances, suppressedHosts: new Set<number>() };
  const countedElsewhere = hostsCountedElsewhere(molecule, resonances);
  return { ...result, resonances, warnings: renderNotices(notices, { resonances, nuclei, suppressedHosts, countedElsewhere }) };
}

/**
 * Add a typical-value estimate only for atoms no signal covers. Existing signals are kept as they are,
 * except one that shows only hydrogens the parser invented on M–C=O (`suppressedHosts`).
 */
function withTypicalEstimates(
  resonances: readonly NmrResonance[],
  molecule: OCL.Molecule,
  context: ProductionLookupContext,
  nuclei: readonly NmrNucleus[]
): { resonances: readonly NmrResonance[]; suppressedHosts: ReadonlySet<number> } {
  const suppressedHosts = nuclei.includes("1H") ? inventedCarbonylProtonHosts(molecule, context) : new Set<number>();
  const kept = resonances.filter((resonance) =>
    resonance.nucleus !== "1H" || resonance.atomRefs.length === 0 ||
    !resonance.atomRefs.every((ref) => suppressedHosts.has(ref.sourceAtomIndex))
  );
  const added: NmrResonance[] = [];
  for (const nucleus of nuclei) {
    const covered = signalAtoms(kept, nucleus);
    if (nucleus !== "1H") {
      for (const atoms of uncoveredGroups(molecule, context, nucleus, covered)) addEstimate(molecule, atoms, nucleus, added);
      continue;
    }
    // A hydrogen no single host owns is counted once: in the signal of a host that has one, else by itself.
    const { shared, hydrogenOnly } = drawnHydrogens(molecule);
    const sharedByHost = new Map<number, number>();
    for (const hydrogen of shared) {
      const hosts = heavyPartners(molecule, hydrogen);
      if (!hosts.some((host) => covered.has(host))) addEstimate(molecule, [hydrogen], nucleus, added);
      for (const host of hosts) sharedByHost.set(host, (sharedByHost.get(host) ?? 0) + 1);
    }
    for (const atoms of hydrogenOnly) addEstimate(molecule, atoms, nucleus, added);
    for (const atoms of uncoveredGroups(molecule, context, nucleus, covered, suppressedHosts)) {
      const own = (atom: number) => protiumCount(molecule, atom) - (sharedByHost.get(atom) ?? 0);
      const hosts = atoms.filter((atom) => own(atom) > 0);
      if (hosts.length > 0) addEstimate(molecule, hosts, nucleus, added, hosts.map(own));
    }
  }
  return { resonances: [...kept, ...added], suppressedHosts };
}

function signalAtoms(resonances: readonly NmrResonance[], nucleus: NmrNucleus): Set<number> {
  return new Set(resonances.flatMap((resonance) =>
    resonance.nucleus === nucleus ? resonance.atomRefs.map((ref) => ref.sourceAtomIndex) : []
  ));
}

/** ¹H hosts without a signal of their own whose every hydrogen is counted in another atom's signal. */
function hostsCountedElsewhere(molecule: OCL.Molecule, resonances: readonly NmrResonance[]): Set<number> {
  const shown = signalAtoms(resonances, "1H");
  const counted = new Map<number, boolean>();
  for (let atom = 0; atom < molecule.getAllAtoms(); atom += 1) {
    if (!isProtium(molecule, atom)) continue;
    const hosts = heavyPartners(molecule, atom);
    const isCounted = shown.has(atom) || hosts.some((host) => shown.has(host));
    for (const host of hosts) counted.set(host, (counted.get(host) ?? true) && isCounted);
  }
  return new Set([...counted].flatMap(([host, all]) =>
    all && !shown.has(host) && molecule.getImplicitHydrogens(host) === 0 ? [host] : []
  ));
}

function uncoveredGroups(
  molecule: OCL.Molecule,
  context: ProductionLookupContext,
  nucleus: TypicalShiftNucleus,
  covered: ReadonlySet<number>,
  excluded: ReadonlySet<number> = new Set<number>()
): (readonly number[])[] {
  return classesFor(molecule, context, nucleus).flatMap((atoms) => {
    const byKind = new Map<string, number[]>();
    for (const atom of atoms) {
      if (covered.has(atom) || excluded.has(atom)) continue;
      const kind = classifyTypicalShiftAtom(molecule, atom, nucleus);
      byKind.set(kind, [...(byKind.get(kind) ?? []), atom]);
    }
    return [...byKind.values()];
  });
}

function addEstimate(
  molecule: OCL.Molecule,
  atoms: readonly number[],
  nucleus: TypicalShiftNucleus,
  added: NmrResonance[],
  counts: readonly number[] = atoms.map(() => 1)
): void {
  const kind = classifyTypicalShiftAtom(molecule, atoms[0], nucleus);
  const estimate = kind === METAL_BOUND_KIND
    ? metalBoundTypicalShiftEstimate(nucleus, classifyTypicalShiftAtomWithoutMetal(molecule, atoms[0], nucleus))
    : typicalShiftEstimate(nucleus, kind);
  const metalBound = DIRECT_METAL_KINDS.has(kind) || kind.startsWith("metal-ring/");
  added.push(typicalResonance(atoms, estimate, metalBound, counts));
}

function classesFor(
  molecule: OCL.Molecule,
  context: ProductionLookupContext,
  nucleus: TypicalShiftNucleus
): readonly (readonly number[])[] {
  switch (nucleus) {
    case "13C": return context.carbonClasses;
    case "1H": return context.protonClasses;
    case "31P": return context.phosphorusClasses;
    case "19F": {
      const fragmentByAtom = Array<number>(molecule.getAllAtoms()).fill(-1);
      molecule.getFragmentNumbers(fragmentByAtom, false, true);
      return context.fluorineClasses.flatMap((atoms) => {
        const byFragment = new Map<number, number[]>();
        for (const atom of atoms) {
          const fragment = fragmentByAtom[atom];
          byFragment.set(fragment, [...(byFragment.get(fragment) ?? []), atom]);
        }
        return [...byFragment.values()];
      });
    }
  }
}

/**
 * Drawn ¹H that no single heavy atom owns. Hydrogens are followed through D and T, so Ru–D–H belongs to
 * the metal, but only ¹H is returned.
 * - `shared`: every ¹H of a hydrogen component bonded to a metal, a ¹H between two or more heavy atoms,
 *   and a ¹H bonded only to another hydrogen of a component that has a heavy atom.
 * - `hydrogenOnly`: the ¹H of a component of two or more hydrogens without a heavy atom (H₂).
 */
function drawnHydrogens(molecule: OCL.Molecule): { shared: number[]; hydrogenOnly: number[][] } {
  const shared: number[] = [];
  const hydrogenOnly: number[][] = [];
  const visited = new Set<number>();
  for (let start = 0; start < molecule.getAllAtoms(); start += 1) {
    if (molecule.getAtomicNo(start) !== 1 || visited.has(start)) continue;
    visited.add(start);
    const component = [start];
    for (const atom of component) {
      for (const next of partners(molecule, atom)) {
        if (molecule.getAtomicNo(next) !== 1 || visited.has(next)) continue;
        visited.add(next);
        component.push(next);
      }
    }
    const protium = component.filter((atom) => isProtium(molecule, atom)).sort((a, b) => a - b);
    const heavy = component.flatMap((atom) => heavyPartners(molecule, atom));
    const onMetal = heavy.some((atom) => isMetalAtomicNumber(molecule.getAtomicNo(atom)));
    if (heavy.length > 0) shared.push(...protium.filter((atom) => onMetal || heavyPartners(molecule, atom).length !== 1));
    else if (component.length > 1 && protium.length > 0) hydrogenOnly.push(protium);
  }
  return { shared, hydrogenOnly };
}

function partners(molecule: OCL.Molecule, atom: number): number[] {
  return Array.from({ length: molecule.getAllConnAtomsPlusMetalBonds(atom) }, (_, connection) => molecule.getConnAtom(atom, connection));
}

function heavyPartners(molecule: OCL.Molecule, atom: number): number[] {
  return [...new Set(partners(molecule, atom).filter((partner) => molecule.getAtomicNo(partner) !== 1))];
}

function isProtium(molecule: OCL.Molecule, atom: number): boolean {
  return molecule.getAtomicNo(atom) === 1 && molecule.getAtomMass(atom) !== 2 && molecule.getAtomMass(atom) !== 3;
}

function inventedCarbonylProtonHosts(molecule: OCL.Molecule, context: ProductionLookupContext): Set<number> {
  return new Set(context.protonClasses.flatMap((atoms) => atoms.filter((atom) =>
    molecule.getAtomicNo(atom) === 6 && classifyTypicalShiftAtom(molecule, atom, "13C").startsWith("metal-CO/")
  )));
}

function typicalResonance(
  atoms: readonly number[],
  estimate: TypicalShiftEstimate,
  metalBound: boolean,
  counts: readonly number[]
): NmrResonance {
  const nucleus = estimate.nucleus;
  const element = nucleus === "1H" ? "H" : nucleus === "13C" ? "C" : nucleus === "31P" ? "P" : "F";
  const prefix = nucleus === "1H" ? "h" : nucleus === "13C" ? "c" : nucleus === "31P" ? "p" : "f";
  return {
    id: `${prefix}-typ-${Math.min(...atoms)}`,
    nucleus,
    source: "typical-estimate",
    method: "Typical estimate",
    deltaPpm: Math.round(estimate.positionPpm * 100) / 100,
    range: { lowPpm: estimate.lowPpm, highPpm: estimate.highPpm },
    basis: estimate.basis,
    estimateSource: estimate.source,
    estimateRule: estimate.rule,
    estimateKind: estimate.kind,
    atomRefs: atoms.map((atom, index) => ({ sourceAtomIndex: atom, element, equivalentCount: counts[index] })),
    equivalentNuclei: counts.reduce((sum, count) => sum + count, 0),
    evidence: {
      method: "typical-estimated",
      estimator: {
        id: TYPICAL_ESTIMATOR_ID,
        version: "1",
        method: `${estimate.rule}: ${estimate.kind}`
      }
    },
    flags: [TYPICAL_ESTIMATE_FLAG, ...(metalBound ? [METAL_BOUND_ESTIMATE_FLAG] : [])]
  };
}

/** ¹H on a host: neither D nor T. */
function protiumCount(molecule: OCL.Molecule, host: number): number {
  let tritium = 0;
  for (let connection = 0; connection < molecule.getAllConnAtoms(host); connection += 1) {
    const neighbor = molecule.getConnAtom(host, connection);
    if (molecule.getAtomicNo(neighbor) === 1 && molecule.getAtomMass(neighbor) === 3) tritium += 1;
  }
  return Math.max(0, protonCount(molecule, host) - tritium);
}
