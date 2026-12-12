import { describe, expect, it } from "vitest";

import { NMR_PLUGIN_CAPABILITIES } from "../index";
import { DIASTEREOTOPIC_SPLIT_CAPABILITY } from "../providers/diastereotopic";

describe("NMR plugin capabilities", () => {
  it("advertises the CLI compatibility contract", () => {
    expect(NMR_PLUGIN_CAPABILITIES).toEqual([
      "constitutional-equivalence-grouping",
      "diastereotopic-disclosure",
      "truthful-spectrum-caption",
      "diastereotopic-split-estimate"
    ]);
  });

  it("advertises the diastereotopic split beside the disclosure, under the split module's own marker", () => {
    expect(NMR_PLUGIN_CAPABILITIES).toContain(DIASTEREOTOPIC_SPLIT_CAPABILITY);
    expect(NMR_PLUGIN_CAPABILITIES).toContain("diastereotopic-disclosure");
  });
});
