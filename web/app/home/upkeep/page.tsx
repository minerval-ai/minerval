import Link from "next/link";
import type { Metadata } from "next";
import { fetchGraphUpkeep, type GraphUpkeep } from "../../../lib/your-graph";
import { PageHead } from "@/components/PageHead";
import { myGraphs } from "../graph/load";
import { GraphName, Kept } from "../graph/sections";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Upkeep · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// The mandate that keeps each private graph assessed
// (docs/private-graphs.md, "Keeping a graph assessed"): what is in it, its
// pace and its lookouts, and for whoever pays, putting owls in.
export default async function UpkeepPage() {
  const { externalId, graphs } = await myGraphs("/home/upkeep");
  if (graphs.length === 0) return <None title="Upkeep" />;
  const upkeeps = await Promise.all(graphs.map((g) => fetchGraphUpkeep(externalId, g.id).catch(() => null as GraphUpkeep | null)));
  return (
    <div className="col">
      <PageHead title="Upkeep" lede="What keeps your graph assessed after its sources are read, and what that has cost." />
      {graphs.map((g, i) => (
        <div key={g.id}>
          <GraphName graph={g} several={graphs.length > 1} />
          {upkeeps[i] ? <Kept graph={g} upkeep={upkeeps[i]!} /> : <p className={styles.note}>Its upkeep could not be read just now. Try again in a moment.</p>}
        </div>
      ))}
    </div>
  );
}

function None({ title }: { title: string }) {
  return (
    <div className="col">
      <PageHead title={title} lede="You have no private graph. One is made the first time you file something for only you to read." />
      <p className={styles.note}>
        <Link href="/home#material">Add material</Link>
      </p>
    </div>
  );
}
