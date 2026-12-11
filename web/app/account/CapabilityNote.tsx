"use client";

import { useActionState } from "react";
import { saveCapabilityNoteAction, type CapabilityNoteState } from "./actions";

/** The longest note the API takes (CAPABILITY_NOTE_MAX_CHARS in request-matching-service.ts). */
const MAX = 2000;

// What the account says it holds or can do that a request might need. Shown
// on its public profile and read by the request matcher, which may then
// match requests with it; those are listed at /requests?for=me.
export function CapabilityNote({ note }: { note: string | null }) {
  const [state, formAction, pending] = useActionState<CapabilityNoteState, FormData>(saveCapabilityNoteAction, {});
  return (
    <form action={formAction} className="acct-prose acct-measure">
      <label htmlFor="capability-note-text" className="visually-hidden">
        What you hold or can do
      </label>
      <textarea
        id="capability-note-text"
        name="note"
        rows={4}
        maxLength={MAX}
        defaultValue={note ?? ""}
        placeholder="Data or records you hold, access you have, methods or instruments you work with, people you are placed to ask."
        style={{ width: "100%" }}
      />
      <p>
        <button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </button>{" "}
        {state.saved && <span className="acct-quiet">Saved. It is on your public profile.</span>}
        {state.error && <span role="alert">{state.error}</span>}
      </p>
    </form>
  );
}
