import Link from "next/link";
import type { Metadata } from "next";
import { fetchGraphGate, type GraphGate } from "../../../lib/your-graph";
import { PageHead } from "@/components/PageHead";
import { myGraphs } from "../graph/load";
import { GraphName, Review } from "../graph/sections";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Review · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// What waits at the gates of the private graphs a person belongs to
// (docs/private-graphs.md, "What leaves a graph"): the wordings the Redactor
// asks about or a person decides, the ones in their waiting time, and where
// each earlier one went. A graph's administrators decide here; its other
// members read where things stand.
export default async function ReviewPage() {
  const { externalId, graphs } = await myGraphs("/home/review");
  if (graphs.length === 0) return <None title="Review" />;
  const gates = await Promise.all(graphs.map((g) => fetchGraphGate(externalId, g.id).catch(() => null as GraphGate | null)));
  return (
    <div className="col">
      <PageHead
        title="Review"
        lede="The wordings your graph would propose to the public graph that wait on a person, and the ones about to go."
      />
      {graphs.map((g, i) => (
        <div key={g.id}>
          <GraphName graph={g} several={graphs.length > 1} />
          {gates[i] ? <Review graph={g} gate={gates[i]!} /> : <p className={styles.note}>Its gate could not be read just now. Try again in a moment.</p>}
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
