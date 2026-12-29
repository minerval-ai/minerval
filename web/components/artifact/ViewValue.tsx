import styles from "./artifact.module.css";

// A view's content as its page shows it (constitution §II.6, #1807), on the
// view's own page and on the page of a view a private graph released.

/** A node as a view's content holds it, once filled in (GET /claims/:id/view). */
interface FilledNode {
  id: string;
  text: string | null;
  state: string;
  status: string | null;
  standing: string | null;
  fidelity: string | null;
  url: string;
  /** In a released view only: whose judgment it carries, the publisher's or the reader's own graph's. */
  judged_by?: "publisher" | "here";
}
function filledNode(v: object): FilledNode | null {
  return "id" in v && "resolved_from" in v && "text" in v && "url" in v ? (v as unknown as FilledNode) : null;
}

/** A node that has a page here. One only a released view's publisher holds is named by no id a page answers to. */
const HELD_HERE = /^[0-9a-f]{8}-[0-9a-f-]{27}$/i;

/** A view's content, set out as nested lists: the page does not know what a value is for, so it shows its name and it. */
export function ViewValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className={styles.viewNone}>none</span>;
  if (typeof value !== "object") return <>{String(value)}</>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className={styles.viewNone}>none</span>;
    return (
      <ol className={styles.viewList}>
        {value.map((v, i) => (
          <li key={i}>
            <ViewValue value={v} />
          </li>
        ))}
      </ol>
    );
  }
  const node = filledNode(value);
  if (node) {
    const judged = node.status ?? node.standing ?? node.fidelity;
    return (
      <>
        {node.judged_by === "publisher" && !HELD_HERE.test(node.id) ? (
          (node.text ?? "A node this page cannot show")
        ) : (
          <a href={`/claims/${node.id}`}>{node.text ?? "A node this page cannot show"}</a>
        )}
        {judged && (
          <span className={styles.viewJudged}>
            {" "}
            {judged.replace(/_/g, " ")}
            {node.judged_by === "publisher" && ", its publisher's judgment"}
          </span>
        )}
        {node.state !== "active" && <span className={styles.viewJudged}> ({node.state.replace(/_/g, " ")})</span>}
      </>
    );
  }
  return (
    <dl className={styles.viewFields}>
      {Object.entries(value).map(([k, v]) => (
        <div key={k}>
          <dt>{k.replace(/_/g, " ")}</dt>
          <dd>
            <ViewValue value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
