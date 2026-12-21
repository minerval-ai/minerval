import Link from "next/link";
import type { Metadata } from "next";
import { fetchGraphLog, type GraphLogEntry } from "../../../lib/your-graph";
import { PageHead } from "@/components/PageHead";
import { myGraphs } from "../graph/load";
import { Elsewhere, GraphName, Log } from "../graph/sections";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Activity log · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// A private graph's own log, and the graph as a file, for its
// administrators (docs/private-graphs.md, "Taking a graph elsewhere").
export default async function LogPage() {
  const { externalId, graphs } = await myGraphs("/home/log");
  if (graphs.length === 0) return <None title="Activity log" />;
  const logs = await Promise.all(
    graphs.map((g) => (g.you_administer ? fetchGraphLog(externalId, g.id).catch(() => [] as GraphLogEntry[]) : Promise.resolve(null)))
  );
  return (
    <div className="col">
      <PageHead title="Activity log" lede="Every change to who reads your graph, what it is sent to and what leaves it; and the graph as a file." />
      {graphs.map((g, i) => (
        <div key={g.id}>
          <GraphName graph={g} several={graphs.length > 1} />
          {logs[i] ? (
            <>
              <Log log={logs[i]!} />
              <Elsewhere graph={g} />
            </>
          ) : (
            <p className={styles.note}>Its log and its export are its administrators&rsquo;.</p>
          )}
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
