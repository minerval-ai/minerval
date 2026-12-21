"use client";

import { useActionState } from "react";
import { setProvidersAction, type ProvidersState } from "../actions";
import styles from "../home.module.css";

// Which model providers and outside services may be sent the text at one
// label of a private graph. Every one set up where the graph is hosted is
// listed with what it is sent text for, ticked where the label is cleared
// for it. Work at the label is served by the ticked ones alone.
export function Providers({
  graphId,
  label,
  cleared,
  here,
  fixed,
  mayChange,
}: {
  graphId: string;
  label: string;
  cleared: string[];
  here: Array<{ name: string; kind: "model_provider" | "outside_service"; description: string }>;
  /** The host's settings fix the list. */
  fixed: boolean;
  /** The reader administers the graph. */
  mayChange: boolean;
}) {
  const [state, action, pending] = useActionState<ProvidersState, FormData>(setProvidersAction, {});
  const locked = fixed || !mayChange;
  return (
    <form action={action} className={styles.providers}>
      <input type="hidden" name="graph_id" value={graphId} />
      <input type="hidden" name="label" value={label} />
      {(["model_provider", "outside_service"] as const).map((kind) => {
        const of = here.filter((p) => p.kind === kind);
        if (of.length === 0) return null;
        return (
          <fieldset key={kind}>
            <legend>{kind === "model_provider" ? "Model providers" : "Outside services"}</legend>
            {of.map((p) => (
              <label key={p.name}>
                <input type="checkbox" name="provider" value={p.name} defaultChecked={cleared.includes(p.name)} disabled={locked} />
                <span>
                  <b>{p.name}</b>
                  <small>{p.description}</small>
                </span>
              </label>
            ))}
          </fieldset>
        );
      })}
      {state.error && <p className="form-error">{state.error}</p>}
      {state.saved && <p className={styles.saved}>Saved. Work at this label is served by the ticked ones alone from now.</p>}
      {!locked && (
        <button type="submit" disabled={pending}>
          {pending ? "saving…" : "Save"}
        </button>
      )}
    </form>
  );
}
