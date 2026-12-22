"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { fmtDateTime } from "../../../lib/format";
import type { GraphProposal, ViewGateMode } from "../../../lib/your-graph";
import { decideProposalAction, decideViewAction, releaseViewAction, savePolicyAction, setGateAction, setViewModeAction, type GateState } from "../actions";
import styles from "../home.module.css";

// A private graph's gate to the graph it is kept beside
// (docs/private-graphs.md, "What leaves a graph"): whether the wording of
// each new node is offered there, whether the Redactor's decision is
// enough or a person decides each one as well, and how long what the
// Redactor lets through waits before it goes.
export function GateSetting({
  graphId,
  proposes,
  mode,
  waitHours,
  there,
  mayChange,
}: {
  graphId: string;
  proposes: boolean;
  mode: "redactor" | "person";
  /** How many hours what the Redactor lets through waits before it is proposed. */
  waitHours: number;
  /** Where the gate leads, in words: "the public graph". */
  there: string;
  mayChange: boolean;
}) {
  const [state, action, pending] = useActionState<GateState, FormData>(setGateAction, {});
  const [on, setOn] = useState(proposes);
  const [who, setWho] = useState(mode);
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
          <input type="radio" name="mode" value="redactor" checked={who === "redactor"} onChange={() => setWho("redactor")} />
          <span>
            <b>The Redactor</b> It works under the policy below, and asks you where the policy says to or it is
            unsure.
          </span>
        </label>
        <label>
          <input type="radio" name="mode" value="person" checked={who === "person"} onChange={() => setWho("person")} />
          <span>
            <b>The Redactor, then you</b> Nothing goes until you have said so, wording by wording.
          </span>
        </label>
      </fieldset>
      <fieldset disabled={!on || !mayChange || who !== "redactor"}>
        <legend>Before a wording goes</legend>
        <label>
          <span>
            <b>Wait</b>
            <input type="number" name="wait_hours" min={0} max={2160} step={1} defaultValue={waitHours} className={styles.hours} /> hours after it
            is offered. Until then it is listed below and you can keep it in the graph. 0 is no wait. A change applies
            to wordings offered from then on.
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

// How the gate treats a view the graph releases. It starts at the third,
// since what is released cannot be taken back.
export function ViewModeSetting({ graphId, mode, mayChange }: { graphId: string; mode: ViewGateMode; mayChange: boolean }) {
  const [state, action, pending] = useActionState<GateState, FormData>(setViewModeAction, {});
  const [who, setWho] = useState(mode);
  const choice = (value: ViewGateMode, name: string, what: string) => (
    <label>
      <input type="radio" name="view_mode" value={value} checked={who === value} onChange={() => setWho(value)} />
      <span>
        <b>{name}</b> {what}
      </span>
    </label>
  );
  return (
    <form action={action} className={styles.gate}>
      <input type="hidden" name="graph_id" value={graphId} />
      <fieldset disabled={!mayChange}>
        <legend>Who decides whether a version of a view goes</legend>
        {choice("person", "The Redactor, then you", "Each version waits until you have released it.")}
        {choice("redactor", "The Redactor", "A version it leaves whole goes. One it removes a passage from or holds stays, until you release it.")}
        {choice("open", "Nobody", "Each version goes as written once its Steward has judged it, and nothing reads it first.")}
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

/** Start releasing a view, or stop. */
export function ReleaseView({ graphId, viewId, releasing }: { graphId: string; viewId: string; releasing: boolean }) {
  const [state, action, pending] = useActionState<GateState, FormData>(releaseViewAction, {});
  return (
    <form action={action} className={styles.decide}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="view_id" value={viewId} />
      <button type="submit" name="releasing" value={releasing ? "no" : "yes"} disabled={pending}>
        {releasing ? "Stop releasing it" : "Release it to everyone"}
      </button>
      {state.error && <span className="form-error">{state.error}</span>}
    </form>
  );
}

/** What a person can still do with the version of a view at the gate. */
export function DecideView({ graphId, viewId, standing }: { graphId: string; viewId: string; standing: string }) {
  const [state, action, pending] = useActionState<GateState, FormData>(decideViewAction, {});
  return (
    <form action={action} className={styles.decide}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="view_id" value={viewId} />
      <button type="submit" name="decision" value="release" disabled={pending}>
        {standing === "passages_removed" ? "Release it whole, with what was removed" : "Release this version"}
      </button>
      {standing !== "held" && (
        <button type="submit" name="decision" value="hold" disabled={pending}>
          Hold it
        </button>
      )}
      {state.error && <span className="form-error">{state.error}</span>}
    </form>
  );
}

// The policy the Redactor works under at one label's boundary, to change:
// what it protects, each with what it covers and examples, and when the
// Redactor asks a person. Saving makes a new version, which applies to what
// has not been redacted yet.
export function PolicyEditor({
  graphId,
  label,
  categories,
  referWhen,
}: {
  graphId: string;
  label: string;
  categories: Array<{ name: string; covers: string; examples: string }>;
  referWhen: string[];
}) {
  const [state, action, pending] = useActionState<GateState, FormData>(savePolicyAction, {});
  const [rows, setRows] = useState(() => categories.map((c, i) => ({ ...c, key: i })));
  const [next, setNext] = useState(categories.length);
  return (
    <form action={action} className={styles.policyForm}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="label" value={label} />
      {rows.map((c, i) => (
        <fieldset key={c.key}>
          <legend>Protected {i + 1}</legend>
          <label>
            <span>Name</span>
            <input name="category_name" defaultValue={c.name} maxLength={120} />
          </label>
          <label>
            <span>What it covers</span>
            <textarea name="category_covers" defaultValue={c.covers} rows={2} />
          </label>
          <label>
            <span>Examples</span>
            <textarea name="category_examples" defaultValue={c.examples} rows={2} />
          </label>
          <button type="button" className={styles.quiet} onClick={() => setRows(rows.filter((r) => r.key !== c.key))}>
            Remove
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        className={styles.quiet}
        onClick={() => {
          setRows([...rows, { name: "", covers: "", examples: "", key: next }]);
          setNext(next + 1);
        }}
      >
        Add something to protect
      </button>
      <label>
        <span>The Redactor asks you when (one to a line)</span>
        <textarea name="refer_when" defaultValue={referWhen.join("\n")} rows={Math.max(3, referWhen.length + 1)} />
      </label>
      {state.error && <p className="form-error">{state.error}</p>}
      {state.saved && <p className={styles.saved}>Saved as a new version.</p>}
      <button type="submit" disabled={pending}>
        {pending ? "saving…" : "Save the policy"}
      </button>
    </form>
  );
}
