/**
 * Public mandates — the outward face of grants.
 *
 * A mandate is managed by one user (or by the platform itself) but is a
 * PUBLIC thing: anyone can read its dashboard and put their own owls
 * behind it. The dashboard payload scales with what the mandate actually
 * does: every mandate reports budget, spend, contributors, and funded
 * assessments; mandates with ingestion additionally report their pipeline
 * (each source brought in, where its claims went, and importance and
 * contestation statistics per source), which is also exactly the data the
 * Grantmaker's analytics tools read when the manager asks questions.
 *
 * Discovery (/mandates) gives pride of place to the largest mandates and
 * to the platform's own (Mathematics, AI Economics to start).
 */
import { outcomeClause, type PassOutcome } from "../llm/agents/pass-outcome.js";
import { correspondentPublic, listCorrespondents, type CorrespondentPublic } from "./correspondent-service.js";
import { rawQuery } from "../db/client.js";
import { microUsdToOwls } from "./owl.js";
import { membersOnly } from "../permissions.js";
import {
  contributeToBudgetJob,
  getJobContributions,
  getJobContributorCounts,
} from "./budget-job-service.js";
import { grantEscrowBreakdown, grantEscrowBreakdowns, type GrantEscrowBreakdown, type RegrantEdge } from "./regrant-service.js";
import { serializeAttemptSummary, type AttemptRow } from "./attempt-service.js";
import { LIVE_BOUNTY_STATUSES } from "./bounty-service.js";
import type { AttemptSummary } from "./claim-extras-types.js";
import type { GrantMandate } from "../llm/agents/grantmaker.js";
import type { PlanItem } from "./grant-service.js";
import type { PlanItemLedger } from "./action-service.js";
import { describePlanItems, type PlanItemState } from "./plan-state.js";
import type { MandateListDetail } from "./read-detail.js";
export { DETAIL_QUERY_PROPERTIES, MANDATE_LIST_DETAILS, READ_DETAILS, shapeMandateDetail, type DetailOptions, type MandateListDetail, type ReadDetail } from "./read-detail.js";
import { summarizeLookouts, type LookoutSummary } from "./lookout-service.js";
import type { PlatformApproval } from "./platform-mandate-service.js";
import { contestationSql, importanceSql } from "./overlay-service.js";
import { mandateFunderUrl, mandatePageUrl } from "./mandate-urls.js";

export interface MandateSummary {
  id: string;
  title: string;
  objective: string | null;
  is_platform: boolean;
  /** True for a private graph's own mandate: its label's General mandate, funded by the graph's owner (graph-upkeep-service.ts). */
  owners_own?: true;
  status: string;
  /** Who funds it, as its page shows them (see funderDisclosure). */
  manager: string;
  /**
   * The funder's disclosure (docs/allocation.md, "Who funds a mandate"):
   * whether they are named, and the stake they declared in its subject.
   * `declared` is false for a mandate funded before funders were asked.
   */
  funder: { shown_as: string; named: boolean; declared: boolean; stake: string | null };
  budget_owls: number;
  spent_owls: number;
  /** Budgets committed to work still running or waiting: not spent yet, not free either. */
  held_owls: number;
  contributor_count: number;
  action_mix: Record<string, number>;
  created_at: string | null;
  /** The mandate's page on the site, as a claim read carries its page_url. */
  page_url: string;
  /**
   * Its label: who may read it (src/labels.ts). A deployment holds a General
   * mandate at each label, all with one title, so a list that offers a choice
   * between them names each by its label as well. A reader is given only the
   * mandates at labels they read: the database's clearance holds the rest back.
   */
  label: string;
}

interface GrantRow {
  id: string;
  capability_note: string | null;
  name: string;
  status: string;
  directed_in_public: boolean;
  workspace: string | null;
  is_platform: boolean;
  scope_claim_id: string | null;
  scope_query: string | null;
  plan: { strategy?: string; items?: PlanItem[] } | null;
  plan_cursor: number;
  mandate: GrantMandate | null;
  budget_job_id: string;
  budget_micro_usd: number;
  job_status: string;
  funder_user_id: string;
  manager_name: string;
  label: string;
  skills: string[] | null;
  platform_approval: PlatformApproval | null;
  created_at: Date | null;
}

/**
 * Whether anyone may read a mandate. One directed in public
 * (grants.directed_in_public, private-grantmaking.ts) is public in every
 * state, its planning and its wait for approval included: the Grantmaker
 * drafted it, and directing the public graph is public. One made before
 * that rule is public once live, as it was promised, and a decomposition
 * or a passage submitted with assess_text from the moment it is bought.
 */
export function mandateIsPublic(row: {
  status: string;
  directed_in_public: boolean;
  origin?: string | null;
}): boolean {
  return (
    row.directed_in_public ||
    ["active", "completed", "cancelled"].includes(row.status) ||
    (row.status === "planning" && (row.origin === "deep_decomposition" || row.origin === "assess_text"))
  );
}

const GRANT_SELECT = `
  SELECT g.id, g.name, g.status, g.is_platform, g.scope_claim_id,
         g.scope_query, g.plan, g.plan_cursor, g.mandate, g.budget_job_id,
         g.funder_user_id, g.skills, g.platform_approval, g.sensitivity_label AS label, g.created_at,
         g.directed_in_public, g.workspace, g.capability_note,
         j.budget_micro_usd, j.status AS job_status,
         COALESCE(c.display_name, 'a Minerval user') AS manager_name
    FROM grants g
    JOIN budget_jobs j ON j.id = g.budget_job_id
    LEFT JOIN contributors c ON c.id = g.funder_user_id`;

function actionMix(plan: GrantRow["plan"]): Record<string, number> {
  const mix: Record<string, number> = {};
  for (const item of plan?.items ?? []) {
    mix[item.action] = (mix[item.action] ?? 0) + 1;
  }
  return mix;
}

/**
 * How a mandate's funder is shown. The platform is Minerval, except in a
 * members-only deployment, where the standing mandates are the
 * organization's own and are shown under the name its own account carries
 * (owl-creation-service.ts, deploymentOwnAccountId). A funder who
 * chose not to be named is "an anonymous funder", or "a reader" for a
 * decomposition (one reader buying depth on one claim) and for a passage
 * submitted with assess_text, or "a private graph" for a mandate one started
 * here (public-funding-service.ts); their stake, if
 * they declared one, is shown either way. A mandate funded before funders
 * were asked shows its funder's display name, as it always did.
 */
export function funderDisclosure(row: {
  is_platform: boolean;
  manager_name: string;
  mandate: GrantMandate | null;
}): MandateSummary["funder"] {
  const m = row.mandate;
  const declared = m?.funder_named !== undefined;
  const named = row.is_platform || !declared || m!.funder_named === true;
  // A private graph's own mandate is its label's General mandate and is paid by the graph's owner (graph-upkeep-service.ts).
  const ownersOwn = (m as { seed_key?: string } | null)?.seed_key === "graph-upkeep";
  const shown_as = row.is_platform
    ? membersOnly() || ownersOwn
      ? row.manager_name
      : "Minerval"
    : named
      ? row.manager_name
      : m?.origin === "deep_decomposition" || m?.origin === "assess_text"
        ? "a reader"
        : m?.origin === "private_graph"
          ? "a private graph"
          : "an anonymous funder";
  const stake = m?.funder_stake?.trim() || null;
  return { shown_as, named, declared, stake };
}

/**
 * A mandate as a list and its page show it, from its row and the two
 * figures read beside it: its escrow's terms (grantEscrowBreakdown) and how
 * many have backed it. A mandate's spend is its consumed allocation shares
 * plus whatever its job metered that no share accounts for: every report of
 * a mandate's money counts it the same way (#849).
 */
function summaryOf(row: GrantRow, escrow: GrantEscrowBreakdown, contributorCount: number): MandateSummary {
  const spent = escrow.spent;
  return {
    id: row.id,
    title: row.mandate?.title ?? row.name,
    objective: row.mandate?.objective ?? null,
    is_platform: row.is_platform,
    ...((row.mandate as { seed_key?: string } | null)?.seed_key === "graph-upkeep" ? { owners_own: true as const } : {}),
    status: row.status,
    manager: funderDisclosure(row).shown_as,
    funder: funderDisclosure(row),
    budget_owls: microUsdToOwls(Number(row.budget_micro_usd)),
    spent_owls: microUsdToOwls(
      Math.min(spent, Number(row.budget_micro_usd))
    ),
    held_owls: microUsdToOwls(escrow.held),
    contributor_count: contributorCount,
    action_mix: actionMix(row.plan),
    created_at: row.created_at?.toISOString() ?? null,
    page_url: mandatePageUrl(row.id),
    label: row.label,
  };
}

/**
 * Summaries of many mandates in two statements, whatever their number: a
 * list of fifty used to read each one's escrow and backers in turn, a
 * hundred round trips for one page.
 */
async function summarizeMany(rows: GrantRow[]): Promise<MandateSummary[]> {
  if (rows.length === 0) return [];
  const [escrows, backers] = await Promise.all([
    grantEscrowBreakdowns(rows.map((r) => ({ id: r.id, budgetJobId: r.budget_job_id }))),
    getJobContributorCounts(rows.map((r) => r.budget_job_id)),
  ]);
  return rows.map((row) =>
    summaryOf(row, escrows.get(row.id)!, backers.get(row.budget_job_id) ?? 0)
  );
}

// ---------------------------------------------------------------------------
// The list, at scale
// ---------------------------------------------------------------------------

/** Whose mandates: the viewer's own, the platform's, or every public one. */
export const MANDATE_SCOPES = ["all", "platform", "mine"] as const;
export type MandateScope = (typeof MANDATE_SCOPES)[number];

/**
 * A narrowing by where a mandate stands. `live` is every mandate still
 * open to backing (at work, or stopped on a spent budget), which is what
 * the list gave before it could be narrowed and what it gives by default;
 * `active` and `paused` split it. `needs_you` is the manager's: a plan
 * waiting for their approval, or a budget spent with work stopped.
 */
export const MANDATE_LIST_STATES = ["live", "any", "active", "paused", "finished", "needs_you"] as const;
export type MandateListState = (typeof MANDATE_LIST_STATES)[number];

export const MANDATE_ORDERS = ["budget", "recent", "newest", "backers", "needs_you"] as const;
export type MandateOrder = (typeof MANDATE_ORDERS)[number];

export interface MandateListQuery {
  scope?: MandateScope;
  /** Required for `mine`. */
  viewerUserId?: string | null;
  state?: MandateListState;
  /** Words to find in the title or objective. */
  q?: string;
  order?: MandateOrder;
  limit?: number;
  offset?: number;
  /** `compact` (the default): a short row each; `full`: every field a row has. */
  detail?: MandateListDetail;
}

/** How much of an objective a compact row keeps. */
export const OBJECTIVE_EXCERPT_CHARS = 200;

/** A text on one line, its runs of whitespace made single spaces. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The start of a text, cut at a word near `max` characters, with an ellipsis when cut. */
export function excerpt(text: string | null, max = OBJECTIVE_EXCERPT_CHARS): string | null {
  if (text == null) return null;
  const flat = oneLine(text);
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}

/** One mandate in a compact list: enough to choose it; get_mandate has the rest. */
export interface MandateCompactRow {
  id: string;
  title: string;
  /** The objective's first words; `objective_cut` says whether there is more. */
  objective: string | null;
  objective_cut: boolean;
  status: string;
  budget_status: string;
  is_platform: boolean;
  manager: string;
  budget_owls: number;
  spent_owls: number;
  held_owls: number;
  contributor_count: number;
  assessments: number;
  updated_at: string | null;
  page_url: string;
  /** Its label, which tells apart mandates that share a title. */
  label: string;
  needs_you?: boolean;
  /** Set on the viewer's own: their page for it, with its Grantmaker. */
  funder_url?: string;
}

export function compactMandateRow(row: MandateListRow, viewerIsFunder: boolean): MandateCompactRow {
  const objective = excerpt(row.objective);
  return {
    id: row.id,
    title: row.title,
    objective,
    objective_cut: objective !== null && objective !== oneLine(row.objective ?? ""),
    status: row.status,
    budget_status: row.budget_status,
    is_platform: row.is_platform,
    manager: row.manager,
    budget_owls: row.budget_owls,
    spent_owls: row.spent_owls,
    held_owls: row.held_owls,
    contributor_count: row.contributor_count,
    assessments: row.assessments,
    updated_at: row.updated_at,
    page_url: row.page_url,
    label: row.label,
    ...(row.needs_you !== undefined ? { needs_you: row.needs_you } : {}),
    ...(viewerIsFunder ? { funder_url: mandateFunderUrl(row.id) } : {}),
  };
}

export interface MandateListRow extends MandateSummary {
  /** Its budget's state: `paused_budget` when the budget is spent and work has stopped. */
  budget_status: string;
  updated_at: string | null;
  /** Nodes it has had judged: claims, questions and quantities. */
  assessments: number;
  /** Set on the viewer's own: whether something waits on them. */
  needs_you?: boolean;
}

export interface MandateListPage {
  mandates: Array<MandateListRow | MandateCompactRow>;
  /** How much each row carries (the `detail` asked for). */
  detail: MandateListDetail;
  /** How many match the scope, the state and the words. */
  total: number;
  /** In this scope and for these words, how many stand in each state. */
  states: Record<MandateListState, number>;
  /** How many each scope holds; `mine` is null for a caller who is not signed in. */
  scopes: { all: number; platform: number; mine: number | null };
}

// Where a mandate stands, as SQL over g (grants) and j (its budget job).
const STATE_SQL: Record<MandateListState, string> = {
  live: "g.status = 'active'",
  any: "TRUE",
  active: "g.status = 'active' AND j.status <> 'paused_budget'",
  paused: "g.status = 'active' AND j.status = 'paused_budget'",
  finished: "g.status IN ('completed', 'cancelled')",
  needs_you:
    "(g.status = 'pending_approval' OR (g.status = 'active' AND j.status = 'paused_budget'))",
};

const BACKERS_SQL = `(SELECT count(DISTINCT l.user_id) FROM owl_ledger l
                       WHERE l.job_id = g.budget_job_id AND l.reason = 'escrow_hold')`;

const ORDER_SQL: Record<MandateOrder, string> = {
  budget: "g.is_platform DESC, j.budget_micro_usd DESC, g.created_at ASC",
  recent: "g.updated_at DESC NULLS LAST, g.created_at DESC",
  newest: "g.created_at DESC",
  backers: `${BACKERS_SQL} DESC, j.budget_micro_usd DESC`,
  needs_you: `(${STATE_SQL.needs_you}) DESC, (g.status IN ('completed', 'cancelled')) ASC, g.updated_at DESC NULLS LAST`,
};

/**
 * The list of mandates a page at a time (`GET /mandates`). A public scope
 * holds mandates that have started (active, finished, withdrawn); the
 * viewer's own scope holds every mandate they fund, from the first draft.
 * Mandates used to be listed fifty at most and only while active, so a
 * finished mandate, and the fifty-first, could not be found.
 */
export async function listMandatesPage(query: MandateListQuery): Promise<MandateListPage> {
  const scope = query.scope ?? "all";
  const viewer = query.viewerUserId ?? null;
  const state = query.state ?? "live";
  const limit = Math.max(1, Math.min(100, query.limit ?? 25));
  const offset = Math.max(0, query.offset ?? 0);
  const words = query.q?.trim() || null;

  const scopeSql = (which: MandateScope): string =>
    which === "mine"
      ? "g.funder_user_id = $1::uuid"
      : which === "platform"
        ? "g.is_platform AND g.status IN ('active', 'completed', 'cancelled')"
        : "g.status IN ('active', 'completed', 'cancelled')";
  // The public list holds the mandates that have started. One directed in
  // public that has not (being planned, or waiting for approval) is public
  // too, by its link and through SQL, but is not offered to backers yet.
  // $1 is typed here because a public scope does not otherwise mention it.
  const wordsSql = `$1::uuid IS NOT DISTINCT FROM $1::uuid AND ($2::text IS NULL
        OR COALESCE(g.mandate->>'title', g.name) ILIKE '%' || $2 || '%'
        OR g.mandate->>'objective' ILIKE '%' || $2 || '%')`;
  // ILIKE's own wildcards in the words are matched as themselves.
  const like = words ? words.replace(/[\\%_]/g, (c) => `\\${c}`) : null;
  const FROM = `FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id`;

  const empty: MandateListPage = {
    mandates: [],
    detail: query.detail ?? "compact",
    total: 0,
    states: { live: 0, any: 0, active: 0, paused: 0, finished: 0, needs_you: 0 },
    scopes: { all: 0, platform: 0, mine: viewer ? 0 : null },
  };
  const mineWithoutViewer = scope === "mine" && !viewer;

  const [rows, states, scopes] = await Promise.all([
    mineWithoutViewer
      ? Promise.resolve([])
      : rawQuery<GrantRow & { updated_at: Date | null; assessments: number }>(
          `${GRANT_SELECT.replace("g.created_at,", "g.created_at, g.updated_at,")}
            WHERE ${scopeSql(scope)} AND ${STATE_SQL[state]} AND ${wordsSql}
            ORDER BY ${ORDER_SQL[query.order ?? (scope === "mine" ? "needs_you" : "budget")]}, g.id
            LIMIT $3 OFFSET $4`,
          [viewer, like, limit, offset]
        ),
    mineWithoutViewer
      ? Promise.resolve([])
      : rawQuery<Record<MandateListState, string>>(
          `SELECT ${MANDATE_LIST_STATES.map((st) => `count(*) FILTER (WHERE ${STATE_SQL[st]}) AS ${st}`).join(", ")}
             ${FROM} WHERE ${scopeSql(scope)} AND ${wordsSql}`,
          [viewer, like]
        ),
    rawQuery<{ all: string; platform: string; mine: string }>(
      `SELECT count(*) FILTER (WHERE ${scopeSql("all")}) AS "all",
              count(*) FILTER (WHERE ${scopeSql("platform")}) AS platform,
              count(*) FILTER (WHERE $1::uuid IS NOT NULL AND ${scopeSql("mine")}) AS mine
         ${FROM}`,
      [viewer]
    ),
  ]);

  const counted = states[0];
  const stateCounts = counted
    ? (Object.fromEntries(MANDATE_LIST_STATES.map((st) => [st, Number(counted[st])])) as Record<MandateListState, number>)
    : empty.states;
  // Each row's judged nodes, and its money and backers, read side by side.
  const [judged, summaries] = await Promise.all([
    rows.length
      ? rawQuery<{ job_id: string; n: string }>(
          `SELECT job_id, count(DISTINCT claim_id) AS n FROM (
             SELECT funded_by_job_id AS job_id, claim_id FROM assessments WHERE funded_by_job_id = ANY($1::uuid[])
             UNION ALL
             SELECT funded_by_job_id, claim_id FROM question_assessments WHERE funded_by_job_id = ANY($1::uuid[])
             UNION ALL
             SELECT funded_by_job_id, claim_id FROM quantity_estimates WHERE funded_by_job_id = ANY($1::uuid[])
           ) j GROUP BY job_id`,
          [rows.map((r) => r.budget_job_id)]
        )
      : Promise.resolve([]),
    summarizeMany(rows),
  ]);
  const judgedBy = new Map(judged.map((r) => [r.job_id, Number(r.n)]));

  const mandates = rows.map((row, i): MandateListRow => {
    const mine = !!viewer && row.funder_user_id === viewer;
    return {
      ...summaries[i]!,
      budget_status: row.job_status,
      updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      assessments: judgedBy.get(row.budget_job_id) ?? 0,
      ...(mine
        ? {
            needs_you:
              row.status === "pending_approval" ||
              (row.status === "active" && row.job_status === "paused_budget"),
          }
        : {}),
    };
  });

  const detail = query.detail ?? "compact";
  const funds = new Set(rows.filter((r) => !!viewer && r.funder_user_id === viewer).map((r) => r.id));
  return {
    mandates:
      detail === "full"
        ? mandates.map((m) => (funds.has(m.id) ? { ...m, funder_url: mandateFunderUrl(m.id) } : m))
        : mandates.map((m) => compactMandateRow(m, funds.has(m.id))),
    detail,
    total: stateCounts[state],
    states: stateCounts,
    scopes: {
      all: Number(scopes[0]?.all ?? 0),
      platform: Number(scopes[0]?.platform ?? 0),
      mine: viewer ? Number(scopes[0]?.mine ?? 0) : null,
    },
  };
}

export interface SourcePipelineRow {
  source_id: string;
  url: string;
  title: string | null;
  ingested_at: string | null;
  /** The extraction job's own status (pending, processing, completed, failed). */
  extraction_status: string | null;
  /**
   * Where the source's extraction is (extractionStage): queued (waiting its
   * turn in the extraction queue), extracting (a worker is reading it),
   * done, or failed. Null when no extraction is recorded.
   */
  extraction_stage: ExtractionStage | null;
  /** When a worker took the extraction up; null while it is queued. */
  extraction_started_at: string | null;
  /**
   * For a queued extraction, how many extractions submitted before it are
   * still waiting: a count of earlier unstarted extraction jobs, so
   * approximate, as the queue does not promise its order. Null otherwise.
   */
  extraction_queued_ahead: number | null;
  claims_linked: number;
  claims_assessed: number;
  avg_importance: number | null;
  max_importance: number | null;
  contested_claims: number;
  importance_histogram: number[];
}

export type ExtractionStage = "queued" | "extracting" | "done" | "failed";

/** An extraction job's status, as a stage a reader can act on. */
export function extractionStage(status: string | null): ExtractionStage | null {
  if (status === "pending") return "queued";
  if (status === "processing") return "extracting";
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  return null;
}

/**
 * The ingestion-pipeline view: one row per source the mandate brought in,
 * with where its claims went and what they look like. The histogram is
 * four importance buckets (0–.25, .25–.5, .5–.75, .75–1).
 */
export async function getMandatePipeline(
  grantId: string
): Promise<SourcePipelineRow[]> {
  const rows = await rawQuery<{
    source_id: string;
    url: string;
    title: string | null;
    ingested_at: Date | null;
    extraction_status: string | null;
    extraction_started_at: Date | null;
    queued_ahead: number | null;
    claims_linked: number;
    claims_assessed: number;
    avg_importance: number | null;
    max_importance: number | null;
    contested_claims: number;
    b1: number;
    b2: number;
    b3: number;
    b4: number;
  }>(
    `SELECT gs.source_id, gs.url, s.title, gs.created_at AS ingested_at,
            j.status AS extraction_status,
            j.started_at AS extraction_started_at,
            -- The extractions submitted before this one and not yet taken
            -- up (four days: how long the queue keeps a message).
            CASE WHEN j.status = 'pending' THEN
              (SELECT count(*)::int FROM jobs q
                WHERE q.type = 'url_extraction' AND q.status = 'pending'
                  AND q.created_at < j.created_at
                  AND q.created_at > now() - interval '4 days')
            END AS queued_ahead,
            COUNT(DISTINCT ci.claim_id)::int AS claims_linked,
            COUNT(DISTINCT ci.claim_id)
              FILTER (WHERE a.id IS NOT NULL)::int AS claims_assessed,
            AVG(${importanceSql("cl")})::real AS avg_importance,
            MAX(${importanceSql("cl")})::real AS max_importance,
            COUNT(DISTINCT ci.claim_id)
              FILTER (WHERE ${contestationSql("cl")} >= 0.5)::int AS contested_claims,
            COUNT(DISTINCT ci.claim_id)
              FILTER (WHERE ${importanceSql("cl")} < 0.25)::int AS b1,
            COUNT(DISTINCT ci.claim_id) FILTER
              (WHERE ${importanceSql("cl")} >= 0.25 AND ${importanceSql("cl")} < 0.5)::int AS b2,
            COUNT(DISTINCT ci.claim_id) FILTER
              (WHERE ${importanceSql("cl")} >= 0.5 AND ${importanceSql("cl")} < 0.75)::int AS b3,
            COUNT(DISTINCT ci.claim_id)
              FILTER (WHERE ${importanceSql("cl")} >= 0.75)::int AS b4
       FROM grant_sources gs
       JOIN sources s ON s.id = gs.source_id
       LEFT JOIN jobs j ON j.id = gs.job_id
       LEFT JOIN claim_instances ci ON ci.source_id = gs.source_id AND ci.detached_at IS NULL
       LEFT JOIN claims cl ON cl.id = ci.claim_id AND cl.state = 'active'
       LEFT JOIN assessments_in_force a
         ON a.claim_id = ci.claim_id
      WHERE gs.grant_id = $1
      GROUP BY gs.source_id, gs.url, s.title, gs.created_at, j.status, j.started_at, j.created_at
      ORDER BY gs.created_at ASC`,
    [grantId]
  );
  return rows.map((r) => ({
    source_id: r.source_id,
    url: r.url,
    title: r.title,
    ingested_at: r.ingested_at?.toISOString() ?? null,
    extraction_status: r.extraction_status,
    extraction_stage: extractionStage(r.extraction_status),
    extraction_started_at:
      r.extraction_status === "pending" ? null : (r.extraction_started_at?.toISOString() ?? null),
    extraction_queued_ahead: r.queued_ahead == null ? null : Number(r.queued_ahead),
    claims_linked: r.claims_linked,
    claims_assessed: r.claims_assessed,
    avg_importance:
      r.avg_importance != null
        ? Math.round(r.avg_importance * 100) / 100
        : null,
    max_importance:
      r.max_importance != null
        ? Math.round(r.max_importance * 100) / 100
        : null,
    contested_claims: r.contested_claims,
    importance_histogram: [r.b1, r.b2, r.b3, r.b4],
  }));
}

/** The mandate page's longer sections (docs/mathematics.md §10.4): each null when the mandate has none. */
export interface MandateText {
  scope: string | null;
  prize_policy: string | null;
  attempt_policy: string | null;
  refusals: string | null;
  disclosure: string | null;
}

export interface MandateDetail extends MandateSummary {
  strategy: string | null;
  /**
   * What the mandate is placed to take up, in its funder's words: read by
   * the request matcher beside its terms (request-matching-service.ts).
   */
  capability_note: string | null;
  /** The sections beyond objective and strategy, for the page to render in full. */
  text: MandateText;
  notes: string | null;
  scope_claim_id: string | null;
  scope_query: string | null;
  budget_status: string;
  /** The public approval behind a platform-funded mandate (#529); null otherwise. */
  platform_approval: PlatformApproval | null;
  /** Peer mandates whose regrants fund this one, and the ones it funds. */
  funded_by_mandates: RegrantEdge[];
  regrants_out: RegrantEdge[];
  /** The Grantmaker's latest autonomous review of this mandate. */
  last_review: { at: string; note: string } | null;
  /**
   * The plan with each item's state and ledger standing (plan-state.ts):
   * `state` is the dashboard word, `ledger` the row or the reason there is
   * none (null before the item's first materialization).
   */
  plan_items: Array<PlanItem & { index: number; state: PlanItemState; ledger: PlanItemLedger | null }>;
  contributors: Array<{ name: string; owls: number; is_manager: boolean }>;
  funded_assessments: Array<{
    claim_id: string;
    text: string;
    status: string;
    assessed_at: string | null;
  }>;
  /** Non-empty exactly when the mandate ingests: the pipeline view. */
  pipeline: SourcePipelineRow[];
  /** The standing watches this mandate funds (docs/allocation.md, "Lookouts"). */
  lookouts: LookoutSummary[];
  /** The readers this mandate funds for an audience (#563). */
  correspondents: CorrespondentPublic[];
  /** The domain skills the mandate's Grantmaker carries (skill names). */
  skills: string[];
  /**
   * Every kind of work the mandate has paid for, counted whole
   * (mandate-work-service.ts); null when the count could not be read.
   * `funded_assessments` above is the older list, of claims only and cut at
   * a hundred; GET /mandates/:id/work lists each kind a page at a time.
   */
  work_counts: import("./mandate-work-service.js").MandateWorkCounts | null;
  /** The findings its agents noted, most important first, at most five. */
  findings: Array<{ id: string; headline: string; importance: number; first_noted_at: string | null }>;
  /** Whether its Grantmaker is at work or waiting, and on what. */
  grantmaker: import("./mandate-work-service.js").GrantmakerStanding | null;
  /** Its Grantmaker's latest sittings on the run log, newest first, at most five. */
  sittings: import("./mandate-work-service.js").GrantmakerSitting[];
  /** How many of its Grantmaker's updates are kept (GET /mandates/:id/updates). */
  updates_total: number;
  /**
   * Its Grantmaker's direction for now: the dated first section of the
   * operating policy (operating-policy-service.ts), which GET
   * /mandates/:id/allocation serves whole. Null until one is written.
   */
  direction: { text: string; at: string | null } | null;
  /**
   * The platform faults open now (deployment-fault-service.ts), as public
   * surfaces show them. Work a fault stops stays funded and is retried; a
   * reader seeing open work that does not move is owed the reason.
   */
  platform_faults: Array<{ reason: string; since: string; waiting_rows: number }>;
  /**
   * What its Grantmaker has asked of the funder, newest first: for the
   * manager, and for anyone on a mandate directed in public.
   */
  funder_notes?: Array<{ at: string; note: string }>;
  /**
   * The conversation the mandate came from: for the manager, to keep
   * talking in, and for anyone on a mandate directed in public, to read
   * (GET /grant-conversations/public/:id).
   */
  conversation_id?: string;
  /**
   * Set on a mandate directed in public (grants.directed_in_public): its
   * conversation, planning, funder notes, working notes and the runs that
   * direct it are public. Absent on a mandate made before that rule.
   */
  directed_in_public?: true;
  /** The Grantmaker's working notes, on a mandate directed in public. */
  workspace?: string | null;
  is_manager?: boolean;
  /** Set only for the manager: their page for it, the conversation with its Grantmaker beside it. */
  funder_url?: string;
}



/**
 * A mandate a viewer may read, as the reads beside its page need it: its id
 * and the budget job its work is stamped with. The rule is getPublicMandate's:
 * public once live, and its funder's in every state before that. Null when
 * there is no such mandate for this viewer.
 */
export async function readableMandateRef(
  grantId: string,
  viewerUserId?: string | null
): Promise<{ id: string; budgetJobId: string } | null> {
  const [row] = await rawQuery<{
    id: string;
    budget_job_id: string;
    status: string;
    funder_user_id: string;
    origin: string | null;
    directed_in_public: boolean;
  }>(
    `SELECT id, budget_job_id, status, funder_user_id, mandate->>'origin' AS origin, directed_in_public
       FROM grants WHERE id = $1`,
    [grantId]
  );
  if (!row) return null;
  const live = mandateIsPublic(row);
  const isManager = !!viewerUserId && viewerUserId === row.funder_user_id;
  return live || isManager ? { id: row.id, budgetJobId: row.budget_job_id } : null;
}

export async function getPublicMandate(
  grantId: string,
  viewerUserId?: string | null
): Promise<MandateDetail | null> {
  const [row] = await rawQuery<GrantRow>(
    `${GRANT_SELECT} WHERE g.id = $1`,
    [grantId]
  );
  if (!row) return null;
  // Directed in public, a mandate is public in every state; one made before
  // that rule is public once live, and a decomposition from the moment it is
  // bought (mandateIsPublic).
  const live = mandateIsPublic({ ...row, origin: row.mandate?.origin ?? null });
  // Its funder reads it in every state: a mandate being planned, or one whose
  // plan waits for their approval, is theirs to see, and its page is where
  // they approve it. To everyone else it does not exist yet.
  const isManager = !!viewerUserId && viewerUserId === row.funder_user_id;
  if (!live && !isManager) return null;

  // Every read below is independent of the others, so they go out
  // together: in turn, a dozen round trips to the database stood between a
  // reader and the page.
  const items = describePlanItems(row.plan?.items ?? [], row.plan_cursor);
  const hasIngest = items.some((i) => i.action === "ingest");
  const ref = { id: row.id, budgetJobId: row.budget_job_id };
  const policy = (row.mandate as { operating_policy?: { current?: string; current_at?: string } } | null)
    ?.operating_policy;
  const direction = policy?.current?.trim()
    ? { text: policy.current.trim(), at: policy.current_at ?? null }
    : null;
  // What the funder said to the mandate directs it, so on a mandate directed
  // in public it is public; on one made before that rule, only its funder's.
  const showsDirection = isManager || row.directed_in_public;
  const funderNotes = showsDirection
    ? ((row.mandate as { funder_notes?: Array<{ at: string; note: string }> } | null)?.funder_notes ?? [])
    : [];
  const lastReview = (
    row.mandate as (GrantMandate & {
      last_review?: { at: string; note: string };
    }) | null
  )?.last_review;

  const [work, { openDeploymentFaults }, { regrantEdges }] = await Promise.all([
    import("./mandate-work-service.js"),
    import("./deployment-fault-service.js"),
    import("./regrant-service.js"),
  ]);
  const [
    escrow,
    { contributions, nameOf },
    funded,
    pipeline,
    lookouts,
    correspondents,
    conversationId,
    // What it has done, kind by kind, counted whole; the findings its agents
    // noted; where its Grantmaker stands; how many of its updates are kept.
    // None of these may hide the page.
    workCounts,
    findings,
    grantmaker,
    updates,
    sittings,
    faults,
    edges,
  ] = await Promise.all([
    grantEscrowBreakdown(ref),
    getJobContributions(row.budget_job_id).then(async (contributions) => {
      const names = await rawQuery<{ id: string; name: string }>(
        `SELECT id, display_name AS name FROM contributors
          WHERE id = ANY($1::uuid[])`,
        [contributions.map((c) => c.userId)]
      );
      return { contributions, nameOf: new Map(names.map((c) => [c.id, c.name])) };
    }),
    rawQuery<{
      claim_id: string;
      text: string;
      status: string;
      assessed_at: Date | null;
    }>(
      `SELECT a.claim_id, c.text, a.status, a.assessed_at
         FROM assessments a JOIN claims c ON c.id = a.claim_id
        WHERE a.funded_by_job_id = $1
        ORDER BY a.assessed_at DESC
        LIMIT 100`,
      [row.budget_job_id]
    ),
    hasIngest ? getMandatePipeline(row.id) : Promise.resolve([]),
    summarizeLookouts(row.id).catch(() => []),
    listCorrespondents(row.id)
      .then((list) => list.map(correspondentPublic))
      .catch(() => []),
    isManager || row.directed_in_public
      ? rawQuery<{ id: string }>(
          `SELECT id FROM grant_conversations WHERE grant_id = $1
            ORDER BY created_at DESC LIMIT 1`,
          [row.id]
        ).then(([convo]) => convo?.id as string | undefined)
      : Promise.resolve(undefined),
    work.mandateWorkCounts(ref).catch(() => null),
    work.mandateFindings(ref).catch(() => []),
    work.grantmakerStanding(row.id).catch(() => null),
    work.listMandateUpdates(row.id, { limit: 1 }).catch(() => ({ total: 0, updates: [] })),
    work.grantmakerSittings(ref).catch(() => []),
    openDeploymentFaults().catch(() => []),
    regrantEdges(row.id),
  ]);
  const summary = summaryOf(row, escrow, contributions.length);

  return {
    ...summary,
    strategy: row.plan?.strategy ?? row.mandate?.plan?.strategy ?? null,
    text: mandateText(row.mandate),
    notes: row.mandate?.notes ?? null,
    scope_claim_id: row.scope_claim_id,
    scope_query: row.scope_query,
    capability_note: row.capability_note ?? null,
    budget_status: row.job_status,
    // The public approval a platform-funded mandate was funded under
    // (#529): the reviewed pull request, who merged it, and the granting
    // conversation, which is public for the platform's mandates.
    platform_approval: row.platform_approval ?? null,
    funded_by_mandates: edges.fundedBy,
    regrants_out: edges.fundsOut,
    last_review: lastReview ?? null,
    plan_items: items,
    contributors: contributions.map((c) => ({
      name:
        c.userId === row.funder_user_id
          ? funderDisclosure(row).shown_as
          : (nameOf.get(c.userId) ?? "a Minerval user"),
      owls: microUsdToOwls(c.heldMicroUsd),
      is_manager: c.userId === row.funder_user_id,
    })),
    funded_assessments: funded.map((f) => ({
      claim_id: f.claim_id,
      text: f.text,
      status: f.status,
      assessed_at: f.assessed_at?.toISOString() ?? null,
    })),
    pipeline,
    lookouts,
    correspondents,
    skills: Array.isArray(row.skills) ? row.skills : [],
    work_counts: workCounts,
    findings,
    grantmaker,
    updates_total: updates.total,
    sittings,
    direction,
    platform_faults: faults.map((f) => ({
      reason: f.reasonLabel,
      since: f.since,
      waiting_rows: f.waitingRows,
    })),
    ...(showsDirection ? { funder_notes: funderNotes.slice(-5).reverse() } : {}),
    // The Grantmaker's working notes and the conversation the mandate came
    // from direct it too: public on a mandate directed in public.
    ...(row.directed_in_public
      ? {
          directed_in_public: true,
          workspace: row.workspace,
          ...(conversationId ? { conversation_id: conversationId } : {}),
        }
      : {}),
    ...(isManager
      ? { is_manager: true, funder_url: mandateFunderUrl(row.id), ...(conversationId ? { conversation_id: conversationId } : {}) }
      : {}),
  };
}

/**
 * The house solver's attempts under this mandate (docs/mathematics.md
 * §III.2, §8.3), newest first, as the mandate page's Prizes section lists
 * them. Each goes through the attempt log's own serializer, so an
 * unpublished attempt on a claim with a live bounty stays opaque here
 * exactly as it does on the claim page.
 */
export async function listMandateAttempts(grantId: string, limit = 100): Promise<AttemptSummary[]> {
  const rows = await rawQuery<AttemptRow & { bounty_bearing: boolean }>(
    `SELECT pa.id, pa.claim_id, pa.formalization_id, pa.action_id, pa.run_id, pa.grant_id,
            pa.job_id, pa.model, pa.variant, pa.effort, pa.status, pa.outcome, pa.report,
            pa.lean_proof, pa.lean_check_id, pa.notebook, pa.is_calibration,
            pa.ceiling_micro_usd::bigint AS ceiling_micro_usd,
            pa.spent_micro_usd::bigint AS spent_micro_usd,
            pa.turns, pa.compactions, pa.served_models, pa.published_at, pa.started_at,
            pa.heartbeat_at, pa.finished_at, pa.error,
            EXISTS (SELECT 1 FROM bounties b
                     WHERE b.claim_id = pa.claim_id AND b.status = ANY($2)) AS bounty_bearing
       FROM proof_attempts pa
      WHERE pa.grant_id = $1
      ORDER BY pa.started_at DESC, pa.id ASC
      LIMIT $3`,
    [grantId, [...LIVE_BOUNTY_STATUSES], limit]
  );
  return rows.map(({ bounty_bearing, ...row }) =>
    serializeAttemptSummary(
      {
        ...row,
        ceiling_micro_usd: Number(row.ceiling_micro_usd),
        spent_micro_usd: Number(row.spent_micro_usd),
        turns: Number(row.turns),
        compactions: Number(row.compactions),
        notebook: (row.notebook ?? {}) as Record<string, string>,
        served_models: Array.isArray(row.served_models) ? row.served_models : null,
        started_at: new Date(row.started_at),
        finished_at: row.finished_at ? new Date(row.finished_at) : null,
        published_at: row.published_at ? new Date(row.published_at) : null,
      },
      { bountyBearing: bounty_bearing === true }
    )
  );
}

// ---------------------------------------------------------------------------
// The operations view — how THIS mandate is spending: the operating policy
// its program officers carry out, its money today, what it has commissioned
// and how those runs used their budgets, the decisions its officers and
// Grantmaker made, and the petitions it heard. Every figure is from the
// ledger and the decision log; there is no formula to show, because there
// is none. Rendered on the mandate page and read by its Grantmaker
// (allocation_report).
// ---------------------------------------------------------------------------

export interface OperationsKindRow {
  kind: string;
  /**
   * How the mandate paid: `commissioned` (an agent, a plan item or the
   * funder chose the run and its budget) or `self_funded` (its own upkeep,
   * covered at the row's estimate: planning and review passes, lookout and
   * correspondent runs, planned ingests and sweeps).
   */
  funding: "commissioned" | "self_funded";
  /** Runs this mandate paid for of this kind, this way, in the window. */
  runs: number;
  /** Of those, the ones still waiting or running. */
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
  /**
   * waiting: commissioned, not yet started; running; settled: the row
   * closed and what it did not spend went back; stranded: the row closed
   * and the money is still held, which the ledger's sweep returns within
   * minutes (settleDeadGroups, #1045).
   */
  state: "waiting" | "running" | "settled" | "stranded";
  /**
   * What the run concluded, once settled, in a reader's words (#1027): a new
   * assessment, a logged decision that the one in force stands, a pause, or
   * no conclusion. Null for kinds that do not report one, and while it runs.
   */
  outcome: string | null;
  /** The outcome's kind (llm/agents/pass-outcome.ts), for sorting and display. */
  outcome_kind: string | null;
  reason: string | null;
  /** Why the row closed without finishing, when it was cancelled. */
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
  /** The operating policy, as the officers and the public read it. */
  operating_policy: string;
  /** The most an officer may commit in one decision, and why. */
  officer_limit: { owls: number; reason: string };
  /** The budget each of the mandate's review passes works to, and why (#820). */
  review_pass: { owls: number; reason: string };
  budget: {
    escrow_owls: number;
    spent_owls: number;
    /**
     * The part of spent_owls metered to the mandate's job outside the
     * ledger, which no row in `kinds` shows and the pace does not
     * bound: the Grantmaker's chat with the funder, and spend past what a
     * run's allocations covered where no allocation of the mandate's
     * recorded it.
     */
    outside_ledger_owls: number;
    /** The mandate's pace (pace-service.ts): as_needed, or steady over a rolling window. */
    pace: import("./pace-service.js").Pace;
    /** Steady only: what the window holds now (spent, or held by running work). */
    pace_window_used_owls: number | null;
    /** Owls only the Grantmaker may commit, and why. */
    reserve_owls: number;
    reserve_reason: string | null;
    /** Where the pace stands, as the mandate's agents read it. */
    pace_sentence: string | null;
    /** Budgets commissioned and not yet settled. */
    held_owls: number;
    /** Regranted to other mandates, net of returned shares. */
    regranted_owls: number;
    /** Bounties held, prizes paid, and the prize-review reserve. */
    prizes_owls: number;
    /** The escrow less spent, held, regranted and prizes: what is free to commit. */
    remaining_owls: number;
  };
  window_days: number;
  kinds: OperationsKindRow[];
  commissions: OperationsCommissionRow[];
  /** Commissions in the window not shown in `commissions` (paged). */
  more: number;
  decisions: OperationsDecisionRow[];
  petitions: { received: number; granted: number; refused: number; follow_up: number; escalated: number; pending: number };
  /** Items waiting for the officers in the mandate's inbox. */
  inbox_waiting: number;
  /** What wakes its Grantmaker, and when it next checks in. */
  watching: MandateWatching;
}

/** One standing interest of a mandate's Grantmaker or inbox (subscription-service.ts). */
export interface MandateSubscriptionRow {
  id: string;
  /** grantmaker: its Grantmaker's session; mandate_inbox: the inbox its officers read. */
  subscriber: "grantmaker" | "mandate_inbox";
  /** The subscription in a line, as its holder's briefing shows it. */
  describes: string;
  filter: Record<string, unknown>;
  condition: Record<string, unknown> | null;
  /** Set on a scheduled check-in. */
  due_at: string | null;
  delivery: "wake" | "queue";
  once: boolean;
  reason: string;
  created_by: string;
  deliveries: number;
  last_delivered_at: string | null;
  created_at: string;
}

/**
 * What a mandate's Grantmaker waits on: its session's state, its next
 * scheduled check-in, and every standing interest its session and the
 * mandate's inbox hold. Only subscriptions at a label every reader of the
 * page reads are shown (memberLabels in src/labels.ts: `public` on the public
 * graph, where the mandate itself is public); one made by a run at another
 * label is left out, and so is the check-in it sets.
 */
export interface MandateWatching {
  grantmaker_session: { id: string; status: string } | null;
  next_check_in_at: string | null;
  subscriptions: MandateSubscriptionRow[];
}

async function mandateWatching(grantId: string): Promise<MandateWatching> {
  const { describeSubscription } = await import("./subscription-service.js");
  const { memberLabels } = await import("../labels.js");
  const [session] = await rawQuery<{ id: string; status: string }>(
    `SELECT s.id, s.status FROM grants g JOIN agent_sessions s ON s.id = g.grantmaker_session_id
      WHERE g.id = $1`,
    [grantId]
  );
  const rows = await rawQuery<{
    id: string;
    subscriber_kind: "session" | "mandate_inbox";
    filter: Record<string, unknown> | null;
    condition: Record<string, unknown> | null;
    due_at: string | null;
    delivery: "wake" | "queue";
    once: boolean;
    reason: string;
    created_by: string;
    deliveries: number;
    last_delivered_at: string | null;
    created_at: string;
  }>(
    `SELECT id, subscriber_kind, filter, condition, due_at::text AS due_at, delivery, once, reason,
            created_by, deliveries, last_delivered_at::text AS last_delivered_at, created_at::text AS created_at
       FROM subscriptions
      WHERE active AND sensitivity_label = ANY($3::text[])
        AND ((subscriber_kind = 'session' AND subscriber_ref = $2)
             OR (subscriber_kind = 'mandate_inbox' AND subscriber_ref = $1))
      ORDER BY due_at NULLS LAST, created_at`,
    [grantId, session?.id ?? "", memberLabels()]
  );
  const subscriptions = rows.map((r) => ({
    id: r.id,
    subscriber: r.subscriber_kind === "session" ? ("grantmaker" as const) : ("mandate_inbox" as const),
    describes: describeSubscription({
      id: r.id,
      filter: (r.filter ?? {}) as never,
      condition: r.condition as never,
      due_at: r.due_at,
      delivery: r.delivery,
      once: r.once,
      reason: r.reason,
    }),
    filter: r.filter ?? {},
    condition: r.condition,
    due_at: r.due_at,
    delivery: r.delivery,
    once: r.once,
    reason: r.reason,
    created_by: r.created_by,
    deliveries: Number(r.deliveries),
    last_delivered_at: r.last_delivered_at,
    created_at: r.created_at,
  }));
  const due = subscriptions
    .filter((s) => s.subscriber === "grantmaker" && s.due_at)
    .map((s) => new Date(s.due_at!).getTime());
  return {
    grantmaker_session: session ? { id: session.id, status: session.status } : null,
    next_check_in_at: due.length > 0 ? new Date(Math.min(...due)).toISOString() : null,
    subscriptions,
  };
}

const OPERATIONS_WINDOW_DAYS = 30;

/**
 * Assemble one mandate's operations view. `kind` filters the commission
 * list (the kind rows always cover every kind); `offset`/`limit` page it.
 */
export async function getMandateAllocationView(
  grantId: string,
  opts: { kind?: string; offset?: number; limit?: number } = {}
): Promise<MandateAllocationView | null> {
  const [grant] = await rawQuery<{
    id: string;
    name: string;
    title: string | null;
    budget_job_id: string;
    budget_micro_usd: number;
  }>(
    `SELECT g.id, g.name, g.mandate->>'title' AS title, g.budget_job_id,
            j.budget_micro_usd
       FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
      WHERE g.id = $1 AND g.status = 'active'`,
    [grantId]
  );
  if (!grant) return null;

  const { getOperatingPolicy, renderOperatingPolicy, officerLimit, reviewPassBudget } = await import(
    "./operating-policy-service.js"
  );
  const { paceRoom } = await import("./pace-service.js");
  const window = `now() - make_interval(days => ${OPERATIONS_WINDOW_DAYS})`;
  // Every allocation of the mandate's in the window, commissioned or
  // self-funded: the table used to show commissions alone, so a mandate's
  // review, lookout, ingest and sweep spend appeared nowhere in it (#849).
  // An overage row (completeAction records a run's spend past its
  // allocations as an allocation already spent and released, created and
  // released in the same instant) adds to the spend of the run it belongs
  // to, and is not a run of its own. A fully spent allocation is settled,
  // though nothing stamps released_at on it.
  const offset = Math.max(0, opts.offset ?? 0);
  const pageLimit = Math.min(50, Math.max(1, opts.limit ?? 10));
  const params: unknown[] = [grantId, pageLimit, offset];
  if (opts.kind) params.push(opts.kind);
  // The view's reads do not depend on each other, so they go out together.
  const [policy, money, pace, kinds, commissions, decisions, [pet], [inbox], watching] = await Promise.all([
    getOperatingPolicy(grantId),
    grantEscrowBreakdown({ id: grantId, budgetJobId: grant.budget_job_id }),
    paceRoom(grantId, "delegated"),
    rawQuery<{
      kind: string;
      commissioned: boolean;
      runs: number;
      running: number;
      budget: string;
      spent: string;
    }>(
      `SELECT kind, commissioned,
              count(*) FILTER (WHERE NOT overage)::int AS runs,
              count(*) FILTER (WHERE live)::int AS running,
              COALESCE(SUM(amount), 0)::bigint AS budget,
              COALESCE(SUM(spent), 0)::bigint AS spent
         FROM (
           SELECT a.kind, al.amount_micro_usd AS amount, al.spent_micro_usd AS spent,
                  (al.released_at IS NULL AND al.spent_micro_usd < al.amount_micro_usd) AS live,
                  (al.commissioned_by IS NULL AND al.released_at IS NOT DISTINCT FROM al.created_at
                   AND al.spent_micro_usd = al.amount_micro_usd) AS overage,
                  CASE WHEN al.commissioned_by IS NULL AND al.released_at IS NOT DISTINCT FROM al.created_at
                            AND al.spent_micro_usd = al.amount_micro_usd
                       THEN COALESCE((SELECT p.commissioned_by IS NOT NULL AND p.commissioned_by <> 'mandate' FROM minerval_whole.allocation_money p
                                       WHERE p.grant_id = al.grant_id AND p.action_id = al.action_id
                                         AND p.created_at < al.created_at
                                       ORDER BY p.created_at DESC LIMIT 1), false)
                       -- The mandate's own upkeep (commissioned_by 'mandate') is self-funded.
                       ELSE al.commissioned_by IS NOT NULL AND al.commissioned_by <> 'mandate' END AS commissioned
             FROM minerval_whole.allocation_money al JOIN actions a ON a.id = al.action_id
            WHERE al.grant_id = $1 AND al.created_at >= ${window}
         ) x
        GROUP BY kind, commissioned
        ORDER BY SUM(spent) DESC, count(*) DESC, kind, commissioned`,
      [grantId]
    ),
    rawQuery<{
      action_id: string;
      kind: string;
      claim_id: string | null;
      label: string;
      commissioned_by: string;
      amount: string;
      spent: string;
      released: boolean;
      status: string;
      outcome: PassOutcome | null;
      reason: string | null;
      closed_reason: string | null;
      created_at: string;
      total: number;
    }>(
      `SELECT a.id AS action_id, a.kind, a.claim_id, a.label, al.commissioned_by, a.outcome,
              al.amount_micro_usd AS amount, al.spent_micro_usd AS spent,
              (al.released_at IS NOT NULL OR al.spent_micro_usd >= al.amount_micro_usd) AS released, a.status, al.reason,
              a.closed_reason,
              al.created_at::text AS created_at, COUNT(*) OVER ()::int AS total
         FROM action_allocations al JOIN actions a ON a.id = al.action_id
        WHERE al.grant_id = $1 AND al.commissioned_by IS NOT NULL AND al.commissioned_by <> 'mandate'
          AND al.created_at >= ${window}
          ${opts.kind ? "AND a.kind = $4" : ""}
        ORDER BY al.created_at DESC
        LIMIT $2 OFFSET $3`,
      params
    ),
    rawQuery<{
      decided_by: string;
      item_kind: string;
      decision: string;
      target: string | null;
      owls_micro_usd: string | null;
      reason: string | null;
      created_at: string;
    }>(
      `SELECT decided_by, item_kind, decision, target, owls_micro_usd, reason, created_at::text AS created_at
         FROM mandate_decisions WHERE grant_id = $1
        ORDER BY created_at DESC LIMIT 20`,
      [grantId]
    ),
    rawQuery<Record<string, number>>(
      `SELECT count(*)::int AS received,
              count(*) FILTER (WHERE status = 'granted')::int AS granted,
              count(*) FILTER (WHERE status = 'refused')::int AS refused,
              count(*) FILTER (WHERE status = 'follow_up')::int AS follow_up,
              count(*) FILTER (WHERE status = 'escalated')::int AS escalated,
              count(*) FILTER (WHERE status = 'pending')::int AS pending
         FROM petitions WHERE grant_id = $1 AND created_at >= ${window}`,
      [grantId]
    ),
    rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM mandate_inbox WHERE grant_id = $1 AND handled_at IS NULL`,
      [grantId]
    ),
    // A failure loses the section, never the view.
    mandateWatching(grantId).catch(
      (): MandateWatching => ({ grantmaker_session: null, next_check_in_at: null, subscriptions: [] })
    ),
  ]);
  const limit = officerLimit(policy);
  const reviewPass = reviewPassBudget(policy);
  const total = Number(commissions[0]?.total ?? 0);

  const escrow = Number(grant.budget_micro_usd);
  return {
    grant_id: grantId,
    title: grant.title ?? grant.name,
    operating_policy: renderOperatingPolicy(policy),
    officer_limit: { owls: microUsdToOwls(limit.microUsd), reason: limit.reason },
    review_pass: { owls: microUsdToOwls(reviewPass.microUsd), reason: reviewPass.reason },
    budget: {
      escrow_owls: microUsdToOwls(escrow),
      spent_owls: microUsdToOwls(Math.min(money.spent, escrow)),
      outside_ledger_owls: microUsdToOwls(Math.min(money.outsideLedger, escrow)),
      pace: pace?.pace ?? { kind: "as_needed" },
      pace_window_used_owls: pace?.windowUsedMicroUsd != null ? microUsdToOwls(pace.windowUsedMicroUsd) : null,
      reserve_owls: microUsdToOwls(pace?.reserveMicroUsd ?? 0),
      reserve_reason: pace?.reserveReason ?? null,
      pace_sentence: pace?.sentence ?? null,
      held_owls: microUsdToOwls(money.held),
      regranted_owls: microUsdToOwls(money.regrants),
      prizes_owls: microUsdToOwls(money.prizes),
      remaining_owls: microUsdToOwls(Math.max(0, escrow - money.committed)),
    },
    window_days: OPERATIONS_WINDOW_DAYS,
    kinds: kinds.map((k) => ({
      kind: k.kind,
      funding: k.commissioned ? ("commissioned" as const) : ("self_funded" as const),
      runs: Number(k.runs),
      running: Number(k.running),
      budget_owls: microUsdToOwls(Number(k.budget)),
      spent_owls: microUsdToOwls(Number(k.spent)),
    })),
    commissions: commissions.map((c) => ({
      action_id: c.action_id,
      kind: c.kind,
      claim_id: c.claim_id,
      label: c.label,
      commissioned_by: c.commissioned_by,
      budget_owls: microUsdToOwls(Number(c.amount)),
      spent_owls: microUsdToOwls(Number(c.spent)),
      state: c.released
        ? "settled"
        : c.status === "running"
          ? "running"
          : c.status === "open"
            ? "waiting"
            : "stranded",
      outcome: c.outcome ? outcomeClause(c.outcome) : null,
      outcome_kind: c.outcome?.kind ?? null,
      reason: c.reason,
      ended_because: c.status === "cancelled" ? c.closed_reason : null,
      created_at: c.created_at,
    })),
    more: Math.max(0, total - offset - commissions.length),
    decisions: decisions.map((d) => ({
      decided_by: d.decided_by,
      item_kind: d.item_kind,
      decision: d.decision,
      target: d.target,
      owls: d.owls_micro_usd == null ? null : microUsdToOwls(Number(d.owls_micro_usd)),
      reason: d.reason,
      created_at: d.created_at,
    })),
    petitions: {
      received: Number(pet?.received ?? 0),
      granted: Number(pet?.granted ?? 0),
      refused: Number(pet?.refused ?? 0),
      follow_up: Number(pet?.follow_up ?? 0),
      escalated: Number(pet?.escalated ?? 0),
      pending: Number(pet?.pending ?? 0),
    },
    inbox_waiting: Number(inbox?.n ?? 0),
    watching,
  };
}

export type ContributeResult =
  | { ok: true; mandate: MandateDetail }
  | {
      ok: false;
      code: "NOT_FOUND" | "NOT_OPEN" | "INSUFFICIENT_OWLS";
      message: string;
    };

/** Put owls behind a public mandate. Any signed-in user; pro-rata refunds. */
export async function contributeToMandate(input: {
  grantId: string;
  userId: string;
  owls: number;
}): Promise<ContributeResult> {
  const [row] = await rawQuery<GrantRow>(
    `${GRANT_SELECT} WHERE g.id = $1`,
    [input.grantId]
  );
  if (!row || row.status !== "active") {
    return {
      ok: false,
      code: row ? "NOT_OPEN" : "NOT_FOUND",
      message: row
        ? `This mandate is ${row.status} and no longer taking contributions`
        : "Mandate not found",
    };
  }
  const result = await contributeToBudgetJob({
    jobId: row.budget_job_id,
    userId: input.userId,
    owls: input.owls,
  });
  if (!result.ok) {
    return {
      ok: false,
      code: result.code === "INSUFFICIENT_OWLS" ? "INSUFFICIENT_OWLS" : "NOT_OPEN",
      message: result.message,
    };
  }
  const mandate = await getPublicMandate(input.grantId, input.userId);
  return { ok: true, mandate: mandate! };
}

/** Read the page's longer sections off the mandate JSON; only non-empty strings count. */
export function mandateText(mandate: GrantMandate | null): MandateText {
  const m = (mandate ?? {}) as Record<string, unknown>;
  const str = (key: string): string | null => {
    const v = m[key];
    return typeof v === "string" && v.trim().length > 0 ? v : null;
  };
  return {
    scope: str("scope"),
    prize_policy: str("prize_policy"),
    attempt_policy: str("attempt_policy"),
    refusals: str("refusals"),
    disclosure: str("disclosure"),
  };
}

/** What a mandate's officers are told when one of its funders raises a node: fixed words, so the route carries nothing a funder wrote. */
export const FUNDER_RAISE_SUMMARY = "A funder of this mandate asks for a fresh assessment of this node.";

/**
 * A funder puts a node in front of a mandate's officers
 * (docs/outward-acts.md, "Keeping the public version current"; constitution
 * §VI.3: "the work the system puts in front of it"). Money moves between
 * funders and mandates and command never does, so this asks: the officers
 * decide under the operating policy. Only an account with money held in
 * the mandate may ask, and the item is fixed words with the node: nothing
 * the funder wrote reaches the officers this way.
 */
export async function raiseNodeToMandate(input: {
  grantId: string;
  userId: string;
  nodeId: string;
}): Promise<
  | { ok: true; folded: boolean; in_words: string }
  | { ok: false; code: "NOT_FOUND" | "NOT_OPEN" | "NOT_A_FUNDER" | "NODE_NOT_FOUND"; message: string }
> {
  const [row] = await rawQuery<GrantRow>(`${GRANT_SELECT} WHERE g.id = $1`, [input.grantId]);
  if (!row) return { ok: false, code: "NOT_FOUND", message: "Mandate not found" };
  if (row.status !== "active") return { ok: false, code: "NOT_OPEN", message: `This mandate is ${row.status} and takes nothing new` };
  const [held] = await rawQuery<{ held: string | null }>(
    `SELECT -SUM(amount_micro_usd)::bigint AS held FROM owl_ledger WHERE job_id = $1 AND user_id = $2 AND reason = 'escrow_hold'`,
    [row.budget_job_id, input.userId]
  );
  if (!(Number(held?.held ?? 0) > 0)) {
    return {
      ok: false,
      code: "NOT_A_FUNDER",
      message: "Only an account with money in this mandate may put a node in front of its officers. Anyone may fund the node's assessment directly, or contribute to the mandate first.",
    };
  }
  const [node] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [input.nodeId]);
  if (!node) return { ok: false, code: "NODE_NOT_FOUND", message: "No active node has that id." };
  const { ensureAssessActions } = await import("./action-service.js");
  await ensureAssessActions(node.id).catch(() => undefined);
  const [action] = await rawQuery<{ id: string }>(
    `SELECT id FROM actions WHERE claim_id = $1 AND kind IN ('assess', 'reassess') AND status = 'open' ORDER BY created_at DESC LIMIT 1`,
    [node.id]
  );
  const { raiseToMandate } = await import("./mandate-inbox-service.js");
  const raised = await raiseToMandate({
    grantId: input.grantId,
    kind: "raised",
    targetNodeId: node.id,
    source: "a funder of this mandate",
    summary: FUNDER_RAISE_SUMMARY,
    detail: { asked: "a fresh assessment", ...(action ? { action_id: action.id } : {}) },
  });
  if (!raised) return { ok: false, code: "NOT_FOUND", message: "Mandate not found" };
  return {
    ok: true,
    folded: raised.folded,
    in_words: raised.folded
      ? "This node was already waiting in front of the mandate's officers. Nothing new was added."
      : "The node is in front of the mandate's officers, who decide under its operating policy whether its money pays for a fresh assessment. The request and their decision are on the mandate's page.",
  };
}
