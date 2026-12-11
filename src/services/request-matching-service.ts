/**
 * Matching a filed request to who is well placed to supply it (#1330).
 *
 * Accounts (people and organizations) and mandates are treated alike. Each
 * may write a public note on what it holds or can do (its capability note).
 * When a request is filed, the request matcher (llm/agents/request-matcher.ts)
 * reads it, retrieves candidates by those notes, by mandates' terms and by
 * public work on the nodes the request bears on, and judges whom to name,
 * each with a reason in plain words. Retrieval finds candidates and never
 * decides (§VII.4); the judgment is the matcher's. What it names is written
 * on the request (requests.matches), at the request's label, and read back by
 * the requests view "for" an account or a mandate.
 *
 * Whoever files the request pays for its matching (§VI.3): an agent from its
 * run's budget (matchWithinRun), a person from their owls at the route
 * (routes/requests.ts, through withAgenticCharge). Work that files a request
 * with neither, such as a contribution accepted into one, leaves it
 * unmatched; it is open to anyone either way.
 */
import { rawQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import {
  getUsageContext,
  passBudgetLeftMicroUsd,
  withPassBudget,
} from "../llm/usage-context.js";
import { generateEmbedding } from "./embedding-service.js";
import { GUEST_EXTERNAL_ID_PREFIX } from "./guest-account.js";
import { capMicroUsd } from "./owl.js";
import { CLOSED_REQUEST_STATES } from "../schemas/kinds.js";
import type { RequestForMatching } from "../llm/prompts/request-matcher.js";

/** The longest capability note, in characters; the routes and the page state it. */
export const CAPABILITY_NOTE_MAX_CHARS = 2000;

export class MatchingError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
  }
}

export type MatchKind = "account" | "mandate";

/** One match as stored on the request: who, and the matcher's reason. */
export interface StoredMatch {
  account_id?: string;
  mandate_id?: string;
  reason: string;
}

/** One match as a reader sees it, with the candidate's name. */
export interface MatchView {
  kind: MatchKind;
  id: string;
  name: string;
  reason: string;
}

/** A candidate as the matcher's tools show it. */
export interface Candidate {
  kind: MatchKind;
  id: string;
  name: string;
  note: string | null;
  /** A mandate's terms, as its funder approved them. */
  objective?: string | null;
  similarity?: number;
}

// ---------------------------------------------------------------------------
// Capability notes
// ---------------------------------------------------------------------------

function cleanNote(note: string | null): string | null {
  const text = note?.trim() ?? "";
  if (!text) return null;
  if (text.length > CAPABILITY_NOTE_MAX_CHARS) {
    throw new MatchingError(`A capability note is at most ${CAPABILITY_NOTE_MAX_CHARS} characters; this one is ${text.length}.`);
  }
  return text;
}

async function embedNote(note: string | null): Promise<string | null> {
  if (!note) return null;
  try {
    return `[${(await generateEmbedding(note)).join(",")}]`;
  } catch (err) {
    // The note is kept and shown; it is found by keyword until it is embedded again.
    console.error("[matching] note embedding failed:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Write or clear an account's capability note. Shown on its public page. */
export async function setAccountCapabilityNote(accountId: string, note: string | null): Promise<{ capability_note: string | null }> {
  const text = cleanNote(note);
  const embedding = await embedNote(text);
  const rows = await rawQuery<{ capability_note: string | null }>(
    `UPDATE contributors SET capability_note = $2, capability_note_embedding = $3::vector
      WHERE id = $1 RETURNING capability_note`,
    [accountId, text, embedding]
  );
  if (rows.length === 0) throw new MatchingError("Account not found", 404);
  return rows[0]!;
}

/** Write or clear a mandate's capability note: its funder's to write. */
export async function setMandateCapabilityNote(input: {
  mandateId: string;
  accountId: string;
  note: string | null;
}): Promise<{ capability_note: string | null }> {
  const [grant] = await rawQuery<{ funder_user_id: string }>(`SELECT funder_user_id FROM grants WHERE id = $1`, [input.mandateId]);
  if (!grant) throw new MatchingError("Mandate not found", 404);
  if (grant.funder_user_id !== input.accountId) {
    throw new MatchingError("A mandate's capability note is written by its funder", 403);
  }
  const text = cleanNote(input.note);
  const embedding = await embedNote(text);
  const [row] = await rawQuery<{ capability_note: string | null }>(
    `UPDATE grants SET capability_note = $2, capability_note_embedding = $3::vector, updated_at = now()
      WHERE id = $1 RETURNING capability_note`,
    [input.mandateId, text, embedding]
  );
  return row!;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

/** Accounts a request may be matched with: people and organizations in good standing, not guests. */
const ELIGIBLE_ACCOUNT = `c.kind IN ('person', 'organization') AND NOT c.is_suspended
  AND (c.external_id IS NULL OR c.external_id NOT LIKE '${GUEST_EXTERNAL_ID_PREFIX}%')`;
/** Mandates a request may be matched with: those still running. */
const ELIGIBLE_MANDATE = `g.status IN ('active', 'planning', 'pending_approval')`;

/** Whom a request is never matched with: whoever filed it. */
export interface MatchExclusions {
  accountId: string | null;
  mandateId: string | null;
}

/** The request as the matcher reads it, with who filed it, to leave them out. */
export async function requestForMatching(requestId: string): Promise<{ request: RequestForMatching; exclude: MatchExclusions; state: string } | null> {
  const [r] = await rawQuery<{
    id: string; ask: string; why: string; satisfied_by: string; who_could: string | null; addressed_to: string | null;
    bears_on_text: string | null; state: string; filer_contributor_id: string | null; filer_grant_id: string | null;
  }>(
    `SELECT id, ask, why, satisfied_by, who_could, addressed_to, bears_on_text, state, filer_contributor_id, filer_grant_id
       FROM requests WHERE id = $1`,
    [requestId]
  );
  if (!r) return null;
  const [nodes, sources] = await Promise.all([
    rawQuery<{ id: string; text: string }>(
      `SELECT c.id, c.text FROM request_targets t JOIN claims c ON c.id = t.claim_id WHERE t.request_id = $1 ORDER BY c.text`,
      [requestId]
    ),
    rawQuery<{ id: string; title: string | null }>(
      `SELECT s.id, s.title FROM request_targets t JOIN sources s ON s.id = t.source_id WHERE t.request_id = $1 ORDER BY s.title`,
      [requestId]
    ),
  ]);
  return {
    request: {
      id: r.id, ask: r.ask, why: r.why, satisfiedBy: r.satisfied_by, whoCould: r.who_could, addressedTo: r.addressed_to,
      bearsOnText: r.bears_on_text, nodes, sources,
    },
    exclude: { accountId: r.filer_contributor_id, mandateId: r.filer_grant_id },
    state: r.state,
  };
}

/**
 * Accounts and mandates whose public work bears on the nodes a request bears
 * on: accepted contributions to them, and mandates scoped to them. Shown to
 * the matcher unsearched, as retrieval; whether any is well placed is its call.
 */
export async function nearbyCandidates(requestId: string, exclude: MatchExclusions, limit = 12): Promise<Array<{ kind: MatchKind; id: string; name: string; why: string }>> {
  const [accounts, mandates] = await Promise.all([
    rawQuery<{ id: string; name: string; n: number }>(
      `SELECT c.id, c.display_name AS name, count(*)::int AS n
         FROM request_targets t
         JOIN contributions k ON k.claim_id = t.claim_id AND k.review_status = 'accepted'
         JOIN contributors c ON c.id = k.contributor_id
        WHERE t.request_id = $1 AND ${ELIGIBLE_ACCOUNT} AND c.id IS DISTINCT FROM $2
        GROUP BY c.id, c.display_name
        ORDER BY n DESC, c.id
        LIMIT $3`,
      [requestId, exclude.accountId, limit]
    ),
    rawQuery<{ id: string; name: string }>(
      `SELECT g.id, COALESCE(g.mandate->>'title', 'A mandate') AS name
         FROM request_targets t JOIN grants g ON g.scope_claim_id = t.claim_id
        WHERE t.request_id = $1 AND ${ELIGIBLE_MANDATE} AND g.id IS DISTINCT FROM $2
        ORDER BY g.created_at
        LIMIT $3`,
      [requestId, exclude.mandateId, limit]
    ),
  ]);
  return [
    ...accounts.map((a) => ({
      kind: "account" as const, id: a.id, name: a.name,
      why: `${a.n} accepted contribution${a.n === 1 ? "" : "s"} to these nodes`,
    })),
    ...mandates.map((m) => ({ kind: "mandate" as const, id: m.id, name: m.name, why: "its scope is one of these nodes" })),
  ];
}

/**
 * Search accounts' and mandates' capability notes by meaning, and mandates'
 * terms by keyword. Retrieval only: the closest are not thereby well placed.
 */
export async function searchCandidates(query: string, exclude: MatchExclusions, limit = 8): Promise<Candidate[]> {
  const q = query.trim();
  if (!q) return [];
  let vector: string | null = null;
  try {
    vector = `[${(await generateEmbedding(q)).join(",")}]`;
  } catch (err) {
    console.warn("[matching] search embedding failed; keyword only:", err instanceof Error ? err.message : String(err));
  }
  const keyword = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const [accounts, mandates] = await Promise.all([
    rawQuery<{ id: string; name: string; note: string | null; similarity: number | null }>(
      `SELECT c.id, c.display_name AS name, c.capability_note AS note,
              ${vector ? `1 - (c.capability_note_embedding <=> $1::vector)` : "NULL::float"} AS similarity
         FROM contributors c
        WHERE c.capability_note IS NOT NULL AND ${ELIGIBLE_ACCOUNT} AND c.id IS DISTINCT FROM $2
          AND (${vector ? "c.capability_note_embedding IS NOT NULL OR " : ""}c.capability_note ILIKE $3)
        ORDER BY ${vector ? "c.capability_note_embedding <=> $1::vector NULLS LAST," : ""} c.id
        LIMIT $4`,
      [vector, exclude.accountId, keyword, limit]
    ),
    rawQuery<{ id: string; name: string; note: string | null; objective: string | null; similarity: number | null }>(
      `SELECT g.id, COALESCE(g.mandate->>'title', 'A mandate') AS name, g.capability_note AS note,
              g.mandate->>'objective' AS objective,
              ${vector ? `1 - (g.capability_note_embedding <=> $1::vector)` : "NULL::float"} AS similarity
         FROM grants g
        WHERE ${ELIGIBLE_MANDATE} AND g.id IS DISTINCT FROM $2
          AND (${vector ? "g.capability_note_embedding IS NOT NULL OR " : ""}g.capability_note ILIKE $3
               OR g.mandate->>'title' ILIKE $3 OR g.mandate->>'objective' ILIKE $3 OR g.scope_query ILIKE $3)
        ORDER BY ${vector ? "g.capability_note_embedding <=> $1::vector NULLS LAST," : ""} g.created_at
        LIMIT $4`,
      [vector, exclude.mandateId, keyword, limit]
    ),
  ]);
  const round = (s: number | null) => (s == null ? undefined : Number(s.toFixed(3)));
  return [
    ...accounts.map((a) => ({ kind: "account" as const, id: a.id, name: a.name, note: a.note, similarity: round(a.similarity) })),
    ...mandates.map((m) => ({
      kind: "mandate" as const, id: m.id, name: m.name, note: m.note, objective: m.objective, similarity: round(m.similarity),
    })),
  ];
}

/** One candidate in full: its note, a mandate's terms, and its public work on the request's nodes. */
export async function getCandidate(kind: MatchKind, id: string, requestId: string): Promise<(Candidate & { work: string[] }) | null> {
  if (kind === "account") {
    const [c] = await rawQuery<{ id: string; name: string; kind: string; note: string | null }>(
      `SELECT c.id, c.display_name AS name, c.kind, c.capability_note AS note FROM contributors c WHERE c.id = $1 AND ${ELIGIBLE_ACCOUNT}`,
      [id]
    );
    if (!c) return null;
    const work = await rawQuery<{ contribution_type: string; content: string; text: string }>(
      `SELECT k.contribution_type, k.content, cl.text
         FROM request_targets t
         JOIN contributions k ON k.claim_id = t.claim_id AND k.review_status = 'accepted' AND k.contributor_id = $2
         JOIN claims cl ON cl.id = t.claim_id
        WHERE t.request_id = $1
        ORDER BY k.submitted_at DESC LIMIT 5`,
      [requestId, id]
    );
    return {
      kind, id: c.id, name: c.name, note: c.note,
      work: work.map((w) => `${w.contribution_type} on "${w.text.slice(0, 200)}": ${w.content.replace(/\s+/g, " ").slice(0, 400)}`),
    };
  }
  const [g] = await rawQuery<{ id: string; name: string; note: string | null; objective: string | null; scope_query: string | null; scope: string | null }>(
    `SELECT g.id, COALESCE(g.mandate->>'title', 'A mandate') AS name, g.capability_note AS note,
            g.mandate->>'objective' AS objective, g.scope_query, sc.text AS scope
       FROM grants g LEFT JOIN claims sc ON sc.id = g.scope_claim_id
      WHERE g.id = $1 AND ${ELIGIBLE_MANDATE}`,
    [id]
  );
  if (!g) return null;
  return {
    kind, id: g.id, name: g.name, note: g.note, objective: g.objective,
    work: [
      ...(g.scope ? [`Its scope is the node "${g.scope.slice(0, 300)}" and what lies under it.`] : []),
      ...(g.scope_query ? [`Its scope by keyword: ${g.scope_query}`] : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// Recording and reading matches
// ---------------------------------------------------------------------------

/** Write the matcher's matches on the request, replacing any before them. */
export async function recordMatches(
  requestId: string,
  matches: Array<{ kind: MatchKind; id: string; reason: string }>,
  runId: string | null
): Promise<void> {
  const stored: StoredMatch[] = matches.map((m) =>
    m.kind === "account" ? { account_id: m.id, reason: m.reason.trim() } : { mandate_id: m.id, reason: m.reason.trim() }
  );
  await rawQuery(
    `UPDATE requests SET matches = $2::jsonb, matched_at = now(), matched_run_id = $3 WHERE id = $1`,
    [requestId, JSON.stringify(stored), runId]
  );
}

/** The matches stored on requests, with each candidate's name, keyed by request id. */
export async function matchViews(rows: Array<{ id: string; matches: StoredMatch[] | null }>): Promise<Map<string, MatchView[]>> {
  const out = new Map<string, MatchView[]>();
  const accountIds = new Set<string>();
  const mandateIds = new Set<string>();
  for (const r of rows) {
    for (const m of r.matches ?? []) {
      if (m.account_id) accountIds.add(m.account_id);
      if (m.mandate_id) mandateIds.add(m.mandate_id);
    }
  }
  if (accountIds.size === 0 && mandateIds.size === 0) return out;
  const [accounts, mandates] = await Promise.all([
    accountIds.size
      ? rawQuery<{ id: string; name: string }>(`SELECT id, display_name AS name FROM contributors WHERE id = ANY($1::uuid[])`, [[...accountIds]])
      : Promise.resolve([]),
    mandateIds.size
      ? rawQuery<{ id: string; name: string }>(
          `SELECT id, COALESCE(mandate->>'title', 'A mandate') AS name FROM grants WHERE id = ANY($1::uuid[])`,
          [[...mandateIds]]
        )
      : Promise.resolve([]),
  ]);
  const names = new Map([...accounts, ...mandates].map((r) => [r.id, r.name]));
  for (const r of rows) {
    const views: MatchView[] = [];
    for (const m of r.matches ?? []) {
      const id = m.account_id ?? m.mandate_id;
      // A match whose account or mandate is gone (or not readable here) is left out.
      if (!id || !names.has(id)) continue;
      views.push({ kind: m.account_id ? "account" : "mandate", id, name: names.get(id)!, reason: m.reason });
    }
    out.set(r.id, views);
  }
  return out;
}

/** SQL: the request `r` was matched with this account (a parameter). */
export function matchedWithAccountSql(alias: string, param: string): string {
  return `${alias}.matches @> jsonb_build_array(jsonb_build_object('account_id', ${param}::text))`;
}

/** SQL: the request `r` was matched with this mandate (a parameter). */
export function matchedWithMandateSql(alias: string, param: string): string {
  return `${alias}.matches @> jsonb_build_array(jsonb_build_object('mandate_id', ${param}::text))`;
}

// ---------------------------------------------------------------------------
// Running the matcher
// ---------------------------------------------------------------------------

export type MatchOutcome =
  | { ran: true; matches: MatchView[]; reasoning: string; spentMicroUsd: number }
  | { ran: false; reason: string };

/**
 * Run the request matcher on a request and record what it names. Runs under
 * whatever budget the caller set; matchWithinRun and the route set one.
 */
export async function matchRequest(requestId: string, opts: { model?: string } = {}): Promise<MatchOutcome> {
  const loaded = await requestForMatching(requestId);
  if (!loaded) throw new MatchingError(`Request ${requestId} not found`, 404);
  if ((CLOSED_REQUEST_STATES as readonly string[]).includes(loaded.state)) {
    return { ran: false, reason: `The request is ${loaded.state}.` };
  }
  const { runRequestMatcher } = await import("../llm/agents/request-matcher.js");
  const meter = getUsageContext().meter;
  const before = meter?.billedMicroUsd ?? 0;
  const decision = await runRequestMatcher({
    request: loaded.request,
    exclude: loaded.exclude,
    nearby: await nearbyCandidates(requestId, loaded.exclude),
    model: opts.model,
  });
  if (!decision.submitted) {
    return { ran: false, reason: "The matcher did not record a conclusion within its budget; the request is left unmatched." };
  }
  await recordMatches(requestId, decision.matches, decision.runId);
  const views = (await matchViews([{ id: requestId, matches: storedFrom(decision.matches) }])).get(requestId) ?? [];
  return { ran: true, matches: views, reasoning: decision.reasoning, spentMicroUsd: (meter?.billedMicroUsd ?? 0) - before };
}

function storedFrom(matches: Array<{ kind: MatchKind; id: string; reason: string }>): StoredMatch[] {
  return matches.map((m) => (m.kind === "account" ? { account_id: m.id, reason: m.reason } : { mandate_id: m.id, reason: m.reason }));
}

/** The most one matching run costs, in micro-USD (CAP_REQUEST_MATCHING_OWLS). */
export function matchingCapMicroUsd(): number {
  return capMicroUsd("request_matching");
}

/**
 * Match a request an agent just filed, paid from the filing run's budget:
 * the matcher is given the matching cap, or what the run has left if less,
 * and what it spends is counted against the run. A run with nothing left
 * leaves the request unmatched and is told so.
 */
export async function matchWithinRun(requestId: string): Promise<MatchOutcome> {
  const context = getUsageContext();
  const left = passBudgetLeftMicroUsd(context);
  const cap = matchingCapMicroUsd();
  const ceiling = left == null ? cap : Math.min(left, cap);
  if (ceiling <= 0) return { ran: false, reason: "This run has no budget left to pay for matching the request." };
  const outer = context.meter;
  const outerBudget = context.passBudget?.meter;
  const { value, billedMicroUsd } = await withPassBudget(
    { microUsd: ceiling, source: "the run that filed this request, which pays for matching it" },
    () => matchRequest(requestId)
  );
  // The nested meter shadows the filing run's: what matching spent is added back to it.
  if (outer) outer.billedMicroUsd += billedMicroUsd;
  if (outerBudget && outerBudget !== outer) outerBudget.billedMicroUsd += billedMicroUsd;
  return value.ran ? { ...value, spentMicroUsd: billedMicroUsd } : value;
}

/** Whether matching runs at all: CAP_REQUEST_MATCHING_OWLS of 0 turns it off. */
export function matchingOn(): boolean {
  return loadConfig().capRequestMatchingOwls > 0;
}
