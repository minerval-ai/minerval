/**
 * Lookouts — the standing watches a mandate funds (docs/allocation.md,
 * "Lookouts: standing watch"), and those a node's Steward posts ("A
 * Steward's own lookout").
 *
 * A lookout is the agent with the narrowest question: has anything
 * happened, in the scope its brief describes, that warrants work? It is set
 * up by a Grantmaker (in the owner's chat or on an autonomous review pass)
 * or a node's Steward, paid one `lookout_run` action at a time from the
 * budget its poster put in its charge, paused when that budget cannot pay
 * for a run (fundLookoutRuns below), and woken by triggers: its
 * own heartbeat, or an input event queued for it by a poller or a person.
 *
 * This module is the MECHANISM around it, in the ledger's sense:
 *   - the lookout's lifecycle (create, update, retire) with every bound the
 *     brief cannot enforce: the ceiling on the value a flag may carry on the
 *     mandate's behalf, and the heartbeat range;
 *   - the trigger queue (lookout_events) and the due computation the
 *     reconcile sweep reads;
 *   - the flag record (lookout_flags): what each run raised, folded so the
 *     same target is never re-flagged while still open, and snapshotted so
 *     the lookout's PRECISION can be read later — did the passes it bought
 *     move anything? — which is how its Grantmaker decides whether to keep
 *     paying for it.
 *
 * What a lookout can cause to happen is work, never a conclusion: work it
 * commissions from its budget (the commission tool), a pass or an ingest it
 * raises to whoever posted it with the budget it suggests, and a note.
 * Importance and assessments it cannot reach.
 */
import { randomUUID } from "node:crypto";
import { rawQuery } from "../db/client.js";
import { ALLOCATION_MONEY } from "../db/money.js";
import { resolveProvider, unresolvableModelIdMessage } from "../llm/providers/routing.js";
import { ensureAssessActions, ASSESS_GROUP, INGEST_GROUP } from "./action-service.js";
import { currentLabel, runAtLabel } from "../llm/usage-context.js";
import { enqueueSteward } from "./queue-service.js";
import { flagReadSql, flagWaitsSql } from "./inbox-service.js";
import { assertPublicHttpUrl, UnsafeUrlError } from "./url-guard.js";
import { ingestCoverage, INGEST_ON_CONFLICT_SQL, normalizeFocus, recordIngestFocus } from "./ingest-focus-service.js";
import { estimateLedgerKindCostMicroUsd } from "./cost-estimate-service.js";
import { raiseToMandate } from "./mandate-inbox-service.js";
import { nextDueAfterHeartbeat } from "./heartbeat.js";
import { LOOKOUT_BUDGET_GROUP, NODE_FUND_GROUP } from "./node-fund-group.js";
import { lookoutBudgetState } from "./lookout-budget-service.js";
import { capMicroUsd, microUsdToOwls, owlsToMicroUsd } from "./owl.js";
import { loadConfig } from "../config.js";
import { workLabelFor } from "../labels.js";

/** Input kinds a lookout can wake on, beyond its heartbeat. */
export const LOOKOUT_TRIGGER_KINDS = [
  // The Crossref poller matched a retraction, correction, or expression of
  // concern to a source in the graph (workers/lookout-triggers.ts).
  "retraction",
  // A person or a Grantmaker poked the lookout with a note.
  "manual",
  // The change stream has new entries in the lookout's territory: the graph
  // feed (lookout-triggers.ts, graphFeedTick), which looks inward the way
  // the other triggers look out.
  "graph",
  // A feed the lookout follows met its wake rule: new items are waiting in
  // its inbox (services/feed-service.ts).
  "feed",
] as const;
export type LookoutTriggerKind = (typeof LOOKOUT_TRIGGER_KINDS)[number];

export const LOOKOUT_STATUSES = ["active", "paused", "retired"] as const;
export type LookoutStatus = (typeof LOOKOUT_STATUSES)[number];

/** Bounds the brief cannot enforce; every write clamps to these. */
export const LOOKOUT_BOUNDS = {
  titleChars: { min: 3, max: 200 },
  briefChars: { min: 40, max: 20_000 },
  /** 0 = event-only; at most monthly. */
  heartbeatHours: { min: 0, max: 24 * 30 },
  workspaceChars: 50_000,
  noteChars: 2_000,
  rationaleChars: 2_000,
} as const;

export interface LookoutRow {
  id: string;
  /** The mandate that posted it; null for a Steward's lookout. */
  grant_id: string | null;
  /** The node whose Steward posted it, whose fund its budget is moved from; null for a mandate's. */
  node_id: string | null;
  title: string;
  brief: string;
  status: LookoutStatus;
  /** Paused because its budget could not pay for a run; resumes on its own once it can (fundLookoutRuns). */
  paused_for_fund: boolean;
  heartbeat_hours: number;
  triggers: LookoutTriggerKind[];
  model: string | null;
  /** Its poster's guidance in words on how to spend the budget in its charge (lookout-budget-service.ts). */
  budget_guidance: string | null;
  /** The graph feed's territory and how far it has read the change stream. */
  territory_claim_ids: string[];
  territory_tag_ids: string[];
  changes_cursor: string | null;
  workspace: string | null;
  last_note: string | null;
  last_run_at: Date | null;
  next_due_at: Date;
  runs: number;
  flags: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * The columns a lookout is read with, named, so that a column the table
 * gains (its label, src/labels.ts) does not ride along into a run's brief
 * or a route's reply. Every read of a whole lookout uses these.
 */
export const LOOKOUT_COLUMNS = [
  "id", "grant_id", "node_id", "title", "brief", "status", "paused_for_fund", "heartbeat_hours", "triggers", "model",
  "budget_guidance", "territory_claim_ids", "territory_tag_ids",
  "changes_cursor", "workspace", "last_note", "last_run_at",
  "next_due_at", "runs", "flags", "created_by", "created_at", "updated_at",
] as const;

const LOOKOUT_SELECT = `
  SELECT ${LOOKOUT_COLUMNS.join(", ")}
    FROM lookouts`;

export type LookoutWriteResult =
  | { ok: true; lookoutId: string }
  | { ok: false; code: string; message: string };

/** Guidance on spending a lookout's budget, trimmed and bounded; null when empty. */
function normalizeGuidance(raw: unknown): string | null {
  const g = typeof raw === "string" ? raw.trim() : "";
  return g ? g.slice(0, LOOKOUT_BOUNDS.briefChars.max) : null;
}

function normalizeTriggers(raw: unknown): LookoutTriggerKind[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "triggers must be a list";
  const out: LookoutTriggerKind[] = [];
  for (const t of raw) {
    const s = String(t).trim() as LookoutTriggerKind;
    if (!LOOKOUT_TRIGGER_KINDS.includes(s)) {
      return `unknown trigger "${s}"; known: ${LOOKOUT_TRIGGER_KINDS.join(", ")}`;
    }
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A model-supplied id that is not a uuid must be a tool problem, not a query error. */
function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}



/**
 * Stand up a lookout on an active mandate, or for a node's Steward (nodeId).
 * Its runs are paid from the budget its poster puts in its charge
 * (lookout-budget-service.ts, fundLookoutRuns). The brief is
 * the lookout's scope and instructions in its poster's words; everything
 * numeric is clamped to LOOKOUT_BOUNDS rather than refused, except a model
 * id that resolves to no provider, which would fail every run.
 */
export async function createLookout(input: {
  /** Exactly one of grantId and nodeId: who posted it. */
  grantId?: string;
  nodeId?: string;
  title: string;
  brief: string;
  heartbeatHours?: number;
  triggers?: unknown;
  model?: string | null;
  /** Guidance in words on how to spend the budget its poster puts in its charge (setLookoutBudget). */
  budgetGuidance?: string | null;
  /** The graph feed's territory: node ids (each with everything beneath it) and tag slugs. */
  territory?: { claimIds?: unknown; tagSlugs?: unknown };
  createdBy: string;
}): Promise<LookoutWriteResult> {
  if (Boolean(input.grantId) === Boolean(input.nodeId)) {
    return { ok: false, code: "OWNER", message: "A lookout is posted by a mandate or by a node's Steward, one of the two" };
  }
  if (input.grantId) {
    const [grant] = await rawQuery<{ id: string }>(
      `SELECT id FROM grants WHERE id = $1 AND status = 'active'`,
      [input.grantId]
    );
    if (!grant) {
      return { ok: false, code: "MANDATE_NOT_ACTIVE", message: "Mandate not found or not active" };
    }
  } else {
    const [node] = isUuid(input.nodeId)
      ? await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [input.nodeId])
      : [];
    if (!node) return { ok: false, code: "NODE", message: "No active node with that id" };
  }
  const title = String(input.title ?? "").trim();
  if (title.length < LOOKOUT_BOUNDS.titleChars.min) {
    return { ok: false, code: "TITLE", message: "A title of a few words is required" };
  }
  const brief = String(input.brief ?? "").trim();
  if (brief.length < LOOKOUT_BOUNDS.briefChars.min) {
    return {
      ok: false,
      code: "BRIEF",
      message:
        `The brief is the lookout's whole instruction set: scope, where to ` +
        `look, what to look out for, what to leave alone. Write at least ` +
        `${LOOKOUT_BOUNDS.briefChars.min} characters.`,
    };
  }
  const triggers = normalizeTriggers(input.triggers);
  if (typeof triggers === "string") return { ok: false, code: "TRIGGERS", message: triggers };
  const model = input.model?.trim() || null;
  if (model && !resolveProvider(model)) {
    return { ok: false, code: "MODEL", message: unresolvableModelIdMessage(model) };
  }
  const heartbeat = clampInt(
    input.heartbeatHours,
    LOOKOUT_BOUNDS.heartbeatHours.min,
    LOOKOUT_BOUNDS.heartbeatHours.max,
    24
  );
  if (heartbeat === 0 && triggers.length === 0) {
    return {
      ok: false,
      code: "NEVER_WAKES",
      message: "A lookout with no heartbeat and no triggers would never run",
    };
  }
  const territory = await resolveTerritory(input.territory);
  if (typeof territory === "string") return { ok: false, code: "TERRITORY", message: territory };
  // A Steward's graph feed follows its own node, with everything beneath
  // it, unless it names more.
  if (input.nodeId && territory.claimIds.length + territory.tagIds.length === 0) territory.claimIds = [input.nodeId];
  // An empty territory follows the whole graph. Only a mandate whose own
  // scope is the whole graph (no scope node, no scope query) may watch it
  // all; a scoped mandate's feed names what it follows.
  if (triggers.includes("graph") && territory.claimIds.length + territory.tagIds.length === 0) {
    const [scope] = await rawQuery<{ scoped: boolean }>(
      `SELECT (COALESCE(mandate->>'scope_claim_id', '') <> '' OR COALESCE(mandate->>'scope_query', '') <> '') AS scoped
         FROM grants WHERE id = $1`,
      [input.grantId]
    );
    if (scope?.scoped !== false) {
      return {
        ok: false,
        code: "TERRITORY",
        message:
          "A graph feed needs a territory: the nodes (each with everything beneath it) and tags it follows. " +
          "Only a mandate whose scope is the whole graph may leave it empty and follow everything.",
      };
    }
  }
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO lookouts
       (grant_id, title, brief, heartbeat_hours, triggers, model, created_by,
        budget_guidance, territory_claim_ids, territory_tag_ids, sensitivity_label, node_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::uuid[], $10::uuid[], $11, $12)
     RETURNING id`,
    [
      input.grantId ?? null,
      title.slice(0, LOOKOUT_BOUNDS.titleChars.max),
      brief.slice(0, LOOKOUT_BOUNDS.briefChars.max),
      heartbeat,
      JSON.stringify(triggers),
      model,
      input.createdBy,
      normalizeGuidance(input.budgetGuidance),
      territory.claimIds,
      territory.tagIds,
      currentLabel(),
      input.nodeId ?? null,
    ]
  );
  return { ok: true, lookoutId: row!.id };
}

/**
 * Amend a lookout its poster owns: the mandate, or the node whose Steward
 * posted it (llm/tools/lookout-tools.ts). Only the fields given change; the same
 * bounds apply. Retiring is final; pausing keeps the record and the
 * workspace for a later resume.
 */
export async function updateLookout(input: {
  /** Who amends it: the mandate that posted it, or the node whose Steward did. */
  grantId?: string;
  nodeId?: string;
  lookoutId: string;
  title?: string;
  brief?: string;
  status?: string;
  heartbeatHours?: number;
  triggers?: unknown;
  model?: string | null;
  /** Replaces the guidance on spending its budget; empty clears it. */
  budgetGuidance?: string | null;
  territory?: { claimIds?: unknown; tagSlugs?: unknown };
}): Promise<LookoutWriteResult> {
  const current = isUuid(input.lookoutId) ? await getLookout(input.lookoutId) : null;
  const owns = current
    ? input.grantId
      ? current.grant_id === input.grantId
      : Boolean(input.nodeId) && current.node_id === input.nodeId
    : false;
  if (!current || !owns) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: input.grantId ? "No such lookout on this mandate" : "No such lookout posted for this node",
    };
  }
  if (current.status === "retired") {
    return { ok: false, code: "RETIRED", message: "A retired lookout cannot be changed" };
  }
  const sets: string[] = [];
  const params: unknown[] = [input.lookoutId];
  const set = (col: string, value: unknown) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (input.title !== undefined) {
    const t = String(input.title).trim();
    if (t.length < LOOKOUT_BOUNDS.titleChars.min) return { ok: false, code: "TITLE", message: "Title too short" };
    set("title", t.slice(0, LOOKOUT_BOUNDS.titleChars.max));
  }
  if (input.brief !== undefined) {
    const b = String(input.brief).trim();
    if (b.length < LOOKOUT_BOUNDS.briefChars.min) return { ok: false, code: "BRIEF", message: "Brief too short" };
    set("brief", b.slice(0, LOOKOUT_BOUNDS.briefChars.max));
  }
  if (input.status !== undefined) {
    if (!LOOKOUT_STATUSES.includes(input.status as LookoutStatus)) {
      return { ok: false, code: "STATUS", message: `status must be one of ${LOOKOUT_STATUSES.join(", ")}` };
    }
    set("status", input.status);
    // Whoever set the status has decided it, budget or no budget.
    set("paused_for_fund", false);
    // Resuming makes the heartbeat due now rather than whenever it was.
    if (input.status === "active" && current.status !== "active") set("next_due_at", new Date());
  }
  if (input.heartbeatHours !== undefined) {
    const heartbeat = clampInt(
      input.heartbeatHours, LOOKOUT_BOUNDS.heartbeatHours.min, LOOKOUT_BOUNDS.heartbeatHours.max, current.heartbeat_hours
    );
    set("heartbeat_hours", heartbeat);
    // A resume above has already made it due now.
    const resuming = input.status === "active" && current.status !== "active";
    if (heartbeat !== current.heartbeat_hours && !resuming) {
      set("next_due_at", nextDueAfterHeartbeat(heartbeat, current.last_run_at));
    }
  }
  if (input.triggers !== undefined) {
    const triggers = normalizeTriggers(input.triggers);
    if (typeof triggers === "string") return { ok: false, code: "TRIGGERS", message: triggers };
    params.push(JSON.stringify(triggers));
    sets.push(`triggers = $${params.length}::jsonb`);
  }
  if (input.model !== undefined) {
    const model = input.model?.trim() || null;
    if (model && !resolveProvider(model)) return { ok: false, code: "MODEL", message: unresolvableModelIdMessage(model) };
    set("model", model);
  }
  if (input.budgetGuidance !== undefined) set("budget_guidance", normalizeGuidance(input.budgetGuidance));
  if (input.territory !== undefined) {
    const territory = await resolveTerritory(input.territory);
    if (typeof territory === "string") return { ok: false, code: "TERRITORY", message: territory };
    // A Steward's lookout never follows the whole graph: emptied, it follows its node.
    if (current.node_id && territory.claimIds.length + territory.tagIds.length === 0) territory.claimIds = [current.node_id];
    params.push(territory.claimIds);
    sets.push(`territory_claim_ids = $${params.length}::uuid[]`);
    params.push(territory.tagIds);
    sets.push(`territory_tag_ids = $${params.length}::uuid[]`);
  }
  if (sets.length === 0) return { ok: true, lookoutId: input.lookoutId };
  await rawQuery(
    `UPDATE lookouts SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`,
    params
  );
  return { ok: true, lookoutId: input.lookoutId };
}

/** A territory's node ids, checked, and its tag slugs, resolved; or the problem. */
async function resolveTerritory(
  t: { claimIds?: unknown; tagSlugs?: unknown } | undefined
): Promise<{ claimIds: string[]; tagIds: string[] } | string> {
  const rawIds = Array.isArray(t?.claimIds) ? (t?.claimIds as unknown[]) : [];
  const claimIds = rawIds.map(String).filter(Boolean).slice(0, 100);
  const bad = claimIds.find((id) => !isUuid(id));
  if (bad) return `territory: "${bad}" is not a node id`;
  const rawSlugs = Array.isArray(t?.tagSlugs) ? (t?.tagSlugs as unknown[]) : [];
  const slugs = rawSlugs.map(String).filter(Boolean).slice(0, 20);
  const { resolveTagSlugs } = await import("./graph-change-service.js");
  const { ids, unknown } = await resolveTagSlugs(slugs);
  if (unknown.length > 0) return `territory: no tag ${unknown.map((u) => `"${u}"`).join(", ")}`;
  return { claimIds, tagIds: ids };
}

export async function getLookout(lookoutId: string): Promise<LookoutRow | null> {
  const [row] = await rawQuery<LookoutRow>(`${LOOKOUT_SELECT} WHERE id = $1`, [lookoutId]);
  return row ?? null;
}

export async function listLookouts(grantId: string): Promise<LookoutRow[]> {
  return rawQuery<LookoutRow>(
    `${LOOKOUT_SELECT} WHERE grant_id = $1 ORDER BY created_at ASC`,
    [grantId]
  );
}

/** The lookouts a node's Steward posted, newest first. */
export async function listNodeLookouts(nodeId: string): Promise<LookoutRow[]> {
  return rawQuery<LookoutRow>(
    `${LOOKOUT_SELECT} WHERE node_id = $1 ORDER BY created_at DESC`,
    [nodeId]
  );
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

/** Queue one input event for a lookout; the reconcile sweep makes it due. */
export async function queueLookoutEvent(input: {
  lookoutId: string;
  kind: LookoutTriggerKind;
  payload?: Record<string, unknown>;
}): Promise<{ queued: boolean }> {
  const rows = await rawQuery<{ id: string }>(
    `INSERT INTO lookout_events (lookout_id, kind, payload, sensitivity_label)
     SELECT $1, $2, $3::jsonb, $4::text
       FROM lookouts WHERE id = $1 AND status = 'active'
     RETURNING id`,
    [input.lookoutId, input.kind, JSON.stringify(input.payload ?? {}), currentLabel()]
  );
  return { queued: rows.length > 0 };
}

// There is no function here that hands one event to every lookout that
// watches for a kind. The one fan-out there is (the retraction poll,
// workers/lookout-triggers.ts) puts each lookout's event together at that
// lookout's label, from what the label reads, and queues it with
// queueLookoutEvent: one payload written for every subscriber would carry
// to each what only some of them may read (db/clearance.ts).

export interface LookoutEventRow {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  created_at: Date;
}

export async function pendingLookoutEvents(lookoutId: string, limit = 50): Promise<LookoutEventRow[]> {
  return rawQuery<LookoutEventRow>(
    `SELECT id, kind, payload, created_at FROM lookout_events
      WHERE lookout_id = $1 AND consumed_at IS NULL
      ORDER BY created_at ASC LIMIT $2`,
    [lookoutId, limit]
  );
}

/** How many inputs are waiting for a lookout, so a run can say how many it did not read. */
export async function countPendingLookoutEvents(lookoutId: string): Promise<number> {
  const [row] = await rawQuery<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM lookout_events
      WHERE lookout_id = $1 AND consumed_at IS NULL`,
    [lookoutId]
  );
  return Number(row?.n ?? 0);
}

export async function consumeLookoutEvents(lookoutId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await rawQuery(
    `UPDATE lookout_events SET consumed_at = now()
      WHERE lookout_id = $1 AND id = ANY($2::uuid[]) AND consumed_at IS NULL`,
    [lookoutId, ids]
  );
}

/**
 * Stamp the end of a run: the heartbeat's next due time (from now, so a
 * late run does not immediately re-fire), the counters, the note. A
 * heartbeat of 0 pushes next_due_at far out; only events wake such a
 * lookout, and the reconcile sweep's EXISTS clause does that.
 */
export async function recordLookoutRun(input: {
  lookoutId: string;
  note: string | null;
  flagsRaised: number;
  /** A failed run backs off rather than retrying on the next sweep. */
  failed?: boolean;
}): Promise<void> {
  await rawQuery(
    `UPDATE lookouts
        SET last_run_at = now(),
            next_due_at = CASE
              WHEN $4::boolean THEN now() + GREATEST(make_interval(hours => heartbeat_hours), interval '6 hours')
              WHEN heartbeat_hours > 0 THEN now() + make_interval(hours => heartbeat_hours)
              ELSE 'infinity'::timestamptz END,
            runs = runs + 1,
            flags = flags + $3,
            last_note = COALESCE($2, last_note),
            updated_at = now()
      WHERE id = $1`,
    [
      input.lookoutId,
      input.note ? input.note.slice(0, LOOKOUT_BOUNDS.noteChars) : null,
      input.flagsRaised,
      input.failed === true,
    ]
  );
}

export async function updateLookoutWorkspace(lookoutId: string, content: string): Promise<number> {
  const text = content.slice(0, LOOKOUT_BOUNDS.workspaceChars);
  await rawQuery(`UPDATE lookouts SET workspace = $2, updated_at = now() WHERE id = $1`, [
    lookoutId,
    text,
  ]);
  return text.length;
}

// ---------------------------------------------------------------------------
// Flags — what a run raised
// ---------------------------------------------------------------------------

export type FlagResult =
  | {
      ok: true;
      flag_id: string;
      duplicate: false;
      action_id: string | null;
      value_written: number | null;
      note: string;
    }
  | { ok: true; flag_id: string; duplicate: true; note: string }
  | { ok: false; code: string; problem: string };

/**
 * What a lookout does with something it found (a pass on a claim, an
 * ingest) and passes on rather than paying for: it raises it to whoever
 * posted it, with the budget it suggests. A mandate's lookout raises it to
 * the mandate's program officers, who decide under the operating policy; a
 * node's, to its Steward's inbox. Paying for the work itself is the
 * commission tool's, from the lookout's own run budget.
 */
async function actOnFind(input: {
  lookoutId: string;
  grantId: string | null;
  actionId: string;
  claimId: string | null;
  url: string | null;
  rationale: string;
  /** The budget it suggests; 0 suggests none. */
  budgetMicroUsd: number;
  /**
   * Pay for it at that budget from the lookout's own budget first, for a
   * standing rule that spends it (a feed's auto_ingest, feed-service.ts);
   * passed on only when that budget cannot pay.
   */
  payFromBudget?: boolean;
}): Promise<{ commissioned: boolean; note: string }> {
  const [lookout] = await rawQuery<{ title: string; node_id: string | null }>(
    `SELECT title, node_id FROM lookouts WHERE id = $1`,
    [input.lookoutId]
  );
  const title = lookout?.title ?? "a lookout";
  let refused: string | null = null;
  if (input.payFromBudget && input.budgetMicroUsd > 0) {
    const { commissionAction } = await import("./commission-service.js");
    const res = await commissionAction({
      payer: { kind: "node_fund", group: LOOKOUT_BUDGET_GROUP(input.lookoutId) },
      actionId: input.actionId,
      budgetMicroUsd: input.budgetMicroUsd,
      brief: input.rationale,
      reason: `Paid from the budget in the charge of the lookout "${title}".`,
      commissionedBy: "lookout",
      lookoutId: input.lookoutId,
    });
    if (res.ok) {
      return {
        commissioned: res.status === "commissioned",
        note:
          res.status === "commissioned"
            ? `Paid for at ${input.budgetMicroUsd / 1_000_000} owls from the lookout's budget.`
            : "It already had a run paid for; nothing more was spent.",
      };
    }
    refused = res.message;
  }
  const passedOn = refused ? `Not paid from the lookout's budget: ${refused} ` : "";
  if (!input.grantId && lookout?.node_id) {
    const r = await actOnFindForSteward({ ...input, nodeId: lookout.node_id, title });
    return { ...r, note: passedOn + r.note };
  }
  if (!input.grantId) return { commissioned: false, note: "This lookout has no mandate and no node; nothing was raised." };
  // Through raiseToMandate, so a repeat about the same row folds into the
  // item still waiting and, when sittings are on, an officer sits on it now.
  await raiseToMandate({
    grantId: input.grantId,
    targetNodeId: input.claimId,
    targetRef: input.url,
    source: `the lookout "${title}"`,
    summary: input.rationale,
    detail: {
      action_id: input.actionId,
      ...(input.budgetMicroUsd > 0 ? { suggested_budget_owls: input.budgetMicroUsd / 1_000_000 } : {}),
      ...(refused ? { not_paid_from_lookout_budget_because: refused } : {}),
    },
  });
  return {
    commissioned: false,
    note: passedOn + "Raised to the mandate's program officers, who decide under its operating policy.",
  };
}

/**
 * actOnFind for a node's lookout: the find goes to its Steward's inbox, as
 * a note for the node's next pass (free, like any message), and the Steward
 * decides whether it is worth the node's money. A pass flagged on the
 * Steward's own node already left its brief in that inbox
 * (flagReassessment's enqueue), so nothing is sent twice.
 */
async function actOnFindForSteward(input: {
  lookoutId: string;
  nodeId: string;
  title: string;
  actionId: string;
  claimId: string | null;
  url: string | null;
  rationale: string;
  budgetMicroUsd: number;
}): Promise<{ commissioned: boolean; note: string }> {
  const owls = (micro: number) => Math.round(micro / 10_000) / 100;
  const own = input.claimId === input.nodeId;
  if (!own) {
    const { postMessage } = await import("./inbox-service.js");
    const target = input.claimId ? `node ${input.claimId}` : input.url ? `the source ${input.url}` : "";
    await postMessage({
      nodeId: input.nodeId,
      trigger: "lookout_flag",
      sender: { kind: "lookout", ref: input.lookoutId },
      body:
        `Your lookout "${input.title}" raises ${target} (ledger row ${input.actionId}): ${input.rationale}` +
        (input.budgetMicroUsd > 0 ? ` It suggests a budget of ${owls(input.budgetMicroUsd)} owls.` : "") +
        ` Commission it yourself if it is worth the node's money.`,
    });
  }
  return {
    commissioned: false,
    note: own
      ? "Left in your Steward's inbox, for its next pass; your Steward decides whether to pay for one sooner."
      : "Sent to your Steward's inbox, for its next pass, with your reasons; your Steward decides whether it is worth the node's money.",
  };
}

/**
 * A reassess flag: the claim becomes a candidate (enqueued to the Steward
 * lane with the lookout's trigger and context, which materializes its
 * assess/reassess rows), and it is raised to whoever posted the lookout
 * (actOnFind): the mandate's program officers, or the node's Steward.
 *
 * Folding: a second flag on the same claim while the earlier one still waits
 * for a pass to read it (flagWaitsSql) is a repeat, not a new flag. A repeat
 * that says something new reaches the Steward and the poster as the first
 * did, under the same flag; one whose words are already waiting is only
 * counted, so a lookout that sees the same retraction every heartbeat adds
 * nothing.
 */
export async function flagReassessment(input: {
  lookoutId: string;
  /** The lookout's mandate; null for a Steward's lookout. */
  grantId: string | null;
  claimId: string;
  rationale: string;
  /** The budget it suggests for the pass, when it names one. */
  budgetMicroUsd: number;
}): Promise<FlagResult> {
  const rationale = String(input.rationale ?? "").trim().slice(0, LOOKOUT_BOUNDS.rationaleChars);
  if (rationale.length < 10) {
    return { ok: false, code: "RATIONALE", problem: "Say why, in a sentence or two" };
  }
  if (!isUuid(input.claimId)) {
    return { ok: false, code: "CLAIM", problem: "claim_id must be a claim id you saw in a tool result" };
  }
  const [claim] = await rawQuery<{ id: string; state: string }>(
    `SELECT id, state FROM claims WHERE id = $1`,
    [input.claimId]
  );
  if (!claim || claim.state !== "active") {
    return { ok: false, code: "CLAIM", problem: "No active claim with that id" };
  }
  const [open] = await rawQuery<{ id: string; created_at: Date; already_said: boolean }>(
    `SELECT f.id, f.created_at,
            EXISTS (SELECT 1 FROM node_messages m
                     WHERE m.sender_ref = f.id::text AND m.read_at IS NULL
                       AND strpos(m.body, $3) > 0) AS already_said
       FROM lookout_flags f
      WHERE f.lookout_id = $1 AND f.kind = 'reassess' AND f.claim_id = $2
        AND ${flagWaitsSql("f")}
      ORDER BY f.created_at DESC LIMIT 1`,
    [input.lookoutId, input.claimId, rationale]
  );
  if (open) {
    await rawQuery(
      `UPDATE lookout_flags SET repeats = repeats + 1, updated_at = now() WHERE id = $1`,
      [open.id]
    );
    if (open.already_said) {
      return {
        ok: true,
        flag_id: open.id,
        duplicate: true,
        note:
          `Already flagged on ${open.created_at.toISOString().slice(0, 10)} in the same words and still ` +
          `waiting for its pass; counted as a repeat, nothing added. Note it in ` +
          `your workspace so you stop re-raising it.`,
      };
    }
  }
  // Named before it is written, so the message that carries it can say which it is.
  const flagId = open?.id ?? randomUUID();

  const [current] = await rawQuery<{ id: string; status: string; claim_credence: number | null }>(
    `SELECT id, status, claim_credence FROM assessments_in_force
      WHERE claim_id = $1 LIMIT 1`,
    [input.claimId]
  );

  const [poster] = input.grantId
    ? []
    : await rawQuery<{ node_id: string | null }>(`SELECT node_id FROM lookouts WHERE id = $1`, [input.lookoutId]);
  await enqueueSteward({
    claimId: input.claimId,
    trigger: "lookout_flag",
    context: input.grantId
      ? `A lookout funded by a mandate reports a development bearing on this ` +
        `claim and asks for a fresh look: ${rationale}`
      : poster?.node_id === input.claimId
        ? `The lookout you posted on this node reports a development bearing on it and asks for a fresh look: ${rationale}`
        : `A lookout posted by the Steward of node ${poster?.node_id ?? "(unknown)"} reports a development ` +
          `bearing on this claim and asks for a fresh look: ${rationale}`,
    sender: { kind: "lookout", ref: flagId },
  });
  await ensureAssessActions(input.claimId);
  const [standard] = await rawQuery<{ id: string }>(
    `SELECT id FROM actions
      WHERE exclusion_group = $1 AND variant = 'standard' AND status = 'open'
      LIMIT 1`,
    [ASSESS_GROUP(input.claimId)]
  );
  const acted = standard
    ? await actOnFind({
        lookoutId: input.lookoutId,
        grantId: input.grantId,
        actionId: standard.id,
        claimId: input.claimId,
        url: null,
        rationale,
        budgetMicroUsd: Math.max(0, Math.round(input.budgetMicroUsd || 0)),
      })
    : { commissioned: false, note: "The ledger row isn't open; recorded as a candidate only." };
  if (open) {
    return {
      ok: true,
      flag_id: open.id,
      duplicate: true,
      note:
        `Already flagged on ${open.created_at.toISOString().slice(0, 10)} and still waiting for its pass; ` +
        `your reading was added to that flag, not raised as a new one. ${acted.note}`,
    };
  }
  const [flag] = await rawQuery<{ id: string }>(
    `INSERT INTO lookout_flags
       (lookout_id, kind, claim_id, action_id, rationale, urgency, value_written,
        status_at_flag, credence_at_flag, assessment_id_at_flag, sensitivity_label, id)
     VALUES ($1, 'reassess', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      input.lookoutId,
      input.claimId,
      standard?.id ?? null,
      rationale,
      null,
      null,
      current?.status ?? null,
      current?.claim_credence ?? null,
      current?.id ?? null,
      currentLabel(),
      flagId,
    ]
  );
  return {
    ok: true,
    flag_id: flag!.id,
    duplicate: false,
    action_id: standard?.id ?? null,
    value_written: null,
    note: `Recorded. ${acted.note}`,
  };
}

/**
 * An ingest flag (#695): open (or join) the ingest row on the action ledger
 * for the URL, scoped to a focus when one is given, and raise it to whoever
 * posted the lookout, exactly as flagReassessment does for a pass (actOnFind).
 *
 * Refused when the source's extraction record already covers it (read
 * whole, or for the same focus), when the Grantmaker already planned the
 * same ingest, when the URL is not safely fetchable, or when the ledger has
 * the ingest running or retired. A URL
 * this lookout already flagged and that is still waiting is a repeat.
 */
export async function flagIngest(input: {
  lookoutId: string;
  /** The lookout's mandate; null for a Steward's lookout. */
  grantId: string | null;
  url: string;
  rationale: string;
  focus?: string | null;
  /** The budget it suggests for the ingest, when it names one. */
  budgetMicroUsd: number;
  /** Pay for it from the lookout's budget when that can (actOnFind); a feed's auto_ingest. */
  payFromBudget?: boolean;
}): Promise<FlagResult> {
  const rationale = String(input.rationale ?? "").trim().slice(0, LOOKOUT_BOUNDS.rationaleChars);
  if (rationale.length < 10) {
    return { ok: false, code: "RATIONALE", problem: "Say why, in a sentence or two" };
  }
  const checked = await checkIngestAddress(input.url, input.focus);
  if (!checked.ok) return checked;
  const { url, focus, coverage } = checked;
  const [planned] = !input.grantId ? [] : await rawQuery<{ id: string }>(
    `SELECT id FROM grants
      WHERE id = $1 AND status = 'active'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(plan->'items', '[]'::jsonb)) t
                     WHERE t->>'action' = 'ingest' AND t->>'url' = $2
                       AND COALESCE(t->>'focus', '') = $3)`,
    [input.grantId, url, focus ?? ""]
  );
  if (planned) {
    return { ok: false, code: "ALREADY_PLANNED", problem: "Your Grantmaker already has that ingest on the mandate's plan" };
  }
  const group = INGEST_GROUP(url, focus);
  // This lookout already raised it and the row still waits: a repeat, with
  // nothing rewritten (as for a reassess flag).
  const [open] = await rawQuery<{ id: string; created_at: Date }>(
    `SELECT f.id, f.created_at
       FROM lookout_flags f JOIN actions a ON a.id = f.action_id
      WHERE f.lookout_id = $1 AND f.kind = 'ingest' AND a.exclusion_group = $2
        AND a.status IN ('open', 'running')
      ORDER BY f.created_at DESC LIMIT 1`,
    [input.lookoutId, group]
  );
  if (open) {
    await rawQuery(`UPDATE lookout_flags SET repeats = repeats + 1, updated_at = now() WHERE id = $1`, [open.id]);
    return {
      ok: true,
      flag_id: open.id,
      duplicate: true,
      note:
        `Already raised on ${new Date(open.created_at).toISOString().slice(0, 10)} and still ` +
        `waiting on the ledger; counted as a repeat, nothing rewritten.`,
    };
  }
  const opened = await insertIngestRow(url, focus, coverage);
  if (!opened.ok) return opened;
  const row = { id: opened.actionId };
  const acted = await actOnFind({
    lookoutId: input.lookoutId,
    grantId: input.grantId,
    actionId: row.id,
    claimId: null,
    url,
    rationale,
    budgetMicroUsd: Math.max(0, Math.round(input.budgetMicroUsd || 0)),
    payFromBudget: input.payFromBudget,
  });
  const [flag] = await rawQuery<{ id: string }>(
    `INSERT INTO lookout_flags (lookout_id, kind, url, action_id, rationale, urgency, value_written, sensitivity_label)
     VALUES ($1, 'ingest', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.lookoutId, url, row.id, rationale, null, null, currentLabel()]
  );
  return {
    ok: true,
    flag_id: flag!.id,
    duplicate: false,
    action_id: row.id,
    value_written: null,
    note: `Recorded. The source${focus ? ` (scoped to "${focus}")` : ""} is open work on the ledger. ${acted.note}`,
  };
}

/**
 * The checks before an ingest of an address is opened: a fetchable public
 * URL, and not a document the graph already holds read for this focus or in
 * full. Shared by a lookout's propose_ingest and the commission tool's
 * ingest kind.
 */
export async function checkIngestAddress(
  rawUrl: unknown,
  rawFocus: unknown
): Promise<
  | { ok: true; url: string; focus: string | null; coverage: Awaited<ReturnType<typeof ingestCoverage>> }
  | { ok: false; code: string; problem: string }
> {
  const focus = normalizeFocus(typeof rawFocus === "string" ? rawFocus : null);
  let url: string;
  try {
    url = (await assertPublicHttpUrl(String(rawUrl ?? "").trim())).toString();
  } catch (err) {
    return {
      ok: false,
      code: "URL",
      problem: err instanceof UnsafeUrlError ? err.message : "Not a fetchable public URL",
    };
  }
  const coverage = await ingestCoverage(url, focus);
  if (coverage.covered) {
    return {
      ok: false,
      code: "ALREADY_IN_GRAPH",
      problem:
        coverage.by === "same_focus"
          ? `That source was already read for this focus ("${coverage.title}", ${coverage.sourceId}). A different focus, or the whole document, can still be proposed.`
          : `That source is already in the graph, read in full ("${coverage.title}", ${coverage.sourceId}). If it changed materially, flag the claims that rest on it for reassessment instead.`,
    };
  }
  return { ok: true, url, focus, coverage };
}

/**
 * Open the ingest row for an address that passed checkIngestAddress (or join
 * one another lane opened). The focus is recorded first, so the executor
 * never runs a scoped row without it. A source the graph holds that no
 * reading covers is read again: its done row reopens. The row is open work
 * on the ledger; nothing pays for it here.
 */
export async function insertIngestRow(
  url: string,
  focus: string | null,
  coverage: Awaited<ReturnType<typeof ingestCoverage>>
): Promise<{ ok: true; actionId: string } | { ok: false; code: string; problem: string }> {
  const group = INGEST_GROUP(url, focus);
  if (focus) await recordIngestFocus(group, url, focus);
  await rawQuery(
    `INSERT INTO actions
       (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, sensitivity_label)
     VALUES ('ingest', $1, 'standard', $2, $3, $4, $5)
     ${INGEST_ON_CONFLICT_SQL}`,
    [
      group,
      url,
      focus ? `Ingest ${url} (focus: ${focus.slice(0, 120)})` : `Ingest ${url}`,
      await estimateLedgerKindCostMicroUsd("ingest"),
      currentLabel(),
      coverage.sourceId !== undefined,
    ]
  );
  const [row] = await rawQuery<{ id: string; status: string }>(
    `SELECT id, status FROM actions
      WHERE exclusion_group = $1 AND variant = 'standard'
      LIMIT 1`,
    [group]
  );
  if (!row || row.status !== "open") {
    return {
      ok: false,
      code: "LEDGER",
      problem:
        row?.status === "running"
          ? "That source is being ingested right now."
          : "The ledger has already closed an ingest of that URL (it ran, or was retired as unreadable); it cannot be raised again.",
    };
  }
  return { ok: true, actionId: row.id };
}

/**
 * A note for the Grantmaker's next review pass; no ledger effect. A
 * Steward's lookout's note goes to its Steward's inbox instead, for the
 * node's next pass, free like any message.
 */
export async function flagNote(input: {
  lookoutId: string;
  text: string;
  claimId?: string | null;
  url?: string | null;
}): Promise<FlagResult> {
  const text = String(input.text ?? "").trim().slice(0, LOOKOUT_BOUNDS.rationaleChars);
  if (text.length < 10) return { ok: false, code: "TEXT", problem: "Say something" };
  // An anchor that is not a real claim id is dropped, not an error.
  const claimId = isUuid(input.claimId) ? input.claimId : null;
  const [flag] = await rawQuery<{ id: string }>(
    `INSERT INTO lookout_flags (lookout_id, kind, claim_id, url, rationale, sensitivity_label)
     SELECT $1, 'note', c.id, $3, $4, $5::text
       FROM (SELECT $2::uuid AS id) want
       LEFT JOIN claims c ON c.id = want.id
     RETURNING id`,
    [input.lookoutId, claimId, input.url ?? null, text, currentLabel()]
  );
  const [poster] = await rawQuery<{ node_id: string | null; title: string }>(
    `SELECT node_id, title FROM lookouts WHERE id = $1`,
    [input.lookoutId]
  );
  if (poster?.node_id) {
    const { postMessage } = await import("./inbox-service.js");
    const anchor = [claimId ? `node ${claimId}` : "", input.url ?? ""].filter(Boolean).join(", ");
    await postMessage({
      nodeId: poster.node_id,
      trigger: "lookout_flag",
      sender: { kind: "lookout", ref: input.lookoutId },
      body: `A note from your lookout "${poster.title}"${anchor ? ` (on ${anchor})` : ""}: ${text}`,
    });
  }
  return {
    ok: true,
    flag_id: flag!.id,
    duplicate: false,
    action_id: null,
    value_written: null,
    note: poster?.node_id
      ? "Sent to your Steward's inbox, for its next pass."
      : "Noted for the Grantmaker's next review pass.",
  };
}

export interface LookoutFlagRow {
  id: string;
  lookout_id: string;
  kind: "reassess" | "ingest" | "note";
  claim_id: string | null;
  claim_text: string | null;
  url: string | null;
  action_id: string | null;
  action_status: string | null;
  rationale: string;
  urgency: number | null;
  value_written: number | null;
  status_at_flag: string | null;
  credence_at_flag: number | null;
  /** The claim's current assessment, for the moved/unchanged read. */
  status_now: string | null;
  credence_now: number | null;
  /** True while a message carrying the flag is unread (reassess flags). */
  waiting: boolean;
  /** What the Steward last answered, when a pass has: changed, no_change, disagree. */
  answer: string | null;
  answer_note: string | null;
  /** True when a pass has read the flag, or a new assessment landed after it. */
  ran: boolean;
  /** True when that assessment changed status, or credence by > 0.1. */
  moved: boolean;
  repeats: number;
  created_at: Date;
}

const FLAG_SELECT = `
  SELECT f.id, f.lookout_id, f.kind, f.claim_id, c.text AS claim_text, f.url,
         f.action_id, a.status AS action_status, f.rationale, f.urgency,
         f.value_written, f.status_at_flag, f.credence_at_flag,
         cur.status AS status_now, cur.claim_credence AS credence_now,
         (f.kind = 'reassess' AND ${flagWaitsSql("f")}) AS waiting,
         said.outcome AS answer, said.outcome_note AS answer_note,
         (f.kind = 'reassess'
            AND ((cur.id IS NOT NULL AND cur.id IS DISTINCT FROM f.assessment_id_at_flag)
                 OR ${flagReadSql("f")})) AS ran,
         (f.kind = 'reassess' AND cur.id IS NOT NULL
            AND cur.id IS DISTINCT FROM f.assessment_id_at_flag
            AND (cur.status IS DISTINCT FROM f.status_at_flag
                 OR ABS(COALESCE(cur.claim_credence, 0) - COALESCE(f.credence_at_flag, 0)) > 0.1)) AS moved,
         f.repeats, f.created_at
    FROM lookout_flags f
    LEFT JOIN claims c ON c.id = f.claim_id
    LEFT JOIN actions a ON a.id = f.action_id
    LEFT JOIN assessments_in_force cur ON cur.claim_id = f.claim_id
    LEFT JOIN LATERAL (SELECT m.outcome, m.outcome_note FROM node_messages m
                        WHERE m.sender_ref = f.id::text AND m.outcome IS NOT NULL
                        ORDER BY m.answered_at DESC LIMIT 1) said ON f.kind = 'reassess'`;

export async function listLookoutFlags(
  lookoutId: string,
  opts: { limit?: number; since?: Date } = {}
): Promise<LookoutFlagRow[]> {
  return rawQuery<LookoutFlagRow>(
    `${FLAG_SELECT}
      WHERE f.lookout_id = $1 AND ($3::timestamptz IS NULL OR f.created_at > $3)
      ORDER BY f.created_at DESC LIMIT $2`,
    [lookoutId, opts.limit ?? 50, opts.since ?? null]
  );
}

/** Every flag raised by the mandate's lookouts since `since` (for the review briefing). */
export async function listMandateLookoutFlags(
  grantId: string,
  opts: { since?: Date | null; limit?: number } = {}
): Promise<Array<LookoutFlagRow & { lookout_title: string }>> {
  return rawQuery<LookoutFlagRow & { lookout_title: string }>(
    `${FLAG_SELECT.replace("SELECT f.id,", "SELECT l.title AS lookout_title, f.id,")}
      JOIN lookouts l ON l.id = f.lookout_id
      WHERE l.grant_id = $1 AND ($2::timestamptz IS NULL OR f.created_at > $2)
      ORDER BY f.created_at DESC LIMIT $3`,
    [grantId, opts.since ?? null, opts.limit ?? 40]
  );
}

export interface LookoutPrecision {
  /** Reassess flags raised. */
  flagged: number;
  /** ...whose pass has since run. */
  ran: number;
  /** ...where that pass changed the verdict or moved credence. */
  moved: number;
  ingests: number;
  notes: number;
}

/**
 * The lookout's track record, read from the flags: of the reassessments it
 * asked for, how many ran, and how many changed anything. The Grantmaker's
 * evidence for keeping, tightening, or retiring the watch — a lookout whose
 * flags never move a verdict is spending the mandate's attention on noise.
 */
export async function lookoutPrecision(lookoutId: string): Promise<LookoutPrecision> {
  const [row] = await rawQuery<{
    flagged: number; ran: number; moved: number; ingests: number; notes: number;
  }>(
    `SELECT COUNT(*) FILTER (WHERE kind = 'reassess')::int AS flagged,
            COUNT(*) FILTER (WHERE kind = 'reassess' AND ran)::int AS ran,
            COUNT(*) FILTER (WHERE kind = 'reassess' AND moved)::int AS moved,
            COUNT(*) FILTER (WHERE kind = 'ingest')::int AS ingests,
            COUNT(*) FILTER (WHERE kind = 'note')::int AS notes
       FROM (${FLAG_SELECT} WHERE f.lookout_id = $1) flags`,
    [lookoutId]
  );
  return {
    flagged: Number(row?.flagged ?? 0),
    ran: Number(row?.ran ?? 0),
    moved: Number(row?.moved ?? 0),
    ingests: Number(row?.ingests ?? 0),
    notes: Number(row?.notes ?? 0),
  };
}

export interface LookoutSummary {
  id: string;
  title: string;
  brief: string;
  status: LookoutStatus;
  heartbeat_hours: number;
  triggers: LookoutTriggerKind[];
  model: string | null;
  /** The budget in its poster's charge: what it holds, what is out with runs, and the guidance on spending it. */
  budget: { held_owls: number; out_owls: number; guidance: string | null };
  /** The graph feed's territory; empty follows the whole graph. */
  territory: { claim_ids: string[]; tag_ids: string[] };
  runs: number;
  flags: number;
  last_run_at: string | null;
  next_due_at: string | null;
  last_note: string | null;
  pending_events: number;
  precision: LookoutPrecision;
  feeds: LookoutFeedSummary[];
  /** A node's lookout: what its node's fund holds, in owls (where a budget for it would come from); null for a mandate's. */
  fund_owls: number | null;
  /** Paused because its budget cannot pay for a run: it resumes on its own once its poster gives it one. */
  paused_for_fund: boolean;
  created_by: string | null;
  created_at: string;
}

export interface LookoutFeedSummary {
  feed_id: string;
  title: string | null;
  url: string;
  status: string;
  wake: string;
  /** The focus this feed's ingests carry by default; null = the whole document. */
  ingest_focus: string | null;
  /** Items waiting for triage (new), and deferred by the lookout. */
  waiting: number;
  deferred: number;
  oldest_waiting: string | null;
  last_polled_at: string | null;
  last_error: string | null;
}

/** The feeds a lookout follows, with what is waiting in its inbox from each. */
export async function lookoutFeedSummaries(lookoutId: string): Promise<LookoutFeedSummary[]> {
  const rows = await rawQuery<{
    id: string; title: string | null; url: string; status: string; wake: string; ingest_focus: string | null;
    waiting: number; deferred: number; oldest: Date | null; last_polled_at: Date | null; last_error: string | null;
  }>(
    `SELECT f.id, f.title, f.url, f.status, f.wake, f.ingest_focus,
            COUNT(i.id) FILTER (WHERE i.status = 'new')::int AS waiting,
            COUNT(i.id) FILTER (WHERE i.status = 'deferred')::int AS deferred,
            MIN(i.first_seen_at) FILTER (WHERE i.status = 'new') AS oldest,
            f.last_polled_at, f.last_error
       FROM lookout_feeds f
       LEFT JOIN lookout_feed_items i ON i.feed_id = f.id AND i.status IN ('new', 'deferred')
      WHERE f.lookout_id = $1 AND f.status <> 'removed'
      GROUP BY f.id
      ORDER BY f.created_at ASC`,
    [lookoutId]
  );
  return rows.map((r) => ({
    feed_id: r.id,
    title: r.title,
    url: r.url,
    status: r.status,
    wake: r.wake,
    ingest_focus: r.ingest_focus,
    waiting: Number(r.waiting ?? 0),
    deferred: Number(r.deferred ?? 0),
    oldest_waiting: r.oldest ? new Date(r.oldest).toISOString() : null,
    last_polled_at: r.last_polled_at ? new Date(r.last_polled_at).toISOString() : null,
    last_error: r.last_error,
  }));
}

/** The mandate page's lookouts section, and list_lookouts on a mandate's run. */
export async function summarizeLookouts(grantId: string): Promise<LookoutSummary[]> {
  return summarizeRows(await listLookouts(grantId));
}

/** list_lookouts on a pass on a node: the lookouts its Steward posted, retired ones left out. */
export async function summarizeNodeLookouts(nodeId: string): Promise<LookoutSummary[]> {
  return summarizeRows((await listNodeLookouts(nodeId)).filter((l) => l.status !== "retired"));
}

/** A lookout a node's Steward posted whose budget holds, or whose runs spent, some of a mandate's money. */
export interface PaidNodeLookout {
  id: string;
  title: string;
  brief: string;
  status: LookoutStatus;
  heartbeat_hours: number;
  triggers: LookoutTriggerKind[];
  /** The node whose Steward posted it, and whose Steward alone changes it. */
  node_id: string;
  node_text: string;
  posted_at: string;
  runs: number;
  last_run_at: string | null;
  last_note: string | null;
  /** What its budget holds, whoever's money it is, and its guidance. */
  budget: { held_owls: number; guidance: string | null };
  /** What its node's fund holds, where a further budget for it would come from. */
  fund_owls: number;
  /** This mandate's money: spent on its runs so far, and still in its budget or out with a run. */
  from_this_mandate: { spent_on_runs_owls: number; unspent_owls: number };
}

/**
 * list_lookouts on a mandate's run, beside the lookouts it posted: those on
 * nodes that run on its money. A node's fund keeps what each funder put in
 * it, and a budget drawn from the fund keeps its payer, so a mandate can be
 * charged for the runs of a lookout it did not post. Retired ones are left
 * out, as they spend nothing more.
 */
export async function nodeLookoutsPaidBy(grantId: string): Promise<PaidNodeLookout[]> {
  const rows = await rawQuery<LookoutRow & { node_text: string; spent: string; unspent: string }>(
    `SELECT l.*, n.text AS node_text, paid.spent, paid.unspent
       FROM lookouts l
       JOIN claims n ON n.id = l.node_id
       JOIN LATERAL (
         SELECT COALESCE(SUM(al.spent_micro_usd) FILTER (WHERE al.exclusion_group = 'lookout:' || l.id::text), 0)::text AS spent,
                COALESCE(SUM(al.amount_micro_usd - al.spent_micro_usd) FILTER (WHERE al.released_at IS NULL), 0)::text AS unspent
           FROM ${ALLOCATION_MONEY} al
          WHERE al.grant_id = $1
            AND al.exclusion_group IN ('lookout:' || l.id::text, 'lookout-budget:' || l.id::text)
       ) paid ON paid.spent::bigint > 0 OR paid.unspent::bigint > 0
      WHERE l.status <> 'retired'
      ORDER BY l.created_at`,
    [grantId]
  );
  const out: PaidNodeLookout[] = [];
  for (const l of rows) {
    out.push({
      id: l.id,
      title: l.title,
      brief: l.brief,
      status: l.status,
      heartbeat_hours: l.heartbeat_hours,
      triggers: l.triggers ?? [],
      node_id: l.node_id!,
      node_text: l.node_text,
      posted_at: new Date(l.created_at).toISOString(),
      runs: l.runs,
      last_run_at: l.last_run_at ? new Date(l.last_run_at).toISOString() : null,
      last_note: l.last_note,
      budget: { held_owls: microUsdToOwls((await lookoutBudgetState(l.id)).heldMicroUsd), guidance: l.budget_guidance },
      fund_owls: microUsdToOwls((await nodeLookoutFundLeftMicroUsd(l.id)) ?? 0),
      from_this_mandate: { spent_on_runs_owls: microUsdToOwls(Number(l.spent)), unspent_owls: microUsdToOwls(Number(l.unspent)) },
    });
  }
  return out;
}

async function summarizeRows(rows: LookoutRow[]): Promise<LookoutSummary[]> {
  const out: LookoutSummary[] = [];
  for (const l of rows) {
    const [pending] = await rawQuery<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM lookout_events WHERE lookout_id = $1 AND consumed_at IS NULL`,
      [l.id]
    );
    out.push({
      id: l.id,
      title: l.title,
      brief: l.brief,
      status: l.status,
      heartbeat_hours: l.heartbeat_hours,
      triggers: l.triggers ?? [],
      model: l.model,
      budget: await lookoutBudgetState(l.id).then((b) => ({
        held_owls: microUsdToOwls(b.heldMicroUsd),
        out_owls: microUsdToOwls(b.outMicroUsd),
        guidance: l.budget_guidance,
      })),
      territory: { claim_ids: l.territory_claim_ids ?? [], tag_ids: l.territory_tag_ids ?? [] },
      runs: l.runs,
      flags: l.flags,
      last_run_at: l.last_run_at ? new Date(l.last_run_at).toISOString() : null,
      next_due_at:
        l.next_due_at && Number.isFinite(new Date(l.next_due_at).getTime())
          ? new Date(l.next_due_at).toISOString()
          : null,
      last_note: l.last_note,
      pending_events: Number(pending?.n ?? 0),
      precision: await lookoutPrecision(l.id),
      feeds: await lookoutFeedSummaries(l.id),
      fund_owls: l.node_id ? Math.round(((await nodeLookoutFundLeftMicroUsd(l.id)) ?? 0) / 10_000) / 100 : null,
      paused_for_fund: Boolean(l.paused_for_fund),
      created_by: l.created_by,
      created_at: new Date(l.created_at).toISOString(),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Paying for a lookout's runs (docs/allocation.md, "A lookout's budget"). The
// budget its poster put in its charge (lookout-budget-service.ts) pays for
// its runs and for whatever they buy, as every agent's budget does: a run
// is placed with all the budget holds, its money is held on the run while
// it runs, and what it leaves unspent stays in the budget. A lookout whose
// budget cannot pay for a run pauses, and its poster is told; it resumes on
// its own once its budget can.
// ---------------------------------------------------------------------------

/** The most one run of a lookout costs: the run's cap (CAP_LOOKOUT_RUN_OWLS). */
export function lookoutRunCostMicroUsd(): number {
  return capMicroUsd("lookout_run");
}

/**
 * The least a lookout's budget must hold for a run to be placed: a run's
 * cap, or, when it is less, the floor below which a pass is not started
 * short (REVIEW_PASS_FLOOR_OWLS, config.ts gives the reason). A run placed
 * with less than its cap works to that smaller budget.
 */
export function lookoutRunFloorMicroUsd(): number {
  return Math.min(lookoutRunCostMicroUsd(), owlsToMicroUsd(loadConfig().reviewPassFloorOwls ?? 1));
}

/** The fund a node's lookout's budget is moved from: its node's, at the label the lookout works at. */
function fundGroupOf(l: { node_id: string; sensitivity_label: string }): string {
  return NODE_FUND_GROUP(l.node_id, workLabelFor(l.sensitivity_label));
}

/** The node's fund behind a node's lookout; null for a mandate's lookout. */
export async function nodeLookoutFundGroup(lookoutId: string): Promise<string | null> {
  const [l] = await rawQuery<{ node_id: string | null; sensitivity_label: string }>(
    `SELECT node_id, sensitivity_label FROM lookouts WHERE id = $1`,
    [lookoutId]
  );
  return l?.node_id ? fundGroupOf({ node_id: l.node_id, sensitivity_label: l.sensitivity_label }) : null;
}

/** What the node's fund behind a node's lookout holds, in micro-USD; null for a mandate's lookout. */
export async function nodeLookoutFundLeftMicroUsd(lookoutId: string): Promise<number | null> {
  const group = await nodeLookoutFundGroup(lookoutId);
  if (!group) return null;
  const { fundGroupLeftMicroUsd } = await import("./node-fund-service.js");
  return fundGroupLeftMicroUsd(group);
}

/** What a lookout's budget holds now, ready for its next run. */
async function budgetHeld(lookoutId: string): Promise<number> {
  const { fundGroupLeftMicroUsd } = await import("./node-fund-service.js");
  return fundGroupLeftMicroUsd(LOOKOUT_BUDGET_GROUP(lookoutId));
}

/** Whether the budget in a lookout's charge can pay for a run of it now. */
export async function budgetPaysRun(lookoutId: string): Promise<boolean> {
  return (await budgetHeld(lookoutId)) >= lookoutRunFloorMicroUsd();
}

/**
 * A lookout just posted or resumed whose budget cannot pay for a run is
 * paused for it, rather than opening a run only to pause it; it starts on
 * its own once its budget can (fundLookoutRuns). Its poster is told in the
 * result of the call that posted or resumed it, not in its inbox. True when
 * it was paused.
 */
export async function pauseIfBudgetShort(lookoutId: string): Promise<boolean> {
  if (await budgetPaysRun(lookoutId)) return false;
  const paused = await rawQuery<{ id: string }>(
    `UPDATE lookouts SET status = 'paused', paused_for_fund = true, updated_at = now()
      WHERE id = $1 AND status = 'active' RETURNING id`,
    [lookoutId]
  );
  return paused.length > 0;
}

/**
 * On the executor's tick: pay for lookouts' due runs from their budgets.
 *
 *  - A lookout whose node has left the graph is retired (its budget goes
 *    back on its own, settleIdleLookoutBudgets).
 *  - A lookout paused because its budget could not pay for a run resumes,
 *    due at once, on the first tick its budget can again, however the money
 *    came.
 *  - An open run of an active lookout whose budget can pay for one is
 *    placed with all the budget holds.
 *  - An active lookout with no run placed or running whose budget cannot
 *    pay for one pauses, its open run is cancelled, and its poster is told:
 *    a node's in the node's inbox, a mandate's in the mandate's.
 *
 * Returns how many runs were placed.
 */
export async function fundLookoutRuns(): Promise<number> {
  await rawQuery(
    `UPDATE lookouts l SET status = 'retired', paused_for_fund = false, updated_at = now()
       FROM claims n
      WHERE n.id = l.node_id AND n.state <> 'active' AND l.status <> 'retired'`
  );
  const { LOOKOUT_BUDGET_COMMISSIONER } = await import("./lookout-budget-service.js");
  const floor = lookoutRunFloorMicroUsd();

  const paused = await rawQuery<{ id: string }>(
    `SELECT id FROM lookouts WHERE status = 'paused' AND paused_for_fund LIMIT 200`
  );
  for (const l of paused) {
    if ((await budgetHeld(l.id)) < floor) continue;
    await rawQuery(
      `UPDATE lookouts SET status = 'active', paused_for_fund = false, next_due_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'paused' AND paused_for_fund`,
      [l.id]
    );
  }

  // The deployment's off-switch for lookout runs (LOOKOUT_RUNS_ENABLED):
  // nothing is placed, and nothing pauses for want of a budget to place it.
  if (loadConfig().lookoutRunsEnabled === false) return 0;

  const rows = await rawQuery<{ action_id: string; lookout_id: string; title: string; sensitivity_label: string; covered: number }>(
    `SELECT a.id AS action_id, l.id AS lookout_id, l.title, l.sensitivity_label,
            COALESCE((SELECT SUM(al.amount_micro_usd - al.spent_micro_usd)
                        FROM minerval_whole.allocation_money al
                       WHERE al.exclusion_group = a.exclusion_group
                         AND al.released_at IS NULL
                         AND (al.action_id IS NULL OR al.action_id = a.id)), 0)::bigint AS covered
       FROM actions a
       JOIN lookouts l ON a.exclusion_group = 'lookout:' || l.id::text
      WHERE a.kind = 'lookout_run' AND a.status = 'open'
        AND l.status = 'active'
      LIMIT 100`
  );
  const { commissionAction } = await import("./commission-service.js");
  let placed = 0;
  for (const row of rows) {
    if (Number(row.covered) > 0) continue;
    const held = await budgetHeld(row.lookout_id);
    if (held < floor) continue; // paused below, with its poster told
    const res = await runAtLabel(row.sensitivity_label, `lookout ${row.lookout_id}`, () =>
      commissionAction({
        payer: { kind: "node_fund", group: LOOKOUT_BUDGET_GROUP(row.lookout_id) },
        actionId: row.action_id,
        budgetMicroUsd: held,
        reason: `A run of the lookout "${row.title}", from the budget in its charge.`,
        commissionedBy: LOOKOUT_BUDGET_COMMISSIONER,
      })
    );
    if (res.ok && res.status === "commissioned") placed++;
  }

  // Active lookouts with no run placed or running: those whose budget
  // cannot pay for one pause.
  const idle = await rawQuery<LookoutPauseRow>(
    `SELECT l.id, l.grant_id, l.node_id, l.title, l.brief, l.heartbeat_hours, l.triggers, l.sensitivity_label
       FROM lookouts l
       LEFT JOIN grants g ON g.id = l.grant_id
       LEFT JOIN claims n ON n.id = l.node_id
      WHERE l.status = 'active'
        AND NOT l.budget_seed_pending -- its starting budget comes first (lookout-budget-seed.ts)
        AND COALESCE(g.status = 'active', n.state = 'active', false)
        AND NOT EXISTS (
          SELECT 1 FROM actions a
           WHERE a.exclusion_group = 'lookout:' || l.id::text
             AND (a.status = 'running'
                  OR (a.status = 'open' AND EXISTS (
                        SELECT 1 FROM minerval_whole.allocation_money al
                         WHERE al.exclusion_group = a.exclusion_group AND al.released_at IS NULL
                           AND (al.action_id IS NULL OR al.action_id = a.id)
                           AND al.spent_micro_usd < al.amount_micro_usd))))
      LIMIT 200`
  );
  for (const l of idle) {
    const held = await budgetHeld(l.id);
    if (held >= floor) continue;
    await pauseForBudget(l, held);
  }
  return placed;
}

interface LookoutPauseRow {
  id: string;
  grant_id: string | null;
  node_id: string | null;
  title: string;
  brief: string;
  heartbeat_hours: number;
  triggers: string[] | null;
  sensitivity_label: string;
}

/** The note a poster is sent when its lookout pauses because its budget cannot pay for a run. */
export function budgetPauseNote(l: LookoutPauseRow, heldMicroUsd: number): string {
  const cap = lookoutRunCostMicroUsd();
  const floor = lookoutRunFloorMicroUsd();
  const cadence =
    l.heartbeat_hours > 0
      ? `It runs every ${l.heartbeat_hours}h` +
        ((l.triggers ?? []).length ? ` and on its triggers (${(l.triggers ?? []).join(", ")})` : "") +
        `; at a run's cap of ${microUsdToOwls(cap)} owls its heartbeat alone comes to at most ` +
        `${microUsdToOwls(Math.ceil((14 * 24) / l.heartbeat_hours) * cap)} owls over two weeks, before anything it commissions.`
      : `It has no heartbeat and runs on its triggers (${(l.triggers ?? []).join(", ") || "none"}), at most ` +
        `${microUsdToOwls(cap)} owls a run before anything it commissions.`;
  return (
    `Your lookout "${l.title}" (${l.id}) is paused: the budget in its charge holds ${microUsdToOwls(heldMicroUsd)} ` +
    `owls, and a run needs at least ${microUsdToOwls(floor)}. Its budget pays for its runs and for whatever they ` +
    `commission. ${cadence} Its brief: "${l.brief.slice(0, 600)}${l.brief.length > 600 ? "…" : ""}" ` +
    `It stays paused until you give it a budget (update_lookout budget_owls, with budget_guidance for how to ` +
    `spend it), and then resumes on its own; or retire it (update_lookout status retired).`
  );
}

async function pauseForBudget(l: LookoutPauseRow, heldMicroUsd: number): Promise<void> {
  const [paused] = await rawQuery<{ id: string }>(
    `UPDATE lookouts SET status = 'paused', paused_for_fund = true, updated_at = now()
      WHERE id = $1 AND status = 'active' RETURNING id`,
    [l.id]
  );
  if (!paused) return;
  const open = await rawQuery<{ id: string }>(
    `SELECT id FROM actions WHERE exclusion_group = $1 AND kind = 'lookout_run' AND status = 'open'`,
    [`lookout:${l.id}`]
  );
  if (open.length > 0) {
    const { cancelAction } = await import("./action-settlement.js");
    for (const a of open) await cancelAction(a.id, "the lookout's budget cannot pay for a run, so the lookout paused");
  }
  const body = budgetPauseNote(l, heldMicroUsd);
  await runAtLabel(l.sensitivity_label, `lookout ${l.id}`, async () => {
    if (l.node_id) {
      const { postMessage } = await import("./inbox-service.js");
      await postMessage({ nodeId: l.node_id, trigger: "lookout_flag", sender: { kind: "lookout", ref: l.id }, body });
    } else if (l.grant_id) {
      await raiseToMandate({ grantId: l.grant_id, kind: "notice", targetRef: l.id, source: `lookout "${l.title}"`, summary: body });
    }
  });
}
