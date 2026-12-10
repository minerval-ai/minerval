import {
  buildTextIndex,
  findOccurrences,
  normalizeWithMap,
  occurrenceToRange,
  textRects,
  type TextIndex,
} from "~lib/anchor";
import { parseProse, proseText } from "~lib/prose";
import { normalizePageUrl, pageUrlHash } from "~lib/page-url";
import { getSettings, onSettingsChanged, resolveSitePolicy } from "~lib/settings";
import { submissionLabel, submissionSettled } from "~lib/submission";
import {
  GRAPH_STATUSES,
  LEVEL_VERDICTS,
  STATUS_UNDERLINE,
  type GraphStatus,
  type AnalyzeProgress,
  type AssessmentOrder,
  type BackgroundRequest,
  type ContentRequest,
  type PageAnalysis,
  type PageAnnotation,
  type PageLookup,
  type RecordedPage,
  type Entitlement,
  type PageState,
  type Result,
  type Settings,
  type Submission,
  type SubmissionProgress,
  type Verdict,
} from "~lib/types";

/**
 * Non-destructive page markup: each marked passage is a DOM Range, painted by
 * the browser through the CSS Custom Highlight API, so the page's text is
 * never rewritten and the marks follow it through any reflow (an image or an
 * embed loading, a font swapping in, a resize). Hover and click are found
 * from the pointer's text position. On mutation the text index is rebuilt and
 * annotations re-anchor.
 */

const MAX_CONTENT_CHARS = 200_000;
const MIN_CONTENT_CHARS = 80;

// Public site for contribution deep links (#174). Claim pages come back from
// the API with their full URL; contribution pages (tracking a submission)
// need a base of their own.
const WEB_BASE = "https://minerval.ai";
const MAX_QUOTE_CHARS = 300;
// POST /claims/propose limits.
const MAX_PROPOSED_CLAIM_CHARS = 2_000;
const MAX_ARGUMENT_CHARS = 5_000;

/** Claim-page contribute link, quoting the highlighted passage. */
function contributeUrl(claimUrl: string, quote: string): string {
  const q = quote.length > MAX_QUOTE_CHARS ? `${quote.slice(0, MAX_QUOTE_CHARS)}…` : quote;
  return `${claimUrl}?contribute=challenge&quote=${encodeURIComponent(q)}`;
}

function contributionUrl(sub: Submission): string | null {
  return sub.contribution_id ? `${WEB_BASE}/contributions/${sub.contribution_id}` : null;
}

/** The claim as it would be proposed: the pipeline's neutral form if it has one. */
function proposedClaimText(a: PageAnnotation): string {
  return (a.proposed_canonical_form?.trim() || a.verbatim_text).slice(
    0,
    MAX_PROPOSED_CLAIM_CHARS
  );
}

/**
 * The supporting argument when the reader adds no note of their own. It
 * deliberately carries nothing from the page (no address, title or passage):
 * a proposal keeps only the claim, which is public and canonical, never the
 * page it was read on.
 */
const DEFAULT_ARGUMENT =
  "Proposed by a reader who came across this claim while reading. It is " +
  "stated as fact in published writing and is worth mapping and assessing.";

function owls(n: number): string {
  return `${n} owl${n === 1 ? "" : "s"}`;
}

interface Anchored {
  annotation: PageAnnotation;
  ranges: Range[];
}

const state: {
  settings: Settings | null;
  analysis: PageAnalysis | null;
  anchored: Anchored[];
  running: boolean;
  error: string | null;
  lastUrl: string;
  /** Proposals made from this page, reset on navigation. */
  claimSubmissions: Record<string, Submission>;
  /** The shown analysis is another reader's, from the shared cache. */
  shared: boolean;
  /** The reader opted this page out of sharing (from the popup). */
  shareOptOut: boolean;
  /**
   * Passages the graph recorded from this page when it read it as a source.
   * Kept apart from the analysis: they need none, and a fresh analysis of
   * the page replaces the analysis, not these.
   */
  recorded: PageAnnotation[];
  recordedSources: Array<{ title: string; url: string }>;
  /** Notes Minerval posted to Common Notes on this page (verdict "note"). */
  notes: PageAnnotation[];
  /** Assessments ordered from this page, by node id, until they land. */
  orders: Record<string, AssessmentOrder>;
} = {
  settings: null,
  analysis: null,
  anchored: [],
  running: false,
  error: null,
  lastUrl: location.href,
  claimSubmissions: {},
  shared: false,
  shareOptOut: false,
  recorded: [],
  recordedSources: [],
  notes: [],
  orders: {},
};

function sendToBackground<T>(message: BackgroundRequest): Promise<Result<T>> {
  return chrome.runtime.sendMessage(message) as Promise<Result<T>>;
}

// --- Overlay DOM -------------------------------------------------------------

const STYLE = `
/* Marks are painted by the browser on the page's own text (the CSS Custom
   Highlight API), so they move with it whatever reflows the page. Only these
   properties apply to a highlight: color, background and text-decoration. */
::highlight(minerval-egregious) { background-color: rgba(179, 38, 30, 0.09); text-decoration: underline 2px solid #b3261e; }
::highlight(minerval-contested) { background-color: rgba(158, 124, 32, 0.09); text-decoration: underline 2px dotted #9e7c20; }
::highlight(minerval-oversimplified) { background-color: rgba(110, 110, 110, 0.09); text-decoration: underline 2px dashed #767676; }
::highlight(minerval-noteworthy) { background-color: rgba(62, 98, 138, 0.07); text-decoration: underline 1px solid #3e628a; }
/* Not in the graph yet: present but quiet, so a page full of new claims
   reads as "found, not yet checked" rather than as a wall of warnings. */
::highlight(minerval-unknown) { text-decoration: underline 1px dashed rgba(110, 110, 110, 0.6); }
/* Recorded by the graph from this page. No judgment of the page was made,
   so it takes no verdict's background: a passage that states a claim is
   underlined in the claim's graph status color (STATUS_UNDERLINE); a quantity,
   a question, or a passage that only raises a claim gets the plain marker. */
::highlight(minerval-recorded) { text-decoration: underline 1px solid rgba(62, 98, 138, 0.55); }
${GRAPH_STATUSES.map(
  (s) => `::highlight(minerval-recorded-${s}) { text-decoration: ${STATUS_UNDERLINE[s]}; }`
).join("\n")}
/* A note Minerval posted to Common Notes on this passage. */
::highlight(minerval-note) { background-color: rgba(194, 65, 12, 0.08); text-decoration: underline 2px solid #c2410c; }
::highlight(minerval-hover) { background-color: rgba(62, 98, 138, 0.12); }
html[data-minerval-hover], html[data-minerval-hover] * { cursor: pointer !important; }
.ep-card .ep-status b.ep-s-note { color: #c2410c; }
.ep-card .ep-note-text, .ep-panel .ep-note-text { margin-bottom: 6px; }
.ep-stale { margin: 6px 0; padding: 6px 8px; background: #f4ecd7; color: #5c470f; border-radius: 3px; font-size: 12px; }
.ep-card {
  /* Explicit width: the card lives in a zero-width overlay container, so
     shrink-to-fit (max-width alone) would collapse it to min-content. */
  position: absolute; z-index: 2147483646; width: min(340px, 80vw); padding: 10px 12px;
  box-sizing: border-box;
  background: #fffef9; color: #222; border: 1px solid #b9b5a7; border-radius: 3px;
  box-shadow: 0 2px 8px rgba(0,0,0,0.15);
  font: 13px/1.45 Georgia, 'Times New Roman', serif; pointer-events: auto;
}
.ep-card .ep-status { font: 11px/1 -apple-system, system-ui, sans-serif; letter-spacing: 0.05em;
  text-transform: uppercase; color: #555; margin-bottom: 6px; }
.ep-card .ep-status b.ep-s-contradicted, .ep-card .ep-status b.ep-s-egregious { color: #b3261e; }
.ep-card .ep-status b.ep-s-verified, .ep-card .ep-status b.ep-s-supported { color: #2d6a2d; }
.ep-card .ep-status b.ep-s-inconclusive { color: #7a5f14; }
.ep-card .ep-status b.ep-s-doubtful { color: #8a4a3a; }
.ep-card .ep-status b.ep-s-unknown, .ep-card .ep-status b.ep-s-unassessed { color: #777; }
.ep-card .ep-canonical { font-style: italic; margin-bottom: 6px; }
.ep-card .ep-why { margin-bottom: 6px; }
.ep-card .ep-hint { color: #777; font-size: 11px; }
.ep-panel {
  position: fixed; top: 0; right: 0; bottom: 0; width: 400px; max-width: 92vw;
  z-index: 2147483647; background: #fffef9; color: #222; border-left: 1px solid #b9b5a7;
  box-shadow: -2px 0 12px rgba(0,0,0,0.18); overflow-y: auto; padding: 18px 20px;
  font: 14px/1.55 Georgia, 'Times New Roman', serif;
  overflow-wrap: anywhere;
}
.ep-panel h1 { font-size: 16px; margin: 0 0 4px; }
.ep-panel h2 { font: 600 11px/1 -apple-system, system-ui, sans-serif; letter-spacing: 0.06em;
  text-transform: uppercase; color: #666; margin: 18px 0 6px; }
.ep-panel .ep-close { position: absolute; top: 10px; right: 12px; border: none; background: none;
  font-size: 20px; cursor: pointer; color: #666; }
.ep-panel a { color: #274870; }
.ep-panel ul { padding-left: 18px; margin: 4px 0; }
.ep-panel li { margin-bottom: 6px; }
.ep-panel .ep-quote { border-left: 3px solid #d5d0c2; padding-left: 10px; color: #444; font-style: italic; }
.ep-panel .ep-muted { color: #777; font-size: 12px; }
.ep-badge { display: inline-block; padding: 1px 6px; border-radius: 3px; font: 600 11px/1.6 -apple-system, system-ui, sans-serif; }
.ep-badge.ep-s-verified { background: #e2efe2; color: #2d6a2d; }
.ep-badge.ep-s-supported { background: #e9f0e9; color: #3d6a3d; }
.ep-badge.ep-s-inconclusive { background: #f4ecd7; color: #7a5f14; }
.ep-badge.ep-s-doubtful { background: #f3e6e0; color: #8a4a3a; }
.ep-badge.ep-s-contradicted { background: #f6e0de; color: #b3261e; }
.ep-badge.ep-s-unknown { background: #eee; color: #777; }
.ep-badge.ep-s-unassessed { background: #eee; color: #777; }
.ep-panel .ep-add { margin-top: 18px; padding: 12px; background: #f6f3ea; border: 1px solid #e2ddcd; border-radius: 3px; }
.ep-panel .ep-add p { margin: 0 0 8px; }
.ep-panel textarea { width: 100%; box-sizing: border-box; min-height: 84px; margin: 4px 0 8px;
  font: 13px/1.45 -apple-system, system-ui, sans-serif; padding: 6px; border: 1px solid #c9c4b4; border-radius: 3px; }
.ep-panel button.ep-btn { font: 600 13px/1 -apple-system, system-ui, sans-serif; padding: 8px 12px;
  border-radius: 3px; border: 1px solid #274870; background: #274870; color: #fff; cursor: pointer; }
.ep-panel button.ep-btn:disabled { opacity: 0.6; cursor: default; }
.ep-panel .ep-error { color: #b3261e; font-size: 12px; margin-top: 6px; }
.ep-panel .ep-done { color: #2d6a2d; }
.ep-panel .ep-assess { margin: 10px 0 4px; }
.ep-panel .ep-assess p { margin: 6px 0 0; }
`;

let container: HTMLDivElement | null = null;
let card: HTMLDivElement | null = null;
let panel: HTMLDivElement | null = null;
/** The passage the open panel is about. */
let panelFor: PageAnnotation | null = null;
let cardHideTimer: number | undefined;

function ensureContainer(): HTMLDivElement {
  if (container && container.isConnected) return container;
  const style = document.createElement("style");
  style.setAttribute("data-minerval-ui", "");
  style.textContent = STYLE;
  document.documentElement.appendChild(style);

  container = document.createElement("div");
  container.setAttribute("data-minerval-ui", "");
  Object.assign(container.style, {
    position: "absolute",
    top: "0",
    left: "0",
    width: "0",
    height: "0",
    overflow: "visible",
    pointerEvents: "none",
    zIndex: "2147483645",
  });
  document.documentElement.appendChild(container);
  return container;
}

function verdictLabel(v: Verdict): string {
  switch (v) {
    case "egregious":
      return "Disputed by the claim graph";
    // The page verdict "contested" (the page states an unsettled claim as
    // settled), not a graph status: the statuses are verified, supported,
    // inconclusive, doubtful, contradicted, unknown (#524).
    case "contested":
      return "Unsettled, stated as settled";
    case "oversimplified":
      return "Oversimplified";
    case "noteworthy":
      return "In the claim graph";
    case "unknown":
      return "Not in the claim graph yet";
    case "recorded":
      return "Recorded by the claim graph";
    case "note":
      return "Minerval's note on Common Notes";
    default:
      return "";
  }
}

/**
 * A claim proposed from this page that the graph has since taken in. The
 * annotation keeps its "unknown" verdict so it stays marked under the same
 * setting, but nothing judged the page's wording against the claim, and it is
 * no longer true that the graph lacks it.
 */
function landedFromProposal(a: PageAnnotation): boolean {
  return a.verdict === "unknown" && !!a.claim;
}

/** The line under a claim's name: what the page's passage is to the graph. */
function headlineOf(a: PageAnnotation): string {
  return landedFromProposal(a) ? "Proposed from this page · now in the graph" : verdictLabel(a.verdict);
}

const LANDED_NOTE =
  "This was proposed from this page and the graph has taken it in. What follows is " +
  "the graph's view of the claim, not a check of how this page words it.";

/** How a recorded passage stands toward its node, in the page's terms. */
function stanceNote(stance: string): string {
  switch (stance) {
    case "affirms":
      return "This page states it.";
    case "denies":
      return "This page argues against it.";
    case "poses":
      return "This page raises it without taking a side.";
    case "mentions":
      return "This page refers to it without taking a side.";
    case "states":
      return "This page gives a value for it.";
    case "asks":
      return "This page asks it.";
    case "answers":
      return "This page gives an answer to it.";
    default:
      return "";
  }
}

/**
 * What to show where a status goes. Only a claim has one; a quantity or a
 * question is named as what it is, and its summary says what the graph holds.
 */
function standingOf(claim: NonNullable<PageAnnotation["claim"]>): { label: string; cls: string } {
  if (claim.kind && claim.kind !== "claim") return { label: claim.kind, cls: "unknown" };
  return { label: claim.status, cls: claim.status };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

function toRecordedAnnotations(page: RecordedPage): PageAnnotation[] {
  const sourceUrl = new Map(page.sources.map((s) => [s.id, s.url]));
  return page.passages.map((p) => ({
    verbatim_text: p.verbatim_text,
    context: null,
    source_location: null,
    verdict: "recorded" as const,
    why: "",
    confidence: p.claim.status_confidence,
    stance: p.stance,
    claim: p.claim,
    source_url: sourceUrl.get(p.source_id),
  }));
}

function toNoteAnnotations(page: RecordedPage): PageAnnotation[] {
  const sourceUrl = page.sources[0]?.url;
  return (page.notes ?? []).map((n) => ({
    verbatim_text: n.passage,
    context: null,
    source_location: null,
    verdict: "note" as const,
    why: n.note,
    confidence: n.claim.status_confidence,
    stance: "affirms",
    claim: n.claim,
    source_url: sourceUrl,
    note: n,
  }));
}

/** What a stale note says the graph held, and what it holds now. */
function staleLine(n: NonNullable<PageAnnotation["note"]>): string {
  const then = n.judgment_then.status ?? "unassessed";
  return `The graph's judgment has changed since this note was written: it found the claim ${then} then, and finds it ${n.claim.status} now.`;
}

function squash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The recorded passages worth marking beside the analysis. One the analysis
 * already covers (the same node, on the same or overlapping words) is left
 * out: the analysis judged the page's wording there, which says more.
 */
function recordedToShow(): PageAnnotation[] {
  // A note on the same passage says more again: it is what Common Notes' readers see.
  const analyzed = [...(state.analysis?.annotations ?? []), ...notesToShow()]
    .filter((a) => a.claim)
    .map((a) => ({ id: a.claim!.id, text: squash(a.verbatim_text) }));
  if (analyzed.length === 0) return state.recorded;
  return state.recorded.filter((r) => {
    const text = squash(r.verbatim_text);
    return !analyzed.some(
      (a) => a.id === r.claim!.id && (a.text.includes(text) || text.includes(a.text))
    );
  });
}

/** Notes are shown whatever an analysis found: they are what Common Notes' readers see here. */
function notesToShow(): PageAnnotation[] {
  return state.notes;
}

function esc(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

/** The site a claim's page is on: the public graph's, or a deployment's own. */
function siteOf(a: PageAnnotation): string {
  try {
    return a.claim ? new URL(a.claim.url).origin : WEB_BASE;
  } catch {
    return WEB_BASE;
  }
}

/** The graph's prose as HTML, its [[source:…]]-style references as links to the site. */
function proseHtml(text: string, site: string, max?: number): string {
  return parseProse(text, max)
    .map((p) =>
      p.kind === "text"
        ? esc(p.text)
        : `<a href="${esc(site + p.path)}" target="_blank" rel="noopener">${esc(p.text)}</a>`
    )
    .join("");
}

function showCard(rect: DOMRect, a: PageAnnotation): void {
  window.clearTimeout(cardHideTimer);
  if (!card) {
    card = document.createElement("div");
    card.className = "ep-card";
    card.setAttribute("data-minerval-ui", "");
    card.addEventListener("mouseenter", () => window.clearTimeout(cardHideTimer));
    card.addEventListener("mouseleave", scheduleHideCard);
    ensureContainer().appendChild(card);
  }
  if (a.verdict === "note" && a.note && a.claim) {
    const standing = standingOf(a.claim);
    card.innerHTML = `
      <div class="ep-status"><b class="ep-s-note">${esc(verdictLabel(a.verdict))}</b>
        · graph status: <b class="ep-s-${esc(standing.cls)}">${esc(standing.label)}</b></div>
      <div class="ep-note-text">${esc(clip(a.note.note, 420))}</div>
      ${a.note.stale ? `<div class="ep-stale">${esc(staleLine(a.note))}</div>` : ""}
      <div class="ep-hint">Written from the graph's assessment · click for the claim and sources</div>`;
  } else if (a.verdict === "recorded" && a.claim) {
    const standing = standingOf(a.claim);
    const isClaim = !a.claim.kind || a.claim.kind === "claim";
    card.innerHTML = `
      <div class="ep-status"><b>${esc(verdictLabel(a.verdict))}</b>
        · ${isClaim ? "graph status: " : ""}<b class="ep-s-${esc(standing.cls)}">${esc(standing.label)}</b></div>
      <div class="ep-canonical">${esc(a.claim.canonical_form)}</div>
      <div class="ep-why">${esc(stanceNote(a.stance))}${
        a.claim.summary ? ` ${esc(proseText(a.claim.summary, 260))}` : ""
      }</div>
      <div class="ep-hint">The graph read this page as a source · ${
        unassessed(a.claim) ? "click to have it assessed" : "click for more"
      }</div>`;
  } else if (a.claim) {
    const status = a.claim.status;
    card.innerHTML = `
      <div class="ep-status"><b class="ep-s-${esc(a.verdict)}">${esc(headlineOf(a))}</b>
        · graph status: <b class="ep-s-${esc(status)}">${esc(status)}</b></div>
      <div class="ep-canonical">${esc(a.claim.canonical_form)}</div>
      <div class="ep-why">${esc(landedFromProposal(a) ? LANDED_NOTE : a.why)}</div>
      <div class="ep-hint">${
        unassessed(a.claim) ? "Click to have it assessed" : "Click for evidence & decomposition"
      }</div>`;
  } else {
    const submitted = state.claimSubmissions[a.verbatim_text];
    card.innerHTML = `
      <div class="ep-status"><b>${esc(verdictLabel(a.verdict))}</b></div>
      ${a.proposed_canonical_form ? `<div class="ep-canonical">${esc(a.proposed_canonical_form)}</div>` : ""}
      <div class="ep-why">${esc(a.why)} Minerval hasn't checked it.</div>
      <div class="ep-hint">${
        submitted ? esc(submissionLabel(submitted)) : "Click to add it to the graph"
      }</div>`;
  }
  card.style.left = `${Math.max(8, rect.left + window.scrollX)}px`;
  card.style.top = `${rect.bottom + window.scrollY + 6}px`;
  card.style.display = "block";
}

function scheduleHideCard(): void {
  window.clearTimeout(cardHideTimer);
  cardHideTimer = window.setTimeout(() => {
    if (card) card.style.display = "none";
  }, 250);
}

interface ClaimDetail {
  assessment?: {
    reasoning_trace?: string;
    status?: string;
    confidence?: number | null;
    summary?: string | null;
  } | null;
  tree?: {
    subclaims?: Array<{
      claim?: { id?: string; text?: string };
      assessment?: { status?: string } | null;
      relation_type?: string;
    }>;
  } | null;
  arguments?: Array<{ stance?: string; name?: string; content?: string }>;
}

async function openPanel(a: PageAnnotation): Promise<void> {
  closePanel();
  panel = document.createElement("div");
  panel.className = "ep-panel";
  panel.setAttribute("data-minerval-ui", "");

  const status = a.claim?.status ?? "unknown";
  const standing = a.claim ? standingOf(a.claim) : null;
  panel.innerHTML = a.verdict === "note" && a.note && a.claim && standing
    ? `
    <button class="ep-close" title="Close">×</button>
    <div class="ep-status" style="margin-bottom:8px">
      <span class="ep-badge ep-s-${esc(standing.cls)}">${esc(standing.label)}</span>
    </div>
    <h1>${esc(verdictLabel(a.verdict))}</h1>
    <div class="ep-muted">Minerval posted this note to Common Notes on
      ${esc(new Date(a.note.posted_at).toLocaleDateString())}, from the graph's assessment of the claim below.
      Common Notes' readers see it beside this passage.</div>
    ${a.note.stale ? `<div class="ep-stale">${esc(staleLine(a.note))}</div>` : ""}
    <h2>On this page</h2>
    <div class="ep-quote">${esc(a.verbatim_text)}</div>
    <h2>The note</h2>
    <div class="ep-note-text">${esc(a.note.note)}</div>
    <h2>Sources</h2>
    <ul>${a.note.sources
      .map(
        (s) =>
          `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.url)}</a>${
            s.explanation ? `<br><span class="ep-muted">${esc(s.explanation)}</span>` : ""
          }</li>`
      )
      .join("")}</ul>
    <div class="ep-muted">Readers' votes so far: ${a.note.votes.helpful} helpful,
      ${a.note.votes.somewhat_helpful} somewhat helpful, ${a.note.votes.not_helpful} not helpful.</div>
    <h2>The claim</h2>
    <div>${esc(a.claim.canonical_form)}</div>
    ${a.claim.summary ? `<h2>What the graph says now</h2><div>${proseHtml(a.claim.summary, siteOf(a))}</div>` : ""}
    <div class="ep-detail"><p class="ep-muted">Loading decomposition & evidence…</p></div>
    <p><a href="${esc(a.claim.url)}" target="_blank" rel="noopener">Open the claim on minerval.ai →</a><br>
       <a href="${esc(contributeUrl(a.claim.url, a.verbatim_text))}" target="_blank" rel="noopener">Challenge it or add evidence →</a></p>`
    : a.verdict === "recorded" && a.claim && standing
    ? `
    <button class="ep-close" title="Close">×</button>
    <div class="ep-status" style="margin-bottom:8px">
      <span class="ep-badge ep-s-${esc(standing.cls)}">${esc(standing.label)}</span>
    </div>
    <h1>${esc(a.claim.canonical_form)}</h1>
    <div class="ep-muted">The graph read this page as a source and recorded this passage from it.
      ${esc(stanceNote(a.stance))} What follows is the graph's view of the ${esc(
        a.claim.kind ?? "claim"
      )}, not a check of how this page words it.</div>
    <h2>On this page</h2>
    <div class="ep-quote">${esc(a.verbatim_text)}</div>
    ${a.claim.summary ? `<h2>What the graph says</h2><div>${proseHtml(a.claim.summary, siteOf(a))}</div>` : ""}
    <div class="ep-detail"><p class="ep-muted">Loading decomposition & evidence…</p></div>
    <p><a href="${esc(a.claim.url)}" target="_blank" rel="noopener">Open it on minerval.ai →</a><br>
       ${
         a.source_url
           ? `<a href="${esc(a.source_url)}" target="_blank" rel="noopener">Everything the graph took from this page →</a><br>`
           : ""
       }
       <a href="${esc(contributeUrl(a.claim.url, a.verbatim_text))}" target="_blank" rel="noopener">Challenge it or add evidence →</a></p>`
    : a.claim
    ? `
    <button class="ep-close" title="Close">×</button>
    <div class="ep-status" style="margin-bottom:8px">
      <span class="ep-badge ep-s-${esc(status)}">${esc(status)}</span>
    </div>
    <h1>${esc(a.claim.canonical_form)}</h1>
    <div class="ep-muted">${esc(headlineOf(a))}${
      a.stance === "denies" ? " · this page argues against the claim above" : ""
    }</div>
    ${landedFromProposal(a) ? `<div class="ep-muted">${esc(LANDED_NOTE)}</div>` : ""}
    <h2>On this page</h2>
    <div class="ep-quote">${esc(a.verbatim_text)}</div>
    ${landedFromProposal(a) || !a.why ? "" : `<h2>Assessment</h2><div>${proseHtml(a.why, siteOf(a))}</div>`}
    <div class="ep-detail"><p class="ep-muted">Loading decomposition & evidence…</p></div>
    <p><a href="${esc(a.claim.url)}" target="_blank" rel="noopener">Open this claim on minerval.ai →</a><br>
       <a href="${esc(contributeUrl(a.claim.url, a.verbatim_text))}" target="_blank" rel="noopener">Challenge it or add evidence →</a></p>`
    : `
    <button class="ep-close" title="Close">×</button>
    <div class="ep-status" style="margin-bottom:8px">
      <span class="ep-badge ep-s-unknown">not in the graph</span>
    </div>
    <h1>${esc(proposedClaimText(a))}</h1>
    <div class="ep-muted">${esc(a.why)} Minerval hasn't checked it.</div>
    <h2>On this page</h2>
    <div class="ep-quote">${esc(a.verbatim_text)}</div>
    <div class="ep-add"></div>`;
  panel.querySelector(".ep-close")!.addEventListener("click", closePanel);
  panelFor = a;
  if (a.claim && unassessed(a.claim)) {
    const assess = document.createElement("div");
    assess.className = "ep-assess";
    (panel.querySelector("h1") ?? panel.querySelector(".ep-status")!).after(assess);
    renderAssessSection(a);
  }
  document.documentElement.appendChild(panel);

  if (!a.claim) {
    renderAddSection(a);
    // A proposal still under review may have been decided since: ask, and
    // show the claim it became if this panel is still the one open.
    const sub = state.claimSubmissions[a.verbatim_text];
    if (sub && !submissionSettled(sub)) {
      const shown = panel;
      void refreshSubmissions().then((changed) => {
        if (changed && panel === shown) void openPanel(a);
      });
    }
    return;
  }

  const result = await sendToBackground<ClaimDetail>({
    type: "claim-detail",
    claimId: a.claim.id,
  });
  const detail = panel?.querySelector(".ep-detail");
  if (!detail) return;
  if (!result.ok) {
    detail.innerHTML = `<p class="ep-muted">Couldn't load details (${esc(result.error)}).</p>`;
    return;
  }

  const d = result.data;
  const parts: string[] = [];
  const trace = d.assessment?.reasoning_trace;
  // A recorded passage already shows the reader-facing summary above.
  if (trace && !((a.verdict === "recorded" || a.verdict === "note") && a.claim.summary)) {
    parts.push(`<h2>Why the graph thinks so</h2><div>${proseHtml(trace, siteOf(a), 900)}</div>`);
  }
  const subclaims = d.tree?.subclaims ?? [];
  if (subclaims.length) {
    parts.push(
      `<h2>Decomposes into</h2><ul>` +
        subclaims
          .slice(0, 12)
          .map(
            (s) =>
              `<li>${esc(s.claim?.text ?? "")} ` +
              `<span class="ep-badge ep-s-${esc(s.assessment?.status ?? "unknown")}">${esc(
                s.assessment?.status ?? "unknown"
              )}</span></li>`
          )
          .join("") +
        `</ul>`
    );
  }
  const args = (d.arguments ?? []).filter((x) => x.content);
  if (args.length) {
    const side = (stance: string, title: string) => {
      const list = args.filter((x) => x.stance === stance).slice(0, 4);
      if (!list.length) return "";
      return (
        `<h2>${title}</h2><ul>` +
        list.map((x) => `<li>${esc((x.content ?? "").slice(0, 300))}</li>`).join("") +
        `</ul>`
      );
    };
    parts.push(side("for", "Evidence & arguments for"));
    parts.push(side("against", "Evidence & arguments against"));
  }
  detail.innerHTML = parts.join("") || "";
}

/**
 * The panel's "add to the graph" block for a claim the graph doesn't hold:
 * propose it (reviewed, then matched and assessed). Only the claim's wording
 * and the reader's optional note are sent.
 */
function renderAddSection(a: PageAnnotation, error?: string): void {
  const box = panel?.querySelector<HTMLDivElement>(".ep-add");
  if (!box) return;

  const submitted = state.claimSubmissions[a.verbatim_text];
  if (submitted) {
    const link = contributionUrl(submitted);
    const declined = submitted.review_status === "rejected";
    box.innerHTML = `
      <p class="ep-done"><b>${esc(submissionLabel(submitted))}.</b></p>
      <p class="ep-muted">${
        declined
          ? "The reviewer gave its reasons on the contribution's page."
          : "A reviewer checks it is a well-formed claim. If accepted it is matched " +
            "against the graph (landing on an existing claim if one turns out to hold " +
            "it) and assessed, and this page shows it as soon as it is in."
      }${
        link
          ? ` <a href="${esc(link)}" target="_blank" rel="noopener">${
              declined ? "See why →" : "Track it →"
            }</a>`
          : ""
      }</p>`;
    return;
  }

  box.innerHTML = `
    <h2 style="margin-top:0">Add it to the graph</h2>
    <p class="ep-muted">It would be proposed in the wording above.</p>
    <label class="ep-muted" for="ep-argument">Why it's worth checking (optional)</label>
    <textarea id="ep-argument" maxlength="${MAX_ARGUMENT_CHARS}"
      placeholder="Your own words. Don't paste from the page."></textarea>
    <button class="ep-btn" type="button">Propose this claim</button>
    <p class="ep-muted ep-cost" style="margin-top:8px">Reviewed before it's added; the
      charge is refunded if the review declines it.</p>
    <p class="ep-muted">Only the claim's wording and your note are sent. Nothing else from
      this page is kept: not its address, title or text.${
        looksLikeDraft()
          ? " Proposing it makes the claim public, even before your piece is."
          : ""
      }</p>
    ${error ? `<div class="ep-error">${esc(error)}</div>` : ""}`;

  const textarea = box.querySelector("textarea")!;
  const button = box.querySelector<HTMLButtonElement>("button.ep-btn")!;
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "Submitting…";
    const result = await proposeFromPage(a.verbatim_text, textarea.value);
    renderAddSection(a, result.ok ? undefined : result.error);
  });

  void sendToBackground<Entitlement>({ type: "entitlement" }).then((r) => {
    const cap = r.ok ? r.data.caps_owls.claim_proposal : undefined;
    const cost = box.querySelector(".ep-cost");
    if (!r.ok || cap === undefined || !cost) return;
    cost.textContent =
      `Reviewed before it's added. Costs up to ${owls(cap)} (you have ` +
      `${owls(Math.round(r.data.owl_balance * 100) / 100)}), which also buys its ` +
      `first assessment; refunded if the review declines it.`;
  });
}

/** A node nothing has assessed yet, which a reader can have assessed. */
function unassessed(claim: NonNullable<PageAnnotation["claim"]>): boolean {
  return claim.status === "unassessed";
}

const ORDER_POLL_MS = 5_000;

/**
 * The panel's "assess it" block for a node the graph holds but nothing has
 * assessed: order an assessment (POST /claims/:id/order), which runs at once
 * and is charged when it starts, then follow it until the verdict lands.
 */
function renderAssessSection(a: PageAnnotation, error?: string): void {
  if (panelFor !== a || !a.claim) return;
  const box = panel?.querySelector<HTMLDivElement>(".ep-assess");
  if (!box) return;
  const claimId = a.claim.id;
  const what = a.claim.kind && a.claim.kind !== "claim" ? a.claim.kind : "claim";
  const order = state.orders[claimId];

  if (order && (order.status === "pending" || order.status === "running")) {
    box.innerHTML = `<p class="ep-muted" role="status">${
      order.status === "running"
        ? "Being assessed now. This panel updates when the verdict lands."
        : order.charged
          ? "Assessment queued."
          : "Assessment ordered and starting shortly. Nothing is charged until it starts."
    }</p>`;
    watchOrder(claimId);
    return;
  }

  const failed =
    order?.status === "failed"
      ? `<p class="ep-error">The assessment failed${
          order.charged ? " and your owls were refunded" : ""
        }${order.error ? ` (${esc(order.error)})` : ""}.</p>`
      : "";
  box.innerHTML = `
    <button class="ep-btn" type="button">Assess this ${esc(what)}</button>
    <p class="ep-muted ep-assess-cost">Nothing has assessed it yet. A Steward examines the
      evidence and records a verdict, usually within minutes. The owls are charged only when
      the run starts, and the unused part comes back.</p>
    ${failed}
    ${error ? `<p class="ep-error">${esc(error)}</p>` : ""}`;

  const button = box.querySelector<HTMLButtonElement>("button.ep-btn")!;
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "Placing order…";
    const r = await sendToBackground<AssessmentOrder>({ type: "order-assessment", claimId });
    if (r.ok) state.orders[claimId] = r.data;
    renderAssessSection(a, r.ok ? undefined : r.error);
  });

  void sendToBackground<Entitlement>({ type: "entitlement" }).then((r) => {
    if (!r.ok) return;
    const cap = r.data.caps_owls.assessment;
    if (cap === undefined || !button.isConnected || button.disabled) return;
    button.textContent = `Assess this ${what} · up to ${owls(cap)}`;
    const cost = box.querySelector(".ep-assess-cost");
    if (cost) {
      cost.textContent =
        `Nothing has assessed it yet. A Steward examines the evidence and records a verdict, ` +
        `usually within minutes. Up to ${owls(cap)} (you have ` +
        `${owls(Math.round(r.data.owl_balance * 100) / 100)}), charged only when the run ` +
        `starts; the unused part comes back.`;
    }
  });
}

const orderTimers = new Map<string, number>();

/**
 * Follow an order until it ends, whether or not its panel stays open, so the
 * page's mark and card catch up when the verdict lands. Free reads.
 */
function watchOrder(claimId: string): void {
  if (orderTimers.has(claimId)) return;
  const tick = async () => {
    const order = state.orders[claimId];
    if (!order) {
      orderTimers.delete(claimId); // the page moved on
      return;
    }
    const r = await sendToBackground<AssessmentOrder>({ type: "order-progress", orderId: order.id });
    if (state.orders[claimId] !== order) {
      orderTimers.delete(claimId);
      return;
    }
    if (r.ok) state.orders[claimId] = r.data;
    const now = state.orders[claimId]!;
    const open = now.status === "pending" || now.status === "running";
    if (open) orderTimers.set(claimId, window.setTimeout(tick, ORDER_POLL_MS));
    else orderTimers.delete(claimId);
    if (now.status === "done") {
      await landAssessment(claimId);
    } else if (panelFor?.claim?.id === claimId) {
      renderAssessSection(panelFor);
    }
  };
  orderTimers.set(claimId, window.setTimeout(tick, ORDER_POLL_MS));
}

/** An ordered assessment is in: show the node's new standing everywhere on the page. */
async function landAssessment(claimId: string): Promise<void> {
  const r = await sendToBackground<ClaimDetail>({ type: "claim-detail", claimId });
  delete state.orders[claimId];
  const assessed = r.ok ? r.data.assessment : null;
  if (!assessed?.status) {
    if (panelFor?.claim?.id === claimId) void openPanel(panelFor);
    return;
  }
  for (const a of [...(state.analysis?.annotations ?? []), ...state.recorded, ...state.notes]) {
    if (a.claim?.id !== claimId) continue;
    a.claim.status = assessed.status;
    a.claim.status_confidence = assessed.confidence ?? null;
    if (assessed.summary) a.claim.summary = assessed.summary;
  }
  anchorAnnotations();
  if (panelFor?.claim?.id === claimId) void openPanel(panelFor);
}

function closePanel(): void {
  panel?.remove();
  panel = null;
  panelFor = null;
}

// --- Anchoring + rendering ----------------------------------------------------

/**
 * Paint order, lowest first: where two marks share words, the later one's
 * background sits on top (both underlines still show).
 */
const PAINT_ORDER: string[] = [
  "unknown",
  "recorded",
  ...[...GRAPH_STATUSES].reverse().map((s) => `recorded-${s}`),
  "noteworthy",
  "oversimplified",
  "contested",
  "egregious",
  "note",
];
const HOVER_HIGHLIGHT = "minerval-hover";

function highlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
}

function clearOverlays(): void {
  setHovered(null);
  if (!highlightsSupported()) return;
  for (const v of PAINT_ORDER) CSS.highlights.delete(`minerval-${v}`);
}

function visibleVerdicts(): Set<Verdict> {
  const level = state.settings?.markupLevel ?? "conservative";
  const show = new Set<Verdict>(LEVEL_VERDICTS[level]);
  if (level !== "off" && (state.settings?.showNewClaims ?? true)) show.add("unknown");
  if (level !== "off" && (state.settings?.showRecorded ?? true)) show.add("recorded");
  if (level !== "off" && (state.settings?.showNotes ?? true)) show.add("note");
  return show;
}

function isGraphStatus(status: string): status is GraphStatus {
  return (GRAPH_STATUSES as readonly string[]).includes(status);
}

/** The graph status a recorded passage is marked and filtered by: claims only. */
function recordedStatus(a: PageAnnotation): GraphStatus | null {
  if (a.verdict !== "recorded" || !a.claim) return null;
  if (a.claim.kind && a.claim.kind !== "claim") return null;
  return isGraphStatus(a.claim.status) ? a.claim.status : null;
}

/**
 * Which mark a passage is painted with. A recorded passage takes its claim's
 * status color only where the page states the claim: where it argues against
 * it, or only raises or mentions it, the claim's status says nothing about
 * what the page says, so it keeps the plain marker.
 */
function markOf(a: PageAnnotation): string {
  const status = recordedStatus(a);
  if (status && a.stance === "affirms") return `recorded-${status}`;
  return a.verdict;
}

function renderAnchored(): void {
  ensureContainer(); // the stylesheet the highlights are drawn with
  clearOverlays();
  if (!highlightsSupported()) return;
  const byMark = new Map<string, Range[]>();
  for (const { annotation, ranges } of state.anchored) {
    const mark = markOf(annotation);
    const list = byMark.get(mark) ?? [];
    list.push(...ranges);
    byMark.set(mark, list);
  }
  PAINT_ORDER.forEach((mark, i) => {
    const ranges = byMark.get(mark);
    if (!ranges?.length) return;
    const highlight = new Highlight(...ranges);
    highlight.priority = i;
    CSS.highlights.set(`minerval-${mark}`, highlight);
  });
}

// --- Pointer: highlights take no events, so the page's own are read ----------

let hovered: Anchored | null = null;
let hoveredRange: Range | null = null;

/**
 * Light the passage under the pointer: all of it, every line it wraps onto,
 * so it reads as one passage. Only that occurrence: the same words elsewhere
 * on the page are another instance, lit when the pointer is on them.
 */
function setHovered(next: Anchored | null, range: Range | null = null): void {
  if (next === hovered && range === hoveredRange) return;
  hovered = next;
  hoveredRange = next ? range : null;
  if (!highlightsSupported()) return;
  if (next && range) {
    const highlight = new Highlight(range);
    highlight.priority = PAINT_ORDER.length;
    CSS.highlights.set(HOVER_HIGHLIGHT, highlight);
    document.documentElement.setAttribute("data-minerval-hover", "");
  } else {
    CSS.highlights.delete(HOVER_HIGHLIGHT);
    document.documentElement.removeAttribute("data-minerval-hover");
  }
}

/** The text position under a viewport point. */
function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  const r = doc.caretRangeFromPoint?.(x, y);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

/**
 * The marked passage under a viewport point, and the line box it is on. The
 * caret narrows it to the passages around that text position; the line boxes
 * confirm the point is on the passage's words, not in a margin beside them
 * (the caret snaps to the nearest text wherever the pointer is).
 */
function hitAt(
  x: number,
  y: number
): { hit: Anchored; range: Range; rect: DOMRect } | null {
  if (state.anchored.length === 0) return null;
  const caret = caretAt(x, y);
  if (!caret) return null;
  for (const anchored of state.anchored) {
    for (const range of anchored.ranges) {
      let inside = false;
      try {
        inside = range.isPointInRange(caret.node, caret.offset);
      } catch {
        continue; // a node in another document, or detached
      }
      if (!inside) continue;
      const rect = textRects(range).find(
        (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
      );
      if (rect) return { hit: anchored, range, rect };
    }
  }
  return null;
}

function isOwnUi(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-minerval-ui]") !== null;
}

function watchPointer(): void {
  let frame = 0;
  let last: MouseEvent | null = null;
  document.addEventListener(
    "mousemove",
    (e) => {
      last = e;
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const e = last!;
        if (isOwnUi(e.target)) return;
        const found = hitAt(e.clientX, e.clientY);
        if (!found) {
          if (hovered) {
            setHovered(null);
            scheduleHideCard();
          }
          return;
        }
        if (found.hit !== hovered || found.range !== hoveredRange) {
          setHovered(found.hit, found.range);
          showCard(found.rect, found.hit.annotation);
        } else {
          window.clearTimeout(cardHideTimer);
        }
      });
    },
    { passive: true }
  );
  // Capture, so a link or the page's own handler under the words doesn't act
  // first. A modified click (to open a link in a new tab) and the click that
  // ends a text selection are left to the page.
  document.addEventListener(
    "click",
    (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (isOwnUi(e.target)) return;
      if (window.getSelection()?.isCollapsed === false) return;
      const found = hitAt(e.clientX, e.clientY);
      if (!found) return;
      e.preventDefault();
      e.stopPropagation();
      window.clearTimeout(cardHideTimer);
      if (card) card.style.display = "none";
      void openPanel(found.hit.annotation);
    },
    true
  );
}

function anchorAnnotations(index?: TextIndex): void {
  const idx = index ?? buildTextIndex(document.body);
  const normalized = normalizeWithMap(idx.text);
  const show = visibleVerdicts();
  const hidden = new Set<string>(state.settings?.hiddenStatuses ?? []);
  state.anchored = [];

  for (const annotation of [...notesToShow(), ...(state.analysis?.annotations ?? []), ...recordedToShow()]) {
    if (!show.has(annotation.verdict)) continue;
    const status = recordedStatus(annotation);
    if (status && hidden.has(status)) continue;
    const occurrences = findOccurrences(normalized, annotation.verbatim_text, 3);
    const ranges = occurrences
      .map((occ) => occurrenceToRange(idx, occ))
      .filter((r): r is Range => r !== null);
    if (ranges.length) state.anchored.push({ annotation, ranges });
  }
  renderAnchored();

  void sendToBackground({
    type: "badge",
    count: state.anchored.filter((a) => a.annotation.verdict === "egregious")
      .length,
  });
}

// --- Analysis -----------------------------------------------------------------

const POLL_INTERVAL_MS = 4_000;
const POLL_DEADLINE_MS = 20 * 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

/**
 * A page whose text is mostly in an editable region (an editor, a text box)
 * is someone's draft, not a published page: its analysis is never offered
 * for sharing, whatever the settings say. The server's public-page check
 * would usually refuse it anyway (an editor needs a login); this catches
 * drafts reachable by link before anything is offered.
 */
const DRAFT_EDITABLE_SHARE = 0.25;

function looksLikeDraft(): boolean {
  if (document.designMode === "on") return true;
  const total = (document.body?.innerText ?? "").length;
  if (total === 0) return false;
  let editable = 0;
  const regions = document.querySelectorAll<HTMLElement>(
    '[contenteditable]:not([contenteditable="false"]), textarea'
  );
  for (const el of regions) {
    // Count each region once, not again for an editable inside an editable.
    if (el.parentElement?.closest('[contenteditable]:not([contenteditable="false"])')) continue;
    editable += el instanceof HTMLTextAreaElement ? el.value.length : el.innerText.length;
  }
  return editable / total >= DRAFT_EDITABLE_SHARE;
}

function willShare(): boolean {
  return (state.settings?.shareAnalyses ?? true) && !state.shareOptOut && !looksLikeDraft();
}

/**
 * Show what is already known about this page: another reader's analysis, if
 * the shared cache has one, and the passages the graph recorded, if it read
 * the page as a source. Only a short prefix of the address's hash is sent
 * unless one of them exists. Resolves true if an analysis was shown.
 */
async function lookupShared(): Promise<boolean> {
  const settings = state.settings ?? (await getSettings());
  if (!settings.sharedLookups) return false;
  if (resolveSitePolicy(settings, location.hostname) === "disabled") return false;
  if (looksLikeDraft()) return false;
  const url = normalizePageUrl(location.href);
  if (!url) return false;
  const lookedUpFor = location.href;

  let result: Result<PageLookup>;
  try {
    result = await sendToBackground<PageLookup>({
      type: "shared-lookup",
      urlHash: await pageUrlHash(url),
    });
  } catch {
    return false;
  }
  // The reader may have navigated, or analyzed the page themselves, meanwhile.
  if (!result.ok || location.href !== lookedUpFor) return false;
  const { analysis, recorded } = result.data;
  if (recorded) {
    state.recorded = toRecordedAnnotations(recorded);
    state.recordedSources = recorded.sources.map((s) => ({ title: s.title, url: s.url }));
    state.notes = toNoteAnnotations(recorded);
  }
  // The reader's own analysis, done or under way, stands over a shared one.
  const showShared = analysis !== null && !state.analysis && !state.running;
  if (showShared) {
    state.analysis = analysis;
    state.shared = true;
  }
  if (showShared || recorded) anchorAnnotations();
  return showShared;
}

/** The page's readable text as sent to the API, or null if too little. */
function captureContent(): string | null {
  const content = buildTextIndex(document.body).text.slice(0, MAX_CONTENT_CHARS);
  if (content.replace(/\s+/g, " ").trim().length < MIN_CONTENT_CHARS) return null;
  return content;
}

async function runAnalysis(): Promise<void> {
  if (state.running) return;
  const settings = state.settings ?? (await getSettings());
  if (resolveSitePolicy(settings, location.hostname) === "disabled") return;

  const content = captureContent();
  if (content === null) {
    state.error = "There isn't enough readable text on this page to analyze.";
    return;
  }

  state.running = true;
  state.error = null;
  try {
    // Start (or join) the server-side run; big pages come back "not done"
    // with a content hash and we poll. Every message is short-lived, so no
    // load-balancer timeout and no long-open MV3 message channels.
    const started = await sendToBackground<AnalyzeProgress>({
      type: "analyze",
      url: location.href,
      title: document.title,
      content,
      share: willShare(),
    });
    if (!started.ok) {
      state.error = started.error;
      return;
    }

    let progress = started.data;
    const deadline = Date.now() + POLL_DEADLINE_MS;
    while (!progress.done) {
      if (Date.now() > deadline) {
        state.error = "Analysis timed out; try again";
        return;
      }
      await sleep(POLL_INTERVAL_MS);
      const poll = await sendToBackground<AnalyzeProgress>({
        type: "check-analysis",
        contentHash: progress.content_hash,
      });
      if (!poll.ok) {
        state.error = poll.error;
        return;
      }
      progress = poll.data;
    }

    state.analysis = progress.analysis;
    state.shared = false;
    anchorAnnotations();
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    state.running = false;
  }
}

// --- Adding to the graph --------------------------------------------------------

async function proposeFromPage(
  verbatimText: string,
  argument?: string
): Promise<Result<Submission>> {
  const a = state.analysis?.annotations.find(
    (x) => x.verbatim_text === verbatimText && !x.claim
  );
  if (!a) return { ok: false, error: "That claim is no longer on this page's analysis." };
  const existing = state.claimSubmissions[verbatimText];
  if (existing) return { ok: true, data: existing };

  const body = (argument?.trim() || DEFAULT_ARGUMENT).slice(0, MAX_ARGUMENT_CHARS);
  const result = await sendToBackground<Submission>({
    type: "propose-claim",
    claim: proposedClaimText(a),
    argument: body,
  });
  if (result.ok) state.claimSubmissions[verbatimText] = result.data;
  return result;
}

let refreshing: Promise<boolean> | null = null;

/**
 * Ask after every proposal from this page that is still in flight, and fold
 * in what changed: a decided review, and for an accepted one the claim it
 * became, which then shows on the page as a claim the graph holds. Resolves
 * true if anything changed. Free reads, one per open proposal.
 */
function refreshSubmissions(): Promise<boolean> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    let changed = false;
    for (const [verbatimText, sub] of Object.entries(state.claimSubmissions)) {
      if (!sub.contribution_id || submissionSettled(sub)) continue;
      const r = await sendToBackground<SubmissionProgress>({
        type: "submission-progress",
        contributionId: sub.contribution_id,
      });
      // The page may have moved on (SPA navigation) while we asked.
      if (!r.ok || state.claimSubmissions[verbatimText] !== sub) continue;
      if (
        r.data.review_status === sub.review_status &&
        JSON.stringify(r.data.claim) === JSON.stringify(sub.claim ?? null)
      ) {
        continue;
      }
      state.claimSubmissions[verbatimText] = { ...sub, ...r.data };
      const a = state.analysis?.annotations.find((x) => x.verbatim_text === verbatimText);
      if (a && r.data.claim) a.claim = r.data.claim;
      changed = true;
    }
    if (changed) anchorAnnotations();
    return changed;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

// While a proposal from this page is open, check on it now and then so the
// page catches up without the reader opening each one. Only while the tab is
// visible; the popup also asks whenever it is opened.
const SUBMISSION_POLL_MS = 60_000;

function watchSubmissions(): void {
  window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (!Object.values(state.claimSubmissions).some((s) => !submissionSettled(s))) return;
    void refreshSubmissions();
  }, SUBMISSION_POLL_MS);
}

/** Scroll a claim into view and open its panel (from the popup's list). */
function revealClaim(verbatimText: string): boolean {
  const hit = state.anchored.find((x) => x.annotation.verbatim_text === verbatimText);
  const range = hit?.ranges[0];
  if (!hit || !range) return false;
  const rect = range.getBoundingClientRect();
  window.scrollTo({
    top: rect.top + window.scrollY - window.innerHeight / 3,
    behavior: "smooth",
  });
  void openPanel(hit.annotation);
  return true;
}

// --- Reactivity ----------------------------------------------------------------

function debounce(fn: () => void, ms: number): () => void {
  let timer: number | undefined;
  return () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(fn, ms);
  };
}

const reanchor = debounce(() => {
  if (state.analysis || state.recorded.length || state.notes.length) anchorAnnotations();
}, 1200);

function watchPage(): void {
  const observer = new MutationObserver((mutations) => {
    // Ignore mutations we caused ourselves (overlay boxes, card, panel).
    if (
      mutations.every((m) =>
        m.target instanceof Element
          ? m.target.closest("[data-minerval-ui]") !== null
          : false
      )
    ) {
      return;
    }
    reanchor();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
  });

  // SPA navigation: poll for URL changes (pushState isn't observable from the
  // isolated world without page-script injection).
  const autoRerun = debounce(() => {
    state.analysis = null;
    state.error = null;
    state.claimSubmissions = {};
    state.shared = false;
    state.shareOptOut = false;
    state.recorded = [];
    state.recordedSources = [];
    state.notes = [];
    state.orders = {};
    state.anchored = [];
    clearOverlays();
    closePanel();
    void showPage();
  }, 2000);
  window.setInterval(() => {
    if (location.href !== state.lastUrl) {
      state.lastUrl = location.href;
      autoRerun();
    }
  }, 1500);
}


/**
 * On arriving at a page: show another reader's analysis if there is one,
 * otherwise analyze it here if the site is set to automatic.
 */
async function showPage(): Promise<void> {
  if (await lookupShared()) return;
  const settings = state.settings;
  if (settings && resolveSitePolicy(settings, location.hostname) === "auto") {
    await runAnalysis();
  }
}

// --- Boot -------------------------------------------------------------------------

/**
 * The content script's entry (entrypoints/overlay.content.ts): everything
 * that touches the page or registers listeners runs from here, so the
 * build can import this module without side effects.
 */
export function startOverlay(): void {
  // Messages from the popup.
  chrome.runtime.onMessage.addListener(
    (message: ContentRequest, _sender, sendResponse) => {
      if (message.type === "get-page-state") {
        const pageState: PageState = {
          url: location.href,
          title: document.title,
          analyzed: state.analysis !== null,
          running: state.running,
          error: state.error,
          annotations: state.analysis?.annotations ?? [],
          analyzedAt: state.analysis?.analyzed_at ?? null,
          shared: state.shared,
          recorded: recordedToShow(),
          recordedSources: state.recordedSources,
          notes: notesToShow(),
          isDraft: looksLikeDraft(),
          share: willShare(),
          claimSubmissions: state.claimSubmissions,
        };
        sendResponse({ ok: true, data: pageState });
        return;
      }
      if (message.type === "propose-claim") {
        void proposeFromPage(message.verbatimText, message.argument).then((r) => {
          if (r.ok) anchorAnnotations();
          sendResponse(r);
        });
        return true;
      }
      if (message.type === "refresh-submissions") {
        void refreshSubmissions().then((changed) => sendResponse({ ok: true, data: changed }));
        return true;
      }
      if (message.type === "set-share") {
        state.shareOptOut = !message.share;
        sendResponse({ ok: true, data: willShare() });
        return;
      }
      if (message.type === "reveal-claim") {
        sendResponse({ ok: true, data: revealClaim(message.verbatimText) });
        return;
      }
      if (message.type === "run-analysis") {
        void runAnalysis().then(() => {
          sendResponse({
            ok: state.error === null,
            data: null,
            error: state.error ?? undefined,
          });
        });
        return true; // async response
      }
    }
  );

  // Boot.
  void (async () => {
    state.settings = await getSettings();
    onSettingsChanged((s) => {
      state.settings = s;
      if (state.analysis || state.recorded.length || state.notes.length) anchorAnnotations();
    });
    watchPage();
    watchPointer();
    watchSubmissions();
    window.setTimeout(() => void showPage(), 1500);
  })();
}
