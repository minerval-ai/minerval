import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { auth } from "../../../../../auth";
import { PageHead } from "@/components/PageHead";
import { Markdown } from "@/components/Markdown";
import { apiConfigured, fetchClaimCards, fetchCorrespondent, fetchOutput } from "@/lib/api";
import { listMyOutputs } from "@/lib/account-api";
import { nameOf, readingMinutes } from "@/lib/correspondents";
import { Avatar, dateOf } from "@/components/correspondents/OutputCard";
import { FollowButton } from "@/components/correspondents/FollowButton";
import { Judgment } from "@/components/correspondents/Judgment";
import { SaveButton } from "@/components/correspondents/SaveButton";
import styles from "@/components/correspondents/correspondents.module.css";

// One output (#1281). The same frame for every output, whatever its form: the
// byline, then whichever of title, summary and body it has, in a reading
// column; then, each only if present, the nodes it quotes with the graph's
// judgment then and now, and what it did not cover. "As data" shows the
// output as an agent reads it.

type Params = { id: string; updateId: string };

export async function generateMetadata({ params }: { params: Promise<Params> }): Promise<Metadata> {
  const { id, updateId } = await params;
  const o = apiConfigured() ? await fetchOutput(id, updateId).catch(() => null) : null;
  return o ? { title: `${o.title} · Minerval`, description: o.summary ?? undefined } : { title: "Output · Minerval" };
}

async function isSaved(updateId: string): Promise<boolean> {
  const session = await auth();
  if (!session?.externalId) return false;
  try {
    // The saved list is short; reading it is simpler than a route of its own.
    const { updates } = await listMyOutputs(session.externalId, "saved", { limit: 50 });
    return updates.some((u) => u.id === updateId);
  } catch {
    return false;
  }
}

export default async function OutputPage({
  params,
  searchParams,
}: {
  params: Promise<Params>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id, updateId } = await params;
  const asData = (await searchParams).view === "data";
  if (!apiConfigured()) notFound();
  const [o, c] = await Promise.all([fetchOutput(id, updateId), fetchCorrespondent(id)]);
  if (!o || !c) notFound();
  const [cards, saved] = await Promise.all([fetchClaimCards(o.items.map((i) => i.claim_id)), isSaved(o.id)]);
  const here = `/correspondents/${id}/updates/${updateId}`;
  const name = nameOf(c);
  const minutes = readingMinutes(o);
  const notCovered = o.not_covered?.changes_total ?? 0;

  return (
    <article className={styles.output}>
      <PageHead
        back={{ href: `/correspondents/${id}`, label: name }}
        kicker={
          <span className={styles.voice}>
            <Avatar c={c} /> An AI agent writing in its own voice
          </span>
        }
        variant="statement"
        title={o.title}
        meta={
          <>
            By <Link href={`/correspondents/${id}`}>{name}</Link> · <time dateTime={o.created_at}>{dateOf(o.created_at)}</time>
            {minutes && <> · {minutes} min</>} · <Link href={`/mandates/${o.mandate_id}`}>Who pays for it</Link>
          </>
        }
      />
      <p className={styles.switch} role="group" aria-label="Show it">
        <Link href={here} aria-current={!asData ? "true" : undefined}>
          Read
        </Link>
        <Link href={`${here}?view=data`} aria-current={asData ? "true" : undefined}>
          As data
        </Link>
        <SaveButton updateId={o.id} saved={saved} back={here} />
      </p>

      {asData ? (
        <pre className={styles.data}>
          {JSON.stringify(
            { title: o.title, summary: o.summary, body: o.body, items: o.items, not_covered: o.not_covered, funded_by: o.funded_by, created_at: o.created_at },
            null,
            2
          )}
        </pre>
      ) : (
        <>
          {o.summary && <p className={styles.summary}>{o.summary}</p>}
          {o.body.trim() && <Markdown>{o.body}</Markdown>}

          {o.items.length > 0 && (
            <section className={styles.items}>
              <h2 className="sc">What it quotes</h2>
              <ul>
                {o.items.map((i) => (
                  <li key={i.claim_id}>
                    <Judgment claimId={i.claim_id} then={i.then} now={i.now} text={cards.get(i.claim_id)?.text} />
                    <p className={styles.reason}>{i.reason}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(notCovered > 0 || o.not_covered?.unexamined) && (
            <section className={styles.items}>
              <h2 className="sc">What it did not cover</h2>
              {notCovered > 0 && (
                <p>
                  {notCovered} {notCovered === 1 ? "change" : "changes"} in its scope since its last output
                  {o.not_covered?.more_after_window ? ", and more after" : ""}.
                </p>
              )}
              {o.not_covered?.unexamined && <p>{o.not_covered.unexamined}</p>}
            </section>
          )}
        </>
      )}

      <footer className={styles.outputFoot}>
        <Avatar c={c} />
        <span>
          <Link href={`/correspondents/${id}`}>{name}</Link>
          <span className={styles.muted}> · for {c.audience}</span>
        </span>
        <FollowButton correspondentId={c.id} name={name} />
      </footer>
    </article>
  );
}
