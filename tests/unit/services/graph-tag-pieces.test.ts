import { describe, it, expect } from "vitest";
import { tagPieces } from "../../../src/services/graph-tag-pieces.js";

const n = (id: string, importance: number) => ({ id, importance });

describe("tagPieces", () => {
  it("puts joined nodes in pieces, largest first, and the rest alone by importance", () => {
    const { pieces, alone } = tagPieces(
      [n("a", 0.5), n("b", 0.4), n("c", 0.3), n("d", 0.9), n("e", 0.2), n("f", 0.8), n("g", 0.1)],
      [
        { parent: "a", child: "b" },
        { parent: "b", child: "c" },
        { parent: "d", child: "e" },
        // To a node outside the tag: not a join within it.
        { parent: "f", child: "outside" },
      ]
    );
    expect(pieces.map((p) => p.map((x) => x.id))).toEqual([["a", "b", "c"], ["d", "e"]]);
    expect(alone).toEqual(["f", "g"]);
  });

  it("draws a parent above what it rests on, by the longest way down", () => {
    const { pieces } = tagPieces(
      [n("top", 1), n("mid", 0.5), n("low", 0.2)],
      [
        { parent: "top", child: "mid" },
        { parent: "mid", child: "low" },
        { parent: "top", child: "low" },
      ]
    );
    const depth = Object.fromEntries(pieces[0]!.map((x) => [x.id, x.depth]));
    expect(depth).toEqual({ top: 0, mid: 1, low: 2 });
  });

  it("orders equal-sized pieces by their most important node", () => {
    const { pieces } = tagPieces(
      [n("a", 0.1), n("b", 0.1), n("c", 0.9), n("d", 0.1)],
      [{ parent: "a", child: "b" }, { parent: "c", child: "d" }]
    );
    expect(pieces[0]![0]!.id).toBe("c");
  });

  it("gives every node of a cycle a depth", () => {
    const { pieces } = tagPieces([n("a", 1), n("b", 1)], [{ parent: "a", child: "b" }, { parent: "b", child: "a" }]);
    expect(pieces[0]!.every((x) => Number.isInteger(x.depth))).toBe(true);
  });
});
