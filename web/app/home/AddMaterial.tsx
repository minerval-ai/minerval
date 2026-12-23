"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import type { GraphLabelOption } from "@/components/account/GraphLabelChoice";
import { addMaterialAction, type AddMaterialState } from "./actions";
import styles from "./home.module.css";

// Filing a source from the home page. Where it goes is the one choice: the
// public graph, where anyone reads it and what it says is assessed for
// everyone, or a private graph of the person's. "Only you" is offered before
// the person has a graph and makes it when first used. The button is
// disabled while the submission is sent, because a submission holds owls.
export function AddMaterial({
  options,
  mayMakeGraph,
  cost,
  startAt = "",
}: {
  /** The labels of the private graphs the person belongs to. */
  options: GraphLabelOption[];
  /** Whether "Only you" is offered to a person with no graph of their own yet. */
  mayMakeGraph: boolean;
  /** The line on what submitting holds. */
  cost: string;
  /** The choice of who reads it that the form opens on: "" is anyone, or a label, or "only-you". */
  startAt?: string;
}) {
  const [state, action, pending] = useActionState<AddMaterialState, FormData>(addMaterialAction, {});
  if (state.submitted) {
    const s = state.submitted;
    return (
      <div className={styles.done} role="status">
        <p>
          Submitted{s.where === "private" ? " to your private graph" : " to the public graph"}. It waits for review; nothing is
          read from it until it is admitted.
          {s.madeGraph && " Your private graph was made to hold it."}
        </p>
        <p className={styles.doneLinks}>
          {s.contributionId && <Link href={`/contributions/${s.contributionId}`}>The submission and its review</Link>}
          {s.madeGraph && <Link href="/gates">What leaves your private graph</Link>}
          <Link href="/home">Add another</Link>
        </p>
      </div>
    );
  }
  const choice = options.length > 0 || mayMakeGraph;
  const [where, setWhere] = useState(startAt);
  return (
    <form action={action} className={styles.form}>
      <label>
        <span>Address</span>
        <input name="url" type="url" required placeholder="https://" autoComplete="off" />
      </label>
      <label>
        <span>
          Title <span className={styles.optional}>optional</span>
        </span>
        <input name="title" maxLength={500} autoComplete="off" />
      </label>
      <label>
        <span>
          Text <span className={styles.optional}>optional; what is read when the address cannot be fetched</span>
        </span>
        <textarea name="content" rows={4} />
      </label>
      {choice && <WhoReads options={options} mayMakeGraph={mayMakeGraph} where={where} setWhere={setWhere} />}
      <p className={styles.cost}>{cost}</p>
      {state.error && <p className="form-error">{state.error}</p>}
      <button type="submit" disabled={pending}>
        {pending ? "submitting…" : "Add source"}
      </button>
    </form>
  );
}

// The one choice made with anything filed from the home page: the public
// graph, or a label of a private graph the person reads. "Only you" is
// offered before the person has a graph and makes it when first used.
export function WhoReads({
  options,
  mayMakeGraph,
  where,
  setWhere,
}: {
  options: GraphLabelOption[];
  mayMakeGraph: boolean;
  where: string;
  setWhere: (label: string) => void;
}) {
  return (
    <fieldset className={styles.where}>
      <legend>Who reads it</legend>
      <label>
        <input type="radio" name="label" value="" checked={where === ""} onChange={() => setWhere("")} />
        <span>
          <b>Anyone</b> It is filed on the public graph, and assessed there for everyone.
        </span>
      </label>
      {options.map((o) => (
        <label key={o.name}>
          <input type="radio" name="label" value={o.name} checked={where === o.name} onChange={() => setWhere(o.name)} />
          <span>
            <b>{o.word}</b> It is filed in the private graph and read only there. Its text goes only to the
            providers that graph&rsquo;s label is cleared for.
          </span>
        </label>
      ))}
      {options.length === 0 && mayMakeGraph && (
        <label>
          <input type="radio" name="label" value="only-you" checked={where === "only-you"} onChange={() => setWhere("only-you")} />
          <span>
            <b>Only you</b> It is filed in your private graph, which is made now if you have none. Its text goes
            only to the model providers this site uses, which you can narrow afterwards.
          </span>
        </label>
      )}
      {options.length === 0 && mayMakeGraph && where === "only-you" && (
        <label className={styles.nested}>
          <input type="checkbox" name="propose" defaultChecked />
          <span>
            <b>Offer what it says about the world to the public graph</b> Only the wording of each claim,
            question or quantity read from it is offered, as a proposal: not the document or anything else in
            your graph. A Redactor keeps back wording about your own affairs, and asks you where it is unsure.
            What it lets through goes as soon as it is ready, and what is admitted there stays public. On Boundaries you can have it wait some hours first, or decide each one yourself.
          </span>
        </label>
      )}
      {options.length === 0 && mayMakeGraph && where === "only-you" && (
        <label className={styles.nested}>
          <input type="checkbox" name="fund" defaultChecked />
          <span>
            <b>Let your graph pay for work on the public graph</b> Once you put owls in your graph, it can spend them
            on assessments of the public claims yours rest on. Which claims it paid for is public. Readers see that a private
            graph paid, and not whose. On Boundaries you can turn this off, or have your name shown.
            <input type="text" className={styles.stake} name="stake" maxLength={500} placeholder="Any stake you have in those answers, shown with them" aria-label="Any stake you have in those answers" />
          </span>
        </label>
      )}
    </fieldset>
  );
}
