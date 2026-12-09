import { describe, it, expect } from "vitest";
import { neighbourWeights, placeAmong, projectNeighbours, type Neighbour } from "../../../src/services/graph-projection.js";

/** Two groups of 30: each node's neighbours are the others of its own group. */
function twoGroups(): Neighbour[][] {
  const lists: Neighbour[][] = [];
  for (let i = 0; i < 60; i++) {
    const group = i < 30 ? 0 : 30;
    const list: Neighbour[] = [];
    for (let j = group; j < group + 30 && list.length < 10; j++) {
      if (j !== i) list.push({ index: j, similarity: 0.9 - Math.abs(i - j) * 0.01 });
    }
    lists.push(list);
  }
  return lists;
}

const centre = (pts: Array<[number, number]>) => [
  pts.reduce((s, p) => s + p[0], 0) / pts.length,
  pts.reduce((s, p) => s + p[1], 0) / pts.length,
];

describe("projectNeighbours", () => {
  it("puts groups that are near in meaning near each other, and apart from the other group", () => {
    const pts = projectNeighbours(twoGroups(), { epochs: 150 });
    const a = pts.slice(0, 30);
    const b = pts.slice(30);
    const [ax, ay] = centre(a);
    const [bx, by] = centre(b);
    const between = Math.hypot(ax! - bx!, ay! - by!);
    const spread = Math.max(...a.map((p) => Math.hypot(p[0] - ax!, p[1] - ay!)));
    expect(between).toBeGreaterThan(spread);
  });

  it("gives the same layout for the same input", () => {
    expect(projectNeighbours(twoGroups(), { epochs: 30 })).toEqual(projectNeighbours(twoGroups(), { epochs: 30 }));
  });

  it("scales into the extent", () => {
    const pts = projectNeighbours(twoGroups(), { epochs: 30, extent: 500 });
    for (const [x, y] of pts) {
      expect(Math.abs(x)).toBeLessThanOrEqual(600);
      expect(Math.abs(y)).toBeLessThanOrEqual(600);
    }
  });

  it("handles none, one, and a node with no neighbours", () => {
    expect(projectNeighbours([])).toEqual([]);
    expect(projectNeighbours([[]])).toEqual([[0, 0]]);
    const pts = projectNeighbours([[{ index: 1, similarity: 0.8 }], [{ index: 0, similarity: 0.8 }], []], { epochs: 20 });
    expect(pts).toHaveLength(3);
    for (const p of pts) expect(p.every(Number.isFinite)).toBe(true);
  });
});

describe("neighbourWeights", () => {
  it("is symmetric and between 0 and 1", () => {
    const w = neighbourWeights(twoGroups());
    for (const [i, row] of w) {
      for (const [j, v] of row) {
        expect(i).toBeLessThan(j);
        expect(v).toBeGreaterThan(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("placeAmong", () => {
  it("places a node near its nearest neighbours", () => {
    const [x, y] = placeAmong("abc", [
      { x: 100, y: 100, similarity: 0.9 },
      { x: 110, y: 90, similarity: 0.85 },
      { x: -800, y: 800, similarity: 0.1 },
    ]);
    expect(Math.hypot(x - 105, y - 95)).toBeLessThan(40);
  });

  it("puts a node with no placed neighbour on a ring outside, the same place each time", () => {
    const p = placeAmong("lonely", []);
    expect(Math.hypot(p[0], p[1])).toBeGreaterThan(1000);
    expect(placeAmong("lonely", [])).toEqual(p);
  });
});
