"use client";

import { useActionState } from "react";
import { fundUpkeepAction, paceUpkeepAction, type GateState } from "../actions";
import styles from "../home.module.css";

// The two acts a graph's owner has on its upkeep mandate
// (docs/private-graphs.md, "Keeping a graph assessed"): put owls in from
// their balance, and say how many it may commit in a day.
export function FundUpkeep({ graphId, started, balance, whose, startingPerDay }: { graphId: string; started: boolean; balance: number | null; /** Whose balance pays: "Your", or the organization's name as a possessive. */ whose: string; startingPerDay: number }) {
  const [state, action, pending] = useActionState<GateState, FormData>(fundUpkeepAction, {});
  return (
    <form action={action} className={styles.upkeep}>
      <input type="hidden" name="graph_id" value={graphId} />
      <label>
        <span>Owls to put in</span>
        <input type="number" name="owls" min="1" step="1" required defaultValue={started ? undefined : 20} />
      </label>
      {!started && (
        <label>
          <span>At most, a day</span>
          <input type="number" name="owls_per_day" min="1" step="1" defaultValue={startingPerDay} />
        </label>
      )}
      <button type="submit" disabled={pending}>
        {pending ? "moving…" : started ? "Put in" : "Start keeping it assessed"}
      </button>
      {balance !== null && <span className={styles.aside}>{whose} balance: {balance} owls</span>}
      {state.error && <p className="form-error">{state.error}</p>}
      {state.saved && <p className={styles.saved}>Done.</p>}
    </form>
  );
}

export function PaceUpkeep({ graphId, perDay }: { graphId: string; perDay: number | null }) {
  const [state, action, pending] = useActionState<GateState, FormData>(paceUpkeepAction, {});
  return (
    <form action={action} className={styles.upkeep}>
      <input type="hidden" name="graph_id" value={graphId} />
      <label>
        <span>At most, a day</span>
        <input type="number" name="owls_per_day" min="1" step="1" required defaultValue={perDay ?? undefined} />
      </label>
      <button type="submit" disabled={pending}>
        {pending ? "saving…" : "Set pace"}
      </button>
      {state.error && <p className="form-error">{state.error}</p>}
      {state.saved && <p className={styles.saved}>Saved.</p>}
    </form>
  );
}
