import Link from "next/link";
import type { ReactNode } from "react";
import { SeveralAssessments, SeveralCounted } from "@/components/SeveralAssessments";
import type { CaseElement, CaseNodeRef, ClaimDetail, SafetyCaseDetail } from "@/lib/types";
import { CASE_FRAMEWORK, CASE_VERDICT, DEFINED_IN, LIST_FIDELITY, isCaseVerdict, isFidelity, statusMeta } from "@/lib/ontology";
import { buildClaimTextMap } from "@/lib/claim-links";
import { mcpAddress } from "@/lib/mcp-address";
import { modelDisplayName } from "@/lib/model-names";
import { estimateAsRecorded } from "@/lib/quantity";
import { Credence, Importance, StandingBadge, StatusBadge, Unassessed } from "@/components/Assessment";
import { AssessmentText } from "@/components/AssessmentText";
import { ArgumentText } from "@/components/ArgumentText";
import { Term } from "@/components/Term";
import { Contribute } from "@/components/claim/Contribute";
import { CiteClaim } from "@/components/claim/CiteClaim";
import { FidelityBadge } from "@/components/list/ListView";
import { AdequacyMark } from "@/components/model/ModelView";
import { PageHead } from "@/components/PageHead";
import listStyles from "@/components/list/list.module.css";
import styles from "./case.module.css";
import { ExpandAll } from "./ExpandAll";
import { ArtifactProvenance } from "@/components/artifact/ArtifactProvenance";

// A safety case's page (constitution §II.6, #1211). It leads with the case's
// argument structure, drawn as a tree and then listed a row to an element,
// each row opening for what the case says of the element. Then two judgments,
// side by side and never merged: the graph's own assessment of the conclusion
// as an ordinary claim, and the case's verdict, which says whether the case
// establishes that conclusion to its standard. Then the reasons for the
// verdict, the issues still unresolved, and the check of form, where items
// that say the same thing are said once. The specification is in the margin.
//
// An element may also be an assumption the case takes as given, another case
// whose conclusion it relies on, or a model it relies on in a regime (#1441).
// Each shows the judgment the graph holds of what it presents: the other
// case's verdict, the model's judgment in that regime.
//
// The graph has no defeaters. "Defeater" is the part an ordinary claim plays
// in this case's structure, so the word appears only inside the structure,
// and the status shown beside such a claim is the graph's assessment of it,
// labelled as that, apart from where the doubt stands in the case.

function fmtDate(iso: string) {
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? "–"
    : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

const BLOCK: Record<string, string> = {
  decomposition: "Decomposition",
  substitution: "Substitution",
  concretion: "Concretion",
  calculation: "Calculation",
  evidence_incorporation: "Evidence incorporation",
};

const STANDING: Record<string, string> = { open: "Open", answered: "Answered", sustained: "Sustained" };

const words = (s: string) => s.replace(/_/g, " ");
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const anchorOf = (elementId: string) => `element-${elementId}`;

/** An element in a line: the node it presents, or a step's inference. */
function labelOf(e: CaseElement): string {
  return e.node?.text || e.statement;
}

export function frameworkWords(framework: string): string {
  return CASE_FRAMEWORK[framework] ?? capital(words(framework));
}

/** Where a defeater stands in the case. A sustained one that a party accepted is a residual doubt. */
function standingWords(e: CaseElement): string {
  if (e.standing === "sustained" && e.accepted_by) return `Residual doubt, accepted by ${e.accepted_by}`;
  return e.standing ? (STANDING[e.standing] ?? capital(words(e.standing))) : "Not recorded";
}

/** The graph's own judgment of a node, exactly as the node's page shows it. */
function NodeMark({ node, size = "sm" }: { node: CaseNodeRef; size?: "sm" | "lg" }) {
  const j = node.judgment;
  if (node.kind === "quantity") {
    return j?.estimate ? <span className="qty-chip">{estimateAsRecorded(j.estimate)}</span> : <Unassessed />;
  }
  if (node.kind === "question") return <StandingBadge standing={j?.standing ?? null} size={size} />;
  if (node.kind === "artifact") {
    return (
      <>
        <FidelityBadge fidelity={j?.fidelity ?? null} size={size} />
        {j?.headline && <AdequacyMark value={j.headline} size={size} />}
      </>
    );
  }
  return (
    <>
      {j?.status ? <StatusBadge status={j.status} size={size} /> : <Unassessed />}
      <SeveralAssessments id={node.id} n={node.judgments_in_force} />
    </>
  );
}

function Spec({ c, title }: { c: SafetyCaseDetail; title: string }) {
  const spec = c.spec;
  if (!spec) return null;
  // The specification's words, unless they are the title above (a case made
  // before it had words of its own takes its title as them).
  const words = spec.statement && spec.statement.trim() !== title.trim() ? spec.statement : null;
  const notYet = <span className={styles.specOf}>not yet written out</span>;
  return (
    <dl id="specification" className={listStyles.railSpec} aria-label="What the case is about">
        {words && (
          <>
            <dt>Specification</dt>
            <dd>{words}</dd>
          </>
        )}
        {spec.system ? (
          <>
            <dt>System</dt>
            <dd>{spec.system}</dd>
            <dt>Deployment</dt>
            <dd>{spec.deployment}</dd>
            <dt>Standard</dt>
            <dd>
              {spec.standard} <span className={styles.specOf}>Standard of: {spec.standard_of}</span>
            </dd>
          </>
        ) : (
          <>
            <dt>System and standard</dt>
            <dd>{notYet}</dd>
          </>
        )}
        <dt>Framework</dt>
        <dd>{spec.framework ? frameworkWords(spec.framework) : notYet}</dd>
        <dt>Does not cover</dt>
        <dd>{spec.not_covered ?? <span className={styles.specOf}>Nothing stated.</span>}</dd>
    </dl>
  );
}

const BULLET = /^\s*(?:[-•*]|\d+[.)])\s+/;

/**
 * A paragraph as its lead and the items of a list in it, where it has one:
 * lines that start with a bullet, or items run together after a colon as
 * ": - a; - b". Null where the paragraph is plain prose.
 */
function listIn(para: string): { lead: string; items: string[] } | null {
  const lines = para.split("\n");
  if (lines.filter((l) => BULLET.test(l)).length >= 2) {
    const lead: string[] = [];
    const items: string[] = [];
    for (const l of lines) {
      if (BULLET.test(l)) items.push(l.replace(BULLET, ""));
      else if (items.length === 0) lead.push(l);
      else items[items.length - 1] += ` ${l.trim()}`;
    }
    return { lead: lead.join(" ").trim(), items };
  }
  const parts = para.split(/(?<=[:;])\s+-\s+(?=\S)/);
  if (parts.length >= 3) return { lead: parts[0].trim(), items: parts.slice(1) };
  return null;
}

/** The verdict's reasons as written: paragraphs, any list in them set as one, claims linked by what they say. */
function CaseProse({ text, texts }: { text: string; texts: Map<string, string> }) {
  return (
    <>
      {text.trim().split(/\n{2,}/).map((para, i) => {
        const list = listIn(para);
        if (!list) {
          return (
            <p key={i}>
              <ArgumentText content={para} texts={texts} />
            </p>
          );
        }
        return (
          <div key={i}>
            {list.lead && (
              <p>
                <ArgumentText content={list.lead} texts={texts} />
              </p>
            )}
            <ul className={styles.reasons}>
              {list.items.map((item, j) => (
                <li key={j}>
                  <ArgumentText content={item.trim().replace(/;$/, "")} texts={texts} />
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </>
  );
}

/** What the verdict rests on and what would change it, at the page's full width. */
function VerdictReasons({ c, texts }: { c: SafetyCaseDetail; texts: Map<string, string> }) {
  const a = c.assessment;
  if (!a?.verdict_basis && !a?.would_change) return null;
  return (
    <section id="verdict-basis" className={styles.reasonsSection}>
      {a.verdict_basis && (
        <>
          <h2>Basis of the verdict</h2>
          <div className="assessment-body">
            <CaseProse text={a.verdict_basis} texts={texts} />
          </div>
        </>
      )}
      {a.would_change && (
        <>
          <h2>What would change the verdict</h2>
          <div className="assessment-body">
            <CaseProse text={a.would_change} texts={texts} />
          </div>
        </>
      )}
    </section>
  );
}

/** The two judgments. They are about different things and can differ; neither is shown as the other. */
function Judgments({ c }: { c: SafetyCaseDetail }) {
  const a = c.assessment;
  const verdict = a?.verdict ?? c.verdict;
  return (
    <section id="judgments" className={styles.pair} aria-label="The conclusion's assessment and the case's verdict">
      <div className={styles.judgment}>
        <span className="sc">The conclusion, as a claim: where the evidence stands</span>
        {c.conclusion ? (
          <>
            <p className={styles.conclusion}>
              <Link href={`/claims/${c.conclusion.id}`}>{c.conclusion.text}</Link>
            </p>
            <div className={styles.marks}>
              <NodeMark node={c.conclusion} size="lg" />
              <Credence value={c.conclusion.judgment?.credence} />
            </div>
          </>
        ) : (
          <p className={listStyles.empty}>The case names no conclusion this reader can open.</p>
        )}
        <p className={styles.about}>
          The graph&rsquo;s own assessment of the conclusion as an ordinary claim, made on its own page. The case&rsquo;s verdict does not
          change it.
        </p>
      </div>
      <div className={styles.judgment}>
        <span className="sc">The case&rsquo;s verdict</span>
        {isCaseVerdict(verdict) ? (
          <p className={styles.verdict}>{CASE_VERDICT[verdict]}.</p>
        ) : (
          <p className={`${styles.verdict} ${styles.verdictNone}`}>The case has not yet been judged against its standard.</p>
        )}
        <div className={styles.marks}>
          <span className={styles.marksLabel}>As a piece of work</span>
          <FidelityBadge fidelity={c.fidelity} size="lg" of="case" />
        </div>
        {a && (
          <p className={styles.when}>
            Last judged {fmtDate(a.assessed_at)}
            {a.model ? ` · ${modelDisplayName(a.model)}` : ""}
            {(a.verdict_basis || a.would_change) && (
              <>
                {" · "}
                <a href="#verdict-basis">why</a>
              </>
            )}
          </p>
        )}
        <p className={styles.about}>
          A statement about the case under its standard, where the burden is on the case. It is not the conclusion&rsquo;s status, and the two
          can differ.
        </p>
      </div>
    </section>
  );
}

function ChangedSince() {
  return (
    <Term
      gloss="This node's verdict moved, or it joined the case, after the case was last judged. The case's Steward has not yet looked at it as it stands."
      href={DEFINED_IN.list}
      className={listStyles.moved}
    >
      changed since judged
    </Term>
  );
}

/** What part an element plays, in a word or two. */
function Role({ e, parent }: { e: CaseElement; parent: CaseElement | null }) {
  if (e.type === "step") {
    const block = e.block ? (BLOCK[e.block] ?? capital(words(e.block))) : null;
    return <span className={styles.role}>{block ? `Step: ${block}` : "Step"}</span>;
  }
  if (e.type === "defeater") {
    return (
      <Term
        gloss="Defeater is the part this claim plays in this case: a doubt raised against the element it hangs under. In the graph it is an ordinary claim, assessed on its own page."
        href={DEFINED_IN.list}
        className={styles.role}
      >
        Defeater
      </Term>
    );
  }
  if (e.type === "assumption") {
    return (
      <Term
        gloss="Something the case takes as given without establishing it. It counts against the case until a party accepts it, and the verdict rests on it once accepted."
        href={DEFINED_IN.list}
        className={styles.role}
      >
        Assumption
      </Term>
    );
  }
  const ROLE: Record<string, string> = {
    case: "Relies on another case",
    model: "Relies on a model",
    side_claim: "Side claim",
    evidence: "Evidence",
  };
  const role =
    e.type === "claim"
      ? parent === null
        ? "Conclusion"
        : parent.type === "defeater"
          ? "Claim answering the doubt"
          : "Claim"
      : (ROLE[e.type] ?? capital(words(e.type)));
  return <span className={styles.role}>{role}</span>;
}

/** Another case this one relies on: what it argues, and its verdict, which this case stands or falls with. */
function ReliedCase({ node }: { node: CaseNodeRef }) {
  const verdict = node.judgment?.verdict;
  return (
    <>
      {node.conclusion && (
        <p className={styles.line}>
          <span className={styles.lineLabel}>The conclusion relied on</span>
          <Link href={`/claims/${node.conclusion.id}`}>{node.conclusion.text}</Link>
        </p>
      )}
      <p className={styles.line}>
        <span className={styles.lineLabel}>That case&rsquo;s verdict</span>
        <span className={styles.standing}>{isCaseVerdict(verdict) ? CASE_VERDICT[verdict] : "Not yet judged"}</span>
      </p>
    </>
  );
}

/** A model this case relies on: the regime, and the model's judgment there as its own page gives it. */
function ReliedModel({ e }: { e: CaseElement }) {
  const r = e.node?.judgment?.regime;
  return (
    <>
      <p className={styles.line}>
        <span className={styles.lineLabel}>In the regime</span>
        {e.regime}
      </p>
      {e.node && (
        <p className={styles.line}>
          <span className={styles.lineLabel}>The model&rsquo;s judgment there</span>
          {r ? (
            <>
              <AdequacyMark value={r.adequacy} /> <ArgumentText content={r.basis} />
            </>
          ) : (
            <span className={styles.standing}>The model&rsquo;s judgment names no regime in these words.</span>
          )}
        </p>
      )}
    </>
  );
}

/** How doubts and what the case leans on follow its premises under one parent, so a step's argument reads first. */
const RANK: Record<string, number> = { side_claim: 1, assumption: 2, model: 2, defeater: 3 };

/** The elements as a tree: tops first (the conclusion, and anything hanging under an element the case does not hold), siblings by position. */
function treeOf(elements: CaseElement[]): { tops: CaseElement[]; children: Map<string, CaseElement[]> } {
  const ids = new Set(elements.map((e) => e.id));
  const ordered = [...elements].sort((a, b) => (RANK[a.type] ?? 0) - (RANK[b.type] ?? 0) || a.position - b.position);
  const children = new Map<string, CaseElement[]>();
  const tops: CaseElement[] = [];
  for (const e of ordered) {
    if (e.parent === null || !ids.has(e.parent) || e.parent === e.id) tops.push(e);
    else children.set(e.parent, [...(children.get(e.parent) ?? []), e]);
  }
  return { tops, children };
}

/** Each element's number on the page: its place reading the tree from the top. */
function numbered(tops: CaseElement[], children: Map<string, CaseElement[]>): Map<string, number> {
  const numbers = new Map<string, number>();
  const walk = (e: CaseElement) => {
    if (numbers.has(e.id)) return;
    numbers.set(e.id, numbers.size + 1);
    for (const k of children.get(e.id) ?? []) walk(k);
  };
  tops.forEach(walk);
  return numbers;
}

/**
 * An element's mark, centred on the origin, in the shapes a Claims, Arguments,
 * Evidence diagram uses: a claim an ellipse, an argument step a rounded box,
 * evidence a rectangle. A doubt is a diamond.
 */
function Shape({ type, a, b }: { type: string; a: number; b: number }) {
  switch (type) {
    case "step":
      return <rect x={-a} y={-b} width={2 * a} height={2 * b} rx={b * 0.75} />;
    case "evidence":
      return <rect x={-a} y={-b} width={2 * a} height={2 * b} />;
    case "defeater":
      return <polygon points={`${-a * 1.2},0 0,${-b * 1.25} ${a * 1.2},0 0,${b * 1.25}`} />;
    case "model":
      return <polygon points={`${-a},0 ${-a / 2},${-b} ${a / 2},${-b} ${a},0 ${a / 2},${b} ${-a / 2},${b}`} />;
    case "case":
      return (
        <>
          <rect x={-a} y={-b} width={2 * a} height={2 * b} />
          <rect x={-a + 2} y={-b + 2} width={2 * a - 4} height={2 * b - 4} fill="none" />
        </>
      );
    case "assumption":
      return <ellipse rx={a} ry={b} strokeDasharray="3 2" />;
    case "side_claim":
      return <ellipse rx={a} ry={b} strokeDasharray="1 1.8" />;
    default:
      return <ellipse rx={a} ry={b} />;
  }
}

/** The colour an element's mark takes: the status the graph gives the claim it presents, and ink otherwise. */
function toneOf(e: CaseElement): string {
  const status = e.node?.kind === "claim" ? e.node.judgment?.status : null;
  return status ? statusMeta(status).cls : styles.noTone;
}

const KIND: Record<string, string> = {
  claim: "Claim",
  step: "Argument step",
  side_claim: "Side claim",
  evidence: "Evidence",
  defeater: "Defeater",
  assumption: "Assumption",
  case: "Another case",
  model: "Model",
};

function Glyph({ type, tone }: { type: string; tone: string }) {
  return (
    <svg viewBox="-12 -9 24 18" className={`${styles.glyph} ${type === "step" ? styles.stepTone : tone}`} aria-hidden>
      <g stroke="currentColor" fill="currentColor" fillOpacity={type === "step" ? 0 : 0.16} strokeWidth="1.2">
        <Shape type={type} a={9.5} b={6.5} />
      </g>
    </svg>
  );
}

/** The structure drawn as a tree: every element a numbered mark that leads to its row below. */
function Diagram({
  tops, children, numbers,
}: {
  tops: CaseElement[];
  children: Map<string, CaseElement[]>;
  numbers: Map<string, number>;
}) {
  const DX = 25, DY = 44, A = 10, B = 8, PAD = 16;
  const at = new Map<string, { x: number; y: number; e: CaseElement }>();
  let leaves = 0;
  let deepest = 0;
  const place = (e: CaseElement, depth: number, seen: ReadonlySet<string>): number => {
    deepest = Math.max(deepest, depth);
    const under = seen.has(e.id) ? [] : (children.get(e.id) ?? []);
    const below = new Set(seen).add(e.id);
    const xs = under.map((k) => place(k, depth + 1, below));
    const x = xs.length > 0 ? (xs[0] + xs[xs.length - 1]) / 2 : leaves++ * DX;
    at.set(e.id, { x, y: depth * DY, e });
    return x;
  };
  for (const t of tops) place(t, 0, new Set());
  const W = Math.max(1, leaves - 1) * DX + 2 * PAD;
  const H = deepest * DY + 2 * PAD;
  const types = [...new Set([...at.values()].map((p) => p.e.type))].filter((t) => KIND[t]);
  types.sort((x, y) => Object.keys(KIND).indexOf(x) - Object.keys(KIND).indexOf(y));

  return (
    <figure className={styles.figure}>
      <div className={styles.diagramScroll}>
        <svg viewBox={`${-PAD} ${-PAD} ${W} ${H}`} width={W} height={H} style={{ minWidth: Math.min(W, 520) }} className={styles.diagram} role="img" aria-label="The case's argument structure as a tree">
          {[...at.values()].map(({ x, y, e }) => {
            const p = e.parent ? at.get(e.parent) : undefined;
            if (!p || p.e.id === e.id) return null;
            const mid = (p.y + y) / 2;
            return (
              <path
                key={`edge-${e.id}`}
                d={`M${p.x},${p.y + B} C${p.x},${mid} ${x},${mid} ${x},${y - B - 2}`}
                className={e.type === "defeater" ? styles.edgeDoubt : e.type === "side_claim" ? styles.edgeSide : styles.edge}
              />
            );
          })}
          {[...at.values()].map(({ x, y, e }) => (
            <a key={e.id} href={`#${anchorOf(e.id)}`}>
              <title>{`${numbers.get(e.id)}. ${e.type === "step" && e.block ? `${BLOCK[e.block] ?? words(e.block)}: ` : `${KIND[e.type] ?? words(e.type)}: `}${labelOf(e)}`}</title>
              {/* The colour is set on the mark and not on its link, where the site's colour for a visited link would replace it. */}
              <g className={e.type === "step" ? styles.stepTone : toneOf(e)} transform={`translate(${x},${y})`} stroke="currentColor" fill="currentColor" fillOpacity={e.type === "step" ? 0 : 0.16} strokeWidth={e.type === "defeater" && e.standing !== "answered" ? 1.8 : 1.1}>
                <Shape type={e.type} a={A} b={B} />
              </g>
              <text x={x} y={y + 2.8} className={styles.diagramNum}>{numbers.get(e.id)}</text>
            </a>
          ))}
        </svg>
      </div>
      <figcaption className={styles.legend}>
        {types.map((t) => (
          <span key={t}>
            <Glyph type={t} tone={styles.noTone} /> {KIND[t]}
          </span>
        ))}
        <span>Colour: the graph&rsquo;s assessment of the claim presented</span>
      </figcaption>
    </figure>
  );
}

/** Where a defeater stands, or whether an assumption is accepted, in a word or two for the element's row. */
function caseMark(e: CaseElement): string | null {
  if (e.type === "defeater") {
    if (e.standing === "sustained") return e.accepted_by ? "Residual doubt" : "Sustained, not accepted";
    return e.standing ? (STANDING[e.standing] ?? capital(words(e.standing))) : "Standing not recorded";
  }
  if (e.type === "assumption") return e.accepted_by ? "Accepted" : "Not accepted";
  return null;
}

function Element({
  e, parent, kids, seen, numbers,
}: {
  e: CaseElement;
  parent: CaseElement | null;
  /** Every element's children, by the element they hang under. */
  kids: Map<string, CaseElement[]>;
  /** The elements on the path down to this one, so a malformed structure that loops is drawn once. */
  seen: ReadonlySet<string>;
  numbers: Map<string, number>;
}) {
  const isStep = e.type === "step";
  const isDefeater = e.type === "defeater";
  const under = seen.has(e.id) ? [] : (kids.get(e.id) ?? []);
  const below = new Set(seen).add(e.id);
  const mark = caseMark(e);
  const steps = under.filter((k) => k.type === "step");
  const rest = under.filter((k) => k.type !== "step");
  const row = (k: CaseElement) => <Element key={k.id} e={k} parent={e} kids={kids} seen={below} numbers={numbers} />;
  return (
    <li id={anchorOf(e.id)} className={styles.element}>
      <details className={styles.item}>
        <summary className={styles.row}>
          <span className={styles.num}>{numbers.get(e.id)}</span>
          <Glyph type={e.type} tone={toneOf(e)} />
          <span className={styles.rowBody}>
            <span className={styles.rowHead}>
              <Role e={e} parent={parent} />
              {mark && <span className={styles.chip}>{mark}</span>}
              {e.node && <NodeMark node={e.node} />}
              {e.departure && <span className={styles.note}>departs from the framework</span>}
              {e.raised_in_published === false && <span className={styles.note}>added</span>}
              {e.changed_since && <ChangedSince />}
            </span>
            <span className={styles.rowText}>
              {isStep ? (
                <span className={styles.inference}>{e.statement}</span>
              ) : e.node ? (
                e.node.text
              ) : (
                <span className={styles.gone}>A node no longer in the graph</span>
              )}
            </span>
          </span>
        </summary>
        <div className={styles.more}>
          {!isStep && (
            <>
              {e.node && (
                <p className={styles.line}>
                  <Link href={`/claims/${e.node.id}`}>
                    Open this {e.type === "case" ? "case" : e.type === "model" ? "model" : e.node.kind === "claim" ? "claim" : words(String(e.node.kind))}
                    &rsquo;s page
                  </Link>
                  , where the graph assesses it on its own evidence.
                </p>
              )}
              {e.type === "case" && e.node && <ReliedCase node={e.node} />}
              {e.type === "model" && <ReliedModel e={e} />}
              <p className={styles.line}>
                <span className={styles.lineLabel}>{isDefeater ? "Doubt raised" : "Role in the case"}</span>
                {e.statement}
              </p>
            </>
          )}
          {isDefeater && (
            <>
              <p className={styles.line}>
                <span className={styles.lineLabel}>Standing in this case</span>
                <span className={styles.standing}>{standingWords(e)}</span>
                {e.standing_reason ? `. ${e.standing_reason}` : ""}
              </p>
              {e.standing === "sustained" && e.accepted_by && e.acceptance && (
                <p className={styles.line}>
                  <span className={styles.lineLabel}>Reason for acceptance</span>
                  {e.acceptance}
                </p>
              )}
            </>
          )}
          {e.type === "assumption" && (
            <p className={styles.line}>
              <span className={styles.lineLabel}>Acceptance</span>
              {e.accepted_by ? (
                <>
                  <span className={styles.standing}>By {e.accepted_by}</span>
                  {e.acceptance ? `. ${e.acceptance}` : ""}
                </>
              ) : (
                <span className={styles.standing}>Not accepted by anyone</span>
              )}
            </p>
          )}
          {e.departure && (
            <p className={styles.line}>
              <span className={styles.lineLabel}>Departure from the framework</span>
              {e.departure}
            </p>
          )}
        </div>
      </details>
      {/* A step stands directly under the claim it argues for, and its premises a level in, so a
          claim, its argument and the next claims read as two levels and not three. */}
      {steps.length > 0 && <ol className={styles.flat}>{steps.map(row)}</ol>}
      {rest.length > 0 && <ol>{rest.map(row)}</ol>}
    </li>
  );
}

type Numbers = Map<string, number>;

function Structure({ c, numbers }: { c: SafetyCaseDetail; numbers: Numbers }) {
  const { tops, children } = treeOf(c.elements);
  const added = c.not_raised_in_published.length;
  return (
    <section id="structure">
      <h2>
        Argument structure <span className={listStyles.count}>{c.elements.length}</span>
      </h2>
      {tops.length === 0 ? (
        <p className={listStyles.empty}>The case has no structure yet.</p>
      ) : (
        <>
          <Diagram tops={tops} children={children} numbers={numbers} />
          <div className={styles.treeBar}>
            <span>
              Select an element to read its role in the case. Each status is the graph&rsquo;s own assessment of the node.
            </span>
            <ExpandAll within="structure-tree" className={styles.expandAll} />
          </div>
          <ol id="structure-tree" className={styles.tree}>
            {tops.map((e) => (
              <Element key={e.id} e={e} parent={null} kids={children} seen={new Set()} numbers={numbers} />
            ))}
          </ol>
          {added > 0 && (
            <p id="adds" className={styles.quiet}>
              {added} of the {c.elements.length} elements {added === 1 ? "is" : "are"} marked &ldquo;added&rdquo;: the developer&rsquo;s published
              case does not raise {added === 1 ? "it" : "them"}.
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** An element named in a list: its number and what it presents, on one line, leading to its row in the structure. */
function ElementRef({ e, numbers, children }: { e: CaseElement; numbers: Numbers; children?: ReactNode }) {
  return (
    <li>
      <a href={`#${anchorOf(e.id)}`} className={styles.ref}>
        <span className={styles.num}>{numbers.get(e.id)}</span>
        <span className={styles.refText}>{labelOf(e)}</span>
      </a>
      {children}
    </li>
  );
}

interface Group {
  title: string;
  note: string | null;
  elements: CaseElement[];
  /** How many items the group stands for, some of which may name no element. */
  n: number;
}

/** Items that say the same thing, said once, with the elements they are about beneath. */
function Groups({ groups, numbers }: { groups: Group[]; numbers: Numbers }) {
  return (
    <ul className={styles.groups}>
      {groups.map((g) => (
        <li key={`${g.title}|${g.note}`}>
          <p className={styles.groupTitle}>
            {g.title} {g.n > 1 && <span className={listStyles.count}>{g.n}</span>}
          </p>
          {g.note && <p className={styles.groupNote}>{g.note}</p>}
          {g.elements.length > 0 && (
            <ul className={styles.refs}>
              {g.elements.map((e) => (
                <ElementRef key={e.id} e={e} numbers={numbers} />
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
}

function grouped<T extends { element: string | null }>(
  items: T[], byId: Map<string, CaseElement>, of: (x: T) => { title: string; note: string | null },
): Group[] {
  const groups = new Map<string, Group>();
  for (const x of items) {
    const { title, note } = of(x);
    const key = `${title}|${note}`;
    const g = groups.get(key) ?? { title, note, elements: [], n: 0 };
    const e = x.element ? byId.get(x.element) : undefined;
    if (e) g.elements.push(e);
    g.n += 1;
    groups.set(key, g);
  }
  return [...groups.values()];
}

const ISSUE: Record<string, string> = {
  open_defeater: "Defeaters neither answered nor sustained",
  sustained_defeater_not_accepted: "Defeaters sustained and not accepted as residual doubts",
  assumption_not_accepted: "Assumptions no party has accepted",
};

function CountsAgainst({ c, byId, numbers }: { c: SafetyCaseDetail; byId: Map<string, CaseElement>; numbers: Numbers }) {
  const groups = grouped(c.counts_against, byId, (x) => ({ title: ISSUE[x.kind] ?? x.message, note: null }));
  return (
    <section id="counts-against">
      <h2>
        Unresolved issues {c.counts_against.length > 0 && <span className={listStyles.count}>{c.counts_against.length}</span>}
      </h2>
      <p className={styles.sectionNote}>
        The case carries the burden of proof, so each item counts against it until resolved. None is a finding about a claim the case presents.
      </p>
      {groups.length === 0 ? <p className={styles.quiet}>No unresolved issues in the structure.</p> : <Groups groups={groups} numbers={numbers} />}
    </section>
  );
}

function Accepted({
  id, title, note, ids, byId, numbers,
}: {
  id: string;
  title: string;
  note: string;
  ids: string[];
  byId: Map<string, CaseElement>;
  numbers: Numbers;
}) {
  const items = ids.map((x) => byId.get(x)).filter((e): e is CaseElement => !!e);
  if (items.length === 0) return null;
  return (
    <section id={id}>
      <h2>
        {title} <span className={listStyles.count}>{items.length}</span>
      </h2>
      <p className={styles.sectionNote}>{note}</p>
      <ul className={styles.refs}>
        {items.map((e) => (
          <ElementRef key={e.id} e={e} numbers={numbers}>
            <span className={styles.where}>Accepted by {e.accepted_by}</span>
          </ElementRef>
        ))}
      </ul>
    </section>
  );
}

/** The cases this one succeeds and those that succeed it, for a later model or deployment, each with what changed. */
function Successions({ c }: { c: SafetyCaseDetail }) {
  const before = c.succeeds ?? [];
  const after = c.succeeded_by ?? [];
  if (before.length === 0 && after.length === 0) return null;
  const list = (items: typeof before) => (
    <ul className={styles.plain}>
      {items.map((s) => (
        <li key={s.case_id}>
          <Link href={`/claims/${s.case_id}`}>{s.text}</Link>
          <span className={styles.where}>What changed: {s.note}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <section id="succession">
      <h2>Earlier and later cases</h2>
      <p className={styles.sectionNote}>
        A case for a later model or another deployment is another case. These are the cases this one replaces, and those that replace it.
      </p>
      {before.length > 0 && (
        <>
          <p className={styles.quiet}>This case succeeds:</p>
          {list(before)}
        </>
      )}
      {after.length > 0 && (
        <>
          <p className={styles.quiet}>This case is succeeded by:</p>
          {list(after)}
        </>
      )}
    </section>
  );
}

function Form({ c, byId, numbers }: { c: SafetyCaseDetail; byId: Map<string, CaseElement>; numbers: Numbers }) {
  const { framework, well_formed, failures } = c.form;
  if (failures.length === 0) {
    if (!well_formed || framework === "none") return null;
    return <p className={styles.quiet}>The case is well formed under its framework ({frameworkWords(framework)}).</p>;
  }
  const groups = grouped(failures, byId, (f) => ({
    title: f.message,
    note: f.departure ? `Recorded as a departure from the framework: ${f.departure}` : null,
  }));
  return (
    <section id="form">
      <h2>
        Form check <span className={listStyles.count}>{failures.length}</span>
      </h2>
      <p className={styles.sectionNote}>
        {framework === "none"
          ? "The case names no framework. These are failures of what any case's structure must be."
          : `Failures of form under the case's framework (${frameworkWords(framework)}).`}{" "}
        One recorded as a departure does not count against the case. Whether a step is sound or a doubt is answered is a matter of judgment,
        not of form.
      </p>
      <Groups groups={groups} numbers={numbers} />
    </section>
  );
}

/**
 * The case in its framework's form, from the API. The API's public address is
 * read as the pages that tell people how to connect read it (lib/mcp-address.ts);
 * where it cannot be read there is no link to give.
 */
async function CaseExportLink({ claimId }: { claimId: string }) {
  const { apiBase } = await mcpAddress();
  if (!apiBase) return null;
  return (
    <p className={styles.quiet}>
      <a href={`${apiBase}/claims/${claimId}/cae`}>Export this case</a>: its structure in Claims, Arguments, Evidence form, as JSON, with each
      node&rsquo;s assessment as it stands when exported. See <Link href="/docs/citing#export">Export it</Link>.
    </p>
  );
}

export function CaseView({ detail, fixture = false }: { detail: ClaimDetail; fixture?: boolean }) {
  const { claim } = detail;
  const c = detail.safety_case!;
  const a = c.assessment;
  const byId = new Map(c.elements.map((e) => [e.id, e]));
  const texts = buildClaimTextMap(detail.tree);
  for (const e of c.elements) if (e.node) texts.set(e.node.id, e.node.text);
  const tree = treeOf(c.elements);
  const numbers = numbered(tree.tops, tree.children);

  return (
    <article className="col">
      <PageHead
        back={{ href: "/graph", label: "the graph" }}
        kicker="Safety case"
        tags={
          <>
            {claim.state !== "active" && <span className="tag">{claim.state.replace(/_/g, " ")}</span>}
            {fixture && (
              <span className="tag" title="The API is not connected; showing a design fixture.">
                fixture data
              </span>
            )}
            {typeof claim.importance === "number" && (
              <span style={{ marginLeft: "auto" }}>
                <Importance value={claim.importance} />
              </span>
            )}
          </>
        }
        variant="statement"
        title={claim.text}
      />

      <Structure c={c} numbers={numbers} />

      <Judgments c={c} />

      {c.stale && (
        <p className={listStyles.stale} role="status">
          <span className="sc">Stale</span>{" "}
          {c.changed_nodes === 1
            ? "One node the case draws on has changed since this case was judged."
            : `${c.changed_nodes} nodes the case draws on have changed since this case was judged.`}{" "}
          The verdict and the judgment below were made against the graph as it was; the structure shows each node&rsquo;s assessment as it is
          now.
        </p>
      )}

      <VerdictReasons c={c} texts={texts} />

      {a?.summary ? (
        <section>
          <h2>Assessment</h2>
          <div className="assessment-body">
            <AssessmentText content={a.summary} texts={texts} />
          </div>
          {a.gaps && (
            <p className={listStyles.gaps}>
              <span className="sc">Known to be missing</span> {a.gaps}
            </p>
          )}
          {a.reasoning_trace && a.reasoning_trace !== a.summary && (
            <details className="reasoning-detail">
              <summary>Full reasoning</summary>
              <div className="reasoning">
                <AssessmentText content={a.reasoning_trace} texts={texts} />
              </div>
            </details>
          )}
        </section>
      ) : (
        !a && <p className={listStyles.empty}>Not yet judged.</p>
      )}

      <CountsAgainst c={c} byId={byId} numbers={numbers} />
      <Accepted
        id="residual-doubts"
        title="Residual doubts"
        note="Doubts the case sustains and proceeds past, each accepted by a named party. The verdict rests on them."
        ids={c.residual_doubts}
        byId={byId}
        numbers={numbers}
      />
      <Accepted
        id="assumptions"
        title="Accepted assumptions"
        note="Taken as given without being established, each accepted by a named party. The verdict rests on them."
        ids={c.accepted_assumptions ?? []}
        byId={byId}
        numbers={numbers}
      />
      <Form c={c} byId={byId} numbers={numbers} />
      <Successions c={c} />

      <ArtifactProvenance detail={detail} noun="safety case" />
      <div className="page-exits">
        {!fixture && <CaseExportLink claimId={claim.id} />}
        <CiteClaim claimId={claim.id} />
      </div>
      <Contribute claimId={claim.id} />

      <hr className="thin" />
      <p className={listStyles.foot}>
        Created by {claim.created_by} · {fmtDate(claim.created_at)}.{" "}
        <Term
          gloss="A safety case argues one conclusion about one system in one deployment, to a stated standard, from nodes the graph holds. It is judged for how far it can be relied on and for whether it establishes its conclusion to that standard. Neither judgment changes the assessment of any claim it presents (constitution §II.6)."
          href={DEFINED_IN.list}
        >
          What a safety case is
        </Term>
        .
      </p>
    </article>
  );
}

// The left margin of a case's page: its verdict and its fidelity, each named, and a jump-list.
export function CaseRail({ detail }: { detail: ClaimDetail }) {
  const c = detail.safety_case!;
  const f = isFidelity(c.fidelity) ? LIST_FIDELITY[c.fidelity] : null;
  const defeaters = c.elements.filter((e) => e.type === "defeater").length;
  const items: [string, string, number | null][] = [
    ["structure", c.elements.length === 1 ? "element" : "elements", c.elements.length],
    ["judgments", "conclusion and verdict", null],
    ["counts-against", c.counts_against.length === 1 ? "unresolved issue" : "unresolved issues", c.counts_against.length],
    ["residual-doubts", c.residual_doubts.length === 1 ? "residual doubt" : "residual doubts", c.residual_doubts.length],
    ["assumptions", (c.accepted_assumptions ?? []).length === 1 ? "accepted assumption" : "accepted assumptions", (c.accepted_assumptions ?? []).length],
    ["form", c.form.failures.length === 1 ? "form failure" : "form failures", c.form.failures.length],
    ["adds", "not in the developer's published case", c.not_raised_in_published.length],
    ["succession", "earlier and later cases", (c.succeeds ?? []).length + (c.succeeded_by ?? []).length],
  ];
  return (
    <aside className={listStyles.rail} aria-label="Safety case">
      <span className="sc">Safety case</span>
      <p className={listStyles.railFidelity}>
        {c.verdict === "established" ? "establishes its conclusion" : c.verdict === "not_established" ? "does not yet establish its conclusion" : "not yet judged"}
        {c.stale && <span className={listStyles.railStale}> · stale</span>}
      </p>
      <ul className={listStyles.railList}>
        <li>
          as a piece of work: {f ? <><span aria-hidden>{f.glyph}</span> {f.label.toLowerCase()}</> : "unjudged"}
        </li>
        {items
          .filter(([id, , n]) => n === null || n > 0 || id === "counts-against")
          .map(([id, label, n]) => (
            <li key={id}>
              <a href={`#${id}`}>
                {n !== null && <span className={listStyles.railN}>{n}</span>} {label}
              </a>
            </li>
          ))}
        {defeaters > 0 && (
          <li>
            {defeaters} {defeaters === 1 ? "defeater" : "defeaters"} in the structure
          </li>
        )}
      </ul>
      <SeveralCounted n={c.elements.filter((e) => (e.node?.judgments_in_force ?? 0) > 1).length} of="elements" />
      <Spec c={c} title={detail.claim.text} />
    </aside>
  );
}
