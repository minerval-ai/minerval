"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import type { GraphLabelOption } from "@/components/account/GraphLabelChoice";
import { WhoReads } from "./AddMaterial";
import { askForArtifactAction, type AskForArtifactState } from "./actions";
import styles from "./home.module.css";

// Asking for an artifact from the home page (constitution §II.6): a node its
// Steward writes and keeps current. The person names it, may send what they
// have written for the Steward to read, and chooses the public graph or a
// private graph of theirs. The proposal is reviewed like any other. The
// button is disabled while it is sent, because a proposal holds owls.

const KINDS = [
  { value: "other", word: "A document", what: "Its title", hint: "A primer, a brief, a reading of a debate: what it is of, in a line that tells it from others." },
  { value: "model", word: "A model of how something works", what: "Its title", hint: "What it is a model of, in a line that tells it from others." },
  { value: "list", word: "A list", what: "What it lists", hint: "What qualifies an entry, clearly enough that a reader could check a candidate against it." },
  { value: "timeline", word: "A timeline", what: "What it is the timeline of", hint: "Of what, over what period, and what counts as an event." },
  { value: "view", word: "A view for a site of mine to read", what: "What it is for and what it covers", hint: "What will read it, and what of the graph it needs. Your site reads the content as JSON at the artifact\u2019s own address." },
] as const;

export function AskForArtifact({
  options,
  mayMakeGraph,
  cost,
}: {
  options: GraphLabelOption[];
  mayMakeGraph: boolean;
  /** The line on what proposing holds. */
  cost: string;
}) {
  const [state, action, pending] = useActionState<AskForArtifactState, FormData>(askForArtifactAction, {});
  const [kind, setKind] = useState<(typeof KINDS)[number]["value"]>("other");
  const [where, setWhere] = useState("");
  if (state.asked) {
    const a = state.asked;
    return (
      <div className={styles.done} role="status">
        <p>
          Proposed{a.where === "private" ? " in your private graph" : " to the public graph"}. It waits for review; once it
          is admitted its Steward writes it, and it opens from the proposal&rsquo;s page.
          {a.madeGraph && " Your private graph was made to hold it."}
        </p>
        <p className={styles.doneLinks}>
          <Link href={`/contributions/${a.contributionId}`}>The proposal and its review</Link>
          <Link href="/home">Ask for another</Link>
        </p>
      </div>
    );
  }
  const k = KINDS.find((x) => x.value === kind)!;
  const takesMaterial = kind === "other" || kind === "model";
  return (
    <form action={action} className={styles.form}>
      <label>
        <span>Kind</span>
        <select name="kind" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          {KINDS.map((x) => (
            <option key={x.value} value={x.value}>
              {x.word}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>
          {k.what} <span className={styles.optional}>{k.hint}</span>
        </span>
        <textarea name="specification" rows={2} maxLength={2000} required />
      </label>
      {takesMaterial && (
        <label>
          <span>
            What you have <span className={styles.optional}>optional; notes or a draft its Steward reads as a source. The artifact&rsquo;s text is the Steward&rsquo;s.</span>
          </span>
          <textarea name="material" rows={5} maxLength={60000} />
        </label>
      )}
      {kind === "view" && (
        <label>
          <span>
            The form your site needs{" "}
            <span className={styles.optional}>
              optional; a JSON Schema. Its Steward writes content that matches it, or tells you why the form had to change. A place marked{" "}
              <code>&quot;x-minerval-node&quot;: true</code> holds a claim or another node, with its judgment.
            </span>
          </span>
          <textarea name="json_schema" rows={8} maxLength={60000} spellCheck={false} />
        </label>
      )}
      {(options.length > 0 || mayMakeGraph) && (
        <WhoReads options={options} mayMakeGraph={mayMakeGraph} where={where} setWhere={setWhere} />
      )}
      <p className={styles.cost}>{cost}</p>
      {state.error && <p className="form-error">{state.error}</p>}
      <button type="submit" disabled={pending}>
        {pending ? "proposing…" : "Ask for it"}
      </button>
    </form>
  );
}
