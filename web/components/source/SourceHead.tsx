import Link from "next/link";
import type { SourcePage } from "@/lib/types";
import { EVENT_WORD, kindLabel, noneLine, partialDate, when, type ExamView, type Group } from "./model";
import { Prominence } from "./Prominence";
import s from "./source.module.css";
import { PageHead } from "@/components/PageHead";
import { isReadingAddress } from "@/lib/source-address";

// Identity, then what has happened to the document since: facts that need no
// judgment, first on the page (#507). The byline names what is known; a gap
// is said in the Record. The band and the prominence figures are for a busy
// page: on a source quoted once and nothing else, every cell said "None".
export function SourceHead({
  page, groups, exams, busy, sample,
}: { page: SourcePage; groups: Group[]; exams: ExamView[]; busy: boolean; sample: boolean }) {
  const { source, versions, copies, copy_of, events } = page.facts;
  const interests = page.facts.interests ?? [];
  const doc = page.document;
  const published = partialDate(source.published_date);
  const later = versions.filter((v) => v.later);
  const claimIds = new Set<string>();
  // The words of each claim the document states, to name the claim an
  // interest is recorded for.
  const claimText = new Map<string, string>();
  for (const i of [...(doc?.segments ?? []).flatMap((seg) => seg.instances), ...(doc?.unanchored ?? [])]) {
    claimIds.add(i.claim.id);
    claimText.set(i.claim.id, i.claim.text);
  }
  const nFindings = exams.reduce((n, e) => n + e.exam.findings.length, 0);
  const stored = doc && doc.total_chars > 0;
  const lastEvent = [...events].sort((a, b) => (b.occurred_at ?? b.detected_at).localeCompare(a.occurred_at ?? a.detected_at))[0];

  return (
    <div className={s.head}>
      <PageHead
        kicker="Source"
        tags={
          <>
            <span className="tag kind">{kindLabel(source.source_type)}</span>
            <span className="tag">{stored ? "text stored" : "no stored text"}</span>
            {sample && (
              <span className="tag" title="This preview is not connected to the live graph; this is an invented example.">
                sample
              </span>
            )}
          </>
        }
        variant="statement"
        title={source.title}
      />
      <p className={s.ident}>
        {source.authors.length > 0 && <b>{source.authors.join(", ")}</b>}
        {source.publisher && <span>{source.publisher}</span>}
        {published && <span>Published {published}</span>}
        {source.doi && <a href={`https://doi.org/${source.doi}`}>doi {source.doi}</a>}
        {source.url && !isReadingAddress(source.url) && <a href={source.url} rel="noopener noreferrer">Original&#xFE0E; ↗</a>}
        {source.archived_url && <a href={source.archived_url} rel="noopener noreferrer">Archived copy</a>}
      </p>

      {events.map((e, i) => (
        <div
          key={i}
          className={`${s.notice} ${e.kind === "retraction" || e.kind === "removal" ? s.grave : ""}`}
        >
          <span className="sc">{EVENT_WORD[e.kind]}</span>
          <span>
            {e.occurred_at ? when(e.occurred_at) : `found ${when(e.detected_at)}`}
            {e.note ? ` · ${e.note}` : ""}
          </span>
          {e.notice_url && <a href={e.notice_url} rel="noopener noreferrer">Notice</a>}
        </div>
      ))}
      {later.map((v) => (
        <div key={v.id} className={`${s.notice} ${s.plain}`}>
          <span className="sc">Later version</span>
          <Link href={`/sources/${v.id}`}>{v.title}</Link>
        </div>
      ))}
      {copy_of.map((v) => (
        <div key={v.id} className={`${s.notice} ${s.plain}`}>
          <span className="sc">Copy of</span>
          <Link href={`/sources/${v.id}`}>{v.title}</Link>
        </div>
      ))}
      {/* A recorded interest (§IV.1) is a fact about the source, so it takes the
          plain notice and not the colour of a correction or a retraction. */}
      {interests.map((it, i) => (
        <div key={`interest-${i}`} className={`${s.notice} ${s.plain}`}>
          <span className="sc">Interest recorded</span>
          <span>
            <b>{it.party}</b>
            {` · ${it.stake} `}
            {it.claim_id && (
              <>
                Recorded for{" "}
                <Link href={`/claims/${it.claim_id}`}>
                  {claimText.has(it.claim_id) ? <q>{claimText.get(it.claim_id)}</q> : "one claim"}
                </Link>
                .{" "}
              </>
            )}
            What this source says is evidence, and each claim&rsquo;s Steward weighs it knowing the stake.
          </span>
        </div>
      ))}

      {busy && <>
      {/* Each figure that has something in it; what is absent is said once, at the end. */}
      <div className={s.band}>
        {claimIds.size > 0 && <Fact k="Claims" v={String(claimIds.size)} />}
        {exams.length > 0 && <Fact k="Examinations" v={`${exams.length} · ${nFindings} ${nFindings === 1 ? "finding" : "findings"}`} />}
        <Fact
          k="Text"
          v={!doc ? "Not recorded" : !stored ? "Not stored" : doc.segmented ? `${groups.length} ${groups.length === 1 ? "section" : "sections"}` : "Stored, not divided"}
          quiet={!stored}
        />
        {versions.length > 0 && <Fact k="Versions" v={`${versions.length + 1} known`} />}
        {copies.length > 0 && <Fact k="Copies" v={`${copies.length} recorded`} />}
        {lastEvent && <Fact k="Corrections" v={`${EVENT_WORD[lastEvent.kind]} ${when(lastEvent.occurred_at ?? lastEvent.detected_at)}`} />}
        <span className={s.when}>
          {[
            noneLine(versions.length, copies.length, lastEvent ? 1 : 0, !!source.facts_checked_at),
            source.facts_checked_at ? `Facts checked ${when(source.facts_checked_at)}` : "Facts not yet checked",
          ].filter(Boolean).join(" · ")}
        </span>
      </div>
      <Prominence context={page.context} notes={!doc?.segmented && (doc?.unanchored.length ?? 0) === 0} />
      </>}
    </div>
  );
}

function Fact({ k, v, quiet }: { k: string; v: string; quiet?: boolean }) {
  return (
    <div className={s.bi}>
      <span className="sc">{k}</span>
      <span className={`${s.bv} ${quiet ? s.quiet : ""}`}>{v}</span>
    </div>
  );
}
