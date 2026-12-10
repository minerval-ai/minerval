import { NextResponse } from "next/server";
import { apiConfigured, fetchGraphTag } from "@/lib/api";

// BFF endpoint for the whole-graph map (/graph): the ids of a topic's nodes,
// read as the reader, so pointing at a topic lights its nodes where they
// sit. Ids only; the words come from /api/graph/cards for the node pointed at.
const MAX = 1000;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const slug = params.get("tag")?.trim();
  // Read at a label where the map is: the topic's nodes as that label's readers have them.
  const at = params.get("at")?.trim() || null;
  if (!apiConfigured() || !slug) return NextResponse.json({ ids: [] });
  try {
    const view = await fetchGraphTag(slug, MAX, at);
    return NextResponse.json({ ids: view?.nodes.map((n) => n.id) ?? [] }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ ids: [] });
  }
}
