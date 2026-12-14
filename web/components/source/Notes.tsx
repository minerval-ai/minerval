import { useState } from "react";
import Link from "next/link";
import type { DocumentInstance, ExaminationFinding } from "@/lib/types";
import { Swatch } from "@/components/Assessment";
import { statusMeta } from "@/lib/ontology";
import { agentName, clip, SUPPORT_CLS, SUPPORT_WORD, when, type ExamView } from "./model";
import s from "./source.module.css";

export function Tick({ ev, small }: { ev: ExamView; small?: boolean }) {
  return (
    <span
      className={`${s.tick} ${small ? s.tickSm : ""}`}
      style={{ background: ev.color }}
      title={`Examination ${ev.code}: ${ev.short}`}
      aria-label={`Examination ${ev.code}`}
    >
      {ev.code}
    </span>
  );
}

// One claim's appearance at a passage, and that claim's Steward's reading of
// it, in that claim's voice. The page's own words stop at the labels, which
// say whose each fact is: the claim's status, how the passage stands toward
// the claim, and what its Steward made of the passage. A long reading opens
// on request, so a margin does not run far past its passage.
const STANCE_WORD: Record<string, string> = {
  affirms: "Affirms it",
  denies: "Denies it",
  poses: "Asks it",
  mentions: "Mentions it",
};
const STANCE_TITLE: Record<string, string> = {
  affirms: "This passage affirms the claim as stated.",
  denies: "This passage denies the claim as stated.",
  poses: "This passage asks the question without answering it.",
  mentions: "This passage refers to the claim without taking a side.",
};
/** A reading longer than this shows its start, and the rest on request. */
const READING_SHOWN = 280;

export function ReadingNote({ inst }: { inst: DocumentInstance }) {
  const r = inst.reading;
  const [whole, setWhole] = useState(false);
  const note = r?.note?.trim() ?? "";
  const long = note.length > READING_SHOWN + 60;
  const shown = long && !whole ? `${note.slice(0, note.lastIndexOf(" ", READING_SHOWN)).replace(/[\s,;:]+$/, "")}…` : note;
  return (
    <div className={s.note}>
      <Link className={s.nclaim} href={`/claims/${inst.claim.id}`}>{inst.claim.text}</Link>
      <dl className={s.nfacts}>
        <dt>Claim</dt>
        <dd>
          {inst.claim.status ? (
            <>
              <Swatch status={inst.claim.status} />
              <span className={statusMeta(inst.claim.status).cls}>{statusMeta(inst.claim.status).label}</span>
            </>
          ) : (
            <>
              <span className="swatch st-unassessed" aria-hidden />
              <span>Unassessed</span>
            </>
          )}
        </dd>
        {STANCE_WORD[inst.stance] && (
          <>
            <dt>This passage</dt>
            <dd title={STANCE_TITLE[inst.stance]}>{STANCE_WORD[inst.stance]}</dd>
          </>
        )}
        <dt>Its Steward</dt>
        <dd>
          {r ? (
            <>
              <b className={SUPPORT_CLS[r.support]}>{SUPPORT_WORD[r.support] ?? r.support}</b>
              {r.source_read ? " · read whole" : <span className={s.caution}> · read from the quoted passage alone</span>}
            </>
          ) : (
            <span className={s.caution}>Not yet read</span>
          )}
        </dd>
      </dl>
      {note && (
        <p className={s.nread}>
          {shown}
          {long && (
            <>
              {" "}
              <button type="button" className={s.nmore} aria-expanded={whole} onClick={() => setWhole(!whole)}>
                {whole ? "Less" : "The whole reading"}
              </button>
            </>
          )}
        </p>
      )}
      {inst.quoted_parts && <QuotedCuts parts={inst.quoted_parts} />}
    </div>
  );
}

// A quotation with cuts in it ("[...]"): the pieces the claim quotes, and
// between them, bracketed and muted, what each cut left out. The cut is the
// recorder's, so the page shows what it skipped beside what it joined.
function QuotedCuts({ parts }: { parts: NonNullable<DocumentInstance["quoted_parts"]> }) {
  const cuts = parts.filter((p) => p.omitted).length;
  return (
    <details className={s.cuts}>
      <summary>
        Quoted with {cuts === 1 ? "a cut" : `${cuts} cuts`}: what {cuts === 1 ? "it leaves" : "they leave"} out
      </summary>
      <p>
        {parts.map((p, i) =>
          p.omitted ? (
            <span key={i} className={s.omitted} title="Left out of the quotation">
              {" "}{p.text}{" "}
            </span>
          ) : (
            <span key={i}>{p.text}</span>
          )
        )}
      </p>
    </details>
  );
}

// A finding, attributed to the examination that made it. No disposition: the
// page shows who cites it and what the Audit agent noted, nothing more.
export function FindingNote({
  f, ev, names, off, full, where,
}: {
  f: ExaminationFinding;
  ev: ExamView;
  names: Map<string, string>;
  off?: boolean;
  full?: boolean;
  where?: React.ReactNode;
}) {
  const cited = f.cited_by_claims;
  return (
    <div className={`${s.fcard} ${off ? s.off : ""}`}>
      <span className={s.fh}>
        <Tick ev={ev} small />
        <span>{f.facet}</span>
        {where}
        <span>{when(f.created_at)}</span>
      </span>
      <p className={s.fstate}>{f.statement}</p>
      {full && f.evidence && (
        <p className={s.fev}>
          <span className="sc">Evidence</span> {f.evidence}
        </p>
      )}
      <p className={s.fcite}>
        {cited.length ? (
          <>
            Cited in the reading of{" "}
            {cited.map((id, i) => (
              <span key={id}>
                {i > 0 && "; "}
                <Link href={`/claims/${id}`}>{clip(names.get(id) ?? id, 48)}</Link>
              </span>
            ))}
          </>
        ) : (
          <span className={s.caution}>Not cited by any claim&rsquo;s reading</span>
        )}
      </p>
      {f.audit_notes.map((n, i) => (
        <p key={i} className={s.audit}>
          <span className="sc">Audit note</span> · {agentName(n.created_by)} · {when(n.created_at)}
          <br />
          {n.note}
        </p>
      ))}
    </div>
  );
}
