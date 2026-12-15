import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DocumentInstance, DocumentSegment, ExaminationFinding, SourceDocument } from "@/lib/types";
import { markdownTableRows, tableRows, textPlan, WHOLE_TEXT_PASSAGES, type ExamView, type Group, type Leaf, type SectionPlan } from "./model";
import { FindingNote, ReadingNote, Tick } from "./Notes";
import { CoverageStrip, EXAMINED_ANY } from "./CoverageStrip";
import s from "./source.module.css";

type Findings = Map<string, Array<{ f: ExaminationFinding; ev: ExamView }>>;

// The document as annotated text (#507), drawn once, in its own order, each
// claim's reading and each finding beside the passage it is about. A short
// document is shown whole. A longer one opens the sections the graph's work
// touched and folds the rest to their headings, and inside an open section
// the passages far from anything marked fold too (model.ts, textPlan): a
// scraped page is mostly its site's navigation, and a report is mostly
// sections no claim quotes. Each fold opens where it is, so a passage and
// its notes appear once on the page, never again in a copy below.
export function AnnotatedText({
  doc, groups, exams, findings, names, shown, setShown, map = true,
}: {
  doc: SourceDocument | null;
  groups: Group[];
  exams: ExamView[];
  findings: Findings;
  names: Map<string, string>;
  shown: string | null;
  setShown: (id: string | null) => void;
  /**
   * The passage map and its legend. Left out when there is no examination and
   * at most one marked passage: a strip with one cell marked says nothing the
   * passage below it does not.
   */
  map?: boolean;
}) {
  const [all, setAll] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [goTo, setGoTo] = useState<string | null>(null);
  const only = exams.find((e) => e.exam.id === shown) ?? null;
  const leaves = groups.flatMap((g) => g.leaves);
  const marked = leaves.filter((l) => l.seg.instances.length > 0).length;
  const touchedCount = leaves.filter((l) => l.seg.instances.length > 0 || (findings.get(l.seg.id)?.length ?? 0) > 0).length;
  // Showing one examination over the text is reading its coverage, which
  // needs the whole text.
  const whole = all || !!only;
  const plan = useMemo(
    () => textPlan(groups, (l) => l.seg.instances.length > 0 || (findings.get(l.seg.id)?.length ?? 0) > 0, whole),
    [groups, findings, whole],
  );
  const folds = !whole && leaves.length > WHOLE_TEXT_PASSAGES;
  const anchored = leaves.reduce((n, l) => n + (findings.get(l.seg.id)?.length ?? 0), 0);
  const unanchored = doc?.unanchored ?? [];
  const sections = plan.filter((p) => p.g.label).length;

  const open = (...ids: string[]) => setOpened((cur) => new Set([...cur, ...ids]));

  // A link to a passage or a section (the rail's, or one from another page)
  // opens whatever folds it, then goes there.
  useEffect(() => {
    const follow = () => {
      const id = decodeURIComponent(window.location.hash.slice(1));
      const seg = id.startsWith("seg-") ? id.slice(4) : null;
      const sec = id.startsWith("sec-") ? id.slice(4) : null;
      if (!seg && !sec) return;
      const ids: string[] = [];
      for (const p of plan) {
        if (sec && p.g.id === sec) ids.push(p.g.id);
        for (const part of p.parts) {
          if (part.kind === "fold" && part.leaves.some((l) => l.seg.id === seg)) ids.push(p.g.id, part.id);
          if (part.kind === "leaf" && part.leaf.seg.id === seg) ids.push(p.g.id);
        }
      }
      if (ids.length) {
        open(...ids);
        setGoTo(id);
      }
    };
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, [plan]);
  useEffect(() => {
    if (!goTo) return;
    document.getElementById(goTo)?.scrollIntoView({ block: "start" });
    setGoTo(null);
  }, [goTo, opened]);

  return (
    <section id="text">
      <h2 className={s.h2}>
        Text
        {groups.length > 0 && (
          <span className={s.cnt}>
            {sections > 1 && `${sections} sections · `}
            {leaves.length} passages · {marked} marked
            {exams.length > 0 && ` · ${anchored} ${anchored === 1 ? "finding" : "findings"} anchored`}
          </span>
        )}
      </h2>

      {!doc ? (
        <p className={s.empty}>Not recorded.</p>
      ) : !doc.segmented ? (
        <p className={s.empty} style={{ marginBottom: ".6rem" }}>
          {doc.total_chars > 0
            ? "Stored, not yet divided into passages."
            : "No stored copy. Only the passages claims quote are recorded."}
        </p>
      ) : (
        <>
          {exams.length > 0 && (
            <div className={s.chips} role="group" aria-label="Examination shown on the text">
              <button type="button" className={`${s.chip} ${!only ? s.on : ""}`} aria-pressed={!only} onClick={() => setShown(null)}>
                All examinations
              </button>
              {exams.map((ev) => (
                <button
                  key={ev.exam.id}
                  type="button"
                  className={`${s.chip} ${only === ev ? s.on : ""}`}
                  aria-pressed={only === ev}
                  onClick={() => setShown(only === ev ? null : ev.exam.id)}
                >
                  <Tick ev={ev} small /> {ev.short}
                </button>
              ))}
            </div>
          )}
          {map && <>
          <CoverageStrip groups={groups} exams={exams} only={only} />
          <div className={s.stripl}>
            {exams.length > 0 ? (
              <>
                <span>
                  <span className={s.sw2} style={{ background: only ? only.color : EXAMINED_ANY }} />
                  {only ? `Examined in ${only.code}` : "Examined"}
                </span>
                <span><span className={s.sw2} style={{ background: "var(--rule-soft)" }} />Not examined</span>
              </>
            ) : (
              <span><span className={s.sw2} style={{ background: "var(--rule-soft)" }} />No examination yet</span>
            )}
            <span>
              <span className={s.sw2} style={{ background: "var(--rule-soft)", borderTop: "3px solid var(--ink)" }} />
              Marked passage
            </span>
          </div>
          </>}

          {touchedCount === 0 && <p className={s.empty} style={{ margin: ".6rem 0" }}>No claim quotes it yet.</p>}
          {(folds || all) && (
            <button type="button" className={s.wholeFold} aria-expanded={all} onClick={() => setAll((w) => !w)}>
              {all ? "Fold to the marked passages" : "Open the whole text"}
            </button>
          )}
          {only && !all && <p className={s.empty} style={{ margin: ".4rem 0" }}>The full text, as {only.code} examined it.</p>}
          {plan.map((p) => (
            <SectionBlock
              key={p.g.id}
              p={p}
              opened={opened}
              open={open}
              go={(id) => setGoTo(id)}
              exams={exams}
              only={only}
              findings={findings}
              names={names}
            />
          ))}
        </>
      )}

      {unanchored.length > 0 && (
        <>
          {doc?.segmented && (
            <h3 className={s.h2}>
              Not found in the text <span className={s.cnt}>{unanchored.length}</span>
            </h3>
          )}
          {unanchored.map((i) => (
            <QuotedRow key={i.instance_id} inst={i} />
          ))}
        </>
      )}
      {doc && !doc.segmented && unanchored.length === 0 && (
        <p className={s.empty} style={{ marginTop: ".5rem" }}>No claim quotes it yet.</p>
      )}
    </section>
  );
}

// One section: its heading, then its passages, or, folded, what it holds
// (the headings inside it, else how it begins) and a way to open it.
function SectionBlock({
  p, opened, open, go, exams, only, findings, names,
}: {
  p: SectionPlan;
  opened: ReadonlySet<string>;
  open: (...ids: string[]) => void;
  go: (id: string) => void;
  exams: ExamView[];
  only: ExamView | null;
  findings: Findings;
  names: Map<string, string>;
}) {
  const { g } = p;
  const folded = p.folded && !opened.has(g.id);
  const marks = g.leaves.filter((l) => l.seg.instances.length > 0).length;
  const label = g.label ?? (folded ? "Opening" : null);
  let lastSub: string | null = null;
  const row = (l: Leaf) => {
    const showSub = l.sub && l.sub !== lastSub;
    lastSub = l.sub;
    return (
      <Fragment key={l.seg.id}>
        {showSub && <div className={s.sub}>{l.sub}</div>}
        <PassageRow leaf={l.seg} exams={exams} only={only} findings={findings.get(l.seg.id) ?? []} names={names} />
      </Fragment>
    );
  };

  return (
    <div className={s.group} id={`sec-${g.id}`}>
      {label && (
        <div className={s.gh}>
          {label}
          <span className={s.cnt}>
            {g.leaves.length} {unitOf(g.leaves, g.leaves.length)}
            {marks > 0 && ` · ${marks} marked`}
          </span>
        </div>
      )}
      {folded ? (
        <div className={s.folded}>
          {p.subs.length > 0 ? (
            <ul className={s.subList}>
              {p.subs.map((sub) => {
                const first = g.leaves.find((l) => l.sub === sub)!;
                return (
                  <li key={sub}>
                    <button
                      type="button"
                      onClick={() => {
                        open(g.id);
                        go(`seg-${first.seg.id}`);
                      }}
                    >
                      {sub}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            p.preview && <p className={s.preview}>{p.preview}</p>
          )}
          <button type="button" className={s.fold} aria-expanded={false} onClick={() => open(g.id)}>
            Open this section
          </button>
        </div>
      ) : (
        p.parts.map((part) =>
          part.kind === "leaf" ? (
            row(part.leaf)
          ) : opened.has(part.id) ? (
            <Fragment key={part.id}>{part.leaves.map(row)}</Fragment>
          ) : (
            <button key={part.id} type="button" className={s.fold} aria-expanded={false} onClick={() => open(part.id)}>
              {foldWords(part.leaves)}
            </button>
          ),
        )
      )}
    </div>
  );
}

function foldWords(leaves: Leaf[]): ReactNode {
  const subs = [...new Set(leaves.map((l) => l.sub).filter(Boolean))];
  const n = leaves.length;
  return `${n} more ${unitOf(leaves, n)}${subs.length ? `, under ${subs.length > 2 ? `${subs.slice(0, 2).join(", ")} and ${subs.length - 2} more headings` : subs.join(" and ")}` : ""}`;
}

function unitOf(leaves: Leaf[], n = 2): string {
  const kinds = new Set(leaves.map((l) => l.seg.kind));
  const one = kinds.size === 1 ? [...kinds][0] : "passage";
  const word = one === "reference" ? "reference" : one === "note" ? "note" : one === "table" ? "table" : "passage";
  return n === 1 ? word : `${word}s`;
}

function PassageRow({
  leaf, exams, only, findings, names,
}: {
  leaf: DocumentSegment;
  exams: ExamView[];
  only: ExamView | null;
  findings: Array<{ f: ExaminationFinding; ev: ExamView }>;
  names: Map<string, string>;
}) {
  const by = (only ? [only] : exams).filter((ev) => ev.covered.has(leaf.id));
  const dim = only && by.length === 0;
  const marked = leaf.instances.length > 0;
  const kindCls = leaf.kind === "reference" ? s.ref : leaf.kind === "note" ? s.knote : "";
  return (
    <div className={`${s.prow} ${dim ? s.dim : ""}`} id={`seg-${leaf.id}`}>
      <div className={s.gut}>
        {by.map((ev) => <Tick key={ev.exam.id} ev={ev} small />)}
      </div>
      <div className={`${s.ptext} ${marked ? s.marked : findings.length ? s.found : ""} ${kindCls}`}>
        {leaf.label && <span className={s.plabel}>{leaf.label}</span>}
        <SegmentText seg={leaf} />
      </div>
      {(marked || findings.length > 0) && (
        <div className={s.mg}>
          {leaf.instances.map((i) => <ReadingNote key={i.instance_id} inst={i} />)}
          {findings.map(({ f, ev }) => (
            <FindingNote key={f.id} f={f} ev={ev} names={names} off={!!only && only !== ev} />
          ))}
        </div>
      )}
    </div>
  );
}

function Table({ rows }: { rows: string[][] }) {
  return (
    <table>
      <thead>
        <tr>{rows[0]!.map((c, i) => <th key={i}><Inline text={c} /></th>)}</tr>
      </thead>
      <tbody>
        {rows.slice(1).map((r, i) => (
          <tr key={i}>{r.map((c, j) => <td key={j}><Inline text={c} /></td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

function SegmentText({ seg }: { seg: DocumentSegment }) {
  const text = seg.text ?? "";
  if (seg.kind === "table") {
    const rows = tableRows(text);
    return <div className={s.ptab}>{rows ? <Table rows={rows} /> : <pre>{text}</pre>}</div>;
  }
  return <Blocks text={text} />;
}

const FENCE = /^(`{3,}|~{3,})/;
const ITEM = /^\s*(?:[-*•]|\d+[.)])\s+/;

/**
 * A passage's text with the light markdown a document written in it uses
 * (a report an agent filed, a README): lists, a table, a fenced block,
 * bold and code. The words are the document's; only their layout is read.
 * Anything else is the text as stored.
 */
function Blocks({ text }: { text: string }) {
  const lines = text.split("\n");
  const trimmed = lines.map((l) => l.trim()).filter(Boolean);
  const rows = markdownTableRows(trimmed);
  if (rows) return <div className={s.ptab}><Table rows={rows} /></div>;
  // A fenced block, or a piece of one the blank lines inside it divided.
  if (FENCE.test(trimmed[0] ?? "") || FENCE.test(trimmed[trimmed.length - 1] ?? "")) {
    const body = lines.filter((l, i) => !((i === 0 || i === lines.length - 1) && FENCE.test(l.trim()))).join("\n");
    return <div className={s.ptab}><pre>{body}</pre></div>;
  }
  const out: ReactNode[] = [];
  let para: string[] = [];
  let items: string[] = [];
  let ordered = false;
  const flushPara = () => {
    if (para.length) out.push(<p key={out.length}><Inline text={para.join(" ")} /></p>);
    para = [];
  };
  const flushItems = () => {
    if (!items.length) return;
    const list = items.map((it, i) => <li key={i}><Inline text={it} /></li>);
    out.push(ordered ? <ol key={out.length} className={s.plist}>{list}</ol> : <ul key={out.length} className={s.plist}>{list}</ul>);
    items = [];
  };
  for (const line of lines) {
    if (ITEM.test(line)) {
      flushPara();
      if (!items.length) ordered = /^\s*\d/.test(line);
      items.push(line.replace(ITEM, ""));
    } else if (items.length && /^\s{2,}\S/.test(line)) {
      items[items.length - 1] += ` ${line.trim()}`;
    } else {
      flushItems();
      if (line.trim()) para.push(line.trim());
    }
  }
  flushPara();
  flushItems();
  return <>{out}</>;
}

/** Bold (**…**) and code (`…`) inside a line; everything else as written. */
function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("**") && p.endsWith("**") && p.length > 4 ? (
          <b key={i}>{p.slice(2, -2)}</b>
        ) : p.startsWith("`") && p.endsWith("`") && p.length > 2 ? (
          <code key={i}>{p.slice(1, -1)}</code>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

// A claim's quoted passage that is not in (or has no) stored text: shown as
// the claim recorded it, with the reading beside it.
function QuotedRow({ inst }: { inst: DocumentInstance }) {
  return (
    <div className={s.prow}>
      <div className={s.gut} />
      <div className={`${s.ptext} ${s.marked}`}>
        <span className={s.plabel}>As quoted</span>
        <p className={s.quote}>{inst.verbatim_text}</p>
      </div>
      <div className={s.mg}>
        <ReadingNote inst={inst} />
      </div>
    </div>
  );
}
