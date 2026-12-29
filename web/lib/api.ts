import "server-only";
import type {
  AssessmentUnderWay,
  JudgmentInputs,
  ArgumentPage,
  ClaimCard,
  AttemptStats,
  AttemptSummary,
  ClaimCitationPayload,
  ClaimDetail,
  ClaimEventsPage,
  ClaimFilters,
  ContributionDetail,
  ContributionExchange,
  ContributorProfile,
  LeaderboardContributor,
  PrizeListItem, PrizeMandateNumbers,
  Finding,
  FindingSighting,
  FindingFacets,
  CitedAssessment,
  SearchResultItem,
  SourcePage,
  TagSummary,
  TrajectoryPoint,
  ProvenanceStory,
  RequestFacets,
  RequestItem,
  SourceFacts,
  SourceDocument,
  Examination,
  SourceContext,
  SetupPart,
  SetupPartDetail,
  RunSummary,
  WithheldRun,
  RunStepSummary,
  RunStep,
  StatedView,
  StatedViewList,
  StatedViewRelation,
} from "./types";
import { ALL_FEATURES_ON, featuresFromResponse, type Features } from "./features";
import { membersOnly } from "./members";
import { viewerExternalId } from "./viewer";
import { sinceAssessedMoved } from "./since-assessed";

// Server-only client for the Minerval Fastify API. The API key is read from the
// environment and attached here, on the server — it is never shipped to the
// browser. This module is the "BFF": React Server Components and route handlers
// call it; the browser never talks to the backend directly.

const BASE = process.env.MINERVAL_API_URL?.replace(/\/$/, "");
const KEY = process.env.MINERVAL_API_KEY;

export function apiConfigured(): boolean {
  return Boolean(BASE);
}

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    // The API's own code for a refusal, where its answer carried one.
    readonly code?: string,
  ) {
    super(message);
  }
}

// The code in an error answer, in either shape the API uses: flat
// { error, code }, or an { error: { code, message } } envelope.
async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { code?: unknown; error?: { code?: unknown } | string };
    const code = typeof body.error === "object" && body.error ? body.error.code ?? body.code : body.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

// What a read sends and how long its answer may be kept.
//
// On the public graph a read is for anybody: the service key alone, and the
// answer shared between readers for a short window, because the graph
// changes as claims are reassessed.
//
// Where private graphs are made on the public site, a signed-in reader is
// named and their answer kept for no one, since it may hold rows only they
// read; everyone else is served as above.
//
// In a members-only deployment (lib/members.ts) the API answers by who is
// reading, so the read names the signed-in reader and its answer is kept
// for no one. A visitor who is not signed in is named as nobody, and the
// API refuses the read.
async function readOptions(): Promise<RequestInit & { next?: { revalidate: number } }> {
  const key: Record<string, string> = KEY ? { "x-api-key": KEY } : {};
  const viewer = await viewerExternalId();
  // The public graph, read by nobody in particular. viewerExternalId names
  // someone there only where private graphs are made and they are signed in.
  if (!membersOnly() && !viewer) return { headers: key, next: { revalidate: 30 } };
  return {
    headers: { ...key, ...(viewer ? { "x-acting-user": viewer } : {}) },
    cache: "no-store",
  };
}

// An id as exactly one segment of a backend path. Ids arrive from route
// params, which Next has already percent-decoded, and every request here
// carries the service key, so a raw "/", "?" or "#" in an id would rewrite
// the path or query of a privileged request. Encoding keeps those inside the
// segment; "." and ".." are refused because URL parsing resolves them as dot
// segments even when encoded. The API's ids are UUIDs, which encoding leaves
// unchanged; a refused id reads as unknown (404), as a missing one does.
function pathSegment(id: string): string {
  if (id === "." || id === "..") {
    throw new ApiError(`Minerval API: no resource has id ${JSON.stringify(id)}`, 404);
  }
  return encodeURIComponent(id);
}

import type { PublishedPageSummary, PublishedPageView } from "./published";
import type { ReleasedView } from "./types";
import type { LayerDifferences, LayerNode, NodeAtLayer, PublishedLayer, PublishedLayerSummary } from "./published-layers";
import type { ListedTool } from "./tool-catalog";
import type { GraphEdges, GraphLayout, GraphTags, GraphTagView } from "./graph";

async function apiGet<T>(path: string): Promise<T> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const res = await fetch(`${BASE}${path}`, await readOptions());
  if (!res.ok) {
    throw new ApiError(
      `Minerval API ${res.status} ${res.statusText} for ${path}`,
      res.status,
      await errorCode(res),
    );
  }
  return (await res.json()) as T;
}

// --- features ----------------------------------------------------------------

// Which optional parts of the product this deployment has on (GET
// /setup/features; lib/features.ts). The answer changes only when the API is
// redeployed, and it rides the same short cache as every other read, so a
// deployment that switches a feature off shows it here within half a minute.
//
// A failed read answers "every feature is on" instead of throwing. That is
// how the site behaved before features could be switched off, so a passing
// error costs at worst a link that leads nowhere for half a minute. Failing
// the other way would make part of the site vanish from a deployment that
// has it. The offline design preview, with no API to ask, shows everything
// for the same reason.
export async function fetchFeatures(): Promise<Features> {
  if (!BASE) return ALL_FEATURES_ON;
  try {
    return featuresFromResponse(await apiGet<unknown>("/setup/features"));
  } catch (err) {
    console.error("[minerval] features read failed, treating every feature as on:", err);
    return ALL_FEATURES_ON;
  }
}

/**
 * The version the API runs (GET /setup/version, open to anyone). Null where
 * it cannot be read: the footer then shows the web app's own.
 */
export async function fetchApiVersion(): Promise<{ version: string; commit: string | null } | null> {
  if (!BASE) return null;
  try {
    const res = await fetch(`${BASE}/setup/version`, { next: { revalidate: 60 } });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown; commit?: unknown };
    return typeof body.version === "string"
      ? { version: body.version, commit: typeof body.commit === "string" ? body.commit : null }
      : null;
  } catch {
    return null;
  }
}

// --- mathematics: field defaults ---------------------------------------------
// The formal statement, the derived badge, the bounty, the attempts, and the
// prize claims (docs/mathematics.md §11.1) arrive on the same routes the
// loaders already read. Each defaults here when the API omits it, so every
// section renders nothing rather than throwing before the API serves it.

type RawDetail = ClaimDetail & { domains?: string[] };

function withMathDefaults(raw: RawDetail): ClaimDetail {
  return {
    ...raw,
    claim: {
      ...raw.claim,
      // The domains tag rides on the claim row; accept it at either level.
      domains: raw.claim?.domains ?? raw.domains ?? [],
    },
    formalization: raw.formalization ?? null,
    verification: raw.verification ?? null,
    bounty: raw.bounty ?? null,
    attempts: Array.isArray(raw.attempts) ? raw.attempts : [],
    prize_claims: Array.isArray(raw.prize_claims) ? raw.prize_claims : [],
    research_runs: Array.isArray(raw.research_runs) ? raw.research_runs : [],
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    requests: Array.isArray(raw.requests) ? raw.requests : [],
  };
}

function withListDefaults(items: SearchResultItem[]): SearchResultItem[] {
  return items.map((c) => ({
    ...c,
    prize_micro_usd: c.prize_micro_usd ?? null,
    checked: c.checked ?? null,
    tags: Array.isArray(c.tags) ? c.tags : [],
  }));
}

interface TrajectoryResponse {
  current: TrajectoryPoint | null;
  history: TrajectoryPoint[];
  total_assessments: number;
  status_transitions: number;
}

export async function fetchClaimDetail(id: string): Promise<ClaimDetail> {
  const seg = pathSegment(id);
  // Detail (deep), trajectory, and the contribution record (#171) are separate
  // endpoints; fetch in parallel. Trajectory and record degrade to absent
  // rather than failing the page (e.g. an API deploy racing the frontend).
  const [detail, trajectory, record, findings, provenanceStory, statedViews] = await Promise.all([
    apiGet<RawDetail>(`/claims/${seg}?information_depth=deep`),
    apiGet<TrajectoryResponse>(`/claims/${seg}/assessments/trajectory`).catch(() => null),
    apiGet<{ record: ContributionExchange[] }>(`/claims/${seg}/record`).catch(() => null),
    // Findings noted on this claim (#394); absent rather than failing the page.
    fetchFindings({ claimId: id, limit: 10 }).catch(() => [] as Finding[]),
    // The origins-first provenance map (#507); absent rather than failing the page.
    apiGet<ProvenanceStory>(`/claims/${seg}/provenance`).catch(() => null),
    // Views stated to the graph directly on this node (§II.7), every statement
    // with the earlier ones; absent rather than failing the page.
    apiGet<{ stated_views: StatedView[] }>(
      `/stated-views?claim_id=${seg}&earlier=true`,
    ).catch(() => null),
  ]);
  // Which premises moved, read only when the counts say something under the
  // judgment did: most claims have nothing to say, and pay nothing for it.
  // Absent rather than failing the page.
  const judgmentInputs = sinceAssessedMoved(detail.since_assessed)
    ? await apiGet<JudgmentInputs>(`/claims/${seg}/judgment-inputs`).catch(() => null)
    : null;
  return {
    ...withMathDefaults(detail),
    ...(judgmentInputs ? { judgment_inputs: judgmentInputs } : {}),
    provenance_story: provenanceStory,
    ...(trajectory ? { trajectory } : {}),
    ...(record ? { record: record.record } : {}),
    ...(statedViews ? { stated_views: statedViews.stated_views } : {}),
    findings,
  };
}

// Whether a pass on a node is under way, read fresh (never cached), for the
// claim page's live line (components/claim/OrderAssessment.tsx). `assessed`
// says whether the node has a judgment now, so the line knows when the
// pass it was showing has landed.
export async function fetchAssessmentUnderWay(id: string): Promise<{
  under_way: AssessmentUnderWay | null;
  assessed: boolean;
}> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const options = await readOptions();
  const res = await fetch(`${BASE}/claims/${pathSegment(id)}?information_depth=cursory`, {
    headers: options.headers,
    cache: "no-store",
  });
  if (!res.ok) throw new ApiError(`Minerval API ${res.status} for a claim`, res.status, await errorCode(res));
  const body = (await res.json()) as {
    assessment_under_way?: AssessmentUnderWay | null;
    assessment?: unknown;
    quantity?: { assessed?: unknown } | null;
  };
  return {
    under_way: body.assessment_under_way ?? null,
    assessed: Boolean(body.assessment) || Boolean(body.quantity?.assessed),
  };
}

// Requests (Part VII): the index and one request with its work. The index
// shows the ones still open to work first; a request with no node of its own
// appears only here.
// With `q`, a search by meaning and keyword, ranked by meaning.
// One page of the requests index, with its total and the facets that count
// what each filter would leave (web/lib/requests.ts builds the query).
export async function fetchRequestsPage(
  query: URLSearchParams,
): Promise<{ requests: RequestItem[]; total: number; facets: RequestFacets | null }> {
  const res = await apiGet<{ requests: RequestItem[]; total?: number; facets?: RequestFacets }>(
    `/requests?${query.toString()}`,
  );
  return { requests: res.requests, total: res.total ?? res.requests.length, facets: res.facets ?? null };
}

export async function fetchRequest(id: string): Promise<RequestItem | null> {
  try {
    return await apiGet<RequestItem>(`/requests/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

// Where a source stands (GET /sources/:source_id/progress): its reading and
// the assessment of each node it states. Read fresh each time: it is polled.
export interface SourceProgress {
  source_id: string;
  page_url: string;
  reading: "pending_review" | "not_admitted" | "queued" | "reading" | "extracted" | "failed" | "recorded";
  read_at: string | null;
  assess_claims: { asked: number; ordered: number } | null;
  counts: { stated: number; assessed: number; running: number; queued: number; unassessed: number };
  nodes: Array<{
    id: string;
    kind: string;
    text: string;
    page_url: string;
    status: string | null;
    state: "assessed" | "running" | "queued" | "unassessed";
  }>;
}

export async function fetchSourceProgress(id: string): Promise<SourceProgress | null> {
  try {
    if (!BASE) throw new Error("MINERVAL_API_URL is not set");
    const options = await readOptions();
    const res = await fetch(`${BASE}/sources/${pathSegment(id)}/progress`, { headers: options.headers, cache: "no-store" });
    if (!res.ok) throw new ApiError(`Minerval API ${res.status} for a source's progress`, res.status, await errorCode(res));
    return (await res.json()) as SourceProgress;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

// A source page (#507): the facts, the document as annotated text, and the
// examinations. Facts are the page; the other two degrade to absent rather
// than failing it. Null when the source does not exist.
export async function fetchSourcePage(id: string): Promise<SourcePage | null> {
  let facts: SourceFacts;
  let seg: string;
  try {
    seg = pathSegment(id);
    facts = await apiGet<SourceFacts>(`/sources/${seg}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
  const [document, examinations, context] = await Promise.all([
    // The whole document: the API pages it by default.
    apiGet<SourceDocument>(`/sources/${seg}/document?detail=full`).catch(() => null),
    apiGet<{ examinations: Examination[] }>(`/sources/${seg}/examinations`)
      .then((r) => r.examinations)
      .catch(() => [] as Examination[]),
    apiGet<SourceContext>(`/sources/${seg}/context`).catch(() => null),
  ]);
  return { facts, document, examinations, context };
}

// An argument's page (#541): the view get_argument serves, with its
// evaluation history, premises and instances. Null when no argument has
// this id.
export const ARGUMENT_PAGE_INSTANCES = 100;
export async function fetchArgumentPage(id: string): Promise<ArgumentPage | null> {
  try {
    const seg = pathSegment(id);
    return await apiGet<ArgumentPage>(
      `/arguments/${seg}?include=evaluation&include=premises&include=instances&instances_limit=${ARGUMENT_PAGE_INSTANCES}`
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// The unified per-claim history (#175): assessments, contributions, decisions,
// steward notes, newest-first. The API caps a window at 200 events.
export async function fetchClaimEvents(id: string): Promise<ClaimEventsPage> {
  return apiGet<ClaimEventsPage>(`/claims/${pathSegment(id)}/events?limit=200`);
}

// Serialize the active filters into API query params. Defaults (all / 0) are
// omitted so the URL stays clean and matches the API's own defaults.
function filterParams(filters?: ClaimFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (filters?.assessed && filters.assessed !== "all") p.set("assessed", filters.assessed);
  if (filters?.minImportance && filters.minImportance > 0) {
    p.set("min_importance", String(filters.minImportance));
  }
  if (filters?.withPrizes) p.set("with_prizes", "true");
  if (filters?.claimType) p.set("claim_type", filters.claimType);
  if (filters?.tag) p.set("tag", filters.tag);
  if (filters?.kind) p.set("kind", filters.kind);
  if (filters?.atLabel) p.set("at_label", filters.atLabel);
  return p;
}

// --- topic tags (#272) -------------------------------------------------------

// The vocabulary, most-used first (GET /tags). An API without the route
// yields an empty listing rather than a failed page.
export async function fetchTags(limit = 100, q?: string): Promise<TagSummary[]> {
  const p = new URLSearchParams({ limit: String(limit) });
  if (q) p.set("q", q);
  try {
    const r = await apiGet<{ tags: TagSummary[] }>(`/tags?${p.toString()}`);
    return r.tags;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return [];
    throw err;
  }
}

// The whole-graph map (/graph, docs/graph-view.md). An API that predates
// the routes reads as an empty graph, so the page still renders.
/** `?at=` for a read of the map at one label; empty for everything the reader reads. */
const atQuery = (at?: string | null, sep = "?") => (at ? `${sep}at=${encodeURIComponent(at)}` : "");

/** The whole map's places; null where the API has no map, or no node the reader reads is at `at`. */
export async function fetchGraphLayout(at?: string | null): Promise<GraphLayout | null> {
  try {
    return await apiGet<GraphLayout>(`/graph/layout${atQuery(at)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function fetchGraphEdges(at?: string | null): Promise<GraphEdges | null> {
  try {
    return await apiGet<GraphEdges>(`/graph/edges${atQuery(at)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function fetchGraphTags(at?: string | null): Promise<GraphTags | null> {
  try {
    return await apiGet<GraphTags>(`/graph/tags${atQuery(at)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/** One tag laid out; null where there is no such tag, or no node the reader reads is at `at`. */
export async function fetchGraphTag(slug: string, limit: number, at?: string | null): Promise<GraphTagView | null> {
  try {
    return await apiGet<GraphTagView>(`/graph/tags/${pathSegment(slug)}?limit=${limit}${atQuery(at, "&")}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// The findings feed (#394): public, newest first by default. A 404 (an API
// that predates the route) reads as an empty feed so the page renders.
export async function fetchFindings(
  opts: { claimId?: string; tag?: string; minImportance?: number; order?: "recent" | "importance"; limit?: number } = {},
): Promise<Finding[]> {
  const p = new URLSearchParams({ limit: String(opts.limit ?? 50) });
  if (opts.claimId) p.set("claim_id", opts.claimId);
  if (opts.tag) p.set("tag", opts.tag);
  if (typeof opts.minImportance === "number") p.set("min_importance", String(opts.minImportance));
  if (opts.order) p.set("order", opts.order);
  try {
    const r = await apiGet<{ findings: Finding[] }>(`/findings?${p.toString()}`);
    return r.findings;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return [];
    throw err;
  }
}

// One page of the findings list with its total and facets: what the index
// at /findings reads. An API that predates totals and facets answers with the
// findings alone; the page then shows the list without counts.
export interface FindingsQuery {
  q?: string;
  tag?: string;
  minImportance?: number;
  agents?: string[];
  claimStatus?: string;
  since?: string;
  order?: "recent" | "importance" | "relevance";
  limit?: number;
  offset?: number;
}

export async function fetchFindingsPage(
  opts: FindingsQuery = {},
): Promise<{ findings: Finding[]; total: number | null; facets: FindingFacets | null }> {
  const p = new URLSearchParams({ limit: String(opts.limit ?? 50), facets: "true" });
  if (opts.q) p.set("q", opts.q);
  if (opts.tag) p.set("tag", opts.tag);
  if (typeof opts.minImportance === "number") p.set("min_importance", String(opts.minImportance));
  if (opts.agents && opts.agents.length > 0) p.set("agent", opts.agents.join(","));
  if (opts.claimStatus) p.set("claim_status", opts.claimStatus);
  if (opts.since) p.set("since", opts.since);
  if (opts.order) p.set("order", opts.order);
  if (opts.offset) p.set("offset", String(opts.offset));
  try {
    const r = await apiGet<{ findings: Finding[]; total?: number; facets?: FindingFacets | null }>(
      `/findings?${p.toString()}`,
    );
    return {
      findings: r.findings,
      total: typeof r.total === "number" ? r.total : null,
      facets: r.facets ?? null,
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { findings: [], total: 0, facets: null };
    throw err;
  }
}

export async function fetchFinding(
  id: string,
): Promise<{
  finding: Finding;
  sightings: FindingSighting[];
  cited_assessments: CitedAssessment[];
} | null> {
  try {
    const r = await apiGet<{
      finding: Finding;
      sightings: FindingSighting[];
      cited_assessments?: CitedAssessment[];
    }>(`/findings/${encodeURIComponent(id)}`);
    return { ...r, cited_assessments: r.cited_assessments ?? [] };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// One tag by slug (GET /tags/:slug); null when there is none. A merged slug
// resolves to its survivor, so the name shown is the live one.
export async function fetchTag(slug: string): Promise<TagSummary | null> {
  try {
    const r = await apiGet<{ tag: TagSummary }>(`/tags/${encodeURIComponent(slug)}`);
    return r.tag;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function fetchSearch(
  query: string,
  filters?: ClaimFilters,
): Promise<{ results: SearchResultItem[]; wordsOnly: boolean }> {
  const qs = filterParams(filters).toString();
  const r = await apiGet<{ results: SearchResultItem[]; total: number; note?: string }>(
    `/claims/search/${encodeURIComponent(query)}${qs ? `?${qs}` : ""}`,
  );
  // The API notes a search that could not go by meaning and matched words alone.
  return { results: withListDefaults(r.results), wordsOnly: Boolean(r.note) };
}

export async function fetchList(
  limit = 40,
  filters?: ClaimFilters,
): Promise<SearchResultItem[]> {
  const p = filterParams(filters);
  p.set("limit", String(limit));
  const r = await apiGet<{ results: SearchResultItem[]; total: number }>(
    `/claims?${p.toString()}`,
  );
  return withListDefaults(r.results);
}

// --- mathematics: prizes and attempts ----------------------------------------

// Open bounties across the graph, largest first (GET /prizes), with the
// prize numbers of every mandate that posts them (docs/mathematics.md
// §8.1). The route ships with the mathematics API; until it does, a 404 is
// an empty listing rather than a failed page, and any other failure
// degrades the same way.
export async function fetchOpenPrizes(
  limit = 50,
): Promise<{ prizes: PrizeListItem[]; mandates: PrizeMandateNumbers[] }> {
  try {
    const r = await apiGet<
      | { prizes?: PrizeListItem[]; results?: PrizeListItem[]; mandates?: PrizeMandateNumbers[] }
      | PrizeListItem[]
    >(`/prizes?limit=${limit}`);
    const items = Array.isArray(r) ? r : (r.prizes ?? r.results ?? []);
    const mandates = Array.isArray(r) ? [] : (r.mandates ?? []);
    return {
      prizes: items
        .filter((p) => p && p.bounty)
        .map((p) => ({ ...p, checked: p.checked ?? null }))
        .sort((a, b) => b.bounty.amount_micro_usd - a.bounty.amount_micro_usd),
      mandates: mandates.filter((m) => m && m.grant_id),
    };
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) {
      console.error("[minerval] prizes fetch failed:", err);
    }
    return { prizes: [], mandates: [] };
  }
}

// One house attempt with its report and notebook once published
// (GET /attempts/:id). Null for an unknown id or an API that predates it.
// The platform's attempt record (docs/mathematics.md §7.10); scoped to one
// mandate's attempts when a grant id is given. Absent rather than failing
// the page when the API does not serve it.
export async function fetchAttemptStats(grantId?: string | null): Promise<AttemptStats | null> {
  const path = grantId
    ? `/attempts/stats?grant_id=${encodeURIComponent(grantId)}`
    : "/attempts/stats";
  try {
    const r = await apiGet<AttemptStats>(path);
    if (!r || typeof r !== "object" || !r.totals) return null;
    return {
      ...r,
      by_outcome: Array.isArray(r.by_outcome) ? r.by_outcome : [],
      by_variant: Array.isArray(r.by_variant) ? r.by_variant : [],
      calibration: r.calibration ?? null,
      novel_proofs: r.novel_proofs ?? { count: 0, items: [] },
      rediscoveries: r.rediscoveries ?? { count: 0, items: [] },
    };
  } catch {
    return null;
  }
}

export async function fetchAttempt(id: string): Promise<AttemptSummary | null> {
  try {
    const r = await apiGet<{ attempt?: AttemptSummary } | AttemptSummary>(
      `/attempts/${pathSegment(id)}`,
    );
    const a = "attempt" in r && r.attempt ? r.attempt : (r as AttemptSummary);
    if (!a || typeof a.id !== "string") return null;
    return { ...a, report: a.report ?? null, notebook: a.notebook ?? null };
  } catch {
    return null;
  }
}

// "Cite this claim" (#290): the citation in every format plus the evidence
// record, pinned to the current assessment version. Fetched on demand when a
// reader opens the cite panel, not with the page.
export async function fetchClaimCitation(id: string): Promise<ClaimCitationPayload> {
  return apiGet<ClaimCitationPayload>(`/claims/${pathSegment(id)}/citation`);
}

// The MCP server's tools, as its own tools/list answers (/docs/tools). The
// endpoint is stateless, so one JSON-RPC request with no initialize is a
// whole exchange (src/routes/mcp.ts). It goes with the service key and, in a
// members-only deployment, the viewer, so the list is what that viewer's
// account would be offered.
export async function fetchMcpTools(): Promise<ListedTool[]> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const options = await readOptions();
  const res = await fetch(`${BASE}/mcp`, {
    ...options,
    method: "POST",
    headers: {
      ...(options.headers as Record<string, string>),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!res.ok) throw new ApiError(`Minerval API ${res.status} for tools/list`, res.status, await errorCode(res));
  const body = (await res.json()) as { result?: { tools?: ListedTool[] }; error?: { message?: string } };
  if (!body.result?.tools) throw new Error(`Minerval API: tools/list answered ${body.error?.message ?? "no tools"}`);
  return body.result.tools;
}

// The claim card: the judgment whole, in one small shape (the API's
// claim-card-service). The embed page, the badge and the oEmbed endpoint all
// read it. Null when the graph holds no such node; an id that is not a
// well-formed one (the API answers 400) is equally a node that does not
// exist. Any other failure throws, so an outage is not shown as "not found".
export async function fetchClaimCard(id: string): Promise<ClaimCard | null> {
  try {
    return await apiGet<ClaimCard>(`/claims/${pathSegment(id)}/card`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

// The cards of several claims at once (GET /claims/cards), for pages that
// hold claim ids and want to name them and say where they stand: the account
// page's history, the findings list. An id the graph no longer holds, or a
// failed read, is simply absent from the map; the caller falls back to a
// plain link.
const CLAIM_CARDS_PER_REQUEST = 100;

export async function fetchClaimCards(ids: string[]): Promise<Map<string, ClaimCard>> {
  const cards = new Map<string, ClaimCard>();
  const unique = [...new Set(ids)];
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += CLAIM_CARDS_PER_REQUEST) {
    batches.push(unique.slice(i, i + CLAIM_CARDS_PER_REQUEST));
  }
  await Promise.all(
    batches.map(async (batch) => {
      try {
        const r = await apiGet<{ cards: ClaimCard[] }>(
          `/claims/cards?ids=${batch.map(encodeURIComponent).join(",")}`
        );
        for (const card of r.cards) cards.set(card.id, card);
      } catch {
        // Names are a courtesy; the page reads without them.
      }
    })
  );
  return cards;
}

/** The wording alone of several claims at once. */
export async function fetchClaimTexts(ids: string[]): Promise<Map<string, string>> {
  const cards = await fetchClaimCards(ids);
  return new Map([...cards].map(([id, card]) => [id, card.text]));
}

// A source's facts alone (GET /sources/:id), for naming a source linked in
// prose. Null when there is no such source or the read fails.
export async function fetchSourceFacts(id: string): Promise<SourceFacts | null> {
  try {
    return await apiGet<SourceFacts>(`/sources/${pathSegment(id)}`);
  } catch {
    return null;
  }
}

// Where stated views and the assessments in force differ (§II.7): the current
// statement of each speaker on each node, for one speaker or for all. The
// counts in `summary` cover the whole selection; the rows are one page.
export async function fetchStatedViews(opts: {
  speakerId?: string;
  relation?: StatedViewRelation;
  limit?: number;
  offset?: number;
} = {}): Promise<StatedViewList | null> {
  const qs = new URLSearchParams();
  if (opts.speakerId) qs.set("speaker_id", opts.speakerId);
  if (opts.relation) qs.set("relation", opts.relation);
  qs.set("limit", String(opts.limit ?? 100));
  if (opts.offset) qs.set("offset", String(opts.offset));
  try {
    return await apiGet<StatedViewList>(`/stated-views?${qs.toString()}`);
  } catch {
    return null;
  }
}

export async function fetchContribution(
  id: string,
): Promise<ContributionDetail | null> {
  try {
    // A contribution's status flips when its review lands; the default
    // 30-second window is fresh enough and keeps repeat reads cheap.
    return await apiGet<ContributionDetail>(`/contributions/${pathSegment(id)}`);
  } catch {
    // 404 (unknown contribution) renders as not-found upstream.
    return null;
  }
}

// Where a just-submitted proposal stands, read fresh (no revalidate window):
// the propose form polls this so the link to the node a proposal became
// appears as soon as review accepts it.
export async function fetchContributionStatus(id: string): Promise<{
  review_status: string;
  became_claim_id: string | null;
} | null> {
  if (!BASE) return null;
  try {
    const res = await fetch(`${BASE}/contributions/${pathSegment(id)}`, {
      // Read fresh in every deployment; in a members-only one, for the reader.
      headers: (await readOptions()).headers,
      cache: "no-store",
    });
    if (!res.ok) return null;
    const { contribution: c } = (await res.json()) as ContributionDetail;
    if (!c?.review_status) return null;
    const became =
      c.became_claim_id ??
      (c.claim_id &&
      (c.contribution_type === "propose_claim" ||
        c.contribution_type === "propose_question" ||
        c.contribution_type === "propose_quantity" ||
        c.contribution_type === "propose_artifact")
        ? c.claim_id
        : null);
    return { review_status: c.review_status, became_claim_id: became };
  } catch {
    return null;
  }
}

/** A contribution with its progress, for following it live (the Assistant's card). */
export async function fetchContributionProgress(id: string): Promise<ContributionDetail | null> {
  if (!BASE) return null;
  try {
    const res = await fetch(`${BASE}/contributions/${pathSegment(id)}?progress=true`, {
      headers: (await readOptions()).headers,
      cache: "no-store",
    });
    if (!res.ok) return null;
    return (await res.json()) as ContributionDetail;
  } catch {
    return null;
  }
}

export async function fetchLeaderboard(
  limit = 20,
): Promise<LeaderboardContributor[]> {
  const r = await apiGet<{ contributors: LeaderboardContributor[] }>(
    `/contributors?limit=${limit}`,
  );
  return r.contributors;
}

export async function fetchContributorProfile(
  id: string,
): Promise<ContributorProfile | null> {
  try {
    return await apiGet<ContributorProfile>(`/contributors/${pathSegment(id)}`);
  } catch {
    // 404 (unknown contributor) renders as not-found upstream.
    return null;
  }
}

// --- a mandate's operations (docs/allocation.md) ----------------------------
// What a mandate commissioned, under what written policy, and what its
// officers decided: GET /mandates/:id/allocation, rendered on its page.

export interface OperationsKindRow {
  kind: string;
  /** commissioned: an agent, a plan item or the funder chose the run and its budget; self_funded: the mandate's own upkeep. */
  funding: "commissioned" | "self_funded";
  runs: number;
  running: number;
  budget_owls: number;
  spent_owls: number;
}

export interface OperationsCommissionRow {
  action_id: string;
  kind: string;
  claim_id: string | null;
  label: string;
  commissioned_by: string;
  budget_owls: number;
  spent_owls: number;
  state: "waiting" | "running" | "settled" | "stranded";
  /** What the run concluded once settled, in a reader's words; null for kinds that do not report one. */
  outcome: string | null;
  outcome_kind: string | null;
  reason: string | null;
  ended_because: string | null;
  created_at: string;
}

export interface OperationsDecisionRow {
  decided_by: string;
  item_kind: string;
  decision: string;
  target: string | null;
  owls: number | null;
  reason: string | null;
  created_at: string;
}

export interface MandateAllocationView {
  grant_id: string;
  title: string;
  operating_policy: string;
  officer_limit: { owls: number; reason: string };
  review_pass?: { owls: number; reason: string };
  budget: {
    escrow_owls: number;
    spent_owls: number;
    /** The part of spent_owls metered outside the ledger: in no kind's row, not held to the pace. */
    outside_ledger_owls: number;
    /** How fast the money may be committed: as needed, or steady over a rolling window. */
    pace: { kind: "as_needed"; reason?: string | null } | { kind: "steady"; owls: number; period_hours: number; reason?: string | null };
    /** Steady only: committed within the window now. */
    pace_window_used_owls: number | null;
    reserve_owls: number;
    reserve_reason: string | null;
    pace_sentence: string | null;
    held_owls: number;
    regranted_owls: number;
    prizes_owls: number;
    remaining_owls: number;
  };
  window_days: number;
  kinds: OperationsKindRow[];
  commissions: OperationsCommissionRow[];
  more: number;
  decisions: OperationsDecisionRow[];
  petitions: { received: number; granted: number; refused: number; follow_up: number; escalated: number; pending: number };
  inbox_waiting: number;
}

export async function fetchMandateAllocation(
  mandateId: string,
  opts: { kind?: string; offset?: number; limit?: number } = {},
): Promise<MandateAllocationView | null> {
  const params = new URLSearchParams();
  if (opts.kind) params.set("kind", opts.kind);
  if (opts.offset) params.set("offset", String(opts.offset));
  if (opts.limit) params.set("limit", String(opts.limit));
  const qs = params.size > 0 ? `?${params}` : "";
  try {
    const r = await apiGet<{ allocation: MandateAllocationView }>(
      `/mandates/${pathSegment(mandateId)}/allocation${qs}`,
    );
    return r.allocation;
  } catch {
    return null;
  }
}

// The setups agent runs ran under (#552 groundwork). A 404 (an API that
// predates the route) reads as none recorded.
export async function fetchSetupParts(): Promise<SetupPart[]> {
  try {
    return (await apiGet<{ parts: SetupPart[] }>(`/setup/parts`)).parts;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return [];
    throw err;
  }
}

export async function fetchSetupPart(
  kind: string,
  name: string,
  version: number,
): Promise<SetupPartDetail | null> {
  try {
    return await apiGet<SetupPartDetail>(
      `/setup/parts/${encodeURIComponent(kind)}/${encodeURIComponent(name)}/${version}`,
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// A granting conversation anyone may read (GET /grant-conversations/public/:id):
// every one begun since directing the public graph was made public. A 404 (no
// such conversation, or one held before the rule) reads as null.
export interface PublicGrantConversation {
  id: string;
  funder: string;
  status: string;
  /** The draft's title, or before there is a draft the conversation's own. */
  title: string | null;
  messages: Array<{ role: "user" | "assistant"; content: string; at: string; via?: "assistant" }>;
  draft: { title?: string } | null;
  grant_id: string | null;
  created_at: string;
}

export async function fetchPublicGrantConversation(id: string): Promise<PublicGrantConversation | null> {
  try {
    const r = await apiGet<{ conversation: PublicGrantConversation }>(
      `/grant-conversations/public/${pathSegment(id)}`,
    );
    return r.conversation;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// Agent runs (#553). A 404 (no such run, or an API that predates the
// route) reads as null.
export async function fetchRun(id: string): Promise<RunSummary | WithheldRun | null> {
  try {
    return await apiGet<RunSummary | WithheldRun>(`/runs/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function fetchRunSteps(
  id: string,
  after?: number,
): Promise<{ steps: RunStepSummary[]; next_after: number | null } | null> {
  const q = after != null ? `?after=${after}&limit=200` : "?limit=200";
  try {
    const r = await apiGet<{ steps: RunStepSummary[]; next_after: number | null } | WithheldRun>(
      `/runs/${encodeURIComponent(id)}/steps${q}`,
    );
    return "steps" in r ? r : null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function fetchRunStep(id: string, seq: number): Promise<RunStep | null> {
  try {
    const r = await apiGet<RunStep | WithheldRun>(`/runs/${encodeURIComponent(id)}/steps/${seq}`);
    return "content" in r ? r : null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

// --- published pages (docs/published-pages.md) ---------------------------------

// The pages other graphs publish of one node, each with its state and where
// it stands on the node.
export async function fetchPublishedPages(nodeId: string): Promise<PublishedPageSummary[]> {
  const res = await apiGet<{ published_pages: PublishedPageSummary[] }>(`/published-pages?node_id=${encodeURIComponent(nodeId)}`);
  return res.published_pages ?? [];
}

// Every published page, newest first: the index of published pages. `onANode`
// narrows to pages of nodes the public graph holds (true) or does not (false).
export async function fetchPublishedIndex(opts: { onANode?: boolean; accountId?: string; before?: string; limit?: number } = {}): Promise<PublishedPageSummary[]> {
  const q = new URLSearchParams();
  if (opts.onANode !== undefined) q.set("on_a_node", String(opts.onANode));
  if (opts.accountId) q.set("account_id", opts.accountId);
  if (opts.before) q.set("before", opts.before);
  q.set("limit", String(opts.limit ?? 50));
  const res = await apiGet<{ published_pages: PublishedPageSummary[] }>(`/published-pages?${q.toString()}`);
  return res.published_pages ?? [];
}

// Every publisher's layer: the graph its published pages make (docs/published-pages.md, "A publisher's layer").
export async function fetchPublishedLayers(): Promise<PublishedLayerSummary[]> {
  const res = await apiGet<{ published_layers: PublishedLayerSummary[] }>(`/published-layers`);
  return res.published_layers ?? [];
}

// One publisher's layer: its roots, its releases, and its judgments against the public graph's.
export async function fetchPublishedLayer(accountId: string): Promise<PublishedLayer> {
  return apiGet<PublishedLayer>(`/published-layers/${pathSegment(accountId)}`);
}

// A public node read at a publisher's layer: its judgment there and its subclaims composed there.
export async function fetchNodeAtLayer(accountId: string, nodeId: string): Promise<NodeAtLayer> {
  return apiGet<NodeAtLayer>(`/published-layers/${pathSegment(accountId)}/nodes/${pathSegment(nodeId)}`);
}

// Where a publisher's layer differs from the public graph.
export async function fetchLayerDifferences(accountId: string): Promise<LayerDifferences> {
  return apiGet<LayerDifferences>(`/published-layers/${pathSegment(accountId)}/differences`);
}

// The nodes of a publisher's layer, newest first, narrowed as the API allows.
export async function fetchPublishedLayerNodes(
  accountId: string,
  opts: { compared?: string; here?: string; onPublic?: string; q?: string; nodeIds?: string[]; limit?: number; offset?: number } = {}
): Promise<{ nodes: LayerNode[]; total: number }> {
  const q = new URLSearchParams();
  if (opts.compared) q.set("compared", opts.compared);
  if (opts.here) q.set("here", opts.here);
  if (opts.onPublic) q.set("on_public", opts.onPublic);
  if (opts.q) q.set("q", opts.q);
  for (const id of opts.nodeIds ?? []) q.append("node_id", id);
  q.set("limit", String(opts.limit ?? 50));
  if (opts.offset) q.set("offset", String(opts.offset));
  return apiGet(`/published-layers/${pathSegment(accountId)}/nodes?${q.toString()}`);
}

// One published page in the shape of a node's page, with its record.
export async function fetchPublishedPage(id: string, pkg?: number): Promise<PublishedPageView> {
  return apiGet<PublishedPageView>(`/published-pages/${pathSegment(id)}${pkg ? `?package=${pkg}` : ""}`);
}

// A view a private graph released (docs/private-graphs.md, "A view released to everyone").
// Null where there is none with that id, or none at that schema version.
export async function fetchReleasedView(id: string, version?: number): Promise<ReleasedView | null> {
  try {
    return await apiGet<ReleasedView>(`/released-views/${pathSegment(id)}${version ? `?version=${version}` : ""}`);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

// One package exactly as signed, with the publisher's key as the graph holds it.
export async function fetchPublishedPackage(id: string, pkg?: number): Promise<{ sequence: number; package: unknown; publisher_key: string | null }> {
  return apiGet(`/published-pages/${pathSegment(id)}/package${pkg ? `?package=${pkg}` : ""}`);
}

// A publisher's public record; null for an account that has registered no key.
export async function fetchPublisher(accountId: string): Promise<PublisherRecord | null> {
  try {
    return await apiGet<PublisherRecord>(`/publishers/${pathSegment(accountId)}`);
  } catch {
    return null;
  }
}

export interface PublishedMandateSetting {
  what: string;
  kind: string;
  the_gate: "open" | "redactor" | "person";
  in_words: string;
  from: string;
  set_on: string | null;
  in_a_line: string;
}

export interface PublishedMandate {
  face_id: string;
  publisher: { account_id: string; name: string };
  name: string;
  terms: string;
  withdrawn_at: string | null;
  first_published_at: string;
  last_changed_at: string;
  gate: null | {
    settings: PublishedMandateSetting[];
    for_requests_under: Array<{ public_node_id: string; kind: string; the_gate: string; in_words: string; set_on: string }>;
    narrower_settings_not_listed: number;
    pages_flow: string;
    other_parties: string;
    money: string;
  };
  as_released: { parts_held: number; removals: Record<string, number> };
  history: Array<{ package: number; received_at: string; changes: string[] }>;
  requests_addressed_to_it: number;
  note: string;
}

export interface PublisherRecord {
  account_id: string;
  name: string;
  registrations: Array<{ key_id: string; public_key: string; runs_on: string; attested_by: string; declared_interest: string | null; registered_at: string; retired_at: string | null }>;
  published_pages: PublishedPageSummary[];
  /** The mandates it published, which a request here can be addressed to (docs/published-pages.md, "A published mandate"). */
  published_mandates?: PublishedMandate[];
  /** What this graph's own record holds of the publisher, as counts and dates in sentences (docs/outward-acts.md). */
  record?: { in_words: string[] };
  record_note?: string;
  note: string;
}

// --- correspondents (#1281) ----------------------------------------------------

import type {
  Correspondent,
  CorrespondentRun,
  ListedOutput,
  Output,
} from "./correspondents";

export async function fetchCorrespondentDirectory(opts: {
  q?: string;
  tagId?: string;
  cadence?: string;
  sort?: "recent" | "newest";
  includeRetired?: boolean;
  limit?: number;
  offset?: number;
}): Promise<{ correspondents: Correspondent[]; total: number }> {
  const p = new URLSearchParams();
  if (opts.q) p.set("q", opts.q);
  if (opts.tagId) p.set("tag_id", opts.tagId);
  if (opts.cadence) p.set("cadence", opts.cadence);
  if (opts.sort) p.set("sort", opts.sort);
  if (opts.includeRetired) p.set("include_retired", "true");
  p.set("limit", String(opts.limit ?? 25));
  if (opts.offset) p.set("offset", String(opts.offset));
  return apiGet(`/correspondents?${p}`);
}

export async function fetchCorrespondent(id: string): Promise<Correspondent | null> {
  try {
    return (await apiGet<{ correspondent: Correspondent }>(`/correspondents/${pathSegment(id)}`)).correspondent;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/** Outputs newest first: across every correspondent, or those given. */
export async function fetchLatestOutputs(opts: {
  correspondentIds?: string[];
  before?: string;
  limit?: number;
}): Promise<{ updates: ListedOutput[]; next: string | null }> {
  const p = new URLSearchParams();
  if (opts.correspondentIds?.length) p.set("correspondent_ids", opts.correspondentIds.join(","));
  if (opts.before) p.set("before", opts.before);
  p.set("limit", String(opts.limit ?? 20));
  return apiGet(`/correspondent-updates?${p}`);
}

export async function fetchOutput(correspondentId: string, updateId: string): Promise<Output | null> {
  try {
    return (
      await apiGet<{ update: Output }>(
        `/correspondents/${pathSegment(correspondentId)}/updates/${pathSegment(updateId)}`
      )
    ).update;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function fetchCorrespondentRuns(
  id: string,
  opts: { limit?: number; offset?: number } = {}
): Promise<{ runs: CorrespondentRun[]; total: number }> {
  return apiGet(`/correspondents/${pathSegment(id)}/runs?limit=${opts.limit ?? 50}&offset=${opts.offset ?? 0}`);
}
