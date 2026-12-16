import { describe, it, expect } from "vitest";

// The curated investigations named on the home page's coverage line (#246).
import { TERRITORIES, territoryHref } from "../../../web/lib/territories";

describe("territories", () => {
  it("keys and anchors are unique", () => {
    expect(new Set(TERRITORIES.map((t) => t.key)).size).toBe(TERRITORIES.length);
    expect(new Set(TERRITORIES.map((t) => t.anchorId)).size).toBe(TERRITORIES.length);
  });

  it("every card has a question to show: its own line, or a question anchor", () => {
    for (const t of TERRITORIES) expect(Boolean(t.question) || t.anchorKind === "question").toBe(true);
  });

  it("an anchored investigation opens its map", () => {
    expect(territoryHref(TERRITORIES[0])).toBe(`/claims/${TERRITORIES[0].anchorId}/map`);
  });
});
