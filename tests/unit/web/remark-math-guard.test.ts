import { describe, it, expect } from "vitest";

// What a document's page makes of remark-math's reading (web/app/ask/prose.tsx,
// with math on): money stays money, and a formula that is a paragraph of its
// own is displayed. The trees are remark-math's, built by hand.
import { remarkMathGuard } from "../../../web/lib/remark-math-guard";

type N = { type: string; value?: string; children?: N[]; position?: { start: { offset: number }; end: { offset: number } } };

/** A paragraph of `doc` with the given spans (exact substrings) read as inline math. */
function paragraph(doc: string, spans: string[]): N {
  const children: N[] = [];
  let at = 0;
  for (const span of spans) {
    const from = doc.indexOf(span, at);
    if (from > at) children.push({ type: "text", value: doc.slice(at, from) });
    const dollars = span.startsWith("$$") ? 2 : 1;
    children.push({
      type: "inlineMath",
      value: span.slice(dollars, -dollars),
      position: { start: { offset: from }, end: { offset: from + span.length } },
    });
    at = from + span.length;
  }
  if (at < doc.length) children.push({ type: "text", value: doc.slice(at) });
  return { type: "paragraph", children, position: { start: { offset: 0 }, end: { offset: doc.length } } };
}

function guard(doc: string, spans: string[]): N {
  const tree: N = { type: "root", children: [paragraph(doc, spans)] };
  remarkMathGuard()(tree as never, { value: doc });
  return tree.children![0]!;
}

describe("remarkMathGuard", () => {
  it("keeps math that reads as math", () => {
    const p = guard(String.raw`with probability $n/(n+1)$ over $\mathcal{D}$.`, ["$n/(n+1)$", String.raw`$\mathcal{D}$`]);
    expect(p.children!.filter((c) => c.type === "inlineMath")).toHaveLength(2);
  });

  it("gives dollar amounts back as the text they were", () => {
    for (const [doc, span] of [
      ["Costs $5 and $10 here.", "$5 and $"],
      ["It costs $5. Later, $10 more.", "$5. Later, $"],
      ["From $ 3$ up.", "$ 3$"],
    ] as const) {
      const p = guard(doc, [span]);
      expect(p).toMatchObject({ type: "paragraph", children: [{ type: "text", value: doc }] });
    }
  });

  it("displays a $$ formula that is a paragraph of its own", () => {
    const doc = String.raw`$$\frac{1-\gamma}{\gamma}$$`;
    expect(guard(doc, [doc])).toMatchObject({ type: "math", value: String.raw`\frac{1-\gamma}{\gamma}` });
  });

  it("keeps $$ inside a sentence inline", () => {
    const p = guard("the value $$x^2$$ here", ["$$x^2$$"]);
    expect(p.type).toBe("paragraph");
    expect(p.children!.map((c) => c.type)).toEqual(["text", "inlineMath", "text"]);
  });
});
