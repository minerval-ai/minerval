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
 * Whoever files the request pays for its matching (§VI.3), from the budget
 * of the run that files it (matchWithinRun). A request filed outside any
 * run with a budget is left unmatched; it is open to anyone either way.
 */
import { rawQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import {
  getUsageContext,
  passBudgetLeftMicroUsd,
  withPassBudget,
} from "../llm/usage-context.js";
import { generateEmbedding } from "./embedding-service.js";
import { memberLabels } from "../labels.js";
import { GUEST_EXTERNAL_ID_PREFIX } from "./guest-account.js";
import { capMicroUsd, microUsdToOwls } from "./owl.js";
import { grantEscrowBreakdowns } from "./regrant-service.js";
import { ANY_WORD_SQL, makesNoEmbeddings, meaningSearchDidNotRun } from "./search-service.js";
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
  /** A mandate's money. */
  money?: MandateMoney;
  similarity?: number;
}

/** What a mandate has to pay with, in owls. */
export interface MandateMoney {
  budget_owls: number;
  /** What it could commit to new work now. */
  uncommitted_owls: number;
  /** Set aside for work it has commissioned; what that work does not spend comes back. */
  held_owls: number;
}

/** Accounts a request may be matched with: people and organizations in good standing, not guests. */
const ELIGIBLE_ACCOUNT = `c.kind IN ('person', 'organization') AND NOT c.is_suspended
  AND (c.external_id IS NULL OR c.external_id NOT LIKE '${GUEST_EXTERNAL_ID_PREFIX}%')`;
/** Mandates that have not ended. One a request may be matched with also has money (mandatesWithMoney). */
const LIVE_MANDATE = `g.status IN ('active', 'planning', 'pending_approval')`;

/**
 * The live mandates that have not spent their budget, with their money. The
 * test is the one that pauses a mandate (mandate-lifecycle-service.ts,
 * tendMandates): money held by work under way is not spent, since some of it
 * may come back. It is read from the escrow and not from the job's
 * `paused_budget`, which is written a tick later and only for an active
 * mandate; a top-up makes a mandate a candidate again at once.
 */
async function mandatesWithMoney(id: string | null = null): Promise<Map<string, MandateMoney>> {
  const rows = await rawQuery<{ id: string; budget_job_id: string; budget_micro_usd: number | string }>(
    `SELECT g.id, g.budget_job_id, j.budget_micro_usd
       FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
      WHERE ${LIVE_MANDATE} AND ($1::uuid IS NULL OR g.id = $1::uuid)`,
    [id]
  );
  const escrows = await grantEscrowBreakdowns(rows.map((r) => ({ id: r.id, budgetJobId: r.budget_job_id })));
  const out = new Map<string, MandateMoney>();
  for (const r of rows) {
    const budget = Number(r.budget_micro_usd);
    const escrow = escrows.get(r.id)!;
    if (escrow.committed - escrow.held >= budget) continue;
    out.set(r.id, {
      budget_owls: microUsdToOwls(budget),
      uncommitted_owls: microUsdToOwls(Math.max(0, budget - escrow.committed)),
      held_owls: microUsdToOwls(escrow.held),
    });
  }
  return out;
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

/** Write or clear an account's capability note. Shown on its public page. */
export async function setAccountCapabilityNote(accountId: string, note: string | null): Promise<{ capability_note: string | null }> {
  const text = cleanNote(note);
  const rows = await rawQuery<{ capability_note: string | null }>(
    `UPDATE contributors SET capability_note = $2, capability_note_embedding = NULL
      WHERE id = $1 RETURNING capability_note`,
    [accountId, text]
  );
  if (rows.length === 0) throw new MatchingError("Account not found", 404);
  await embedCandidateNow("account", accountId);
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
  const [row] = await rawQuery<{ capability_note: string | null }>(
    `UPDATE grants SET capability_note = $2, capability_note_embedding = NULL, updated_at = now()
      WHERE id = $1 RETURNING capability_note`,
    [input.mandateId, text]
  );
  await embedCandidateNow("mandate", input.mandateId);
  return row!;
}

// ---------------------------------------------------------------------------
// Candidate embeddings
// ---------------------------------------------------------------------------
//
// search_candidates searches every account and mandate by meaning, not only
// those that wrote a note. Each carries one vector
// (capability_note_embedding) of everything the search reads of it: a
// mandate's title, objective and note; an account's note and the nodes of
// its most recent accepted contributions at a label every member reads.
// Retrieval only: what an account
// has worked on is not what it can supply, and the matcher reads and judges
// each candidate (§VII.4). Whatever changes that text clears the vector
// (clearCandidateEmbedding), and the backfill (workers/
// candidate-embedding-backfill.ts) gives a vector to every row that lacks
// one, existing rows included.

/** How many of an account's most recent accepted contributions its vector reads. */
const ACCOUNT_RECENT_NODES = 10;

/** The text a mandate's vector is made from. */
export function mandateEmbeddingText(m: { title: string | null; objective: string | null; note: string | null }): string | null {
  const parts = [m.title, m.objective, m.note].map((p) => p?.trim()).filter((p): p is string => !!p);
  return parts.length ? parts.join("\n\n") : null;
}

/** The text an account's vector is made from. */
export function accountEmbeddingText(a: { note: string | null; nodes: string[] }): string | null {
  const parts = [
    ...(a.note?.trim() ? [a.note.trim()] : []),
    ...(a.nodes.length ? [`Has contributed to: ${a.nodes.map((n) => n.slice(0, 300)).join("; ")}`] : []),
  ];
  return parts.length ? parts.join("\n\n") : null;
}

async function candidateEmbeddingText(kind: MatchKind, id: string): Promise<string | null> {
  if (kind === "mandate") {
    const [g] = await rawQuery<{ title: string | null; objective: string | null; note: string | null }>(
      `SELECT mandate->>'title' AS title, mandate->>'objective' AS objective, capability_note AS note FROM grants WHERE id = $1`,
      [id]
    );
    return g ? mandateEmbeddingText(g) : null;
  }
  const [c] = await rawQuery<{ note: string | null }>(`SELECT capability_note AS note FROM contributors WHERE id = $1`, [id]);
  if (!c) return null;
  const nodes = await rawQuery<{ text: string }>(
    `SELECT cl.text FROM (
        SELECT k.claim_id, max(k.submitted_at) AS at FROM contributions k
         WHERE k.contributor_id = $1 AND k.review_status = 'accepted' AND k.claim_id IS NOT NULL
           AND k.sensitivity_label = ANY($3::text[])
         GROUP BY k.claim_id ORDER BY at DESC LIMIT $2
      ) r JOIN claims cl ON cl.id = r.claim_id AND cl.sensitivity_label = ANY($3::text[])
      ORDER BY r.at DESC`,
    // Only what every member reads: the vector is searched by readers at
    // every label, so a node at a label above would rank accounts by text
    // those readers cannot read.
    [id, ACCOUNT_RECENT_NODES, memberLabels()]
  );
  return accountEmbeddingText({ note: c.note, nodes: nodes.map((n) => n.text) });
}

/**
 * Give one candidate its vector. False when it has nothing to embed or the
 * embedder failed; the row is then left for the backfill.
 */
export async function embedCandidate(kind: MatchKind, id: string): Promise<boolean> {
  const text = await candidateEmbeddingText(kind, id);
  if (!text) return false;
  const vector = `[${(await generateEmbedding(text)).join(",")}]`;
  await rawQuery(
    `UPDATE ${kind === "mandate" ? "grants" : "contributors"} SET capability_note_embedding = $2::vector WHERE id = $1`,
    [id, vector]
  );
  return true;
}

/** Embed now where the embedder answers; otherwise the backfill does it. */
async function embedCandidateNow(kind: MatchKind, id: string): Promise<void> {
  await embedCandidate(kind, id).catch((err: unknown) => {
    console.error(`[matching] embedding ${kind} ${id} failed; left for the backfill:`, err instanceof Error ? err.message : String(err));
  });
}

/** What the search reads of a candidate changed: its vector is made again by the backfill. */
export async function clearCandidateEmbedding(kind: MatchKind, id: string): Promise<void> {
  await rawQuery(`UPDATE ${kind === "mandate" ? "grants" : "contributors"} SET capability_note_embedding = NULL WHERE id = $1`, [id]);
}

/**
 * Give a vector to a bounded batch of eligible candidates that lack one and
 * have something to embed, a mandate that has spent its budget included, so
 * that it is found by meaning as soon as it is topped up. A row that fails stays pending for the next tick.
 */
export async function backfillCandidateEmbeddings(limit: number): Promise<{ pending: number; embedded: number; failed: number }> {
  const rows = await rawQuery<{ kind: MatchKind; id: string }>(
    `(SELECT 'mandate' AS kind, g.id FROM grants g
       WHERE g.capability_note_embedding IS NULL AND ${LIVE_MANDATE}
         AND (g.capability_note IS NOT NULL OR g.mandate->>'title' IS NOT NULL OR g.mandate->>'objective' IS NOT NULL)
       ORDER BY g.created_at LIMIT $1)
     UNION ALL
     (SELECT 'account' AS kind, c.id FROM contributors c
       WHERE c.capability_note_embedding IS NULL AND ${ELIGIBLE_ACCOUNT}
         AND (c.capability_note IS NOT NULL
              OR EXISTS (SELECT 1 FROM contributions k JOIN claims cl ON cl.id = k.claim_id
                          WHERE k.contributor_id = c.id AND k.review_status = 'accepted'
                            AND k.sensitivity_label = ANY($2::text[]) AND cl.sensitivity_label = ANY($2::text[])))
       ORDER BY c.created_at LIMIT $1)`,
    [Math.max(1, limit), memberLabels()]
  );
  const batch = rows.slice(0, Math.max(1, limit));
  const result = { pending: batch.length, embedded: 0, failed: 0 };
  for (const r of batch) {
    try {
      if (await embedCandidate(r.kind, r.id)) result.embedded++;
      else result.failed++;
    } catch (err) {
      result.failed++;
      console.error(`[matching] candidate embedding backfill failed for ${r.kind} ${r.id}:`, err instanceof Error ? err.message : String(err));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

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
 * on: accepted contributions to them, and mandates with money scoped to them. Shown to
 * the matcher unsearched, as retrieval; whether any is well placed is its call.
 */
export async function nearbyCandidates(requestId: string, exclude: MatchExclusions, limit = 12): Promise<Array<{ kind: MatchKind; id: string; name: string; why: string }>> {
  const money = await mandatesWithMoney();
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
        WHERE t.request_id = $1 AND g.id = ANY($4::uuid[]) AND g.id IS DISTINCT FROM $2
        ORDER BY g.created_at
        LIMIT $3`,
      [requestId, exclude.mandateId, limit, [...money.keys()]]
    ),
  ]);
  return [
    ...accounts.map((a) => ({
      kind: "account" as const, id: a.id, name: a.name,
      why: `${a.n} accepted contribution${a.n === 1 ? "" : "s"} to these nodes`,
    })),
    ...mandates.map((m) => {
      const has = money.get(m.id)!;
      return {
        kind: "mandate" as const, id: m.id, name: m.name,
        why: `its scope is one of these nodes; ${has.uncommitted_owls} of its ${has.budget_owls} owls are uncommitted, and ${has.held_owls} are held for work under way`,
      };
    }),
  ];
}

/** Whether a search by meaning ran, failed, or is not made by this deployment. */
export type MeaningSearch = "ran" | "failed" | "not_made";

export interface CandidateSearch {
  candidates: Candidate[];
  meaningSearch: MeaningSearch;
  /** Set when the search ran on words alone: why, and what that leaves out. */
  note?: string;
}

/**
 * Search accounts and mandates by meaning, with the whole query also matched
 * as a phrase. Where the query cannot be embedded, search on its words, any
 * one of them, and say so in `note`. Retrieval only: the closest are not
 * thereby well placed.
 */
export async function searchCandidates(query: string, limit = 8): Promise<CandidateSearch> {
  const q = query.trim();
  if (!q) return { candidates: [], meaningSearch: "not_made" };
  const money = await mandatesWithMoney();
  const withMoney = [...money.keys()];
  let vector: string;
  try {
    vector = `[${(await generateEmbedding(q)).join(",")}]`;
  } catch (err) {
    console.warn("[matching] search embedding failed; words only:", err instanceof Error ? err.message : String(err));
    return {
      candidates: await candidatesByWords(q, limit, money),
      meaningSearch: makesNoEmbeddings(err) ? "not_made" : "failed",
      note:
        `${meaningSearchDidNotRun(err)} These are the accounts whose capability note, and the mandates whose title, ` +
        `objective, note or scope keywords, share words with the query, those with every word first. One worded ` +
        `differently, or known only by its contributions, is not among them, so few results, or none, do not show ` +
        `that no one here fits.`,
    };
  }
  const keyword = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const [accounts, mandates] = await Promise.all([
    rawQuery<AccountHit>(
      `SELECT c.id, c.display_name AS name, c.capability_note AS note,
              1 - (c.capability_note_embedding <=> $1::vector) AS similarity
         FROM contributors c
        WHERE ${ELIGIBLE_ACCOUNT}
          AND (c.capability_note_embedding IS NOT NULL OR c.capability_note ILIKE $2)
        ORDER BY c.capability_note_embedding <=> $1::vector NULLS LAST, c.id
        LIMIT $3`,
      [vector, keyword, limit]
    ),
    rawQuery<MandateHit>(
      `SELECT g.id, COALESCE(g.mandate->>'title', 'A mandate') AS name, g.capability_note AS note,
              g.mandate->>'objective' AS objective,
              1 - (g.capability_note_embedding <=> $1::vector) AS similarity
         FROM grants g
        WHERE g.id = ANY($4::uuid[])
          AND (g.capability_note_embedding IS NOT NULL OR g.capability_note ILIKE $2
               OR g.mandate->>'title' ILIKE $2 OR g.mandate->>'objective' ILIKE $2 OR g.scope_query ILIKE $2)
        ORDER BY g.capability_note_embedding <=> $1::vector NULLS LAST, g.created_at
        LIMIT $3`,
      [vector, keyword, limit, withMoney]
    ),
  ]);
  return { candidates: candidatesOf(accounts, mandates, money), meaningSearch: "ran" };
}

interface AccountHit {
  id: string;
  name: string;
  note: string | null;
  similarity: number | null;
}
interface MandateHit extends AccountHit {
  objective: string | null;
}

function candidatesOf(accounts: AccountHit[], mandates: MandateHit[], money: Map<string, MandateMoney>): Candidate[] {
  const round = (s: number | null) => (s == null ? undefined : Number(s.toFixed(3)));
  return [
    ...accounts.map((a) => ({ kind: "account" as const, id: a.id, name: a.name, note: a.note, similarity: round(a.similarity) })),
    ...mandates.map((m) => ({
      kind: "mandate" as const, id: m.id, name: m.name, note: m.note, objective: m.objective, money: money.get(m.id),
      similarity: round(m.similarity),
    })),
  ];
}

/** Candidates whose own text shares any word with the query, those with every word first. */
async function candidatesByWords(q: string, limit: number, money: Map<string, MandateMoney>): Promise<Candidate[]> {
  const order = `(t.words @@ plainto_tsquery('english', $1)) DESC, ts_rank(t.words, ${ANY_WORD_SQL}) DESC`;
  const [accounts, mandates] = await Promise.all([
    rawQuery<AccountHit>(
      `SELECT c.id, c.display_name AS name, c.capability_note AS note, NULL::float AS similarity
         FROM contributors c
        CROSS JOIN LATERAL (SELECT to_tsvector('english', c.capability_note) AS words) t
        WHERE ${ELIGIBLE_ACCOUNT} AND t.words @@ ${ANY_WORD_SQL}
        ORDER BY ${order}, c.id
        LIMIT $2`,
      [q, limit]
    ),
    rawQuery<MandateHit>(
      `SELECT g.id, COALESCE(g.mandate->>'title', 'A mandate') AS name, g.capability_note AS note,
              g.mandate->>'objective' AS objective, NULL::float AS similarity
         FROM grants g
        CROSS JOIN LATERAL (
          SELECT to_tsvector('english', concat_ws(' ', g.mandate->>'title', g.mandate->>'objective', g.capability_note, g.scope_query)) AS words
        ) t
        WHERE g.id = ANY($3::uuid[]) AND t.words @@ ${ANY_WORD_SQL}
        ORDER BY ${order}, g.created_at
        LIMIT $2`,
      [q, limit, [...money.keys()]]
    ),
  ]);
  return candidatesOf(accounts, mandates, money);
}

/**
 * One candidate in full: its note, a mandate's terms, and an account's
 * accepted contributions: those to the nodes a request bears on when a
 * request is given, else its most recent anywhere.
 */
export async function getCandidate(kind: MatchKind, id: string, requestId: string | null = null): Promise<(Candidate & { work: string[] }) | null> {
  if (kind === "account") {
    const [c] = await rawQuery<{ id: string; name: string; kind: string; note: string | null }>(
      `SELECT c.id, c.display_name AS name, c.kind, c.capability_note AS note FROM contributors c WHERE c.id = $1 AND ${ELIGIBLE_ACCOUNT}`,
      [id]
    );
    if (!c) return null;
    const work = requestId
      ? await rawQuery<{ contribution_type: string; content: string; text: string }>(
          `SELECT k.contribution_type, k.content, cl.text
             FROM request_targets t
             JOIN contributions k ON k.claim_id = t.claim_id AND k.review_status = 'accepted' AND k.contributor_id = $2
             JOIN claims cl ON cl.id = t.claim_id
            WHERE t.request_id = $1
            ORDER BY k.submitted_at DESC LIMIT 5`,
          [requestId, id]
        )
      : await rawQuery<{ contribution_type: string; content: string; text: string }>(
          `SELECT k.contribution_type, k.content, cl.text
             FROM contributions k JOIN claims cl ON cl.id = k.claim_id
            WHERE k.contributor_id = $1 AND k.review_status = 'accepted'
            ORDER BY k.submitted_at DESC LIMIT 5`,
          [id]
        );
    return {
      kind, id: c.id, name: c.name, note: c.note,
      work: work.map((w) => `${w.contribution_type} on "${w.text.slice(0, 200)}": ${w.content.replace(/\s+/g, " ").slice(0, 400)}`),
    };
  }
  const money = (await mandatesWithMoney(id)).get(id);
  if (!money) return null;
  const [g] = await rawQuery<{ id: string; name: string; note: string | null; objective: string | null; scope_query: string | null; scope: string | null }>(
    `SELECT g.id, COALESCE(g.mandate->>'title', 'A mandate') AS name, g.capability_note AS note,
            g.mandate->>'objective' AS objective, g.scope_query, sc.text AS scope
       FROM grants g LEFT JOIN claims sc ON sc.id = g.scope_claim_id
      WHERE g.id = $1`,
    [id]
  );
  if (!g) return null;
  return {
    kind, id: g.id, name: g.name, note: g.note, objective: g.objective, money,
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
 * whatever budget the caller set; matchWithinRun sets one.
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
  // Words alone cannot show that no one is placed to supply it: matches is
  // left null, which says no matching run has read it, not empty. A match
  // found on words stands, since it was read and judged.
  if (decision.matches.length === 0 && decision.meaningSearch === "failed") {
    return {
      ran: false,
      reason:
        "Search by meaning did not run while the matcher looked, so its finding no one was not recorded; " +
        "the request is open to anyone, and unmatched.",
    };
  }
  await recordMatches(requestId, decision.matches, decision.runId);
  // A mandate named is told in its inbox, where its officers decide whether
  // to pay for the work; a person named finds it among the requests for them.
  const named = decision.matches.filter((m) => m.kind === "mandate");
  if (named.length > 0) {
    const { raiseMatchedRequest } = await import("./maintenance-funding.js");
    for (const m of named) await raiseMatchedRequest({ requestId, grantId: m.id, reason: m.reason });
  }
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
