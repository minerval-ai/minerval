// The requests pages' own logic, kept apart from their markup so it can be
// tested: what the index's URL says and how a filter changes it, how a long
// ask is read as a headline and its parts, and how a request's funding and
// importance are put in words.

import type { RequestItem, RequestState } from "./types";

// ---------------------------------------------------------------------------
// Reading an ask
// ---------------------------------------------------------------------------

/**
 * An ask as a reader takes it in: a headline (its first sentence), the rest
 * of its opening, the numbered or lettered parts it lists, and what follows
 * them. Requests are filed as one paragraph, often of several hundred words,
 * and most that ask for more than one thing number the things, "(1) ...;
 * (2) ...". Nothing is dropped or reworded: the four pieces, joined, are the
 * ask.
 */
export interface AskParts {
  headline: string;
  rest: string | null;
  parts: string[];
  /** "1" or "a": how the parts were marked, so they are listed the same way. */
  marker: "1" | "a" | null;
  tail: string | null;
}

// Words that end in a full stop without ending a sentence.
const ABBREVIATIONS = new Set([
  "al", "e.g", "i.e", "eg", "ie", "vs", "cf", "fig", "figs", "no", "nos", "dr", "mr", "mrs", "ms", "st",
  "etc", "approx", "ca", "vol", "pp", "p", "eq", "eqs", "sec", "ch", "ed", "eds", "inc", "ltd", "co", "jr", "sr",
  "u.s", "u.k", "e.u", "ref", "refs", "tab", "app", "op", "resp",
]);

/** Where the first sentence of `text` ends (the index after its stop), or -1 if it is one sentence. */
export function firstSentenceEnd(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (depth === 0 && (ch === "." || ch === "?" || ch === "!")) {
      const next = text[i + 1];
      const after = text[i + 2];
      if (next !== " " || !after || !/[A-Z0-9("“'‘]/.test(after)) continue;
      if (ch === ".") {
        const word = /([A-Za-z.]+)$/.exec(text.slice(0, i))?.[1] ?? "";
        // An abbreviation, or an initial ("J. Smith").
        if (ABBREVIATIONS.has(word.toLowerCase()) || /^[A-Z]$/.test(word)) continue;
      }
      return i + 1;
    }
  }
  return -1;
}

/** The markers "(1)", "(2)", ... or "(a)", "(b)", ... in order, where at least two run in sequence. */
function listMarkers(text: string): { at: number; end: number; kind: "1" | "a" }[] {
  for (const kind of ["1", "a"] as const) {
    const found: { at: number; end: number; kind: "1" | "a" }[] = [];
    let want = 0;
    let from = 0;
    for (;;) {
      const label = kind === "1" ? String(want + 1) : String.fromCharCode(97 + want);
      const token = `(${label})`;
      // A marker opens the text or follows a space, and is followed by a space.
      let at = text.indexOf(token, from);
      while (at > 0 && text[at - 1] !== " ") at = text.indexOf(token, at + 1);
      if (at < 0 || text[at + token.length] !== " ") break;
      found.push({ at, end: at + token.length + 1, kind });
      from = at + token.length;
      want++;
    }
    if (found.length >= 2) return found;
  }
  return [];
}

/** A listed part without the joining words before the next marker ("...; and"). */
function clean(s: string): string {
  return s
    .trim()
    .replace(/[;,]?\s+(and|or)$/i, "")
    .replace(/[;,]$/, "")
    .trim();
}

/** The first sentence of `text` as the headline, and what follows it. */
function headlineOf(text: string): { headline: string; rest: string | null } {
  const end = firstSentenceEnd(text);
  if (end < 0) return { headline: text, rest: null };
  return { headline: text.slice(0, end).trim(), rest: text.slice(end).trim() || null };
}

export function splitAsk(ask: string): AskParts {
  const text = ask.replace(/\s+/g, " ").trim();
  const markers = listMarkers(text);
  const lead = markers.length > 0 ? text.slice(0, markers[0]!.at).trim() : text;
  // A list that opens the ask has nothing before it to lead with: the ask
  // is read as prose, headed by its first sentence.
  if (markers.length === 0 || !lead) return { ...headlineOf(text), parts: [], marker: null, tail: null };
  const parts = markers.map((m, i) => text.slice(m.end, markers[i + 1]?.at).trim());
  // What follows the last part, when it is a sentence of its own, is said of them all.
  let tail: string | null = null;
  const last = parts[parts.length - 1]!;
  const end = firstSentenceEnd(last);
  if (end > 0) {
    parts[parts.length - 1] = last.slice(0, end).trim();
    tail = last.slice(end).trim() || null;
  }
  return { ...headlineOf(lead), parts: parts.map(clean), marker: markers[0]!.kind, tail };
}

/** `text` without its bracketed asides, "(...)" and "[...]", nested ones included. */
function withoutAsides(text: string): string {
  let out = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (depth === 0) out += ch;
  }
  return out.replace(/\s+([,.;:])/g, "$1").replace(/\s{2,}/g, " ").trim();
}

// Past this many characters a first sentence is too long to read as a
// headline in a list: it is shortened for display (shortHeadline).
const HEADLINE_CHARS = 170;

// Where a phrase that adds to what came before begins, after a comma: a
// sentence cut there still says what is asked ("Read X in full, together
// with Y" → "Read X in full"). Not ", and", which as often closes a list of
// things the sentence needs.
const ADDING_CLAUSE = ", (?:together with|along with|as well as|including|then) ";

/**
 * A first sentence as a headline a reader takes in at a glance. A trailing
 * colon, which only introduces the list after it, is dropped unless
 * `keepColon`; a sentence still too long loses its bracketed asides
 * (citations, parameters), then everything from its first colon or
 * semicolon on, or from the first comma that opens an added clause, where
 * that leaves a clause that stands on its own. The words kept are the
 * filer's, in order; the whole sentence is on the request's page.
 */
export function shortHeadline(sentence: string, keepColon = false): string {
  let s = sentence.trim();
  const colon = keepColon && /:$/.test(s);
  s = s.replace(/\s*[:;,]$/, "");
  const done = (t: string) => (colon && t === s ? `${t}:` : t);
  if (s.length <= HEADLINE_CHARS) return done(s);
  s = withoutAsides(s);
  if (s.length <= HEADLINE_CHARS) return done(s);
  // A sentence that leads into its list is kept to its end, whatever its
  // length: cut short, it would stop on "about" or "of".
  if (colon) return done(s);
  for (const cut of [/[:;] /g, new RegExp(ADDING_CLAUSE, "g")]) {
    for (let m = cut.exec(s); m; m = cut.exec(s)) {
      if (m.index >= 50) return s.slice(0, m.index);
    }
  }
  return s;
}

/**
 * Whether an ask's list finishes its first sentence: "Survey what the cards
 * show about: (a) ...; and (b) ...". Its headline then cannot stand without
 * the list, and is shown with it.
 */
function listFinishesHeadline(p: AskParts): boolean {
  return p.parts.length > 0 && p.rest === null && !/[.?!]$/.test(p.headline);
}

/** A list's parts written into its sentence: "(a) the paper; and (b) the cards." */
function inlineParts(p: AskParts): string {
  const n = p.parts.length;
  return p.parts
    .map((part, i) => {
      const label = p.marker === "a" ? String.fromCharCode(97 + i) : String(i + 1);
      const text = part.replace(/[.;,]$/, "");
      return `${i === n - 1 && n > 1 ? "and " : ""}(${label}) ${text}`;
    })
    .join(n > 2 ? "; " : " ")
    .concat(".");
}

/**
 * The title an ask is shown under, on its page and in the index: its
 * headline, and the parts listed beneath it when its list finishes the
 * sentence (the headline then keeps its colon, so it reads on into them).
 */
export function askTitle(ask: string): { headline: string; parts: string[]; marker: "1" | "a" | null } {
  const p = splitAsk(ask);
  if (listFinishesHeadline(p)) return { headline: shortHeadline(p.headline, true), parts: p.parts, marker: p.marker };
  return { headline: shortHeadline(p.headline), parts: [], marker: null };
}

/**
 * The headline of an ask as one line of text, as a margin or a browser tab
 * shows it. Where its list finishes its first sentence, the parts are
 * written into it.
 */
export function askHeadline(ask: string): string {
  const p = splitAsk(ask);
  if (listFinishesHeadline(p)) return `${shortHeadline(p.headline)} ${inlineParts(p)}`;
  return shortHeadline(p.headline);
}

/** Whether the title shown leaves out part of the ask's first sentence, which the page then gives whole. */
export function headlineShortened(ask: string): boolean {
  const p = splitAsk(ask);
  if (listFinishesHeadline(p)) return false;
  const bare = (s: string) => s.replace(/[\s.:;,]+$/, "");
  return bare(shortHeadline(p.headline)) !== bare(p.headline);
}

// ---------------------------------------------------------------------------
// What a request's figures say
// ---------------------------------------------------------------------------

// "addressed" only from a graph older than request addresses (types.ts, RequestState).
export const LIVE_STATES: RequestState[] = ["open", "addressed", "in_progress"];

export function isLive(r: Pick<RequestItem, "state">): boolean {
  return LIVE_STATES.includes(r.state);
}

/** Importance 0..1 as the 1 to 10 the graph's other pages show; null when it bears on no node. */
export function importanceOutOfTen(importance: number | null | undefined): number | null {
  if (typeof importance !== "number" || !Number.isFinite(importance)) return null;
  return Math.min(10, Math.max(1, Math.round(importance * 10)));
}

function usd(n: number): string {
  return n >= 100 ? `$${Math.round(n).toLocaleString("en-US")}` : `$${n.toFixed(2)}`;
}

/**
 * Where the money for a request's work stands, in a few words, and whether
 * it is waiting on a funder. Null when there is nothing to say: a closed
 * request, or one whose work is not on the ledger.
 */
export function fundingWords(r: RequestItem): { words: string; waiting: boolean } | null {
  if (!isLive(r)) return null;
  const l = r.ledger;
  if (!l) return r.state === "in_progress" ? { words: "under way", waiting: false } : null;
  if (l.status === "running") return { words: "funded and under way", waiting: false };
  if (l.backing_usd > 0) return { words: "commissioned, starting shortly", waiting: false };
  // In progress with its row open again: a stage is done or taken up, and
  // the work's next stage is what waits.
  const next = r.state === "in_progress";
  if (l.variant === "scope") {
    return {
      words: next ? "next stage not yet priced" : "not yet priced: a short scoping pass comes first",
      waiting: true,
    };
  }
  return {
    words: next ? `next stage ${usd(l.cost_usd)}, waiting for a funder` : `${usd(l.cost_usd)} to do, waiting for a funder`,
    waiting: true,
  };
}

// ---------------------------------------------------------------------------
// The index's view, as its URL says it
// ---------------------------------------------------------------------------

export type RequestsOrder = "importance" | "recent" | "relevance";

/** "live" is every request still open to work; "any" is every request. */
export type RequestsStands = "live" | "any" | RequestState;

export interface RequestsView {
  q: string | null;
  tag: string | null;
  stands: RequestsStands;
  /** me: asked of the signed-in reader or an organization they are a member of. */
  asked: "anyone" | "named" | "me" | null;
  /**
   * The requests for the signed-in reader ("me") or a mandate
   * ("mandate:<id>"): asked of them, then matched with them.
   */
  for: string | null;
  /** Only those whose work waits for a funder. */
  waiting: boolean;
  /** Null is the default: closest first under a search, most important otherwise. */
  order: RequestsOrder | null;
  page: number;
}

export const REQUESTS_PER_PAGE = 30;

const STATES: RequestState[] = ["open", "in_progress", "met", "declined", "withdrawn", "moot"];

type Params = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string | null {
  const s = Array.isArray(v) ? v[0] : v;
  const t = s?.trim();
  return t ? t : null;
}

export function parseRequestsView(sp: Params): RequestsView {
  const stands = one(sp.stands);
  const asked = one(sp.asked);
  const forWhom = one(sp.for);
  const order = one(sp.order);
  const page = Number(one(sp.page));
  return {
    q: one(sp.q)?.slice(0, 300) ?? null,
    tag: one(sp.tag)?.slice(0, 120) ?? null,
    stands: stands === "any" || STATES.includes(stands as RequestState) ? (stands as RequestsStands) : "live",
    asked: asked === "anyone" || asked === "named" || asked === "me" ? asked : null,
    for: forWhom === "me" || (forWhom && /^mandate:[0-9a-f-]{36}$/i.test(forWhom)) ? forWhom : null,
    waiting: one(sp.waiting) === "1",
    order: order === "importance" || order === "recent" || order === "relevance" ? order : null,
    page: Number.isInteger(page) && page > 1 ? page : 1,
  };
}

/** The order in force: what was asked for, else the default for the view. */
export function requestsOrderInForce(view: RequestsView): RequestsOrder {
  if (view.order === "relevance" && !view.q) return "importance";
  return view.order ?? (view.q ? "relevance" : "importance");
}

export function hasRequestFilters(view: RequestsView): boolean {
  return !!(view.q || view.tag || view.stands !== "live" || view.asked || view.for || view.waiting);
}

/**
 * The URL of the view with something changed. Changing a filter goes back
 * to the first page; a default is left out, so the plain index is /requests.
 */
export function requestsHref(
  view: RequestsView,
  change: Partial<{
    q: string | null;
    tag: string | null;
    stands: RequestsStands;
    asked: "anyone" | "named" | "me" | null;
    for: string | null;
    waiting: boolean;
    order: RequestsOrder | null;
    page: number;
  }> = {}
): string {
  const next: RequestsView = { ...view, ...change, page: change.page ?? 1 } as RequestsView;
  const p = new URLSearchParams();
  if (next.q) p.set("q", next.q);
  if (next.tag) p.set("tag", next.tag);
  if (next.stands !== "live") p.set("stands", next.stands);
  if (next.asked) p.set("asked", next.asked);
  if (next.for) p.set("for", next.for);
  if (next.waiting) p.set("waiting", "1");
  if (next.order) p.set("order", next.order);
  if (next.page > 1) p.set("page", String(next.page));
  const s = p.toString();
  return s ? `/requests?${s}` : "/requests";
}

/** The API's query for a view: GET /requests takes `state` as one state, or "live". */
export function requestsApiQuery(view: RequestsView): URLSearchParams {
  const p = new URLSearchParams({
    limit: String(REQUESTS_PER_PAGE),
    offset: String((view.page - 1) * REQUESTS_PER_PAGE),
    order: requestsOrderInForce(view),
    facets: "true",
  });
  if (view.stands !== "any") p.set("state", view.stands);
  if (view.q) p.set("q", view.q);
  if (view.tag) p.set("tag", view.tag);
  if (view.asked) p.set("asked", view.asked);
  if (view.for) p.set("for", view.for);
  if (view.waiting) p.set("waiting", "true");
  return p;
}
