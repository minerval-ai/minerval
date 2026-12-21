import Link from "next/link";
import type { Metadata } from "next";
import { fetchGraphGate, type GraphGate } from "../../../lib/your-graph";
import { PageHead } from "@/components/PageHead";
import { myGraphs } from "../graph/load";
import { Boundary, GraphName } from "../graph/sections";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Boundaries · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// The boundary between a private graph and the public graph
// (docs/private-graphs.md, "What leaves a graph"): whether the wording of
// new nodes is offered, who decides, the waiting time, and the policy the
// Redactor works under, which the graph's administrators change here.
export default async function BoundaryPage() {
  const { externalId, graphs } = await myGraphs("/home/boundary");
  if (graphs.length === 0) return <None title="Boundaries" />;
  const gates = await Promise.all(graphs.map((g) => fetchGraphGate(externalId, g.id).catch(() => null as GraphGate | null)));
  return (
    <div className="col">
      <PageHead title="Boundary to the public graph" lede="What is filed in your graph is read only by those who read it. These settings say what leaves it." />
      {graphs.map((g, i) => (
        <div key={g.id}>
          <GraphName graph={g} several={graphs.length > 1} />
          {gates[i] ? <Boundary graph={g} gate={gates[i]!} /> : <p className={styles.note}>Its gate could not be read just now. Try again in a moment.</p>}
        </div>
      ))}
      <section className={styles.section} id="reaches">
        <div className={styles.sectionHead}>
          <h2>Who else its text reaches</h2>
        </div>
        <p className={styles.note}>
          The model providers and outside services ticked for each label are sent its text when the graph&rsquo;s agents
          work on it. <Link href="/home/graph">Labels and people</Link>
        </p>
      </section>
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
