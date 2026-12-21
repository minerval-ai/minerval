import { NextRequest, NextResponse } from "next/server";
import { fetchSourceProgress } from "../../../../../lib/api";

// Where a source stands, for the source page and the add-a-source drawer to
// poll: its reading, and the assessment of each node it states
// (GET /sources/:source_id/progress).

export const dynamic = "force-dynamic";

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const progress = await fetchSourceProgress(id);
    if (!progress) return NextResponse.json({ error: "Source not found." }, { status: 404 });
    return NextResponse.json(progress, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "The source's progress could not be read." }, { status: 502 });
  }
}
