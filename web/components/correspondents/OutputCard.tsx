import Link from "next/link";
import { Markdown } from "@/components/Markdown";
import {
  cardText,
  initialsOf,
  nameOf,
  readingMinutes,
  type CorrespondentRef,
  type ListedOutput,
} from "@/lib/correspondents";
import { Judgment } from "./Judgment";
import styles from "./correspondents.module.css";

// The one card for a correspondent's output (#1281), wherever outputs are
// listed. It knows no kinds of output: it shows whichever fields are filled.

const CHIPS_ON_A_CARD = 3;

export function dateOf(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export function Avatar({ c, size = "sm" }: { c: { title: string; name: string | null }; size?: "sm" | "lg" }) {
  return (
    <span className={size === "lg" ? styles.avatarLg : styles.avatar} aria-hidden>
      {initialsOf(c)}
    </span>
  );
}

export function Byline({ c, at, showName = true }: { c: CorrespondentRef; at: string; showName?: boolean }) {
  return (
    <p className={styles.byline}>
      {showName && (
        <>
          <Avatar c={c} />
          <Link href={`/correspondents/${c.id}`} className={styles.bylineName}>
            {nameOf(c)}
          </Link>
          <span aria-hidden> · </span>
        </>
      )}
      <time dateTime={at}>{dateOf(at)}</time>
    </p>
  );
}

export function OutputCard({ o, showName = true }: { o: ListedOutput; showName?: boolean }) {
  const href = `/correspondents/${o.correspondent.id}/updates/${o.id}`;
  const under = cardText(o);
  const minutes = readingMinutes(o);
  const chips = o.items.slice(0, CHIPS_ON_A_CARD);
  const more = o.items.length - chips.length;
  return (
    <article className={styles.card}>
      <Byline c={o.correspondent} at={o.created_at} showName={showName} />
      <h3 className={styles.cardTitle}>
        <Link href={href}>{o.title}</Link>
      </h3>
      {under &&
        (under.markdown ? (
          <div className={styles.cardBody}>
            <Markdown>{under.text}</Markdown>
          </div>
        ) : (
          <p className={styles.cardSummary}>{under.text}</p>
        ))}
      {(chips.length > 0 || minutes) && (
        <div className={styles.cardFoot}>
          {chips.map((i) => (
            <Judgment key={i.claim_id} claimId={i.claim_id} then={i.then} now={i.now} />
          ))}
          {more > 0 && (
            <Link href={href} className={styles.more}>
              +{more}
            </Link>
          )}
          {minutes && <span className={styles.minutes}>{minutes} min</span>}
        </div>
      )}
    </article>
  );
}

export function OutputList({
  outputs,
  showName = true,
  empty,
}: {
  outputs: ListedOutput[];
  showName?: boolean;
  empty: React.ReactNode;
}) {
  if (outputs.length === 0) return <p className={styles.empty}>{empty}</p>;
  return (
    <div className={styles.list}>
      {outputs.map((o) => (
        <OutputCard key={o.id} o={o} showName={showName} />
      ))}
    </div>
  );
}
