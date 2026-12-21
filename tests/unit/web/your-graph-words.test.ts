// The words of the signed-in home (web/lib/your-graph-words.ts).
import { describe, it, expect } from "vitest";
import {
  additionHref,
  additionTitle,
  changeLine,
  holdingLine,
  labelWord,
  type YourGraphAddition,
  type YourGraphChange,
  type YourGraphView,
} from "../../../web/lib/your-graph-words";

const empty: YourGraphView = {
  may_make_graph: true,
  graphs: [],
  added: { nodes: 0, sources: 0, contributions: 0, pending: 0 },
  recent: [],
  material: [],
  changes: { since: "2026-11-19T00:00:00.000Z", following: 0, changes: [], has_more: false },
  connections: { api_keys: [], apps: [] },
};

const withGraph: YourGraphView = {
  ...empty,
  may_make_graph: false,
  graphs: [
    {
      id: "g1",
      owner: { id: "a1", display_name: "priya", kind: "person" },
      you_administer: true,
      labels: [
        { name: "gabc-0", local_name: "base", description: "", is_base: true, nodes: 1, sources: 2 },
        { name: "gabc-1f", local_name: "contracts", description: "", is_base: false, nodes: 0, sources: 0 },
      ],
    },
    {
      id: "g2",
      owner: { id: "o1", display_name: "Acme", kind: "organization" },
      you_administer: false,
      labels: [{ name: "gdef-0", local_name: "base", description: "", is_base: true, nodes: 0, sources: 0 }],
    },
  ],
  added: { nodes: 3, sources: 2, contributions: 1, pending: 1 },
};

const change = (over: Partial<YourGraphChange>): YourGraphChange => ({
  change_id: "c",
  at: "2026-12-01T00:00:00.000Z",
  claim_id: "n",
  claim_text: "A claim.",
  kind: "status_changed",
  status: "supported",
  prev_status: null,
  credence: null,
  prev_credence: null,
  page_url: "",
  ...over,
});

const addition = (over: Partial<YourGraphAddition>): YourGraphAddition => ({
  contribution_id: "k",
  kind: "evidence",
  claim_id: null,
  claim_text: null,
  source_id: null,
  source_title: null,
  source_url: null,
  review_status: "pending",
  label: "public",
  submitted_at: "2026-12-01T00:00:00.000Z",
  ...over,
});

describe("the home's opening line", () => {
  it("says what a person with nothing in the graph will find here", () => {
    expect(holdingLine(empty)).toMatch(/^Nothing of yours is in the graph yet\./);
  });

  it("counts what was added, what only the private graph's people read, and what waits", () => {
    expect(holdingLine(withGraph)).toBe(
      "You have proposed 3 nodes, filed 2 sources and made 1 contribution. 1 node and 2 sources are read only inside your private graphs. 1 addition awaits review."
    );
    expect(holdingLine({ ...empty, added: { nodes: 0, sources: 1, contributions: 0, pending: 0 } })).toBe("You have filed 1 source.");
  });
});

describe("where a row is read", () => {
  it("names the public graph, the person's own graph and an organization's", () => {
    expect(labelWord("public", withGraph)).toBe("Public graph");
    expect(labelWord("gabc-0", withGraph)).toBe("Only you");
    expect(labelWord("gabc-1f", withGraph)).toBe("Only you · contracts");
    expect(labelWord("gdef-0", withGraph)).toBe("Acme");
    expect(labelWord("gzzz-0", withGraph)).toBe("Private");
  });
});

describe("a change, in a line", () => {
  it("gives the verdict's move, the credence's, a first verdict, or the change's own summary", () => {
    expect(changeLine(change({ prev_status: "inconclusive" }))).toBe("Inconclusive → Supported");
    expect(changeLine(change({ prev_status: "supported", credence: 0.8, prev_credence: 0.6 }))).toBe("Supported · 60% → 80%");
    expect(changeLine(change({}))).toBe("First assessed: Supported");
    expect(changeLine(change({ summary: "A lookout flagged it" }))).toBe("A lookout flagged it");
  });
});

describe("an addition", () => {
  it("links to its node, to its source once admitted, and to its own record until then", () => {
    expect(additionHref(addition({ claim_id: "n1" }))).toBe("/claims/n1");
    expect(additionHref(addition({ source_id: "s1", review_status: "accepted" }))).toBe("/sources/s1");
    expect(additionHref(addition({ source_id: "s1" }))).toBe("/contributions/k");
    expect(additionTitle(addition({ source_title: "A memo" }))).toBe("A memo");
    expect(additionTitle(addition({ kind: "propose_claim" }))).toBe("Claim proposed");
  });
});
