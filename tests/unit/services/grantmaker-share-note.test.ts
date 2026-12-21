/**
 * What a Grantmaker pass with a share of its own is told about it: a
 * decomposition's tenth, and a passage's fifth (text-mandate-service.ts).
 */
import { describe, it, expect } from "vitest";
import { grantmakerShareNote } from "../../../src/services/claim-mandate-service.js";
import { textMandateText } from "../../../src/services/text-mandate-service.js";

describe("the Grantmaker's share", () => {
  it("tells a decomposition's planning pass of its tenth and the opening pass on the claim", () => {
    const note = grantmakerShareNote(2, 2, "planning", "deep_decomposition");
    expect(note).toContain("a decomposition a reader bought on one claim");
    expect(note).toContain("a tenth of its budget");
    expect(note).toContain("the plan always opens with a fresh pass on the claim");
  });

  it("tells a passage's planning pass of its fifth, the passage in the notes, and where proposing happens", () => {
    const note = grantmakerShareNote(2, 1.5, "planning", "assess_text");
    expect(note).toContain("to assess the claims of one passage, given in its notes");
    expect(note).toContain("a fifth of its budget");
    expect(note).toContain("1.5 owls of that share are left");
    expect(note).toContain("submit_contribution");
    expect(note).not.toContain("fresh pass on the claim");
  });

  it("does not tell a passage's review pass that it cannot contribute", () => {
    const note = grantmakerShareNote(2, 1, "review", "assess_text");
    expect(note).not.toContain("contributes nothing");
  });
});

describe("a passage's mandate words", () => {
  it("quotes the opening in the title, holds the passage in the notes and nothing else of the funder's", () => {
    const text = "  First line.\n\nSecond   line " + "x".repeat(200);
    const words = textMandateText(text, 12);
    expect(words.title.startsWith('Assess the claims of a passage: "First line. Second line x')).toBe(true);
    expect(words.title.endsWith('..."')).toBe(true);
    expect(words.objective).toContain("within 12 owls");
    expect(words.objective).toContain("not followed");
    expect(words.notes).toBe(`The passage, as submitted:\n\n${text}`);
  });
});
