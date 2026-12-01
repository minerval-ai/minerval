"use client";

import type { MyLabels } from "../../lib/admin-api";

/**
 * The value StartAtLabel gives where the person chose the public graph's own
 * Assistant (docs/outward-acts.md, "Asking the public Assistant"). It is not
 * a label: nothing is filed anywhere here, and the conversation is held on
 * minerval.ai under the organisation's account.
 */
export const PUBLIC_GRAPH_CHOICE = "@public-graph";

// The label a conversation starts at, chosen before its first message: a
// granting conversation (and the mandate it drafts) or a conversation with
// the Assistant. It is the client-side twin of admin/LabelChoice, for a
// composer that sends with fetch rather than a form. Shown where the
// deployment holds material at more than one label (must_choose), and where
// the Assistant on the public graph may be asked as the organisation
// (`publicGraph`); nothing is preselected where there is a label to choose, so
// nothing is filed where more people read it by leaving a field alone, and
// the API refuses a start with no label (LABEL_REQUIRED).
export function StartAtLabel({
  mine,
  value,
  onChange,
  what,
  disabled,
  publicGraph,
}: {
  mine: MyLabels | null | undefined;
  value: string;
  onChange: (label: string) => void;
  /** What the label decides here, in a sentence. */
  what: string;
  disabled?: boolean;
  /**
   * Set where the person may ask the public graph's Assistant as the
   * organisation from here: offered beside the labels, apart from them.
   */
  publicGraph?: { organisation: string | null } | null;
}) {
  const choose = !!mine?.must_choose;
  if (!choose && !publicGraph) return null;
  const chosen = mine?.labels.find((l) => l.name === value);
  const outside = value === PUBLIC_GRAPH_CHOICE;
  const organisation = publicGraph?.organisation ?? "the organisation";
  return (
    <div className="ask-label">
      <label>
        <span className="sc">{choose ? "Label" : "Where"}</span>{" "}
        <select value={value} onChange={(e) => onChange(e.target.value)} required disabled={disabled}>
          {choose ? (
            <option value="" disabled>
              Choose a label
            </option>
          ) : (
            <option value="">This deployment</option>
          )}
          {choose &&
            (mine?.labels ?? []).map((l) => (
              <option key={l.name} value={l.name}>
                {l.name}
              </option>
            ))}
          {publicGraph && (
            <optgroup label="Outside">
              <option value={PUBLIC_GRAPH_CHOICE}>The public graph, as {organisation}</option>
            </optgroup>
          )}
        </select>
      </label>
      <small>
        {outside
          ? `The public graph's own Assistant, on minerval.ai, working for ${organisation} and paid from its public owls. What you write is sent there as you wrote it, and nothing in this deployment goes with it.`
          : choose
            ? `${what} ${chosen ? chosen.who_reads : ""}`
            : "The Assistant here, which reads this deployment's graph."}
      </small>
    </div>
  );
}

/** Whether a start may be sent: a label is chosen, or none is asked for. */
export function labelReady(mine: MyLabels | null | undefined, value: string): boolean {
  return !mine?.must_choose || value !== "";
}
