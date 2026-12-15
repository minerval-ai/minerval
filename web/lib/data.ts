import { cache } from "react";
import {
  apiConfigured, fetchArgumentPage, fetchAttempt, fetchClaimCard, fetchClaimDetail, fetchClaimEvents, fetchClaimTree,
  fetchFeatures, fetchList, fetchOpenPrizes, fetchRequest, fetchRequestsPage, fetchSearch, fetchSourcePage,
  fetchTag, fetchTags, fetchPublishedPage, fetchPublishedPages, fetchPublishedIndex,
  fetchPublishedLayers, fetchPublishedLayer, fetchPublishedLayerNodes, fetchNodeAtLayer, fetchLayerDifferences,
} from "./api";
import type { PublishedPageSummary, PublishedPageView } from "./published";
import type { LayerDifferences, LayerNode, NodeAtLayer, PublishedLayer, PublishedLayerSummary } from "./published-layers";
import { claimWithoutOffFeatures, listWithoutOffFeatures } from "./features";
import { membersOnly } from "./members";
import { accountApiConfigured, fetchRequestsPageAs } from "./account-api";
import { refusedByMembersOnly } from "./viewer";
import { getSourcePageFixture } from "./fixtures-source";
import { getArgumentPageFixture } from "./fixtures-argument";
import { REQUESTS, getRequest } from "./fixtures-kinds";
import {
  getAttempt, getClaim, getClaimEvents, listClaims, listOpenPrizeMandates, listOpenPrizes,
} from "./fixtures";
import type {
  ArgumentPage, AttemptSummary, ClaimDetail, ClaimEventsPage, ClaimFilters, PrizeListItem, PrizeMandateNumbers,
  RequestFacets, RequestItem, ResolvedFrom, SearchResultItem, SourcePage, TagSummary,
} from "./types";
import {
  TERRITORIES, computeListingStats, computeTerritoryStats, type Territory,
} from "./territories";
import {
  EMPTY_FRONT, FLAGSHIP_POOL, FRONT_TOPICS, chooseFlagship, hasVerdict, type DeploymentFront,
} from "./deployment-front";
import {
  REQUESTS_PER_PAGE, fundingWords, isLive, requestsApiQuery, requestsOrderInForce, type RequestsView,
} from "./requests";

// The same filter predicate the API applies, used for the fixture fallback so
// the controls behave identically offline. "unassessed" keys off a missing
// verdict, matching the badge rule and the backend.
function applyFilters(items: SearchResultItem[], filters?: ClaimFilters): SearchResultItem[] {
  if (!filters) return items;
  return items.filter((c) => {
    if (filters.assessed === "assessed" && !hasVerdict(c)) return false;
    if (filters.assessed === "unassessed" && hasVerdict(c)) return false;
    if (filters.kind && (c.kind ?? "claim") !== filters.kind) return false;
    if (filters.minImportance && (c.importance ?? 0) < filters.minImportance) return false;
    if (filters.withPrizes && c.prize_micro_usd == null) return false;
    if (filters.claimType && c.claim_type !== filters.claimType) return false;
    if (filters.tag && !(c.tags ?? []).some((t) => t.slug === filters.tag)) return false;
    if (filters.atLabel && c.label !== filters.atLabel) return false;
    return true;
  });
}

// Single seam the pages call. When MINERVAL_API_URL is configured we serve live
// data; otherwise we fall back to the design fixtures, so the UI is always
// viewable. Live errors degrade to fixtures rather than crashing the page.
//
// A members-only deployment (lib/members.ts) never shows a fixture. The
// fixtures are the public site's demo content, and inside a private
// deployment a read that was refused, or that failed, must show nothing: a
// reader who may not see a claim must not be shown a different one in its
// place. So every fallback below asks `fixturesOff` first, and answers with
// nothing found.

export type DataSource = "live" | "fixture";

// Whether the fixtures are off for this read: always in a members-only
// deployment, and for any read the API refused as one, whatever this web
// app was told about the deployment.
function fixturesOff(err?: unknown): boolean {
  return membersOnly() || refusedByMembersOnly(err);
}

// Which features this deployment has on (lib/features.ts). Every page that
// shows something belonging to a feature asks here first. Memoized for the
// length of one render, so a page, its metadata and its sections ask once
// between them. A failed read means every feature is on (see fetchFeatures).
export const loadFeatures = cache(fetchFeatures);

// Memoized for the length of one render, so a page and its generateMetadata
// read the claim once between them. What the claim carries about a feature
// that is off is emptied here, including on the fixture fallback, so no
// surface that reads a claim shows a formal statement or a prize the
// deployment does not have.
export const loadClaim = cache(async (
  id: string,
): Promise<{ detail: ClaimDetail | null; source: DataSource }> => {
  if (!apiConfigured()) {
    return fixturesOff() ? { detail: null, source: "live" } : { detail: getClaim(id), source: "fixture" };
  }
  const features = await loadFeatures();
  try {
    return { detail: claimWithoutOffFeatures(await fetchClaimDetail(id), features), source: "live" };
  } catch (err) {
    if (fixturesOff(err)) {
      console.error("[minerval] live claim fetch failed:", err);
      return { detail: null, source: "live" };
    }
    console.error("[minerval] live claim fetch failed, using fixture:", err);
    const fixture = getClaim(id);
    return { detail: fixture && claimWithoutOffFeatures(fixture, features), source: "fixture" };
  }
});

// The "merged from" line's facts (#884): what the claim at `aliasId` was,
// when a reader was redirected from its address to `survivorId`'s page. Read
// from the alias's card, which the API answers with the survivor's card and
// `resolved_from`; null unless that card really is this survivor's, so a
// hand-written `merged_from` in a URL shows nothing. Offline there are no
// merged claims.
export async function loadMergedFrom(
  survivorId: string,
  aliasId: string | null,
): Promise<ResolvedFrom | null> {
  if (!aliasId || !apiConfigured()) return null;
  const card = await fetchClaimCard(aliasId).catch(() => null);
  if (!card?.resolved_from || card.id !== survivorId) return null;
  return card.resolved_from;
}

// Offline stand-in for the API's search, which also matches by meaning:
// every word of the query somewhere in what the request asks, why, or what
// would satisfy it.
function matchesRequest(r: RequestItem, q: string): boolean {
  const hay = [r.ask, r.why, r.satisfied_by, r.bears_on_text ?? ""].join(" ").toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

// The API's filters, order and facets over the fixtures, so the index can be
// seen offline as it works live.
function fixtureRequestsPage(view: RequestsView): { requests: RequestItem[]; total: number; facets: RequestFacets } {
  const named = (r: RequestItem) => !!(r.addressed_to || r.addressed_to_mandate);
  const waiting = (r: RequestItem) => fundingWords(r)?.waiting === true;
  const keep = (r: RequestItem, without?: "stands" | "tag" | "asked" | "waiting") =>
    (!view.q || matchesRequest(r, view.q)) &&
    (without === "stands" || view.stands === "any" || (view.stands === "live" ? isLive(r) : r.state === view.stands)) &&
    (without === "tag" || !view.tag || (r.tags ?? []).some((t) => t.slug === view.tag)) &&
    // Offline nobody is signed in, so nothing is asked of the reader.
    (without === "asked" || !view.asked || (view.asked !== "me" && (view.asked === "named") === named(r))) &&
    (without === "waiting" || !view.waiting || waiting(r));
  const order = requestsOrderInForce(view);
  const kept = REQUESTS.filter((r) => keep(r)).sort((a, b) =>
    order === "importance"
      ? (b.importance ?? -1) - (a.importance ?? -1) || b.filed_at.localeCompare(a.filed_at)
      : b.filed_at.localeCompare(a.filed_at),
  );
  const count = <K extends string>(rs: RequestItem[], key: (r: RequestItem) => K[]) => {
    const m = new Map<K, number>();
    for (const r of rs) for (const k of key(r)) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const tags = new Map(REQUESTS.flatMap((r) => (r.tags ?? []).map((t) => [t.slug, t.name] as const)));
  const byTag = count(REQUESTS.filter((r) => keep(r, "tag")), (r) => (r.tags ?? []).map((t) => t.slug));
  const byState = count(REQUESTS.filter((r) => keep(r, "stands")), (r) => [r.state]);
  const asked = REQUESTS.filter((r) => keep(r, "asked"));
  const from = (view.page - 1) * REQUESTS_PER_PAGE;
  return {
    requests: kept.slice(from, from + REQUESTS_PER_PAGE),
    total: kept.length,
    facets: {
      states: (["open", "in_progress", "met", "declined", "withdrawn", "moot"] as const)
        .filter((st) => byState.has(st))
        .map((state) => ({ state, count: byState.get(state)! })),
      tags: [...byTag].sort((a, b) => b[1] - a[1]).map(([slug, n]) => ({ slug, name: tags.get(slug) ?? slug, count: n })),
      asked: { anyone: asked.filter((r) => !named(r)).length, named: asked.filter(named).length },
      waiting: REQUESTS.filter((r) => keep(r, "waiting") && waiting(r)).length,
    },
  };
}

// Requests (Part VII). Offline, the fixtures stand in so the pages can be
// seen. Live, a failure shows none rather than the design fixtures, which
// would read as real requests; `failed` says so.
export async function loadRequestsPage(view: RequestsView, externalId?: string | null): Promise<{
  requests: RequestItem[];
  total: number;
  facets: RequestFacets | null;
  failed: boolean;
  source: DataSource;
}> {
  if (!apiConfigured()) {
    if (fixturesOff()) return { requests: [], total: 0, facets: null, failed: false, source: "live" };
    return { ...fixtureRequestsPage(view), failed: false, source: "fixture" };
  }
  try {
    // A signed-in reader is also told what is asked of them; asked=me needs one.
    const page =
      externalId && accountApiConfigured()
        ? await fetchRequestsPageAs(externalId, requestsApiQuery(view))
        : view.asked === "me" || view.for === "me"
          ? { requests: [], total: 0, facets: null }
          : await fetchRequestsPage(requestsApiQuery(view));
    return { ...page, failed: false, source: "live" };
  } catch (err) {
    console.error("[minerval] live requests fetch failed:", err);
    return { requests: [], total: 0, facets: null, failed: true, source: "live" };
  }
}

export async function loadRequest(id: string): Promise<{ request: RequestItem | null; source: DataSource }> {
  if (!apiConfigured()) {
    return fixturesOff() ? { request: null, source: "live" } : { request: getRequest(id), source: "fixture" };
  }
  return { request: await fetchRequest(id), source: "live" };
}

// The unified per-claim history (#175). A null result with a non-null claim
// means the record could not be loaded, not that nothing ever happened — the
// history page renders the two cases differently.
export async function loadClaimEvents(
  id: string,
): Promise<{ events: ClaimEventsPage | null; source: DataSource }> {
  if (!apiConfigured()) {
    return fixturesOff() ? { events: null, source: "live" } : { events: getClaimEvents(id), source: "fixture" };
  }
  try {
    return { events: await fetchClaimEvents(id), source: "live" };
  } catch (err) {
    if (fixturesOff(err)) {
      console.error("[minerval] live claim events fetch failed:", err);
      return { events: null, source: "live" };
    }
    console.error("[minerval] live claim events fetch failed, using fixture:", err);
    return { events: getClaimEvents(id), source: "fixture" };
  }
}

// The curated territories for the pre-search /claims overview (#206), each with
// counts and a verdict mix derived from its anchor's subtree — or, for a
// listing-backed territory, from the list endpoint filtered by claim type.
// Anchors are fetched in parallel; a failed anchor degrades to a stats-less
// card (name + question + core claim + map link) rather than dropping the
// territory or failing the page. Offline (no API) the whole set degrades to
// curated config.
// The curated territories are public Minerval's (lib/territories.ts): their
// anchors are nodes of the public graph. A members-only deployment has none
// of them, whether or not it is connected to the public graph, so it has no
// territories and reads none (#1092 did the same for the home page).
export async function loadTerritories(): Promise<Territory[]> {
  if (membersOnly()) return [];
  if (!apiConfigured()) {
    return TERRITORIES.map((t) => ({ ...t, stats: null }));
  }
  return Promise.all(
    TERRITORIES.map(async (t) => {
      try {
        if (t.listing) {
          const items = await fetchList(200, { assessed: "all", claimType: t.listing.claimType });
          return { ...t, stats: computeListingStats(items) };
        }
        const detail = await fetchClaimTree(t.anchorId);
        return { ...t, stats: computeTerritoryStats(detail) };
      } catch (err) {
        console.error(`[minerval] territory "${t.key}" fetch failed:`, err);
        return { ...t, stats: null };
      }
    }),
  );
}

export async function loadClaims(
  query?: string,
  filters?: ClaimFilters,
): Promise<{ results: SearchResultItem[]; source: DataSource }> {
  if (!apiConfigured()) {
    if (fixturesOff()) return { results: [], source: "live" };
    return { results: applyFilters(listClaims(), filters), source: "fixture" };
  }
  // The cards' prize chip and machine-checked badge go with their features,
  // as the claim page's sections do (loadClaim).
  const features = await loadFeatures();
  try {
    // With a query, search by meaning; without one, browse the most recent.
    const results = query
      ? await fetchSearch(query, filters)
      : await fetchList(40, filters);
    return { results: listWithoutOffFeatures(results, features), source: "live" };
  } catch (err) {
    if (fixturesOff(err)) {
      console.error("[minerval] live claim list failed:", err);
      return { results: [], source: "live" };
    }
    console.error("[minerval] live claim list failed, using fixture:", err);
    return {
      results: listWithoutOffFeatures(applyFilters(listClaims(), filters), features),
      source: "fixture",
    };
  }
}

// Open bounties, largest first (docs/mathematics.md §8.3), with the prize
// numbers of the mandates that post them (§8.1): the /prizes page and the
// strip under the territories. Live, an API without the route yields an
// empty strip; offline, the sample theorem's bounty and its mandate.
export async function loadOpenPrizes(
  limit = 50,
): Promise<{ prizes: PrizeListItem[]; mandates: PrizeMandateNumbers[]; source: DataSource }> {
  if (!apiConfigured()) {
    if (fixturesOff()) return { prizes: [], mandates: [], source: "live" };
    return { prizes: listOpenPrizes().slice(0, limit), mandates: listOpenPrizeMandates(), source: "fixture" };
  }
  const { prizes, mandates } = await fetchOpenPrizes(limit);
  return { prizes, mandates, source: "live" };
}

// One house attempt with its report and notebook (§7.7). The claim id is a
// guard: an attempt is addressed under the claim it ran on, so an id that
// belongs to another claim renders as not found rather than out of place.
export async function loadAttempt(
  claimId: string,
  attemptId: string,
): Promise<{ attempt: AttemptSummary | null; source: DataSource }> {
  if (!apiConfigured()) {
    if (fixturesOff()) return { attempt: null, source: "live" };
    const a = getAttempt(attemptId);
    return { attempt: a && a.claim_id === claimId ? a : null, source: "fixture" };
  }
  const a = await fetchAttempt(attemptId);
  return { attempt: a && a.claim_id === claimId ? a : null, source: "live" };
}

// --- topic tags (#272) -------------------------------------------------------

// The vocabulary, most-used first: the /tags page and the topics strip on
// the /claims overview. Offline there is no vocabulary to show; live, a
// failure degrades to an empty strip rather than a failed page.
export async function loadTags(
  limit = 100,
): Promise<{ tags: TagSummary[]; source: DataSource }> {
  if (!apiConfigured()) return { tags: [], source: "fixture" };
  try {
    return { tags: await fetchTags(limit), source: "live" };
  } catch (err) {
    console.error("[minerval] live tags fetch failed:", err);
    return { tags: [], source: "live" };
  }
}

// One tag for the active-filter lever on /claims?tag=…; null when unknown
// (the lever then shows the slug as typed).
export async function loadTag(slug: string): Promise<TagSummary | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchTag(slug);
  } catch (err) {
    console.error(`[minerval] tag "${slug}" fetch failed:`, err);
    return null;
  }
}

// The front of a members-only deployment's home page (#1092,
// lib/deployment-front.ts): its most-used topics and the node its map opens
// on, both read from this deployment's graph as the reader. A failed read
// shows nothing rather than anything of public Minerval's: there are no
// fixtures in a private deployment.
export async function loadDeploymentFront(): Promise<DeploymentFront> {
  if (!apiConfigured()) return EMPTY_FRONT;
  const [topics, pool] = await Promise.all([
    fetchTags(FRONT_TOPICS).catch((err) => {
      console.error("[minerval] deployment topics fetch failed:", err);
      return [] as TagSummary[];
    }),
    fetchList(FLAGSHIP_POOL, { assessed: "assessed" }).catch((err) => {
      console.error("[minerval] deployment flagship fetch failed:", err);
      return [] as SearchResultItem[];
    }),
  ]);
  return { topics, flagship: chooseFlagship(pool) };
}

// --- source pages (#507) -----------------------------------------------------

// One source page: facts, the document as annotated text, and examinations.
// Offline, the sample sources; live, a failed fetch degrades to the fixture
// like the claim page does.
export async function loadSourcePage(
  id: string,
): Promise<{ page: SourcePage | null; source: DataSource }> {
  if (!apiConfigured()) {
    return fixturesOff() ? { page: null, source: "live" } : { page: getSourcePageFixture(id), source: "fixture" };
  }
  try {
    return { page: await fetchSourcePage(id), source: "live" };
  } catch (err) {
    if (fixturesOff(err)) {
      console.error("[minerval] live source fetch failed:", err);
      return { page: null, source: "live" };
    }
    console.error("[minerval] live source fetch failed, using fixture:", err);
    return { page: getSourcePageFixture(id), source: "fixture" };
  }
}

// An argument's page (#541), with the offline sample when the API is not
// configured or the live fetch fails.
export async function loadArgument(
  id: string,
): Promise<{ page: ArgumentPage | null; source: DataSource }> {
  if (!apiConfigured()) {
    return fixturesOff() ? { page: null, source: "live" } : { page: getArgumentPageFixture(id), source: "fixture" };
  }
  try {
    return { page: await fetchArgumentPage(id), source: "live" };
  } catch (err) {
    if (fixturesOff(err)) {
      console.error("[minerval] live argument fetch failed:", err);
      return { page: null, source: "live" };
    }
    console.error("[minerval] live argument fetch failed, using fixture:", err);
    return { page: getArgumentPageFixture(id), source: "fixture" };
  }
}

// The pages other graphs publish of a node (docs/published-pages.md). There
// is no sample of one: without the API, or when the read fails, a claim page
// simply has none.
export async function loadPublishedPages(nodeId: string): Promise<PublishedPageSummary[]> {
  if (!apiConfigured()) return [];
  try {
    return await fetchPublishedPages(nodeId);
  } catch {
    return [];
  }
}

// The index of published pages, or null where it cannot be read.
export async function loadPublishedIndex(opts: Parameters<typeof fetchPublishedIndex>[0] = {}): Promise<PublishedPageSummary[] | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchPublishedIndex(opts);
  } catch {
    return null;
  }
}

// Publishers' layers (docs/published-pages.md, "A publisher's layer"), or null where they cannot be read.
export async function loadPublishedLayers(): Promise<PublishedLayerSummary[] | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchPublishedLayers();
  } catch {
    return null;
  }
}

export async function loadPublishedLayer(accountId: string): Promise<PublishedLayer | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchPublishedLayer(accountId);
  } catch {
    return null;
  }
}

export async function loadNodeAtLayer(accountId: string, nodeId: string): Promise<NodeAtLayer | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchNodeAtLayer(accountId, nodeId);
  } catch {
    return null;
  }
}

export async function loadLayerDifferences(accountId: string): Promise<LayerDifferences | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchLayerDifferences(accountId);
  } catch {
    return null;
  }
}

export async function loadPublishedLayerNodes(
  accountId: string,
  opts: Parameters<typeof fetchPublishedLayerNodes>[1] = {}
): Promise<{ nodes: LayerNode[]; total: number } | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchPublishedLayerNodes(accountId, opts);
  } catch {
    return null;
  }
}

export async function loadPublishedPage(id: string, pkg?: number): Promise<PublishedPageView | null> {
  if (!apiConfigured()) return null;
  try {
    return await fetchPublishedPage(id, pkg);
  } catch {
    return null;
  }
}
