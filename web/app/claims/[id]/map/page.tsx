import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { loadClaim, loadFeatures } from "@/lib/data";
import { mergedRedirectPath } from "@/lib/merged";
import { GraphView } from "@/components/graph/GraphView";
import { GraphUnread } from "@/components/GraphUnread";
import { PageHead } from "@/components/PageHead";

// The claim map (issue #79): /claims/:id/map is a sibling VIEW of /claims/:id,
// not a separate feature — the same address seen as structure instead of prose.
// Orientation happens here; investigation happens on the claim page.

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const { detail } = await loadClaim(id);
  if (!detail) return { title: "Claim map · Minerval" };
  const text = detail.claim.text;
  return {
    title: `${text.length > 80 ? `${text.slice(0, 77)}…` : text} · map · Minerval`,
    description: `The claim graph around: ${text}`,
  };
}

export default async function ClaimMapPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { detail, source, failed } = await loadClaim(id);
  if (failed) return <GraphUnread />;
  // A merged claim's map address leads to its survivor's (#884).
  const survivorPath = mergedRedirectPath(detail, id, "/map");
  if (survivorPath) redirect(survivorPath);
  if (!detail) {
    // Same plain-language treatment as the claim page's not-found state (#195).
    return (
      <div className="col">
        <PageHead back={{ href: "/graph", label: "the graph" }} title="Claim not found." />
        {source === "fixture" ? (
          <>
            <p style={{ color: "var(--muted)" }}>
              This preview is not connected to the live graph, so only a sample claim is
              available.
            </p>
            <p><Link href="/claims/inflation-2022/map">→ open the sample claim as a map</Link></p>
          </>
        ) : (
          <>
            <p style={{ color: "var(--muted)" }}>
              There is no claim at this address. The link may be mistyped or out of date.
            </p>
            <p><Link href="/graph">→ search the graph</Link></p>
          </>
        )}
      </div>
    );
  }
  return <GraphView initialDetail={detail} source={source} features={await loadFeatures()} />;
}
