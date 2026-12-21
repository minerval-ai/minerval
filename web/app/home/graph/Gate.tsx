"use client";

import { useActionState, useState } from "react";
import { decideProposalAction, setGateAction, type GateState } from "../actions";
import styles from "../home.module.css";

// A private graph's gate to the graph it is kept beside
// (docs/private-graphs.md, "What leaves a graph"): whether the wording of
// each new node is offered there, and whether the Redactor's decision is
// enough or a person decides each one as well.
export function GateSetting({
  graphId,
  proposes,
  mode,
  there,
  mayChange,
}: {
  graphId: string;
  proposes: boolean;
  mode: "redactor" | "person";
  /** Where the gate leads, in words: "the public graph". */
  there: string;
  mayChange: boolean;
}) {
  const [state, action, pending] = useActionState<GateState, FormData>(setGateAction, {});
  const [on, setOn] = useState(proposes);
  return (
    <form action={action} className={styles.gate}>
      <input type="hidden" name="graph_id" value={graphId} />
      <label>
        <input type="checkbox" name="propose" checked={on} onChange={(e) => setOn(e.target.checked)} disabled={!mayChange} />
        <span>
          <b>Offer the wording of each new node to {there}</b> From when this is turned on. What the graph already
          holds is not offered.
        </span>
      </label>
      <fieldset disabled={!on || !mayChange}>
        <legend>Who decides whether a wording goes</legend>
        <label>
          <input type="radio" name="mode" value="redactor" defaultChecked={mode === "redactor"} />
          <span>
            <b>The Redactor</b> It works under the policy below, and asks you where the policy says to or it is
            unsure.
          </span>
        </label>
        <label>
          <input type="radio" name="mode" value="person" defaultChecked={mode === "person"} />
          <span>
            <b>The Redactor, then you</b> Nothing goes until you have said so, wording by wording.
          </span>
        </label>
      </fieldset>
      {state.error && <p className="form-error">{state.error}</p>}
      {state.saved && <p className={styles.saved}>Saved.</p>}
      {mayChange && (
        <button type="submit" disabled={pending}>
          {pending ? "saving…" : "Save"}
        </button>
      )}
    </form>
  );
}

/** The two decisions a person has on a wording waiting at the gate. */
export function DecideProposal({ graphId, proposalId, there, held }: { graphId: string; proposalId: string; there: string; held: boolean }) {
  const [state, action, pending] = useActionState<GateState, FormData>(decideProposalAction, {});
  return (
    <form action={action} className={styles.decide}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="proposal_id" value={proposalId} />
      <button type="submit" name="decision" value="propose" disabled={pending}>
        Propose it to {there}
      </button>
      {!held && (
        <button type="submit" name="decision" value="keep" disabled={pending}>
          Keep it in the graph
        </button>
      )}
      {state.error && <span className="form-error">{state.error}</span>}
    </form>
  );
}
