import { NextRequest, NextResponse } from "next/server";
import { auth } from "../../../../../../auth";
import { accountApiConfigured, proposeArtifactIntake, AccountApiError } from "../../../../../../lib/account-api";
import { gettingOwlsFor } from "../../../../../../lib/load-owl-source";

// A model or an artifact of no recurring kind proposed from a saved page
// (constitution §II.6, #1324), under a specification the proposer writes.
// Nothing is minted here: the proposal goes to the Contribution Reviewer and,
// accepted, through the Matcher. The page's text goes with it as material
// the artifact's Steward reads as a source; everything the artifact says is
// the Steward's, written when it assesses it.

export const runtime = "nodejs";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  if (!session?.externalId) {
    return NextResponse.json({ error: "Proposing an artifact requires signing in.", code: "SIGN_IN" }, { status: 401 });
  }
  if (!accountApiConfigured()) {
    return NextResponse.json({ error: "This deployment is not connected to a Minerval API." }, { status: 503 });
  }
  let body: { subtype?: string; specification?: string; label?: string; assess?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  const subtype = body.subtype === "model" || body.subtype === "other" ? body.subtype : null;
  const specification = (body.specification ?? "").trim();
  if (!subtype) return NextResponse.json({ error: "Say whether it is a model or another artifact." }, { status: 400 });
  if (!specification || specification.length > 2000) {
    return NextResponse.json(
      { error: "Say what the artifact is for and what it covers, in up to 2,000 characters." },
      { status: 400 }
    );
  }
  try {
    const contribution = await proposeArtifactIntake(session.externalId, {
      subtype,
      specification,
      pageId: id,
      ...(typeof body.label === "string" && body.label ? { label: body.label } : {}),
      ...(body.assess === false ? { assess: false } : {}),
    });
    return NextResponse.json({ contribution }, { status: 202 });
  } catch (err) {
    if (err instanceof AccountApiError) {
      if (err.code === "INSUFFICIENT_OWLS") {
        const gettingOwls = await gettingOwlsFor(session.externalId);
        return NextResponse.json(
          {
            error: `Proposing an artifact holds owls while its first pass runs, and your balance cannot cover it; the unused part comes back when the run finishes. ${gettingOwls}`,
            code: err.code,
          },
          { status: 402 }
        );
      }
      if (err.status < 500) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
      return NextResponse.json({ error: "The proposal could not be submitted. Please try again later." }, { status: 502 });
    }
    console.error("[minerval] artifact proposal failed:", err);
    return NextResponse.json({ error: "The proposal could not be submitted. Please try again later." }, { status: 502 });
  }
}
