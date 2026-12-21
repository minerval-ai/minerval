"use client";

import Link from "next/link";
import { useActionState, useState, type ReactNode } from "react";
import { SourceProgress } from "@/components/source/SourceProgress";
import { Tip } from "@/components/work/ui";
import { LabelField, type LabelOption } from "../LabelField";
import { addSourceAction, type AddSourceState } from "./actions";

// The form for adding a source, in the drawer of the Sources page: an
// address, and the document's title and text where the address cannot be
// read from where the deployment runs. The button is disabled while the
// submission is sent, because a submission holds owls and is not safe to
// send twice.
//
// Where the deployment holds material at more than one label, the person
// says which label the source is for. Nothing is preselected.
//
// Reading a source and assessing the claims it brings in are separate work
// at separate prices, and most people adding a source want both. So the
// form asks for both by default and its price line states the whole of what
// the submission can come to: the reading's ceiling, held now, and one
// assessment's ceiling for each claim asked for, held as each starts.

/** The claims assessed by default, and the most a submission can ask for (the API's bound). */
const DEFAULT_ASSESS_CLAIMS = 10;
const MAX_ASSESS_CLAIMS = 25;

function owlsText(n: number): string {
  const s = Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  return `${s} ${n === 1 ? "owl" : "owls"}`;
}
export function AddSourceForm({
  labels,
  cost,
  price,
  party,
  close,
}: {
  /** The ceilings the price line is worked from; absent where the account could not be read. */
  price?: { reading: number | null; assessment: number | null; balance: number | null };
  labels?: { must_choose: boolean; labels: LabelOption[] } | null;
  /** The owl line: the ceiling held and the balance. */
  cost?: ReactNode;
  /** The line on whose material it is recorded as. */
  party?: ReactNode;
  /** The address of the page without the drawer. */
  close: string;
}) {
  const [state, action, pending] = useActionState<AddSourceState, FormData>(addSourceAction, {});
  const [assess, setAssess] = useState(true);
  const [count, setCount] = useState(DEFAULT_ASSESS_CLAIMS);
  const asked = assess ? count : 0;
  const total =
    price && price.reading !== null && price.assessment !== null ? price.reading + asked * price.assessment : null;
  if (state.submitted) {
    return (
      <div className="w-col">
        <div className="w-banner w-ok" role="status">
          {state.submitted.waitingForReview
            ? "Submitted. It waits for review; nothing is read from it until it is admitted."
            : "Submitted. It is queued to be read."}{" "}
          What follows shows here as it happens, and on the source&rsquo;s page.
        </div>
        <SourceProgress sourceId={state.submitted.sourceId} always />
        <div className="w-row">
          {state.submitted.contributionId && (
            <Link className="w-btn" href={`/contributions/${state.submitted.contributionId}`}>
              The submission and its review
            </Link>
          )}
          <Link className="w-btn" href={`/sources/${state.submitted.sourceId}`}>
            The source&rsquo;s page
          </Link>
          <Link className="w-btn w-ghost" href={close} scroll={false}>
            Done
          </Link>
        </div>
      </div>
    );
  }
  return (
    <form action={action} className="w-form">
      <div className="w-field">
        <label htmlFor="s-url">URL</label>
        <input id="s-url" className="w-input" name="url" type="url" required placeholder="https://" autoComplete="off" />
        <span className="w-help">An address the graph already holds reuses that source, as it was first read</span>
      </div>
      {labels && (
        <LabelField
          mine={labels}
          tip="Who may read the source and what agents record from it. Chosen now; the source keeps it. Its text goes only to the model providers and outside services cleared for this label."
        />
      )}
      <div className="w-field">
        <label htmlFor="s-title">
          Title <span className="w-faint" style={{ fontWeight: 400 }}>optional</span>
        </label>
        <input id="s-title" className="w-input" name="title" maxLength={500} autoComplete="off" placeholder="The address stands in if empty" />
      </div>
      <div className="w-field">
        <label htmlFor="s-text" className="w-row" style={{ gap: 6 }}>
          Paste text <span className="w-faint" style={{ fontWeight: 400 }}>optional</span>{" "}
          <Tip>The text is stored as you give it, with its fingerprint, and that is what is read.</Tip>
        </label>
        <textarea id="s-text" className="w-input" name="content" rows={7} placeholder="Paste the document's text" />
        <span className="w-help">For an address that can&rsquo;t be fetched from here, or may change</span>
      </div>
      <div className="w-field">
        <label className="w-row" style={{ gap: 8 }}>
          <input type="checkbox" checked={assess} onChange={(e) => setAssess(e.target.checked)} />
          <span>Assess the claims it brings in</span>
          <Tip>
            Reading a source records the claims it states and matches them to the graph. It judges none of them. With
            this on, an assessment is ordered for each claim from the source that has none, the most important first,
            once the source is read. Each is charged as it starts and can be cancelled free before then.
          </Tip>
        </label>
        {assess && (
          <label className="w-row w-small" style={{ gap: 8 }}>
            <span>Up to</span>
            <input
              className="w-input"
              style={{ width: "5em" }}
              type="number"
              min={1}
              max={MAX_ASSESS_CLAIMS}
              value={count}
              onChange={(e) => setCount(Math.max(1, Math.min(MAX_ASSESS_CLAIMS, Math.floor(Number(e.target.value) || 1))))}
            />
            <span>claims</span>
          </label>
        )}
        <input type="hidden" name="assess_claims" value={asked} />
        {!assess && <span className="w-help">The source is read and its claims are recorded unassessed</span>}
      </div>
      {total !== null && price && price.reading !== null && price.assessment !== null && (
        <div className="w-banner w-small" role="status">
          <b style={{ fontWeight: 600 }}>Up to {owlsText(total)} in all</b>
          {price.balance !== null && <> <span className="w-faint">·</span> you have {owlsText(price.balance).replace(/ owls?$/, "")}</>}
          <br />
          Reading: up to {owlsText(price.reading)}, held now.
          {asked > 0 && (
            <>
              {" "}
              Assessing: up to {owlsText(price.assessment)} a claim, up to {owlsText(asked * price.assessment)} for{" "}
              {asked}, held as each starts.
            </>
          )}{" "}
          Unused owls return.
          {price.balance !== null && total > price.balance && (
            <>
              <br />
              Your balance is below this ceiling: an assessment that starts with too little left fails and charges nothing.
            </>
          )}
        </div>
      )}
      {cost && <div className="w-banner w-small">{cost}</div>}
      {party && <div className="w-row w-muted w-small">{party}</div>}
      <div className="w-form-foot">
        <button className="w-btn w-pri" type="submit" disabled={pending}>
          {pending ? "Submitting…" : asked > 0 ? "Add source and assess its claims" : "Add source"}
        </button>
        <Link className="w-btn w-ghost" href={close} scroll={false}>
          Cancel
        </Link>
        <span className="w-faint w-small">Reviewed before anything is read</span>
        {state.error && (
          <span className="w-said w-error" role="alert">
            {state.error}
          </span>
        )}
      </div>
    </form>
  );
}
