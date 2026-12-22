"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { fmtDateTime } from "../../../lib/format";
import type { GraphProposal } from "../../../lib/your-graph";
import { decideProposalAction, type GateState } from "../actions";
import styles from "../home.module.css";

/** The two decisions a person has on a wording waiting at the gate; for one in its waiting time (`keepOnly`), keeping it. */
export function DecideProposal({
  graphId,
  proposalId,
  there,
  held,
  keepOnly,
}: {
  graphId: string;
  proposalId: string;
  there: string;
  held: boolean;
  keepOnly?: boolean;
}) {
  const [state, action, pending] = useActionState<GateState, FormData>(decideProposalAction, {});
  return (
    <form action={action} className={styles.decide}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="proposal_id" value={proposalId} />
      {!keepOnly && (
        <button type="submit" name="decision" value="propose" disabled={pending}>
          Propose it to {there}
        </button>
      )}
      {!held && (
        <button type="submit" name="decision" value="keep" disabled={pending}>
          Keep it in the graph
        </button>
      )}
      {state.error && <span className="form-error">{state.error}</span>}
    </form>
  );
}

// The wordings the gate has let through that are in their waiting time:
// each with when it goes, and the one thing a person can still do with it.
export function GoingOut({ graphId, going, there, mayKeep }: { graphId: string; going: GraphProposal[]; there: string; mayKeep: boolean }) {
  return (
    <>
      <p className={styles.note}>
        Going to {there} when their waiting time is over. {mayKeep ? "Until then you can keep one in the graph. " : ""}What is proposed
        cannot be taken back.
      </p>
      <ul className={styles.rows}>
        {going.map((p) => (
          <li key={p.id}>
            <div className={styles.rowMeta}>
              <span className={styles.move}>Goes {fmtDateTime(p.goes_at)}</span>
              <span>{p.node_kind}</span>
            </div>
            <Link className={styles.rowText} href={`/claims/${p.node_id}`}>
              {p.text}
            </Link>
            {mayKeep && <DecideProposal graphId={graphId} proposalId={p.id} there={there} held={false} keepOnly />}
          </li>
        ))}
      </ul>
    </>
  );
}
