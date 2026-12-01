/**
 * Health counts who holds read and open-raw-sources at each label, and says
 * "Nobody reads at X" where nobody does. A label every member reads with no
 * grant (src/labels.ts, isMemberLabel) is not counted: no grant there is no gap.
 */
import { afterEach, describe, expect, it } from "vitest";
import { noteLabelLayers, resetLabelLayers } from "../../../src/labels.js";
import { labelsAGrantOpens } from "../../../src/services/setup-checklist-service.js";

describe("the labels Health counts grants at", () => {
  afterEach(() => resetLabelLayers());

  it("leaves out the public graph's on a deployment that was never split", () => {
    expect(labelsAGrantOpens(["public", "board"])).toEqual(["board"]);
  });

  it("leaves out what was published and the base label on a split deployment", () => {
    noteLabelLayers([
      { name: "members", layer: "base" },
      { name: "published", layer: "published" },
      { name: "public", layer: "public_graph" },
      { name: "board", layer: null },
    ]);
    expect(labelsAGrantOpens(["public", "published", "members", "board"])).toEqual(["board"]);
  });
});
