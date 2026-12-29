import { fmtDateLong } from "@/lib/format";
import type { ViewRelease } from "@/lib/your-graph";
import { DecideView } from "./ViewReleaseForms";
import styles from "@/app/home/home.module.css";

/** The standings at which a version of a view is a person's to decide. */
const VIEW_WAITS = new Set(["waiting_on_you", "referred_to_you", "passages_removed", "held", "waiting_to_go"]);

/** Where one view's release stands, what the gate said of its last version, and what a person may do with it. */
export function ViewStanding({ graphId, view, mayDecide }: { graphId: string; view: ViewRelease; mayDecide: boolean }) {
  return (
    <>
      <div className={styles.rowMeta}>
        <span className={styles.move}>{view.releasing ? view.in_words : "No later version is released."}</span>
        {view.goes_at && <span>goes {fmtDateLong(view.goes_at)}</span>}
        {view.serving && (
          <a href={view.page_url}>
            What anyone reads now, released {fmtDateLong(view.serving.released_at)}
          </a>
        )}
      </div>
      {view.releasing &&
        view.notes.map((n, i) => (
          <span key={i} className={styles.proposalNote}>
            {n.part.charAt(0).toUpperCase() + n.part.slice(1)}: {n.what}
            {n.passage && <> &ldquo;{n.passage}&rdquo;</>}
          </span>
        ))}
      {mayDecide && view.releasing && VIEW_WAITS.has(view.standing) && <DecideView graphId={graphId} viewId={view.view_id} standing={view.standing} />}
    </>
  );
}
