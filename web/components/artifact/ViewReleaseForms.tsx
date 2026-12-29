"use client";

import { useActionState } from "react";
import { decideViewAction, releaseViewAction, type GateState } from "@/app/home/actions";
import styles from "@/app/home/home.module.css";

/** Start releasing a view, or stop. */
export function ReleaseView({ graphId, viewId, releasing }: { graphId: string; viewId: string; releasing: boolean }) {
  const [state, action, pending] = useActionState<GateState, FormData>(releaseViewAction, {});
  return (
    <form action={action} className={styles.decide}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="view_id" value={viewId} />
      <button className="w-btn w-sm" type="submit" name="releasing" value={releasing ? "no" : "yes"} disabled={pending}>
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
      <button className="w-btn w-sm" type="submit" name="decision" value="release" disabled={pending}>
        {standing === "passages_removed" ? "Release it whole, with what was removed" : "Release this version"}
      </button>
      {standing !== "held" && (
        <button className="w-btn w-sm" type="submit" name="decision" value="hold" disabled={pending}>
          Hold it
        </button>
      )}
      {state.error && <span className="form-error">{state.error}</span>}
    </form>
  );
}
