"use client";

import { useActionState } from "react";
import { defineLabelAction, grantReadingAction, makeOrganizationGraphAction, removeGrantAction, type GateState } from "../actions";
import styles from "../home.module.css";

// What a graph's administrators do about who reads it
// (docs/private-graphs.md, "Who reads a graph"): define a label, grant an
// account reading at one, and remove a grant. Each is one request, made as
// the person signed in.

function Said({ state }: { state: GateState }) {
  return (
    <>
      {state.error && <p className="form-error">{state.error}</p>}
      {state.saved && <p className={styles.saved}>Done.</p>}
    </>
  );
}

export function MakeOrganizationGraph({ organizationId, name }: { organizationId: string; name: string }) {
  const [state, action, pending] = useActionState<GateState, FormData>(makeOrganizationGraphAction, {});
  return (
    <form action={action} className={styles.upkeep}>
      <input type="hidden" name="organization_id" value={organizationId} />
      <button type="submit" disabled={pending}>
        {pending ? "making…" : `Make ${name}’s private graph`}
      </button>
      <Said state={state} />
    </form>
  );
}

export function GrantReading({
  graphId,
  labels,
  members,
}: {
  graphId: string;
  labels: Array<{ name: string; word: string }>;
  /** The organization's members, for an organization's graph: chosen from a list. A person's graph names an account by its profile. */
  members: Array<{ id: string; name: string }> | null;
}) {
  const [state, action, pending] = useActionState<GateState, FormData>(grantReadingAction, {});
  return (
    <form action={action} className={styles.form}>
      <input type="hidden" name="graph_id" value={graphId} />
      <label>
        <span>Who</span>
        {members ? (
          <select name="account" required defaultValue="">
            <option value="" disabled>
              Choose a member
            </option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        ) : (
          <input name="account" required placeholder="The address of their profile page" autoComplete="off" />
        )}
      </label>
      <label>
        <span>Where</span>
        <select name="label" required defaultValue={labels[0]?.name}>
          {labels.map((l) => (
            <option key={l.name} value={l.name}>
              {l.word}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>What</span>
        <select name="permission" defaultValue="read">
          <option value="read">Read what the graph’s agents wrote there</option>
          <option value="read_sources">Open the sources filed there</option>
        </select>
      </label>
      <button type="submit" disabled={pending}>
        {pending ? "granting…" : "Grant"}
      </button>
      <Said state={state} />
    </form>
  );
}

export function RemoveGrant({ graphId, grantId }: { graphId: string; grantId: string }) {
  const [state, action, pending] = useActionState<GateState, FormData>(removeGrantAction, {});
  return (
    <form action={action} className={styles.inline}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="grant_id" value={grantId} />
      <button type="submit" disabled={pending} className="linklike">
        {pending ? "removing…" : "remove"}
      </button>
      {state.error && <span className="form-error">{state.error}</span>}
    </form>
  );
}

export function DefineLabel({ graphId, baseLabel }: { graphId: string; baseLabel: string }) {
  const [state, action, pending] = useActionState<GateState, FormData>(defineLabelAction, {});
  return (
    <form action={action} className={styles.form}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="base_label" value={baseLabel} />
      <label>
        <span>
          Name <span className={styles.optional}>lower-case, as its readers will see it: board, legal</span>
        </span>
        <input name="name" required maxLength={41} autoComplete="off" />
      </label>
      <label>
        <span>What is filed there</span>
        <textarea name="description" rows={2} maxLength={500} required />
      </label>
      <label className={styles.tick}>
        <input type="checkbox" name="reads_base" defaultChecked />
        <span>Its readers also read everything filed in the graph at large</span>
      </label>
      <button type="submit" disabled={pending}>
        {pending ? "defining…" : "Define label"}
      </button>
      <Said state={state} />
    </form>
  );
}
