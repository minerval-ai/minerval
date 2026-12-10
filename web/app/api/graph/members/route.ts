import { NextResponse } from "next/server";
import { apiConfigured, fetchGraphTag } from "@/lib/api";

// BFF endpoint for the whole-graph map (/graph): the ids of a topic's nodes,
// read as the reader, so pointing at a topic lights its nodes where they
// sit. Ids only; the words come from /api/graph/cards for the node pointed at.
const MAX = 1000;

export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("tag")?.trim();
  if (!apiConfigured() || !slug) return NextResponse.json({ ids: [] });
  try {
    const view = await fetchGraphTag(slug, MAX);
    return NextResponse.json({ ids: view?.nodes.map((n) => n.id) ?? [] }, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ ids: [] });
  }
}
