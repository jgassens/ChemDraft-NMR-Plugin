/**
 * ============================================================================================
 *  HAND-SET TYPICAL SHIFTS. These three lines are set by hand, not computed from any data set.
 *  The owner may change them. Nothing else in the plugin is hand-set this way; every other
 *  typical shift comes from typical-shifts.json (scripts/typical-shifts.ts).
 * ============================================================================================
 *
 * Kinds (classifyAtom.ts):
 * - `metal-CO/terminal` and `metal-CO/bridging` (¹³C): a carbon bonded to one oxygen by a double or
 *   triple bond (C=O, C#O or [C-]#[O+]), with no drawn hydrogen and only metals besides; one metal
 *   is terminal, two or more bridging.
 * - `on-metal` (¹H): a hydrogen on a metal, a drawn H whose host atom is the metal, or a drawn H
 *   bridging two or more metals.
 */

export interface HandSetShift {
  positionPpm: number;
  lowPpm: number;
  highPpm: number;
  /** How the position was chosen. */
  rule: string;
  /** Where the numbers come from; absent when no source is named. */
  source?: string;
}

export const HAND_SET_SHIFTS = {
  "13C": {
    "metal-CO/terminal": {
      positionPpm: 200,
      lowPpm: 150,
      highPpm: 250,
      rule: "middle of the range",
      source: "Organometallic HyperTextbook gives 180 to 250; the range here is widened"
    },
    "metal-CO/bridging": {
      positionPpm: 255,
      lowPpm: 230,
      highPpm: 280,
      rule: "wide estimate"
    }
  },
  "1H": {
    "on-metal": {
      positionPpm: -17.5,
      lowPpm: -60,
      highPpm: 25,
      rule: "middle of the range",
      source: "Organometallic HyperTextbook"
    }
  }
} as const satisfies Record<string, Record<string, HandSetShift>>;
