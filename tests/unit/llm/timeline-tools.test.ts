// A timeline's Steward has the list's tools under its own names (#1357), with
// a span in place of an ordering and fields, and each entry's date.
import { describe, it, expect } from "vitest";
import { getListToolDefinitions, LIST_TOOL_NAMES, executeListTool } from "../../../src/llm/tools/list-tools.js";
import { compareTimelineDates, timelineDateParts } from "../../../src/schemas/kinds.js";

describe("timeline tools", () => {
  it("are the list's under their own names", () => {
    const names = getListToolDefinitions("timeline").map((t) => t.name);
    expect(names).toEqual(["restate_timeline_spec", "write_timeline_entry", "remove_timeline_entry", "update_timeline_assessment"]);
    for (const n of names) expect(LIST_TOOL_NAMES.has(n)).toBe(true);
    const spec = getListToolDefinitions("timeline")[0]!.input_schema.properties as Record<string, unknown>;
    expect(Object.keys(spec)).toContain("span");
    expect(Object.keys(spec)).not.toContain("ordering");
    const entry = getListToolDefinitions("timeline")[1]!.input_schema;
    expect(entry.required).toContain("starts_on");
    expect(Object.keys(entry.properties as object)).not.toContain("fields");
  });

  it("leave a list's tools as they were", () => {
    const entry = getListToolDefinitions("list")[1]!.input_schema;
    expect(Object.keys(entry.properties as object)).not.toContain("starts_on");
    expect(getListToolDefinitions().map((t) => t.name)).toEqual([
      "restate_list_spec", "write_list_entry", "remove_list_entry", "update_list_assessment",
    ]);
  });

  it("refuse the other kind's tool on a node", async () => {
    const out = await executeListTool("write_timeline_entry", { note: "n", starts_on: "1918" }, { claimId: "x", subtype: "list" });
    expect(JSON.parse(out!).success).toBe(false);
  });

  it("compare dates by year, month and day, the coarser first", () => {
    expect(timelineDateParts("1918-13")).toBeNull();
    expect(timelineDateParts("-0490")).toEqual([-490, 0, 0]);
    const sorted = ["1918-09-28", "1916", "1918-03", "1918", "-0490", "1918-03-04"].sort(compareTimelineDates);
    expect(sorted).toEqual(["-0490", "1916", "1918", "1918-03", "1918-03-04", "1918-09-28"]);
  });
});
