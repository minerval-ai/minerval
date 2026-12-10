import { NextResponse } from "next/server";
import { apiConfigured, fetchClaimCards } from "@/lib/api";

// BFF endpoint for the whole-graph map's hover (/graph): the words of the
// nodes the reader points at, read as the reader, so the browser never
// talks to the backend and the map's payload carries no text.
const MAX_IDS = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: Request) {
  const ids = (new URL(req.url).searchParams.get("ids") ?? "")
    .split(",")
    .filter((id) => UUID.test(id))
    .slice(0, MAX_IDS);
  if (!apiConfigured() || ids.length === 0) return NextResponse.json({ cards: [] });
  const cards = await fetchClaimCards(ids);
  return NextResponse.json(
    { cards: [...cards.values()].map((c) => ({ id: c.id, text: c.text, kind: c.kind, status: c.assessment_status })) },
    { headers: { "cache-control": "no-store" } },
  );
}
