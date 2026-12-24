/**
 * ============================================================================================
 *  HAND-SET TYPICAL SHIFTS. These nine lines are set by hand, not computed from any data set.
 *  The owner may change them. Nothing else in the plugin is hand-set this way; every other
 *  typical shift comes from typical-shifts.json (scripts/typical-shifts.ts).
 * ============================================================================================
 *
 * Kinds (classifyAtom.ts):
 * - `metal-CO/terminal` and `metal-CO/bridging` (¹³C): a carbon bonded to one oxygen by a double or
 *   triple bond (C=O, C#O or [C-]#[O+]), with no drawn hydrogen and only metals besides; one metal
 *   is terminal, two or more bridging.
 * - `on-metal` (¹H): a hydrogen on a metal or any drawn H in a hydrogen component bonded to a metal,
 *   including a bridge shared with a non-metal atom.
 * - `metal-ring/five-iron`, `metal-ring/five` and `metal-ring/six` (¹³C and ¹H): an all-carbon ring
 *   of the named size whose every atom is bonded to the same transition metal, iron singled out for
 *   the five-membered ring; the ¹H is on a qualifying ring carbon.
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
      positionPpm: 260,
      lowPpm: 230,
      highPpm: 290,
      rule: "middle of the range",
      source: "Wikipedia, Metal carbonyl, gives 230 to 280 (as cited there: Elschenbroich, Organometallics); diiron compounds in doi 10.1039/DT9740002398 give 273 to 282; the range here is widened"
    },
    "metal-ring/five-iron": {
      positionPpm: 69,
      lowPpm: 60,
      highPpm: 110,
      rule: "typical of ferrocene compounds, wide range",
      source: "ferrocenyl compounds in doi 10.3390/ph19111756 (13C 67 to 69, 1H 4.0 to 4.1); the range here is widened"
    },
    "metal-ring/five": {
      positionPpm: 87.5,
      lowPpm: 60,
      highPpm: 125,
      rule: "middle of the source's range",
      source: "Organometallic HyperTextbook gives 13C 80 to 95 and 1H 4.0 to 5.5; the range here is widened"
    },
    "metal-ring/six": {
      positionPpm: 87,
      lowPpm: 70,
      highPpm: 115,
      rule: "typical of ruthenium arene compounds, wide range",
      source: "ruthenium p-cymene compounds in doi 10.3390/ph19111756 (13C 86 to 88, 1H 5.8); the range here is widened"
    }
  },
  "1H": {
    "on-metal": {
      positionPpm: -17.5,
      lowPpm: -60,
      highPpm: 25,
      rule: "middle of the range",
      source: "Organometallic HyperTextbook"
    },
    "metal-ring/five-iron": {
      positionPpm: 4.2,
      lowPpm: 3.5,
      highPpm: 5.5,
      rule: "typical of ferrocene compounds, wide range",
      source: "ferrocenyl compounds in doi 10.3390/ph19111756 (13C 67 to 69, 1H 4.0 to 4.1); the range here is widened"
    },
    "metal-ring/five": {
      positionPpm: 4.8,
      lowPpm: 3.5,
      highPpm: 7,
      rule: "middle of the source's range",
      source: "Organometallic HyperTextbook gives 13C 80 to 95 and 1H 4.0 to 5.5; the range here is widened"
    },
    "metal-ring/six": {
      positionPpm: 5.8,
      lowPpm: 4,
      highPpm: 7,
      rule: "typical of ruthenium arene compounds, wide range",
      source: "ruthenium p-cymene compounds in doi 10.3390/ph19111756 (13C 86 to 88, 1H 5.8); the range here is widened"
    }
  }
} as const satisfies Record<string, Record<string, HandSetShift>>;
