// Two corrections to what remark-math makes of a document, run after it.
//
// A dollar sign in prose is usually money, and remark-math pairs any two:
// "costs $5 and $10" becomes a formula "5 and ". The guard applies Pandoc's
// rule to single-dollar math: the opening $ is not followed by a space, the
// closing $ is not preceded by one and not followed by a digit. A pair that
// fails it goes back to the text it was written as.
//
// remark-math reads "$$…$$" in a paragraph as inline math; a paragraph that
// holds nothing else is displayed, as a writer who put it on its own line meant.

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: unknown;
}

function source(node: MdNode, doc: string): string | null {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  return from === undefined || to === undefined ? null : doc.slice(from, to);
}

/** Whether a single-dollar span, as written with its dollars, reads as money rather than math. */
function isMoney(written: string, after: string): boolean {
  const inner = written.slice(1, -1);
  return /^\s/.test(inner) || /\s$/.test(inner) || /^\d/.test(after);
}

function fix(parent: MdNode, doc: string): void {
  const kids = parent.children;
  if (!kids) return;
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i]!;
    if (node.type === "inlineMath") {
      const written = source(node, doc);
      if (written && written.startsWith("$") && !written.startsWith("$$")) {
        const end = node.position!.end.offset!;
        if (isMoney(written, doc.slice(end, end + 1))) {
          kids[i] = { type: "text", value: written };
        }
      }
      continue;
    }
    if (node.type === "paragraph") {
      const inner = (node.children ?? []).filter((c) => !(c.type === "text" && !c.value?.trim()));
      const only = inner.length === 1 ? inner[0]! : null;
      if (only?.type === "inlineMath" && source(only, doc)?.startsWith("$$")) {
        const value = only.value ?? "";
        // As remark-math builds a block of math: how it becomes HTML is in its data.
        kids[i] = {
          type: "math",
          value,
          position: node.position,
          data: {
            hName: "pre",
            hChildren: [
              {
                type: "element",
                tagName: "code",
                properties: { className: ["language-math", "math-display"] },
                children: [{ type: "text", value }],
              },
            ],
          },
        };
        continue;
      }
    }
    fix(node, doc);
  }
  // Text nodes restored side by side are joined, so the prose reads as one run.
  for (let i = kids.length - 1; i > 0; i--) {
    const a = kids[i - 1]!;
    const b = kids[i]!;
    if (a.type === "text" && b.type === "text" && !a.data && !b.data) {
      a.value = (a.value ?? "") + (b.value ?? "");
      kids.splice(i, 1);
    }
  }
}

/** A remark plugin, to run after remark-math. */
export function remarkMathGuard() {
  return (tree: MdNode, file: { value?: unknown }) => {
    fix(tree, String(file.value ?? ""));
  };
}
