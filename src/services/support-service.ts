/**
 * Support: what the people who run a deployment may see of an account and
 * do for it (docs/support.md, #1272).
 *
 * A supporter holds the permission to support accounts (src/permissions.ts),
 * granted on the public graph only with the operator key. The role touches
 * accounts and money and never the graph's judgments: nothing here writes a
 * node, an assessment, a contribution's decision or an appeal's outcome.
 *
 * Reads. An account is found by email, sign-in identity, id, an API key's
 * prefix or its name, and read whole: its owls, purchases, paid work, keys
 * and tokens, contributions and organizations. Each is the facts of a row
 * (ids, status, money, times), never what the person wrote; the words of a
 * conversation open only through a request for help that shares them
 * (services/help-request-service.ts).
 *
 * Acts. Each takes a reason, writes one row to support_acts, and is shown to
 * the account it concerns. A supporter never acts on their own account.
 *
 *  - Correct the balance: return owls against one debit on the account's
 *    ledger, never more than is still out on it. Refunds only: a correction
 *    is never free-standing. One supporter's correction is held to
 *    SUPPORT_ACT_MAX_OWLS, and what they return in 24 hours to
 *    SUPPORT_DAY_MAX_OWLS; above either the operator key does it, which is
 *    held outside the web deployment (docs/accounts.md, "The operator key").
 *  - Release a stuck job or order: cancel it and return its escrow, as its
 *    owner could. The owls were the account's, so no ceiling applies.
 *  - Credit a purchase: only when Stripe says the session was paid, for this
 *    account, and the ledger has no row for it. No ceiling: Stripe is the
 *    record of the money.
 *  - Revoke an API key or an OAuth grant.
 *  - Hold the account's spending and contributing, and lift the hold.
 */
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { loadConfig } from "../config.js";
import { membersOnly } from "../permissions.js";
import { listOwlLedger, OWL_REASONS, getOwlBalanceMicroUsd } from "./owl-ledger-service.js";
import { microUsdToOwls, owlsToMicroUsd } from "./owl.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The acts a supporter or the operator key performs, by the name support_acts keeps. */
export const SUPPORT_ACTS = {
  balance_corrected: "Returned owls against an entry on the ledger",
  job_released: "Released a funded job and returned its escrow",
  order_released: "Cancelled an assessment order",
  purchase_fulfilled: "Credited a purchase Stripe says was paid",
  api_key_revoked: "Revoked an API key",
  oauth_grant_revoked: "Revoked an app's access",
  spending_held: "Held the account's spending and contributing",
  spending_hold_lifted: "Lifted the hold on the account's spending",
  shared_content_read: "Read a conversation shared in a request for help",
} as const;

export type SupportAct = keyof typeof SUPPORT_ACTS;

/**
 * How a supporter's act or message was made: at the desk, or by an agent
 * holding the supporter's credential (docs/support.md, "Agents at the
 * desk"). The person it concerns is told which.
 */
export const MADE_THROUGH = ["page", "api_key", "mcp_client", "assistant"] as const;
export type MadeThrough = (typeof MADE_THROUGH)[number];

/** A request's way of acting (server/plugins/auth.ts, howRequestActs) as support records it. */
export function madeThroughOf(how: string): MadeThrough {
  // A credential that is not a page is one an agent can hold; one this list
  // does not name is recorded as a key, never as the person at the desk.
  return (MADE_THROUGH as readonly string[]).includes(how) ? (how as MadeThrough) : "api_key";
}

/** What the person is told of how it was made, after the supporter's name. */
export function agentNote(through: string | null): string | null {
  switch (through) {
    case "api_key":
      return "an agent, with an API key";
    case "mcp_client":
      return "an agent, through an MCP client";
    case "assistant":
      return "the Assistant";
    default:
      return null;
  }
}

/**
 * Who acts: a supporter (an account, at the desk or through an agent holding
 * their credential), or the operator key, which names nobody.
 */
export type SupportActor = { kind: "supporter"; id: string; through: MadeThrough } | { kind: "operator" };

export const SUPPORT_REASON_MAX_CHARS = 2000;

type Result<T, C extends string> = { ok: true; value: T } | { ok: false; code: C; message: string };

function fail<C extends string>(code: C, message: string): { ok: false; code: C; message: string } {
  return { ok: false, code, message };
}

/**
 * A supporter reads an account's rows whatever label they carry, as the
 * facts of each row: on a members-only deployment that holds several
 * labels, the account's work may be at labels the supporter does not read.
 * Nothing read here is written anywhere but the reply and support_acts, and
 * no row's text is returned, only its ids, status, money and times.
 */
function seeAccount<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemClearance(
    "A supporter reads the facts of an account's rows (ids, status, money, times) at every label, and none of their text.",
    fn
  );
}

/**
 * A supporter cancels an account's job or order whatever label it is at, as
 * its owner could. The cancel writes the row's status, its mandate's, and the
 * account's refund on the owl ledger, and nothing else.
 */
function releaseAsOwner<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemClearance(
    "A supporter cancels an account's job or order at whatever label it is, as its owner could: the row's status and the refund, nothing else.",
    fn
  );
}

// ---- finding an account ----------------------------------------------------

export interface FoundAccount {
  id: string;
  display_name: string;
  email: string | null;
  external_id: string | null;
  kind: string;
  created_at: Date;
  spending_held: boolean;
  matched_by: string;
}

/**
 * Find accounts by what a person writing for help is likely to give: an
 * email, a sign-in identity, an account id, an API key's prefix (epk_...),
 * or part of a display name. Exact matches first; at most 20.
 */
export async function findAccounts(q: string): Promise<FoundAccount[]> {
  const term = q.trim();
  if (term.length === 0) return [];
  const cols = `c.id, c.display_name, c.email, c.external_id, c.kind, c.created_at,
                (c.spending_held_at IS NOT NULL) AS spending_held`;
  const found: FoundAccount[] = [];
  const seen = new Set<string>();
  const add = (rows: Omit<FoundAccount, "matched_by">[], by: string) => {
    for (const r of rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      found.push({ ...r, matched_by: by });
    }
  };
  if (UUID_RE.test(term)) {
    add(await rawQuery(`SELECT ${cols} FROM contributors c WHERE c.id = $1`, [term]), "id");
  }
  add(await rawQuery(`SELECT ${cols} FROM contributors c WHERE lower(c.email) = lower($1)`, [term]), "email");
  add(await rawQuery(`SELECT ${cols} FROM contributors c WHERE c.external_id = $1`, [term]), "sign_in_identity");
  if (/^epk_/i.test(term) && term.length >= 8) {
    add(
      await rawQuery(
        `SELECT DISTINCT ${cols} FROM api_keys k JOIN contributors c ON c.id = k.user_id
          WHERE k.key_prefix LIKE $1 || '%' OR $1 LIKE k.key_prefix || '%'
          LIMIT 20`,
        [term]
      ),
      "api_key_prefix"
    );
  }
  if (found.length < 20 && term.length >= 3) {
    const escaped = term.replace(/[\\%_]/g, (c) => `\\${c}`);
    add(
      await rawQuery(
        `SELECT ${cols} FROM contributors c
          WHERE c.display_name ILIKE '%' || $1 || '%' OR c.email ILIKE '%' || $1 || '%'
          ORDER BY c.last_active_at DESC
          LIMIT $2`,
        [escaped, 20 - found.length]
      ),
      "name_or_email"
    );
  }
  return found.slice(0, 20);
}

// ---- reading an account ----------------------------------------------------

export interface AccountOverview {
  id: string;
  display_name: string;
  email: string | null;
  external_id: string | null;
  kind: string;
  created_at: Date;
  last_active_at: Date;
  owl_balance: number;
  owl_balance_micro_usd: number;
  escrow_held_micro_usd: number;
  spending_hold: { held_at: Date; reason: string | null } | null;
  standing: {
    reputation_score: number;
    contribution_standing: string;
    bad_faith_flags: number;
    contributions_accepted: number;
    contributions_rejected: number;
    is_suspended: boolean;
    suspension_reason: string | null;
    owls_earned: number;
  };
  organizations: Array<{ id: string; display_name: string; role: string; added_at: Date }>;
  open_help_requests: number;
}

export async function getAccountOverview(accountId: string): Promise<AccountOverview | null> {
  if (!UUID_RE.test(accountId)) return null;
  const [c] = await rawQuery<{
    id: string;
    display_name: string;
    email: string | null;
    external_id: string | null;
    kind: string;
    created_at: Date;
    last_active_at: Date;
    spending_held_at: Date | null;
    spending_hold_reason: string | null;
    reputation_score: number;
    contribution_standing: string;
    bad_faith_flags: number;
    contributions_accepted: number;
    contributions_rejected: number;
    is_suspended: boolean;
    suspension_reason: string | null;
    owls_earned_micro_usd: number;
  }>(`SELECT * FROM contributors WHERE id = $1`, [accountId]);
  if (!c) return null;
  const balance = await getOwlBalanceMicroUsd(accountId);
  const escrow = await seeAccount(() => escrowHeldMicroUsd(accountId));
  const organizations = await rawQuery<{ id: string; display_name: string; role: string; added_at: Date }>(
    `SELECT o.id, o.display_name, m.role, m.added_at
       FROM organization_members m JOIN contributors o ON o.id = m.organization_id
      WHERE m.account_id = $1 AND m.removed_at IS NULL
      ORDER BY m.added_at`,
    [accountId]
  );
  const [open] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM help_requests WHERE account_id = $1 AND status = 'open'`,
    [accountId]
  );
  return {
    id: c.id,
    display_name: c.display_name,
    email: c.email,
    external_id: c.external_id,
    kind: c.kind,
    created_at: c.created_at,
    last_active_at: c.last_active_at,
    owl_balance: microUsdToOwls(balance),
    owl_balance_micro_usd: balance,
    escrow_held_micro_usd: escrow,
    spending_hold: c.spending_held_at ? { held_at: c.spending_held_at, reason: c.spending_hold_reason } : null,
    standing: {
      reputation_score: Number(c.reputation_score),
      contribution_standing: c.contribution_standing,
      bad_faith_flags: c.bad_faith_flags,
      contributions_accepted: c.contributions_accepted,
      contributions_rejected: c.contributions_rejected,
      is_suspended: c.is_suspended,
      suspension_reason: c.suspension_reason,
      owls_earned: microUsdToOwls(Number(c.owls_earned_micro_usd)),
    },
    organizations,
    open_help_requests: open?.n ?? 0,
  };
}

/** What the account's open jobs still hold of its owls: each one's budget less its metered spend. */
async function escrowHeldMicroUsd(accountId: string): Promise<number> {
  const [row] = await rawQuery<{ held: string }>(
    `SELECT COALESCE(SUM(GREATEST(0, j.budget_micro_usd -
              COALESCE((SELECT SUM(u.cost_micro_usd) FROM llm_usage u WHERE u.job_id = j.id), 0))), 0)::bigint AS held
       FROM budget_jobs j
      WHERE j.user_id = $1 AND j.status IN ('running', 'paused_budget')`,
    [accountId]
  );
  return Number(row?.held ?? 0);
}

/**
 * What has been returned against one debit already, as the ledger tells it:
 * corrections made by support, the meter's settlement of the charge, and
 * the refunds and escrow returns that name the same order, contribution or
 * job. A correction may return at most the rest.
 */
async function returnedAgainst(
  q: Pick<TxQuery, "query">,
  entry: { id: string; user_id: string; reason: string; contribution_id: string | null; job_id: string | null }
): Promise<number> {
  const [row] = await q.query<{ returned: string }>(
    `SELECT (
        COALESCE((SELECT SUM(owls_micro_usd) FROM support_acts WHERE corrects_entry_id = $1), 0)
      + COALESCE((SELECT SUM(amount_micro_usd) FROM owl_ledger
                   WHERE user_id = $2 AND amount_micro_usd > 0
                     AND idempotency_key NOT LIKE 'support:%'
                     AND (idempotency_key = 'settle:' || $1::text
                          OR idempotency_key IN (SELECT 'settle:order:' || o.id::text FROM assessment_orders o WHERE o.charge_entry_id = $1)
                          OR idempotency_key IN (SELECT 'refund:order:' || o.id::text FROM assessment_orders o WHERE o.charge_entry_id = $1)
                          OR ($3::uuid IS NOT NULL AND contribution_id = $3 AND reason IN ('refund', 'meter_settlement'))
                          OR ($4::uuid IS NOT NULL AND $5 = 'escrow_hold' AND job_id = $4 AND reason = 'escrow_refund'))), 0)
      )::bigint AS returned`,
    [entry.id, entry.user_id, entry.contribution_id, entry.job_id, entry.reason]
  );
  return Number(row?.returned ?? 0);
}

export interface SupportLedgerEntry {
  id: string;
  amount_micro_usd: number;
  reason: string;
  op: string | null;
  claim_id: string | null;
  contribution_id: string | null;
  job_id: string | null;
  settles_entry_id: string | null;
  created_at: Date;
  /** For a debit, what is still out on it: the most a correction may return. Null for a credit. */
  correctable_micro_usd: number | null;
}

export async function accountLedger(
  accountId: string,
  opts: { limit?: number; offset?: number } = {}
): Promise<SupportLedgerEntry[]> {
  const entries = await listOwlLedger(accountId, Math.min(opts.limit ?? 100, 500), { offset: opts.offset });
  const out: SupportLedgerEntry[] = [];
  for (const e of entries) {
    let correctable: number | null = null;
    if (e.amountMicroUsd < 0) {
      const returned = await returnedAgainst({ query: rawQuery } as Pick<TxQuery, "query">, {
        id: e.id,
        user_id: accountId,
        reason: e.reason,
        contribution_id: e.contributionId,
        job_id: e.jobId,
      });
      correctable = Math.max(0, -e.amountMicroUsd - returned);
    }
    out.push({
      id: e.id,
      amount_micro_usd: e.amountMicroUsd,
      reason: e.reason,
      op: e.op,
      claim_id: e.claimId,
      contribution_id: e.contributionId,
      job_id: e.jobId,
      settles_entry_id: e.settlesEntryId,
      created_at: e.createdAt,
      correctable_micro_usd: correctable,
    });
  }
  return out;
}

export interface SupportPurchase {
  session_id: string | null;
  owls: number;
  price_cents: number | null;
  started_at: Date | null;
  credited: boolean;
  ledger_entry_id: string | null;
  credited_at: Date | null;
}

/**
 * The account's purchases: each Checkout Session it started, whether the
 * ledger credited it, and the purchase entries from before sessions were
 * kept. A session not credited may simply have been abandoned; retrying its
 * credit asks Stripe.
 */
export async function accountPurchases(accountId: string): Promise<SupportPurchase[]> {
  const sessions = await rawQuery<{
    id: string;
    owls: number;
    price_cents: number;
    created_at: Date;
    entry_id: string | null;
    credited_at: Date | null;
  }>(
    `SELECT s.id, s.owls, s.price_cents, s.created_at, l.id AS entry_id, l.created_at AS credited_at
       FROM checkout_sessions s
       LEFT JOIN owl_ledger l ON l.idempotency_key = 'stripe:' || s.id
      WHERE s.user_id = $1
      ORDER BY s.created_at DESC
      LIMIT 200`,
    [accountId]
  );
  const older = await rawQuery<{ id: string; amount_micro_usd: string; idempotency_key: string | null; created_at: Date }>(
    `SELECT l.id, l.amount_micro_usd, l.idempotency_key, l.created_at
       FROM owl_ledger l
      WHERE l.user_id = $1 AND l.reason = 'purchase'
        AND NOT EXISTS (SELECT 1 FROM checkout_sessions s WHERE l.idempotency_key = 'stripe:' || s.id)
      ORDER BY l.created_at DESC
      LIMIT 200`,
    [accountId]
  );
  return [
    ...sessions.map((s) => ({
      session_id: s.id,
      owls: s.owls,
      price_cents: s.price_cents,
      started_at: s.created_at,
      credited: s.entry_id !== null,
      ledger_entry_id: s.entry_id,
      credited_at: s.credited_at,
    })),
    ...older.map((l) => ({
      session_id: l.idempotency_key?.startsWith("stripe:") ? l.idempotency_key.slice("stripe:".length) : null,
      owls: microUsdToOwls(Number(l.amount_micro_usd)),
      price_cents: null,
      started_at: null,
      credited: true,
      ledger_entry_id: l.id,
      credited_at: l.created_at,
    })),
  ];
}

/**
 * The work the account paid for: orders, funded jobs, mandates and source
 * submissions, each with its status, what it was given and spent, and the
 * runs that did it (/runs/:id).
 */
export async function accountWork(accountId: string) {
  return seeAccount(async () => {
    const orders = await rawQuery<Record<string, unknown>>(
      `SELECT o.id, o.claim_id, o.status, o.price_micro_usd, (o.charge_entry_id IS NOT NULL) AS charged,
              o.created_at, o.started_at, o.completed_at, o.sensitivity_label AS label,
              COALESCE((SELECT array_agg(r.id ORDER BY r.started_at)
                          FROM agent_runs r
                         WHERE r.user_id = o.user_id AND r.claim_id = o.claim_id
                           AND o.started_at IS NOT NULL AND r.started_at >= o.started_at
                           AND (o.completed_at IS NULL OR r.started_at <= o.completed_at)), '{}') AS run_ids
         FROM assessment_orders o
        WHERE o.user_id = $1
        ORDER BY o.created_at DESC
        LIMIT 100`,
      [accountId]
    );
    const jobs = await rawQuery<Record<string, unknown>>(
      `SELECT j.id, j.kind, j.claim_id, j.status, j.budget_micro_usd,
              COALESCE((SELECT SUM(u.cost_micro_usd) FROM llm_usage u WHERE u.job_id = j.id), 0)::bigint AS spent_micro_usd,
              j.created_at, j.completed_at, j.sensitivity_label AS label,
              (SELECT g.id FROM grants g WHERE g.budget_job_id = j.id LIMIT 1) AS mandate_id,
              COALESCE((SELECT array_agg(r.id ORDER BY r.started_at DESC)
                          FROM (SELECT id, started_at FROM agent_runs WHERE job_id = j.id
                                 ORDER BY started_at DESC LIMIT 10) r), '{}') AS run_ids
         FROM budget_jobs j
        WHERE j.user_id = $1
        ORDER BY j.created_at DESC
        LIMIT 100`,
      [accountId]
    );
    const mandates = await rawQuery<Record<string, unknown>>(
      `SELECT g.id, ${membersOnly() ? "NULL::text" : "g.name"} AS name, g.status, g.budget_job_id, g.is_platform,
              g.created_at, g.updated_at, g.sensitivity_label AS label
         FROM grants g
        WHERE g.funder_user_id = $1
        ORDER BY g.created_at DESC
        LIMIT 100`,
      [accountId]
    );
    const sources = await rawQuery<Record<string, unknown>>(
      `SELECT c.id, c.contribution_type, c.review_status, c.source_id, c.submitted_at, c.sensitivity_label AS label
         FROM contributions c
        WHERE c.contributor_id = $1 AND c.contribution_type ILIKE '%source%'
        ORDER BY c.submitted_at DESC
        LIMIT 100`,
      [accountId]
    );
    return {
      orders: orders.map(numbersOf),
      budget_jobs: jobs.map((j) => {
        const row = numbersOf(j);
        return { ...row, remaining_micro_usd: Math.max(0, Number(row.budget_micro_usd) - Number(row.spent_micro_usd)) };
      }),
      mandates,
      source_submissions: sources,
    };
  });
}

/** Postgres bigints arrive as strings; money is read as numbers. */
function numbersOf(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const k of Object.keys(out)) if (k.endsWith("_micro_usd") && out[k] !== null) out[k] = Number(out[k]);
  return out;
}

/** The account's API keys and the apps it let in: when each was last used and what it cost. */
export async function accountCredentials(accountId: string) {
  const keys = await rawQuery<Record<string, unknown>>(
    `SELECT k.id, k.name, k.key_prefix, k.scope, k.acting_for, k.read_only, k.view_id, k.created_at, k.last_used_at, k.revoked_at,
            COALESCE((SELECT SUM(u.cost_micro_usd) FROM llm_usage u WHERE u.api_key_id = k.id), 0)::bigint AS cost_micro_usd
       FROM api_keys k
      WHERE k.user_id = $1
      ORDER BY k.created_at DESC`,
    [accountId]
  );
  const apps = await rawQuery<Record<string, unknown>>(
    `SELECT t.grant_id, cl.name AS client_name, min(t.created_at) AS created_at, max(t.last_used_at) AS last_used_at,
            bool_and(t.revoked_at IS NOT NULL) AS revoked
       FROM oauth_tokens t JOIN oauth_clients cl ON cl.id = t.client_id
      WHERE t.user_id = $1
      GROUP BY t.grant_id, cl.name
      ORDER BY min(t.created_at) DESC`,
    [accountId]
  );
  return { api_keys: keys.map(numbersOf), oauth_grants: apps };
}

/** The account's contributions and appeals, with their decisions. The decisions are the agents'; a supporter reads them. */
export async function accountContributions(accountId: string) {
  return seeAccount(async () => {
    const contributions = await rawQuery<Record<string, unknown>>(
      `SELECT c.id, c.contribution_type, c.claim_id, c.review_status, c.submitted_at, c.sensitivity_label AS label,
              (SELECT r.decision FROM contribution_reviews r
                WHERE r.contribution_id = c.id AND NOT r.superseded
                ORDER BY r.reviewed_at DESC LIMIT 1) AS decision
         FROM contributions c
        WHERE c.contributor_id = $1
        ORDER BY c.submitted_at DESC
        LIMIT 200`,
      [accountId]
    );
    const appeals = await rawQuery<Record<string, unknown>>(
      `SELECT a.id, a.contribution_id, a.status, a.submitted_at,
              (SELECT x.outcome FROM arbitration_results x WHERE x.appeal_id = a.id
                ORDER BY x.arbitrated_at DESC LIMIT 1) AS outcome
         FROM appeals a
        WHERE a.appellant_id = $1
        ORDER BY a.submitted_at DESC
        LIMIT 200`,
      [accountId]
    );
    return { contributions, appeals };
  });
}

// ---- the acts ---------------------------------------------------------------

export interface SupportActView {
  id: string;
  act: string;
  /** What the act was, in words. */
  what: string;
  reason: string;
  owls: number;
  owls_micro_usd: number;
  ledger_entry_id: string | null;
  corrects_entry_id: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  help_request_id: string | null;
  /** Who acted: the supporter's display name, or "the operator". */
  by: string;
  by_id: string | null;
  via: string;
  /** How a supporter's act was made: at the desk ("page") or by an agent; null for the operator key's. */
  made_through: string | null;
  /** True when an agent made it with the supporter's credential, not the supporter at the desk. */
  by_agent: boolean;
  /** Who made it, in the words the account is shown: "Rae Okafor", or "Rae Okafor (an agent, with an API key)". */
  by_label: string;
  created_at: Date;
}

function actView(r: {
  id: string;
  act: string;
  reason: string;
  owls_micro_usd: string | number;
  ledger_entry_id: string | null;
  corrects_entry_id: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  help_request_id: string | null;
  actor_id: string | null;
  actor_name: string | null;
  via: string;
  made_through: string | null;
  created_at: Date;
}): SupportActView {
  const micro = Number(r.owls_micro_usd);
  const by = r.via === "operator" ? "the operator" : (r.actor_name ?? "a supporter");
  const note = agentNote(r.made_through);
  return {
    id: r.id,
    act: r.act,
    what: SUPPORT_ACTS[r.act as SupportAct] ?? r.act,
    reason: r.reason,
    owls: microUsdToOwls(micro),
    owls_micro_usd: micro,
    ledger_entry_id: r.ledger_entry_id,
    corrects_entry_id: r.corrects_entry_id,
    subject_kind: r.subject_kind,
    subject_id: r.subject_id,
    help_request_id: r.help_request_id,
    by,
    by_id: r.actor_id,
    via: r.via,
    made_through: r.made_through,
    by_agent: note !== null,
    by_label: note ? `${by} (${note})` : by,
    created_at: r.created_at,
  };
}

/** Every act on one account, newest first: what the account itself is shown. */
export async function actsOnAccount(accountId: string, limit = 200): Promise<SupportActView[]> {
  const rows = await rawQuery<Parameters<typeof actView>[0]>(
    `SELECT a.*, c.display_name AS actor_name
       FROM support_acts a LEFT JOIN contributors c ON c.id = a.actor_id
      WHERE a.account_id = $1
      ORDER BY a.created_at DESC, a.id
      LIMIT $2`,
    [accountId, limit]
  );
  return rows.map(actView);
}

/** Write one act, in the caller's transaction. */
export async function recordSupportAct(
  tx: Pick<TxQuery, "query">,
  input: {
    id?: string;
    accountId: string;
    actor: SupportActor;
    act: SupportAct;
    reason: string;
    owlsMicroUsd?: number;
    ledgerEntryId?: string | null;
    correctsEntryId?: string | null;
    subjectKind?: string | null;
    subjectId?: string | null;
    helpRequestId?: string | null;
    detail?: Record<string, unknown>;
  }
): Promise<string> {
  const [row] = await tx.query<{ id: string }>(
    `INSERT INTO support_acts
       (id, account_id, actor_id, via, act, reason, owls_micro_usd, ledger_entry_id, corrects_entry_id,
        subject_kind, subject_id, help_request_id, detail, made_through)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      input.id ?? null,
      input.accountId,
      input.actor.kind === "supporter" ? input.actor.id : null,
      input.actor.kind,
      input.act,
      input.reason.trim(),
      Math.max(0, Math.round(input.owlsMicroUsd ?? 0)),
      input.ledgerEntryId ?? null,
      input.correctsEntryId ?? null,
      input.subjectKind ?? null,
      input.subjectId ?? null,
      input.helpRequestId ?? null,
      JSON.stringify(input.detail ?? {}),
      input.actor.kind === "supporter" ? input.actor.through : null,
    ]
  );
  return row!.id;
}

export async function getSupportAct(id: string): Promise<SupportActView | null> {
  const [row] = await rawQuery<Parameters<typeof actView>[0]>(
    `SELECT a.*, c.display_name AS actor_name
       FROM support_acts a LEFT JOIN contributors c ON c.id = a.actor_id
      WHERE a.id = $1`,
    [id]
  );
  return row ? actView(row) : null;
}

type ActCommon = {
  accountId: string;
  actor: SupportActor;
  reason: string;
  helpRequestId?: string | null;
};

type CommonFailure = "UNKNOWN_ACCOUNT" | "OWN_ACCOUNT" | "REASON_REQUIRED" | "UNKNOWN_HELP_REQUEST";

/** The checks every act shares. */
async function checkCommon(input: ActCommon): Promise<{ ok: false; code: CommonFailure; message: string } | null> {
  if (input.reason.trim().length === 0) {
    return fail("REASON_REQUIRED", "Every support act takes a reason, which the account is shown.");
  }
  if (input.reason.length > SUPPORT_REASON_MAX_CHARS) {
    return fail("REASON_REQUIRED", `A reason is at most ${SUPPORT_REASON_MAX_CHARS} characters.`);
  }
  if (!UUID_RE.test(input.accountId)) return fail("UNKNOWN_ACCOUNT", "No account has that id.");
  const [account] = await rawQuery(`SELECT 1 FROM contributors WHERE id = $1`, [input.accountId]);
  if (!account) return fail("UNKNOWN_ACCOUNT", "No account has that id.");
  if (input.actor.kind === "supporter" && input.actor.id === input.accountId) {
    return fail(
      "OWN_ACCOUNT",
      "A supporter does not act on their own account. Another supporter, or the operator key, can."
    );
  }
  if (input.helpRequestId) {
    const found = UUID_RE.test(input.helpRequestId)
      ? await rawQuery(`SELECT 1 FROM help_requests WHERE id = $1 AND account_id = $2`, [input.helpRequestId, input.accountId])
      : [];
    if (found.length === 0) return fail("UNKNOWN_HELP_REQUEST", "This account has no request for help with that id.");
  }
  return null;
}

export type CorrectionFailure =
  | CommonFailure
  | "UNKNOWN_ENTRY"
  | "NOT_A_DEBIT"
  | "INVALID_AMOUNT"
  | "EXCEEDS_ENTRY"
  | "OVER_ACT_CEILING"
  | "OVER_DAY_CEILING";

/** The ceilings a supporter's corrections are held to, and what they have returned in the last 24 hours. */
export async function supporterCeilings(actorId: string | null) {
  const config = loadConfig();
  let returnedToday = 0;
  if (actorId) {
    const [row] = await rawQuery<{ n: string }>(
      `SELECT COALESCE(SUM(owls_micro_usd), 0)::bigint AS n FROM support_acts
        WHERE actor_id = $1 AND act = 'balance_corrected' AND created_at > now() - interval '24 hours'`,
      [actorId]
    );
    returnedToday = Number(row?.n ?? 0);
  }
  const actMax = owlsToMicroUsd(config.supportActMaxOwls);
  const dayMax = owlsToMicroUsd(config.supportDayMaxOwls);
  return {
    act_max_owls: config.supportActMaxOwls,
    day_max_owls: config.supportDayMaxOwls,
    returned_last_24h_owls: microUsdToOwls(returnedToday),
    left_today_owls: microUsdToOwls(Math.max(0, dayMax - returnedToday)),
    act_max_micro_usd: actMax,
    day_max_micro_usd: dayMax,
    returned_last_24h_micro_usd: returnedToday,
  };
}

/**
 * Return owls against one debit on the account's ledger. The new entry is a
 * refund carrying the corrected entry's op, node, contribution and job, so
 * the account's history shows it beside what it corrects.
 */
export async function correctBalance(
  input: ActCommon & { entryId: string; owls: number }
): Promise<Result<SupportActView, CorrectionFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  const micro = owlsToMicroUsd(input.owls);
  if (!Number.isFinite(input.owls) || micro <= 0) {
    return fail("INVALID_AMOUNT", "A correction returns a positive number of owls.");
  }
  if (!UUID_RE.test(input.entryId)) return fail("UNKNOWN_ENTRY", "This account's ledger has no entry with that id.");

  const outcome = await withTransaction(async (tx): Promise<Result<string, CorrectionFailure>> => {
    // One correction at a time per entry, and per supporter for the day's sum.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('support-entry:' || $1, 0))`, [input.entryId]);
    if (input.actor.kind === "supporter") {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('support-day:' || $1, 0))`, [input.actor.id]);
    }
    const [entry] = await tx.query<{
      id: string;
      user_id: string;
      amount_micro_usd: string;
      reason: string;
      op: string | null;
      claim_id: string | null;
      contribution_id: string | null;
      job_id: string | null;
    }>(`SELECT * FROM owl_ledger WHERE id = $1 AND user_id = $2`, [input.entryId, input.accountId]);
    if (!entry) return fail("UNKNOWN_ENTRY", "This account's ledger has no entry with that id.");
    const amount = Number(entry.amount_micro_usd);
    if (amount >= 0) {
      return fail(
        "NOT_A_DEBIT",
        "A correction returns owls against a debit (a charge, an escrow hold, owls put toward work). This entry is a credit."
      );
    }
    const left = -amount - (await returnedAgainst(tx, entry));
    if (micro > left) {
      return fail(
        "EXCEEDS_ENTRY",
        `At most ${microUsdToOwls(Math.max(0, left))} owls are still out on this entry, after what was already returned against it.`
      );
    }
    if (input.actor.kind === "supporter") {
      const ceilings = await supporterCeilings(input.actor.id);
      if (micro > ceilings.act_max_micro_usd) {
        return fail(
          "OVER_ACT_CEILING",
          `One supporter's correction returns at most ${ceilings.act_max_owls} owls. A larger one is made with the operator key.`
        );
      }
      if (ceilings.returned_last_24h_micro_usd + micro > ceilings.day_max_micro_usd) {
        return fail(
          "OVER_DAY_CEILING",
          `A supporter returns at most ${ceilings.day_max_owls} owls in 24 hours, and ${ceilings.left_today_owls} are left. ` +
            "A larger correction is made with the operator key."
        );
      }
    }
    const [{ id: actId }] = (await tx.query<{ id: string }>(`SELECT gen_random_uuid() AS id`)) as [{ id: string }];
    const [written] = await tx.query<{ id: string }>(
      `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, op, claim_id, contribution_id, job_id, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        input.accountId,
        micro,
        OWL_REASONS.refund,
        entry.op,
        entry.claim_id,
        entry.contribution_id,
        entry.job_id,
        `support:${actId}`,
      ]
    );
    await recordSupportAct(tx, {
      id: actId,
      accountId: input.accountId,
      actor: input.actor,
      act: "balance_corrected",
      reason: input.reason,
      owlsMicroUsd: micro,
      ledgerEntryId: written!.id,
      correctsEntryId: entry.id,
      subjectKind: "ledger_entry",
      subjectId: entry.id,
      helpRequestId: input.helpRequestId ?? null,
    });
    return { ok: true, value: actId };
  });
  if (!outcome.ok) return outcome;
  return { ok: true, value: (await getSupportAct(outcome.value))! };
}

export type ReleaseFailure = CommonFailure | "NOT_FOUND" | "NOT_CANCELLABLE";

/**
 * Release a stuck funded job: cancel it and return what it still holds, as
 * its owner could. A job that backs a mandate cancels the mandate with it.
 */
export async function releaseJob(input: ActCommon & { jobId: string }): Promise<Result<SupportActView, ReleaseFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  if (!UUID_RE.test(input.jobId)) return fail("NOT_FOUND", "This account has no funded job with that id.");
  const outcome = await releaseAsOwner(async () => {
    const [mandate] = await rawQuery<{ id: string }>(
      `SELECT id FROM grants WHERE budget_job_id = $1 AND funder_user_id = $2`,
      [input.jobId, input.accountId]
    );
    if (mandate) {
      const { cancelGrant } = await import("./grant-service.js");
      const r = await cancelGrant({ grantId: mandate.id, funderUserId: input.accountId });
      return r.ok ? { ok: true as const, refunded: r.refundedMicroUsd, mandateId: mandate.id } : r;
    }
    const { cancelBudgetJob } = await import("./budget-job-service.js");
    const r = await cancelBudgetJob({ jobId: input.jobId, userId: input.accountId });
    return r.ok ? { ok: true as const, refunded: r.refundedMicroUsd, mandateId: null } : r;
  });
  if (!outcome.ok) {
    return fail(outcome.code === "NOT_FOUND" ? "NOT_FOUND" : "NOT_CANCELLABLE", outcome.message);
  }
  const actId = await withTransaction((tx) =>
    recordSupportAct(tx, {
      accountId: input.accountId,
      actor: input.actor,
      act: "job_released",
      reason: input.reason,
      owlsMicroUsd: outcome.refunded,
      subjectKind: "budget_job",
      subjectId: input.jobId,
      helpRequestId: input.helpRequestId ?? null,
      detail: outcome.mandateId ? { mandate_id: outcome.mandateId } : {},
    })
  );
  return { ok: true, value: (await getSupportAct(actId))! };
}

/** Cancel a pending order the account placed, returning its charge if it was taken. */
export async function releaseOrder(input: ActCommon & { orderId: string }): Promise<Result<SupportActView, ReleaseFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  if (!UUID_RE.test(input.orderId)) return fail("NOT_FOUND", "This account has no order with that id.");
  const outcome = await releaseAsOwner(async () => {
    const [order] = await rawQuery<{ price_micro_usd: string; charged: boolean }>(
      `SELECT price_micro_usd, (charge_entry_id IS NOT NULL) AS charged FROM assessment_orders WHERE id = $1 AND user_id = $2`,
      [input.orderId, input.accountId]
    );
    const { cancelOrder } = await import("./order-service.js");
    const r = await cancelOrder({ orderId: input.orderId, userId: input.accountId });
    return r.ok ? { ok: true as const, refunded: r.refunded ? Number(order?.price_micro_usd ?? 0) : 0 } : r;
  });
  if (!outcome.ok) return fail(outcome.code === "NOT_FOUND" ? "NOT_FOUND" : "NOT_CANCELLABLE", outcome.message);
  const actId = await withTransaction((tx) =>
    recordSupportAct(tx, {
      accountId: input.accountId,
      actor: input.actor,
      act: "order_released",
      reason: input.reason,
      owlsMicroUsd: outcome.refunded,
      subjectKind: "order",
      subjectId: input.orderId,
      helpRequestId: input.helpRequestId ?? null,
    })
  );
  return { ok: true, value: (await getSupportAct(actId))! };
}

export type FulfilFailure =
  | CommonFailure
  | "PAYMENTS_OFF"
  | "UNKNOWN_SESSION"
  | "NOT_PAID"
  | "NOT_THIS_ACCOUNT"
  | "NO_OWLS"
  | "ALREADY_CREDITED";

/**
 * Credit a purchase the webhook never credited: only when Stripe says the
 * session was paid, by this account, and the ledger has no row for it. The
 * credit is the one the webhook would have written, under the same key, so
 * a late webhook is a no-op.
 */
export async function fulfilPurchase(input: ActCommon & { sessionId: string }): Promise<Result<SupportActView, FulfilFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  const { stripeConfigured } = await import("./billing-service.js");
  if (!stripeConfigured()) return fail("PAYMENTS_OFF", "This deployment sells no owls through Stripe.");
  const sessionId = input.sessionId.trim();
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return fail("UNKNOWN_SESSION", "That is not a Stripe Checkout Session id (cs_...).");
  const [already] = await rawQuery(`SELECT 1 FROM owl_ledger WHERE idempotency_key = $1`, [`stripe:${sessionId}`]);
  if (already) return fail("ALREADY_CREDITED", "This purchase is already on the ledger.");
  const { retrieveCheckoutSession } = await import("./stripe-service.js");
  const session = await retrieveCheckoutSession(sessionId);
  if (!session) return fail("UNKNOWN_SESSION", "Stripe knows no Checkout Session with that id.");
  if (!session.paid) return fail("NOT_PAID", "Stripe says this session was not paid. Nothing was credited.");
  if (session.userId !== input.accountId) {
    return fail("NOT_THIS_ACCOUNT", "Stripe attributes this session to another account. Nothing was credited.");
  }
  if (!Number.isFinite(session.owls) || session.owls <= 0) {
    return fail("NO_OWLS", "The session carries no owl count. Nothing was credited; the operator looks at it in Stripe.");
  }
  const micro = owlsToMicroUsd(session.owls);
  const actId = await withTransaction(async (tx) => {
    const [written] = await tx.query<{ id: string }>(
      `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, idempotency_key)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [input.accountId, micro, OWL_REASONS.purchase, `stripe:${sessionId}`]
    );
    if (!written) return null;
    return recordSupportAct(tx, {
      accountId: input.accountId,
      actor: input.actor,
      act: "purchase_fulfilled",
      reason: input.reason,
      owlsMicroUsd: micro,
      ledgerEntryId: written.id,
      subjectKind: "purchase",
      subjectId: sessionId,
      helpRequestId: input.helpRequestId ?? null,
    });
  });
  if (!actId) return fail("ALREADY_CREDITED", "This purchase is already on the ledger.");
  return { ok: true, value: (await getSupportAct(actId))! };
}

export type RevokeFailure = CommonFailure | "NOT_FOUND";

export async function revokeAccountApiKey(input: ActCommon & { keyId: string }): Promise<Result<SupportActView, RevokeFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  if (!UUID_RE.test(input.keyId)) return fail("NOT_FOUND", "This account has no live API key with that id.");
  const { revokeApiKey } = await import("./api-key-service.js");
  const revoked = await revokeApiKey(input.accountId, input.keyId);
  if (!revoked) return fail("NOT_FOUND", "This account has no live API key with that id.");
  const actId = await withTransaction((tx) =>
    recordSupportAct(tx, {
      accountId: input.accountId,
      actor: input.actor,
      act: "api_key_revoked",
      reason: input.reason,
      subjectKind: "api_key",
      subjectId: input.keyId,
      helpRequestId: input.helpRequestId ?? null,
      detail: { key_prefix: revoked.keyPrefix, name: revoked.name },
    })
  );
  return { ok: true, value: (await getSupportAct(actId))! };
}

export async function revokeAccountOAuthGrant(
  input: ActCommon & { grantId: string }
): Promise<Result<SupportActView, RevokeFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  const live = UUID_RE.test(input.grantId)
    ? await rawQuery(
        `SELECT 1 FROM oauth_tokens WHERE user_id = $1 AND grant_id = $2 AND revoked_at IS NULL LIMIT 1`,
        [input.accountId, input.grantId]
      )
    : [];
  if (live.length === 0) return fail("NOT_FOUND", "This account has no live app access with that id.");
  const { revokeGrants } = await import("./oauth-service.js");
  await revokeGrants(input.accountId, [input.grantId]);
  const actId = await withTransaction((tx) =>
    recordSupportAct(tx, {
      accountId: input.accountId,
      actor: input.actor,
      act: "oauth_grant_revoked",
      reason: input.reason,
      subjectKind: "oauth_grant",
      subjectId: input.grantId,
      helpRequestId: input.helpRequestId ?? null,
    })
  );
  return { ok: true, value: (await getSupportAct(actId))! };
}

export type HoldFailure = CommonFailure | "ALREADY_HELD" | "NOT_HELD" | "NOT_A_PERSON_OR_ORGANIZATION";

/**
 * Hold the account's spending and contributing (or lift the hold). Nothing
 * it already contributed is touched: the Steward weighs that like anything
 * else. What it already escrowed keeps working; a supporter releases a job
 * separately.
 */
export async function setSpendingHold(
  input: ActCommon & { hold: boolean }
): Promise<Result<SupportActView, HoldFailure>> {
  const common = await checkCommon(input);
  if (common) return common;
  const outcome = await withTransaction(async (tx): Promise<Result<string, HoldFailure>> => {
    const [account] = await tx.query<{ kind: string; spending_held_at: Date | null }>(
      `SELECT kind, spending_held_at FROM contributors WHERE id = $1 FOR UPDATE`,
      [input.accountId]
    );
    if (account!.kind === "platform") {
      return fail("NOT_A_PERSON_OR_ORGANIZATION", "The platform's own account is not held.");
    }
    if (input.hold && account!.spending_held_at) return fail("ALREADY_HELD", "This account's spending is already on hold.");
    if (!input.hold && !account!.spending_held_at) return fail("NOT_HELD", "This account's spending is not on hold.");
    await tx.query(
      input.hold
        ? `UPDATE contributors SET spending_held_at = now(), spending_hold_reason = $2 WHERE id = $1`
        : `UPDATE contributors SET spending_held_at = NULL, spending_hold_reason = NULL WHERE id = $1`,
      input.hold ? [input.accountId, input.reason.trim()] : [input.accountId]
    );
    const id = await recordSupportAct(tx, {
      accountId: input.accountId,
      actor: input.actor,
      act: input.hold ? "spending_held" : "spending_hold_lifted",
      reason: input.reason,
      helpRequestId: input.helpRequestId ?? null,
    });
    return { ok: true, value: id };
  });
  if (!outcome.ok) return outcome;
  return { ok: true, value: (await getSupportAct(outcome.value))! };
}

// ---- the public record -----------------------------------------------------

export interface SupportRecordRow {
  month: string;
  act: string;
  what: string;
  count: number;
  owls: number;
}

/**
 * What support has done, month by month: how many acts of each kind, and the
 * owls they returned. No account and no supporter is named. The graph is
 * public infrastructure, and how often its operators reach into accounts,
 * and with how much money, is part of what its readers weigh.
 */
export async function supportRecord(months = 24): Promise<SupportRecordRow[]> {
  const rows = await rawQuery<{ month: string; act: string; count: number; owls: string }>(
    `SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month, act,
            count(*)::int AS count, COALESCE(SUM(owls_micro_usd), 0)::bigint AS owls
       FROM support_acts
      WHERE created_at >= date_trunc('month', now()) - ($1::int * interval '1 month')
      GROUP BY 1, 2
      ORDER BY 1 DESC, 2`,
    [Math.max(1, Math.min(120, months))]
  );
  return rows.map((r) => ({
    month: r.month,
    act: r.act,
    what: SUPPORT_ACTS[r.act as SupportAct] ?? r.act,
    count: r.count,
    owls: microUsdToOwls(Number(r.owls)),
  }));
}
