import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { FidelityBadge } from "@/components/list/FidelityBadge";
import { ViewValue } from "@/components/artifact/ViewValue";
import styles from "@/components/artifact/artifact.module.css";
import { apiConfigured, fetchReleasedView } from "@/lib/api";
import { mcpAddress } from "@/lib/mcp-address";
import type { ReleasedView } from "@/lib/types";

// A view a private graph released (docs/private-graphs.md, "A view released
// to everyone"), for anyone. It is its publisher's own page and never the
// public graph's assessment (constitution §VIII.7), so whose it is comes
// before anything it says, and every version offered at the publisher's gate
// is listed below it.

export const dynamic = "force-dynamic";

const LET_GO = {
  person: "A person let it go.",
  redactor: "The Redactor let it go, and no person decided.",
  setting: "The gate was open: it went as written, and neither the Redactor nor a person read it there.",
} as const;

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : "");

async function load(id: string, version?: string | string[]): Promise<ReleasedView | null> {
  return apiConfigured() ? fetchReleasedView(id, Number(version) || undefined) : null;
}

type Props = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const view = await load((await params).id, (await searchParams).version).catch(() => null);
  return {
    title: view ? `${view.title ?? "A released view"} · a private graph's · Minerval` : "Released view · Minerval",
    description: view ? "A view a private graph released. It is that graph's own assessment, not this graph's." : undefined,
  };
}

export default async function ReleasedViewPage({ params, searchParams }: Props) {
  const view = await load((await params).id, (await searchParams).version);
  if (!view) notFound();
  const { apiBase } = await mcpAddress();
  const at = (path: string) => `${apiBase}/released-views/${view.id}${path}?version=${view.schema_version}`;
  return (
    <article className="col">
      <PageHead kicker="Released view" variant="statement" title={view.title ?? "Not released yet"} />
      <p className="lede" role="note">
        {view.publisher} released this view. It is that graph&rsquo;s own assessment, not this graph&rsquo;s. A judgment marked as its
        publisher&rsquo;s stands as it did when the version was released; any other is this graph&rsquo;s, as it is now.
      </p>

      {view.schema_version === null ? (
        <p>No version of this view has been released.</p>
      ) : (
        <>
          <div className="claim-assess" style={{ margin: "0.2rem 0 1.4rem" }}>
            <span className="verdict-pair">
              <FidelityBadge fidelity={view.fidelity} size="lg" of="view" />
            </span>
            <span className="assess-when">judged {day(view.assessed_at)} by its publisher&rsquo;s Steward</span>
          </div>
          {view.superseded && (
            <p role="status">
              This is schema version {view.schema_version}, with the last content released for it.{" "}
              <a href={`/released-views/${view.id}`}>The current version is {view.superseded.current_version}</a>.
            </p>
          )}
          <section id="content" aria-label="The content">
            <ViewValue value={view.data} />
            <p className={styles.revision}>
              Schema version {view.schema_version} · revision {view.revision} · written {day(view.written_at)} · released {day(view.released_at)}
            </p>
          </section>
          <section id="assessment">
            <h2>Its publisher&rsquo;s assessment</h2>
            <p>{view.assessment}</p>
            {view.gaps && <p>Known to be missing: {view.gaps}</p>}
          </section>
          <section id="specification">
            <h2>Specification</h2>
            <p>{view.specification}</p>
          </section>
          {apiBase && (
            <section id="reading">
              <h2>Reading it from another site</h2>
              <dl className={styles.viewFields}>
                <div>
                  <dt>The content, as JSON</dt>
                  <dd>
                    <a href={at("")}>
                      <code>{at("")}</code>
                    </a>
                  </dd>
                </div>
                <div>
                  <dt>The JSON Schema it matches</dt>
                  <dd>
                    <a href={at("/schema")}>
                      <code>{at("/schema")}</code>
                    </a>
                  </dd>
                </div>
              </dl>
            </section>
          )}
        </>
      )}

      <section id="record">
        <h2>The record of its release</h2>
        <p>
          The release began {day(view.release.began_at)}
          {view.release.began ? `, ${view.release.began}` : ""}
          {view.release.ended_at ? `, and ended ${day(view.release.ended_at)}` : ""}. Every version offered at the publisher&rsquo;s gate is listed.
        </p>
        <ul>
          {view.history.map((h, i) => (
            <li key={i}>
              {h.in_words} Offered {day(h.offered_at)}
              {h.released_at ? `, released ${day(h.released_at)} as schema version ${h.schema_version}, revision ${h.revision}` : ""}.
              {h.policy_version !== null ? ` Under version ${h.policy_version} of the publisher's policy.` : ""}
              {h.acts.map((a) => ` ${a.in_words}`).join("")}
              {h.let_go_by === null ? "" : ` ${LET_GO[h.let_go_by]}`}
              {h.fingerprint && (
                <>
                  {" "}
                  Fingerprint <code title={h.fingerprint.root}>{h.fingerprint.root.slice(0, 16)}</code>.
                </>
              )}
            </li>
          ))}
        </ul>
      </section>
    </article>
  );
}
