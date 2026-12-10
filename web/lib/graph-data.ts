import "server-only";
import { apiConfigured, fetchGraphEdges, fetchGraphLayout, fetchGraphTag, fetchGraphTags } from "./api";
import type { GraphEdges, GraphLayout, GraphTags, GraphTagView } from "./graph";

// The /graph page's reads (docs/graph-view.md). A failed read shows an
// empty map and says so, never a fixture: the map is of the live graph or
// of nothing.

export interface WholeGraphData {
  layout: GraphLayout | null;
  edges: GraphEdges | null;
  tags: GraphTags | null;
  failed: boolean;
}

/** The whole map, at a label or at everything the reader reads. A label read at that holds nothing the reader reads gives no layout. */
export async function loadWholeGraph(at?: string | null): Promise<WholeGraphData> {
  if (!apiConfigured()) return { layout: null, edges: null, tags: null, failed: false };
  try {
    const [layout, edges, tags] = await Promise.all([fetchGraphLayout(at), fetchGraphEdges(at), fetchGraphTags(at)]);
    return { layout, edges, tags, failed: false };
  } catch (err) {
    console.error("[minerval] whole graph fetch failed:", err);
    return { layout: null, edges: null, tags: null, failed: true };
  }
}

/** The tags alone, for the phone, which gets no map. */
export async function loadGraphTags(): Promise<GraphTags | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchGraphTags();
  } catch (err) {
    console.error("[minerval] graph tags fetch failed:", err);
    return null;
  }
}

export async function loadGraphTag(
  slug: string,
  limit: number,
  at?: string | null
): Promise<{ view: GraphTagView | null; failed: boolean }> {
  if (!apiConfigured()) return { view: null, failed: false };
  try {
    return { view: await fetchGraphTag(slug, limit, at), failed: false };
  } catch (err) {
    console.error(`[minerval] graph tag "${slug}" fetch failed:`, err);
    return { view: null, failed: true };
  }
}
