import { describe, expect, it } from "vitest";
import { parseProse, proseText } from "../../../extension/lib/prose";

describe("parseProse", () => {
  it("turns record references into links to their pages", () => {
    const parts = parseProse(
      "The claim rests on [[source:c2a6c9a3-e453-4cf1-b4c2-3d9cf9ecb20f|The Washington Post's story]] by its correspondent."
    );
    expect(parts).toEqual([
      { kind: "text", text: "The claim rests on " },
      {
        kind: "link",
        text: "The Washington Post's story",
        path: "/sources/c2a6c9a3-e453-4cf1-b4c2-3d9cf9ecb20f",
      },
      { kind: "text", text: " by its correspondent." },
    ]);
  });

  it("links claims and arguments, and names a claim given no phrase", () => {
    expect(parseProse("See [[claim:abc]] and [[argument:def|this]].")).toEqual([
      { kind: "text", text: "See " },
      { kind: "link", text: "a claim", path: "/claims/abc" },
      { kind: "text", text: " and " },
      { kind: "link", text: "this", path: "/arguments/def" },
      { kind: "text", text: "." },
    ]);
  });

  it("passes plain prose through", () => {
    expect(parseProse("Nothing to link.")).toEqual([{ kind: "text", text: "Nothing to link." }]);
  });

  it("cuts by what a reader sees, never inside a reference", () => {
    const text = proseText("Rests on [[source:0123456789abcdef|a long report]] and more", 14);
    expect(text).toBe("Rests on a lon…");
    expect(text).not.toContain("[[");
  });
});
