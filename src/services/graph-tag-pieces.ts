/**
 * How one tag is drawn (docs/graph-view.md, "One tag"): its nodes that are
 * joined to each other within the tag, as pieces, and the ones joined to
 * nothing else in it, apart.
 *
 * A piece is a connected group of the tag's nodes, counting only the edges
 * between them. Pieces come largest first, then by the importance of their
 * most important node. Inside a piece each node has a depth: how many
 * steps down it is from a node nothing in the piece rests on, by the
 * longest way, so a parent is drawn above what it rests on. A cycle (which
 * the graph should not hold) is cut where it is met, so every node still
 * gets a depth.
 */

export interface PieceNode {
  id: string;
  importance: number;
}

export interface PieceEdge {
  parent: string;
  child: string;
}

export interface Pieces {
  /** Each piece's nodes, most important first, with their depth. */
  pieces: Array<Array<{ id: string; depth: number }>>;
  /** The nodes joined to nothing else in the tag, most important first. */
  alone: string[];
}

export function tagPieces(nodes: readonly PieceNode[], edges: readonly PieceEdge[]): Pieces {
  const importance = new Map(nodes.map((n) => [n.id, n.importance]));
  const order = (a: string, b: string) =>
    (importance.get(b) ?? 0) - (importance.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  const inside = edges.filter((e) => e.parent !== e.child && importance.has(e.parent) && importance.has(e.child));
  const linked = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  for (const e of inside) {
    (linked.get(e.parent) ?? linked.set(e.parent, new Set()).get(e.parent)!).add(e.child);
    (linked.get(e.child) ?? linked.set(e.child, new Set()).get(e.child)!).add(e.parent);
    (children.get(e.parent) ?? children.set(e.parent, new Set()).get(e.parent)!).add(e.child);
  }

  const seen = new Set<string>();
  const groups: string[][] = [];
  const alone: string[] = [];
  for (const n of [...nodes].map((x) => x.id).sort(order)) {
    if (seen.has(n)) continue;
    if (!linked.has(n)) {
      seen.add(n);
      alone.push(n);
      continue;
    }
    const group: string[] = [];
    const stack = [n];
    seen.add(n);
    while (stack.length > 0) {
      const at = stack.pop()!;
      group.push(at);
      for (const next of linked.get(at) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    groups.push(group.sort(order));
  }
  groups.sort((a, b) => b.length - a.length || order(a[0]!, b[0]!));

  const pieces = groups.map((group) => {
    const members = new Set(group);
    const hasParent = new Set<string>();
    for (const p of group) for (const c of children.get(p) ?? []) if (members.has(c)) hasParent.add(c);
    const depth = new Map<string, number>();
    // Longest way down from each top, cutting a cycle where it is met.
    const visit = (id: string, d: number, path: Set<string>) => {
      if (path.has(id)) return;
      if ((depth.get(id) ?? -1) >= d) return;
      depth.set(id, d);
      path.add(id);
      for (const c of children.get(id) ?? []) if (members.has(c)) visit(c, d + 1, path);
      path.delete(id);
    };
    const tops = group.filter((id) => !hasParent.has(id));
    for (const top of tops.length > 0 ? tops : [group[0]!]) visit(top, 0, new Set());
    for (const id of group) if (!depth.has(id)) visit(id, 0, new Set());
    return group.map((id) => ({ id, depth: depth.get(id) ?? 0 }));
  });

  return { pieces, alone };
}
