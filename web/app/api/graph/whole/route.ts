import { NextResponse } from "next/server";
import { loadWholeGraph } from "@/lib/graph-data";

// BFF endpoint for the home page's map: the whole graph as /graph draws it
// (docs/graph-view.md), read as the reader. Fetched once the home page is up,
// so the map's data (about a megabyte on the public graph) is not in its HTML.
export async function GET() {
  const { layout, edges, tags, failed } = await loadWholeGraph(null);
  return NextResponse.json({ layout, edges, tags, failed }, { headers: { "cache-control": "no-store" } });
}
