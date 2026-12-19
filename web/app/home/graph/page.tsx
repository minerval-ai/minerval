import Link from "next/link";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { accountApiConfigured } from "../../../lib/account-api";
import { fmtDateLong } from "../../../lib/format";
import { fetchGraphLog, listMyGraphs, type GraphLogEntry, type PrivateGraph } from "../../../lib/your-graph";
import { PageHead } from "@/components/PageHead";
import { Providers } from "./Providers";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Your private graph · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// The settings of the private graphs a person belongs to on the public site
// (docs/private-graphs.md): each label with who reads it and which model
// providers and outside services are sent its text, and the graph's own log.
// Labels, pairs and grants are made through the API for now; this page shows
// them and changes the providers.

const EVENT_WORDS: Record<string, string> = {
  graph_made: "Graph made",
  label_defined: "Label defined",
  label_read_added: "A label was made to read another",
  label_read_removed: "A label stopped reading another",
  provider_clearance_set: "Providers changed",
  granted: "Reading granted",
  removed: "Reading taken back",
};

function logLine(e: GraphLogEntry): string {
  const d = e.detail ?? {};
  if (e.event === "provider_clearance_set") {
    const on = (d.cleared ?? "").split("\n").filter(Boolean);
    const off = (d.no_longer_cleared ?? "").split("\n").filter(Boolean);
    return [on.length > 0 ? `cleared for ${on.join(", ")}` : null, off.length > 0 ? `no longer cleared for ${off.join(", ")}` : null]
      .filter(Boolean)
      .join("; ");
  }
  if (e.event === "granted" || e.event === "removed") return d.account ?? "";
  return "";
}

function whose(g: PrivateGraph): string {
  return g.owner.kind === "organization" ? `${g.owner.display_name}’s private graph` : "Your private graph";
}

export default async function PrivateGraphPage() {
  const session = await auth();
  if (!session?.externalId) redirect(`/signin?callbackUrl=${encodeURIComponent("/home/graph")}`);
  const externalId = session.externalId;
  const graphs = accountApiConfigured() ? await listMyGraphs(externalId).catch(() => [] as PrivateGraph[]) : [];
  const logs = await Promise.all(
    graphs.map((g) => (g.you_administer ? fetchGraphLog(externalId, g.id).catch(() => [] as GraphLogEntry[]) : Promise.resolve([] as GraphLogEntry[])))
  );

  if (graphs.length === 0) {
    return (
      <div className="col">
        <PageHead
          back={{ href: "/home", label: "Your graph" }}
          title="Your private graph"
          lede="You have no private graph. One is made the first time you file something for only you to read."
        />
        <p className={styles.note}>
          <Link href="/home#material">Add material</Link>
        </p>
      </div>
    );
  }

  return (
    <div className="col">
      <PageHead
        back={{ href: "/home", label: "Your graph" }}
        title={graphs.length === 1 ? whose(graphs[0]!) : "Your private graphs"}
        lede="Who reads what is filed here, and which model providers and outside services are sent its text when the graph's agents work on it."
      />
      {graphs.map((g, i) => (
        <div key={g.id}>
          {graphs.length > 1 && (
            <section className={styles.section}>
              <div className={styles.sectionHead}>
                <h2>{whose(g)}</h2>
              </div>
            </section>
          )}
          {g.labels.map((l) => (
            <section className={styles.section} key={l.name}>
              <div className={styles.sectionHead}>
                <h2>{l.is_base ? "Everything filed here" : l.local_name}</h2>
                <span className={styles.aside}>made {fmtDateLong(l.created_at)}</span>
              </div>
              <dl className={styles.facts}>
                <dt>Read by</dt>
                <dd>
                  {g.owner.kind === "organization"
                    ? l.is_base
                      ? `Every member of ${g.owner.display_name}, and anyone its admins grant reading to`
                      : `Whoever ${g.owner.display_name}’s admins grant reading to`
                    : "You, and anyone you grant reading to"}
                </dd>
                {!l.is_base && l.description && (
                  <>
                    <dt>Described as</dt>
                    <dd>{l.description}</dd>
                  </>
                )}
                {l.reads.length > 0 && (
                  <>
                    <dt>Also reads</dt>
                    <dd>{l.reads.map((r) => g.labels.find((x) => x.name === r)?.local_name ?? r).join(", ")}</dd>
                  </>
                )}
              </dl>
              <p className={styles.note}>
                {g.providers_fixed
                  ? "Whoever runs this site fixed in its settings which of these are sent each label's text, so it is not changed here."
                  : g.you_administer
                    ? "The graph's agents read, extract and assess what is filed here by sending its text to the ones ticked. Untick one and no work at this label is sent to it; with no model provider ticked, nothing here is assessed."
                    : "The graph's agents send the text filed here to the ones ticked. Its administrators choose them."}
              </p>
              <Providers
                graphId={g.id}
                label={l.name}
                cleared={l.providers}
                here={g.providers_here}
                fixed={g.providers_fixed}
                mayChange={g.you_administer}
              />
            </section>
          ))}
          {logs[i]!.length > 0 && (
            <section className={styles.section}>
              <div className={styles.sectionHead}>
                <h2>Log</h2>
              </div>
              <ul className={styles.rows}>
                {logs[i]!.slice(0, 40).map((e, n) => (
                  <li key={n}>
                    <div className={styles.rowMeta}>
                      <span className={styles.move}>{EVENT_WORDS[e.event] ?? e.event.replace(/_/g, " ")}</span>
                      <span>{logLine(e)}</span>
                      <span>
                        {fmtDateLong(e.at)}
                        {e.by ? ` · ${e.by.display_name}` : ""}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      ))}
    </div>
  );
}
