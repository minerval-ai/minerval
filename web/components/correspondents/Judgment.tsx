import Link from "next/link";
import { Mark } from "@/app/Mark";
import { QUESTION_STANDING, isStanding, statusMeta } from "@/lib/ontology";
import { centralOf } from "@/lib/quantity";
import type { QuantityEstimate } from "@/lib/types";
import { judgmentMoved, type ItemJudgment } from "@/lib/correspondents";
import styles from "./correspondents.module.css";

// The graph's judgment of a node an output quotes (#1281). It is the one
// thing on a correspondent's page that is the graph's and not the
// correspondent's, so it alone carries the graph's mark, and it links to the
// node. Where the judgment has moved since the output, it shows what the
// output was published with beside what it is now.

function words(j: ItemJudgment | null | undefined): { label: string; cls?: string } | null {
  if (!j) return null;
  if (j.kind === "question") {
    return j.standing && isStanding(j.standing) ? { label: QUESTION_STANDING[j.standing].label } : { label: "Not yet judged" };
  }
  if (j.kind === "quantity") {
    const c = j.estimate ? centralOf(j.estimate as unknown as QuantityEstimate) : null;
    return c !== null ? { label: `about ${Number(c.toPrecision(3)).toLocaleString("en")}` } : { label: "No estimate yet" };
  }
  if (!j.status) return { label: "Not yet assessed" };
  const m = statusMeta(j.status);
  return { label: m.label, cls: m.cls };
}

export function Judgment({
  claimId,
  then,
  now,
  text,
}: {
  claimId: string;
  then: ItemJudgment | null;
  now?: ItemJudgment | null;
  /** The node's text, where the page has it. */
  text?: string;
}) {
  const current = words(now !== undefined ? now : then);
  const moved = judgmentMoved(then, now);
  const was = moved ? words(then) : null;
  const title = text ? `${text}: Minerval's judgment` : "Minerval's judgment of this node";
  return (
    <Link href={`/claims/${claimId}`} className={styles.chip} title={title}>
      <span className={styles.chipMark} aria-label="Minerval">
        <Mark size="0.95em" />
      </span>
      {text && <span className={styles.chipText}>{text}</span>}
      {was && (
        <span className={styles.chipWas}>
          <s>{was.label}</s> now
        </span>
      )}
      {current && <span className={`${styles.chipStatus} ${current.cls ?? ""}`}>{current.label}</span>}
    </Link>
  );
}
