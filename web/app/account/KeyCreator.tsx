"use client";

import { useActionState } from "react";
import { LabelChoice } from "../../components/admin/LabelChoice";
import type { MyLabels } from "../../lib/admin-api";
import { GraphLabelChoice, type GraphLabelOption } from "../../components/account/GraphLabelChoice";
import { createKeyAction, type CreateKeyState } from "./actions";

// Client island so the one-time plaintext key can be shown inline after
// creation (it is never persisted anywhere — copy it or lose it).
// `extension` says whether this deployment has the browser extension, which
// is the example key name; without it the field gives no example. Where the
// deployment holds material at more than one label, `labels` asks which one
// the key is made at: an agent holding the key reads what that label reads
// and acts for its person within it.
export function KeyCreator({
  extension = true,
  labels,
  organizations = [],
  graphLabels = [],
}: {
  /**
   * The labels of the private graphs the person belongs to on the public
   * site: a key can be made at one, and then works inside that graph
   * (docs/private-graphs.md, "A key or a connection at a label"). Empty,
   * nothing is asked and the key works on the public graph.
   */
  graphLabels?: GraphLabelOption[];
  extension?: boolean;
  labels?: MyLabels | null;
  /**
   * Organizations the person may act for: a key can be made to act as one
   * (docs/organizations.md, "Other credentials"). Empty, it acts as them.
   */
  organizations?: Array<{ id: string; name: string }>;
}) {
  const [state, formAction, pending] = useActionState<CreateKeyState, FormData>(
    createKeyAction,
    {}
  );

  // With a label to choose, the form stacks: the choice and its account of
  // who reads each label above, the name and the button on one row below.
  // On one row the three crushed the name field to nothing.
  const choosing = labels?.must_choose === true;
  const actsAs =
    organizations.length > 0 ? (
      <select name="acting_for" aria-label="Who the key acts as" defaultValue="">
        <option value="">acts as you</option>
        {organizations.map((o) => (
          <option key={o.id} value={o.id}>
            acts as {o.name}
          </option>
        ))}
      </select>
    ) : null;
  const nameAndSubmit = (
    <>
      {actsAs}
      <input
        name="name"
        placeholder={extension ? 'key name, e.g. "browser extension"' : "key name"}
        maxLength={120}
        required
        autoComplete="off"
      />
      <button type="submit" disabled={pending}>
        {pending ? "creating…" : "Create key"}
      </button>
    </>
  );

  return (
    <div>
      {choosing && labels ? (
        <form action={formAction} className="key-create-stack">
          <LabelChoice
            mine={labels}
            what="The label the key is made at, for its whole life: whatever holds it reads what that label reads, and within that acts for you as you do. What it starts new is filed at a label it names among these, or at this one when it names none. To keep an agent from a label's material, make its key at a label that does not read it."
          />
          <div className="key-create">{nameAndSubmit}</div>
        </form>
      ) : graphLabels.length > 0 ? (
        <form action={formAction} className="key-create-stack">
          <GraphLabelChoice
            options={graphLabels}
            legend="Where the key works, for its whole life"
            publicNote="reads and writes the public graph, and nothing of a private graph"
            privateNote="reads this and the public graph, files what it adds here, and writes nothing to the public graph"
          />
          <div className="key-create">{nameAndSubmit}</div>
        </form>
      ) : (
        <form action={formAction} className="key-create">
          {nameAndSubmit}
        </form>
      )}
      {state.error && <p className="form-error">{state.error}</p>}
      {state.plaintext && (
        <div className="key-reveal" role="status">
          <p className="sc">
            new key “{state.name}”{state.label ? ` at ${state.label}` : ""}
            {state.actingFor ? `, acting as ${organizations.find((o) => o.id === state.actingFor)?.name ?? "an organization"}` : ""}: copy it now;
            it will not be shown again
          </p>
          <code className="key-plaintext">{state.plaintext}</code>
        </div>
      )}
    </div>
  );
}
