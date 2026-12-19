/**
 * Requests (constitution Part VII, Requests): something someone could do
 * that would improve what the graph knows. A request says what is asked,
 * why it matters (what the judgments it bears on would become under its
 * possible outcomes), and what would satisfy it.
 *
 * The keeper is fixed when the request is filed: the Steward of the one
 * node it bears on, or the Curator when it bears on several, on a source,
 * or on nothing the graph holds yet. The keeper decides when it is met. Work
 * on a request is recorded with its outcome, and every outcome (a negative
 * result, a finding that it cannot be met, a refusal) is a complete one.
 */
import { takenUpOn, type TakenUp } from "./request-take-up-service.js";
import { rawQuery, requestTextMatch, withTransaction } from "../db/client.js";
import {
  CLOSED_REQUEST_STATES,
  REQUEST_OUTCOMES,
  REQUEST_STATES,
  type NodeKind,
  type RequestFilerKind,
  type RequestOutcome,
  type RequestState,
} from "../schemas/kinds.js";
import { generateEmbedding } from "./embedding-service.js";
import { importanceSql } from "./overlay-service.js";
import {
  closeRequestActions,
  COVERAGE_SQL,
  ensureRequestActions,
  ensureRequestCurateAction,
} from "./action-service.js";
import { getFundingLabelForJob } from "./grant-service.js";
import { enqueueSteward } from "./queue-service.js";
import { mergedAliasRefusals } from "./claim-alias-service.js";
import { currentLabel, getUsageContext } from "../llm/usage-context.js";
import { matchedWithAccountSql, matchedWithMandateSql, matchViews, type MatchOutcome, type MatchView, type StoredMatch } from "./request-matching-service.js";
import { recordEvent } from "./event-service.js";
import {
  ADDRESSEE_COLUMNS,
  ADDRESSEE_JOINS,
  AddresseeError,
  askedOfAccountSql,
  requestAddress,
  resolveAddressee,
  sentStatements,
  type AddresseeInput,
  type AddresseeRow,
  type RequestAddress,
} from "./request-addressee.js";

export class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestError";
  }
}

/** Embedding text: the ask carries the identity, the why what it turns on. */
export function requestEmbeddingText(ask: string, why: string): string {
  return `${ask.trim()}\n\n${why.trim()}`.slice(0, 4000);
}

/**
 * A request's embedding as a vector literal, or null when the embedder is
 * down. A failure is not the filer's problem: the request is recorded
 * without one, keyword search still finds it, and the backfill script
 * (scripts/backfill-request-embeddings.ts) embeds it later.
 */
async function embedRequest(ask: string, why: string): Promise<string | null> {
  try {
    return `[${(await generateEmbedding(requestEmbeddingText(ask, why))).join(",")}]`;
  } catch (err) {
    console.error(
      "[requests] embedding failed; recording without one:",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

/**
 * Words in addressed_to that name no party: a filer that means "open to
 * anyone" sometimes writes it instead of leaving the field out, and a
 * request then read "asked of Open to anyone", was counted as put to a
 * particular party and took the state `addressed`. Matched whole, so a
 * party's name is never caught.
 */
const NAMES_NO_PARTY =
  /^(?:it is |this is )?(?:open(?: to (?:anyone|anybody|everyone|everybody|all|the public|any party|any one))?|anyone|anybody|everyone|everybody|all|the public|any party|none|no one|nobody|nobody in particular|no one in particular|n\/?a|unaddressed|not addressed|unspecified)(?: (?:who|that|able) .*)?$/;

/** Who a request is asked of, with an addressee's mistakes said as the request's own. */
async function addressee(q: Parameters<typeof resolveAddressee>[0], words: string | null, input: AddresseeInput) {
  try {
    return await resolveAddressee(q, words, input);
  } catch (err) {
    if (err instanceof AddresseeError) throw new RequestError(err.message);
    throw err;
  }
}

/** The party a request is put to, or null where the words name none. */
export function addressedParty(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  const words = v.toLowerCase().replace(/[.!"'()]/g, "").replace(/\s+/g, " ").trim();
  return NAMES_NO_PARTY.test(words) ? null : v;
}

/**
 * The most characters a request's title holds. A title is what a list shows
 * in place of the ask (a node's margin, the index, a browser tab), so it has
 * to be read at a glance; the ask beside it has no limit. Stated on every
 * tool that takes a title, and in the refusal.
 */
export const REQUEST_TITLE_MAX = 120;

/** A title as it is stored: one line, trimmed; null where none was given. Refuses one over REQUEST_TITLE_MAX. */
export function requestTitle(raw: string | null | undefined): string | null {
  const title = raw?.replace(/\s+/g, " ").trim();
  if (!title) return null;
  if (title.length > REQUEST_TITLE_MAX) {
    throw new RequestError(
      `A request's title is at most ${REQUEST_TITLE_MAX} characters, and this one is ${title.length}. ` +
        `The title says what is asked for in a line; the ask states it in full.`
    );
  }
  return title;
}

export type RequestFiler =
  | { kind: "admin"; agent: string; runId?: string | null }
  | { kind: "contributor"; contributorId: string }
  // A mandate files through the Reviewer; the grant is recorded for the
  // funder's own dashboard and never shown on public surfaces.
  | { kind: "mandate"; grantId: string; runId?: string | null };

export async function fileRequest(input: {
  /** What it asks for in a line, at most REQUEST_TITLE_MAX characters. */
  title?: string | null;
  ask: string;
  why: string;
  satisfiedBy: string;
  whoCould?: string | null;
  /** The party it is asked of, by name; never a kind of party (that is whoCould). */
  addressedTo?: string | null;
  /** Which party addressedTo is, where that can be said (request-addressee.ts). */
  addressee?: AddresseeInput | null;
  bearsOnText?: string | null;
  claimIds?: string[];
  sourceIds?: string[];
  /**
   * What doing it should cost, in USD, when the filer can say. Without one
   * the request is scoped first: a cheap pass whose quote becomes this.
   */
  budgetUsd?: number | null;
  filer: RequestFiler;
  /**
   * Set by askAbove (ask-above-service.ts) and by nothing else: the request
   * is addressed to the face of a label above and its asker has paid for
   * work there. The work is that label's, so no ledger row is opened for
   * it at this one.
   */
  askedOf?: { faceId: string; as: "work" | "mandate"; budgetMicroUsd: number } | null;
}): Promise<{ id: string; matching?: MatchOutcome }> {
  for (const [field, v] of [["ask", input.ask], ["why", input.why], ["satisfied_by", input.satisfiedBy]] as const) {
    if (!v.trim()) throw new RequestError(`A request states its ${field}`);
  }
  const title = requestTitle(input.title);
  const claimIds = [...new Set(input.claimIds ?? [])];
  const sourceIds = [...new Set(input.sourceIds ?? [])];
  if (claimIds.length === 0 && sourceIds.length === 0 && !input.bearsOnText?.trim()) {
    throw new RequestError("A request bears on a node, a source, or something described in bears_on_text");
  }
  const keeperClaimId = claimIds.length === 1 && sourceIds.length === 0 ? claimIds[0]! : null;
  const budgetMicroUsd = budgetMicro(input.budgetUsd);
  const filer = input.filer;
  // A request may be addressed to a mandate another graph published here, by the mandate's id
  // (published-mandate-service.ts): the mandate is then the request's address, as a label's face is the
  // address of work asked of a label above. The request stays an ordinary one, open to anyone to fund or meet,
  // and its record shows what the mandate's publisher did about it. Its work is not paid for from here: the
  // publisher's graph pays for what it takes up, in its own owls.
  let addressedTo = addressedParty(input.addressedTo);
  let publishedFaceId: string | null = null;
  if (!input.askedOf && addressedTo && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(addressedTo)) {
    const { publishedFace, NO_SUCH_PUBLISHED_MANDATE } = await import("./published-mandate-service.js");
    const face = await publishedFace(addressedTo);
    if (!face) throw new RequestError(NO_SUCH_PUBLISHED_MANDATE);
    publishedFaceId = face.id;
    addressedTo = `${face.publisher}: ${face.name}`;
  }
  const to =
    input.askedOf || publishedFaceId
      ? { addressedTo, accountId: null, partyId: null, identifier: null }
      : await addressee(null, addressedTo, input.addressee ?? {});
  addressedTo = to.addressedTo;
  // Embedded before the transaction, so no row lock waits on the network.
  const embedding = await embedRequest(input.ask, input.why);
  const filed = await withTransaction(async (tx) => {
    if (claimIds.length > 0) {
      const live = await tx.query<{ id: string }>(
        `SELECT id FROM claims WHERE id = ANY($1::uuid[]) AND state = 'active'`,
        [claimIds]
      );
      const found = new Set(live.map((r) => r.id));
      const missing = claimIds.filter((id) => !found.has(id));
      if (missing.length > 0) throw new RequestError(await noActiveNodeMessage(missing));
    }
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO requests
         (ask, why, satisfied_by, who_could, addressed_to, bears_on_text,
          filer_kind, filer_agent, filer_contributor_id, filer_grant_id, filer_run_id,
          keeper_kind, keeper_claim_id, state, embedding, budget_micro_usd, sensitivity_label,
          asked_of_face_id, asked_as, asked_budget_micro_usd,
          addressee_account_id, addressee_party_id, addressee_identifier, title)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::vector, $16, $17, $18, $19, $20, $21, $22, $23, $24) RETURNING id`,
      [
        input.ask.trim(),
        input.why.trim(),
        input.satisfiedBy.trim(),
        input.whoCould?.trim() || null,
        addressedTo,
        input.bearsOnText?.trim() || null,
        filer.kind,
        filer.kind === "admin" ? filer.agent : null,
        filer.kind === "contributor" ? filer.contributorId : null,
        filer.kind === "mandate" ? filer.grantId : null,
        filer.kind === "contributor" ? null : (filer.runId ?? null),
        keeperClaimId ? "steward" : "curator",
        keeperClaimId,
        // Who it is asked of is not a state: a request put to a party is open until someone takes it up.
        "open",
        embedding,
        budgetMicroUsd,
        currentLabel(),
        input.askedOf?.faceId ?? publishedFaceId,
        input.askedOf?.as ?? null,
        input.askedOf?.budgetMicroUsd ?? null,
        to.accountId,
        to.partyId,
        to.identifier,
        title,
      ]
    );
    const id = row!.id;
    for (const claimId of claimIds) {
      await tx.query(`INSERT INTO request_targets (request_id, claim_id, sensitivity_label) VALUES ($1, $2, $3)`, [id, claimId, currentLabel()]);
    }
    for (const sourceId of sourceIds) {
      await tx.query(`INSERT INTO request_targets (request_id, source_id, sensitivity_label) VALUES ($1, $2, $3)`, [id, sourceId, currentLabel()]);
    }
    return { id };
  });
  // Told to whoever follows what it bears on: a mandate, a lookout or a
  // session subscribed by node, tag or source. Recorded after the filing
  // commits, since recording never fails the change it describes.
  const price = budgetMicroUsd ? ` Budget ${(budgetMicroUsd / 1e6).toFixed(2)} USD.` : " Not yet priced.";
  await recordEvent({
    kind: "request_filed",
    nodeId: keeperClaimId ?? claimIds[0] ?? null,
    sourceId: sourceIds[0] ?? null,
    refs: { request: filed.id, nodes: claimIds, sources: sourceIds },
    summary:
      `Request filed: ${title ?? input.ask.trim().slice(0, 300)}` + (addressedTo ? ` (asked of ${addressedTo})` : "") + price,
    payload: {
      who_could: input.whoCould?.trim() || null,
      addressed_to: addressedTo,
      addressee_identifier: to.identifier,
      bears_on_text: input.bearsOnText?.trim() || null,
    },
  });
  // A filed request is work anyone may fund: its row goes on the ledger,
  // priced and offered to the platform lane at once. One asked of a label
  // above is that label's work and has no row here.
  if (!input.askedOf) await openRequestWork(filed.id);
  // Matched with who is well placed to supply it, paid by whoever filed it
  // from the budget of the run that filed it (request-matching-service.ts).
  // Filed outside any run with a budget, it is left unmatched. One asked of
  // a label above is that label's to match.
  if (input.askedOf || !getUsageContext().passBudget) return filed;
  const { matchingOn, matchWithinRun } = await import("./request-matching-service.js");
  if (!matchingOn()) return filed;
  const matching = await matchWithinRun(filed.id).catch((err: unknown): MatchOutcome => {
    console.error(`[requests] matching request ${filed.id} failed:`, err instanceof Error ? err.message : String(err));
    return { ran: false, reason: "Matching failed; the request is filed, open to anyone, and unmatched." };
  });
  return { ...filed, matching };
}

/** Open the request's next row on the ledger and let the platform lane price it now. */
async function openRequestWork(requestId: string): Promise<void> {
  const actionId = await ensureRequestActions(requestId);
  if (!actionId) return;
  const { fundRequestNow } = await import("./maintenance-funding.js");
  await fundRequestNow(actionId);
}

/** A stated budget in USD as micro-USD; null when none is stated. */
function budgetMicro(usd: number | null | undefined): number | null {
  if (usd == null) return null;
  if (!Number.isFinite(usd) || usd <= 0) throw new RequestError("A request's budget is a positive amount in USD");
  return Math.round(usd * 1_000_000);
}

/**
 * Set what doing a request should cost. The request's `full` row is priced
 * at it and reopens, so a keeper who revises a budget after work came back
 * short asks for, and can be funded for, the rest.
 */
export async function setRequestBudget(input: { requestId: string; budgetUsd: number }): Promise<void> {
  const budget = budgetMicro(input.budgetUsd);
  await withTransaction(async (tx) => {
    const [req] = await tx.query<{ state: RequestState }>(
      `SELECT state FROM requests WHERE id = $1 FOR UPDATE`,
      [input.requestId]
    );
    if (!req) throw new RequestError(`Request ${input.requestId} not found`);
    if (isClosed(req.state)) throw new RequestError(`Request ${input.requestId} is ${req.state}`);
    await tx.query(`UPDATE requests SET budget_micro_usd = $2, updated_at = now() WHERE id = $1`, [
      input.requestId,
      budget,
    ]);
  });
  await openRequestWork(input.requestId);
}

function isClosed(state: string): boolean {
  return (CLOSED_REQUEST_STATES as readonly string[]).includes(state);
}

/**
 * Record work on a request. Work under way (no outcome yet) takes an open
 * request into progress; an outcome does not close it, since whether the
 * request is met is the keeper's call.
 */
export async function recordWork(input: {
  requestId: string;
  byLabel: string;
  contributorId?: string | null;
  researchRunId?: string | null;
  outcome?: RequestOutcome | null;
  summary: string;
  fundedByJobId?: string | null;
  /**
   * For a run on the full work (#885): the budget it was given and what
   * the work was priced at when it started, so the log can say when a run
   * was funded below its quote.
   */
  budgetMicroUsd?: number | null;
  quoteMicroUsd?: number | null;
}): Promise<{ id: string }> {
  if (input.outcome != null && !(REQUEST_OUTCOMES as readonly string[]).includes(input.outcome)) {
    throw new RequestError(`Unknown outcome "${input.outcome}"`);
  }
  if (!input.summary.trim()) throw new RequestError("Work on a request is summarized");
  return withTransaction(async (tx) => {
    const [req] = await tx.query<{ state: RequestState }>(
      `SELECT state FROM requests WHERE id = $1 FOR UPDATE`,
      [input.requestId]
    );
    if (!req) throw new RequestError(`Request ${input.requestId} not found`);
    if (isClosed(req.state)) throw new RequestError(`Request ${input.requestId} is ${req.state}`);
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO request_work
         (request_id, by_label, contributor_id, research_run_id, outcome, summary, funded_by_job_id,
          budget_micro_usd, quote_micro_usd, sensitivity_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [
        input.requestId,
        input.byLabel,
        input.contributorId ?? null,
        input.researchRunId ?? null,
        input.outcome ?? null,
        input.summary.trim(),
        input.fundedByJobId ?? null,
        input.budgetMicroUsd == null ? null : Math.round(input.budgetMicroUsd),
        input.quoteMicroUsd == null ? null : Math.round(input.quoteMicroUsd),
        currentLabel(),
      ]
    );
    if (req.state !== "in_progress") {
      await tx.query(`UPDATE requests SET state = 'in_progress', updated_at = now() WHERE id = $1`, [
        input.requestId,
      ]);
    }
    return { id: row!.id };
  }).then(async (recorded) => {
    // Work with an outcome on a request taken up from another label is its answer: it goes to the gate.
    if (input.outcome != null) await answerDown(input.requestId);
    return recorded;
  });
}

/** Where this request was taken up from a label that does not read it, offer what it found to that label's gate. */
async function answerDown(requestId: string, opts: { closed?: boolean } = {}): Promise<void> {
  const { oneLabelOnly } = await import("./judgment-version-service.js");
  if (oneLabelOnly()) return;
  const { offerDown } = await import("./request-adoption-service.js");
  await offerDown("answer", requestId);
  // Once work on it has ended: what was spent and what went back, in words.
  if (opts.closed) await offerDown("statement", requestId);
}

/**
 * Move a request to a new state. A closed request (met, declined,
 * withdrawn, moot) stays closed; closing it other than as met takes a note
 * saying why.
 */
export async function setRequestState(input: {
  requestId: string;
  state: RequestState;
  note?: string | null;
}): Promise<void> {
  if (!(REQUEST_STATES as readonly string[]).includes(input.state)) {
    throw new RequestError(`Unknown request state "${input.state}"`);
  }
  const note = input.note?.trim() || null;
  if (["declined", "withdrawn", "moot"].includes(input.state) && !note) {
    throw new RequestError(`A request ${input.state} says why`);
  }
  await withTransaction(async (tx) => {
    const [req] = await tx.query<{ state: RequestState }>(
      `SELECT state FROM requests WHERE id = $1 FOR UPDATE`,
      [input.requestId]
    );
    if (!req) throw new RequestError(`Request ${input.requestId} not found`);
    if (isClosed(req.state)) throw new RequestError(`Request ${input.requestId} is already ${req.state}`);
    await tx.query(
      `UPDATE requests
          SET state = $2, state_note = COALESCE($3, state_note), updated_at = now(),
              closed_at = CASE WHEN $4 THEN now() ELSE NULL END
        WHERE id = $1`,
      [input.requestId, input.state, note, isClosed(input.state)]
    );
  });
  // A closed request takes no more work: its rows close and its funders'
  // unspent money returns.
  if (isClosed(input.state)) await closeRequestActions(input.requestId);
  if (isClosed(input.state)) await answerDown(input.requestId, { closed: true });
}

/** Sharpen a request's wording: what it asks, why, what would satisfy it, who could do it, whom it is put to. */
export async function reviseRequest(input: {
  requestId: string;
  /** At most REQUEST_TITLE_MAX characters. */
  title?: string | null;
  ask?: string | null;
  why?: string | null;
  satisfiedBy?: string | null;
  whoCould?: string | null;
  /**
   * The party it is asked of, by name. A new name replaces the whole
   * address, with what `addressee` says of it; words that name no party
   * withdraw it, and the request is open to anyone.
   */
  addressedTo?: string | null;
  /** Which party it is asked of (request-addressee.ts). Given alone, it keeps the name unless it names an account or party. */
  addressee?: AddresseeInput | null;
  bearsOnText?: string | null;
}): Promise<void> {
  const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
  const fields: [string, string | null | undefined][] = [
    ["title", input.title === undefined ? undefined : requestTitle(input.title)],
    ["ask", text(input.ask)],
    ["why", text(input.why)],
    ["satisfied_by", text(input.satisfiedBy)],
    ["who_could", text(input.whoCould)],
    ["bears_on_text", text(input.bearsOnText)],
  ];
  const readdressing = input.addressedTo !== undefined || (input.addressee != null && Object.values(input.addressee).some((v) => v != null));
  for (const [col, v] of fields) {
    if (["title", "ask", "why", "satisfied_by"].includes(col) && v === null) {
      throw new RequestError(`A request keeps its ${col}`);
    }
  }
  const set: [string, unknown][] = fields.filter(([, v]) => v !== undefined);
  if (set.length === 0 && !readdressing) throw new RequestError("Nothing to revise");
  await withTransaction(async (tx) => {
    const [req] = await tx.query<{ state: RequestState; addressed_to: string | null; asked_of_face_id: string | null }>(
      `SELECT state, addressed_to, asked_of_face_id FROM requests WHERE id = $1 FOR UPDATE`,
      [input.requestId]
    );
    if (!req) throw new RequestError(`Request ${input.requestId} not found`);
    if (isClosed(req.state)) throw new RequestError(`Request ${input.requestId} is ${req.state}`);
    if (readdressing) {
      if (req.asked_of_face_id) {
        throw new RequestError("This request is addressed to a published mandate or a label above, and that address is kept as it was filed.");
      }
      // A new name is a new address; an addressee given alone says which party the name it has is.
      const named = input.addressee?.accountId || input.addressee?.partyId;
      const words = input.addressedTo !== undefined ? addressedParty(input.addressedTo) : named ? null : req.addressed_to;
      const to = words === null && input.addressedTo !== undefined
        ? { addressedTo: null, accountId: null, partyId: null, identifier: null }
        : await addressee(tx, words, input.addressee ?? {});
      set.push(
        ["addressed_to", to.addressedTo],
        ["addressee_account_id", to.accountId],
        ["addressee_party_id", to.partyId],
        ["addressee_identifier", to.identifier]
      );
    }
    const params: unknown[] = [input.requestId];
    const assignments = set.map(([col, v]) => {
      params.push(v);
      return `${col} = $${params.length}`;
    });
    await tx.query(`UPDATE requests SET ${assignments.join(", ")}, updated_at = now() WHERE id = $1`, params);
  });
  // New wording, new embedding: re-embedded after the transaction, from the
  // row as it now stands. A failed embed clears it rather than leave search
  // ranking the request by words it no longer says.
  if (set.some(([col]) => col === "ask" || col === "why")) {
    const [row] = await rawQuery<{ ask: string; why: string }>(
      `SELECT ask, why FROM requests WHERE id = $1`,
      [input.requestId]
    );
    if (row) {
      await rawQuery(`UPDATE requests SET embedding = $2::vector WHERE id = $1`, [
        input.requestId,
        await embedRequest(row.ask, row.why),
      ]);
    }
  }
}

/**
 * Set what a request bears on, as the graph comes to hold it, and fix its
 * keeper again: a request that now bears on one node alone passes to that
 * node's Steward, and one that bears on several, on a source, or on nothing
 * the graph holds stays with the Curator.
 */
export async function setRequestTargets(input: {
  requestId: string;
  claimIds: string[];
  sourceIds?: string[];
}): Promise<{ keeper: "steward" | "curator"; keeperClaimId: string | null }> {
  const claimIds = [...new Set(input.claimIds)];
  const sourceIds = [...new Set(input.sourceIds ?? [])];
  return withTransaction(async (tx) => {
    const [req] = await tx.query<{ state: RequestState; bears_on_text: string | null }>(
      `SELECT state, bears_on_text FROM requests WHERE id = $1 FOR UPDATE`,
      [input.requestId]
    );
    if (!req) throw new RequestError(`Request ${input.requestId} not found`);
    if (isClosed(req.state)) throw new RequestError(`Request ${input.requestId} is ${req.state}`);
    if (claimIds.length === 0 && sourceIds.length === 0 && !req.bears_on_text) {
      throw new RequestError("A request bears on a node, a source, or something described in bears_on_text");
    }
    if (claimIds.length > 0) {
      const live = await tx.query<{ id: string }>(
        `SELECT id FROM claims WHERE id = ANY($1::uuid[]) AND state = 'active'`,
        [claimIds]
      );
      const found = new Set(live.map((r) => r.id));
      const missing = claimIds.filter((id) => !found.has(id));
      if (missing.length > 0) throw new RequestError(await noActiveNodeMessage(missing));
    }
    await tx.query(`DELETE FROM request_targets WHERE request_id = $1`, [input.requestId]);
    for (const claimId of claimIds) {
      await tx.query(`INSERT INTO request_targets (request_id, claim_id, sensitivity_label) VALUES ($1, $2, $3)`, [input.requestId, claimId, currentLabel()]);
    }
    for (const sourceId of sourceIds) {
      await tx.query(`INSERT INTO request_targets (request_id, source_id, sensitivity_label) VALUES ($1, $2, $3)`, [input.requestId, sourceId, currentLabel()]);
    }
    const keeperClaimId = claimIds.length === 1 && sourceIds.length === 0 ? claimIds[0]! : null;
    const keeper = keeperClaimId ? "steward" : "curator";
    await tx.query(
      `UPDATE requests SET keeper_kind = $2, keeper_claim_id = $3, updated_at = now() WHERE id = $1`,
      [input.requestId, keeper, keeperClaimId]
    );
    return { keeper, keeperClaimId };
  });
}

/**
 * Tell the agents a request answers to that work on it has come back (Part
 * VIII: what the work finds goes to the request's keeper, who decides
 * whether it has been met, and to the Steward of each node it bears on,
 * who weighs it for that node). Every bears-on node's Steward gets a pass,
 * the keeper's told to judge the request and the others to weigh the work
 * for their node. A request the Curator keeps opens its curate:request row
 * (#722), the one route by which a request on several nodes or none can
 * wake it. `researchRunId` names the run whose full report and notebook
 * get_research_run serves to each of them; the note is the work as
 * recorded, never cut shorter (#718). True when anyone was told.
 */
export async function notifyRequestKeeper(
  requestId: string,
  note: string,
  opts: { researchRunId?: string | null } = {}
): Promise<boolean> {
  const [req] = await rawQuery<{ keeper_kind: string; keeper_claim_id: string | null; ask: string }>(
    `SELECT keeper_kind, keeper_claim_id, ask FROM requests WHERE id = $1`,
    [requestId]
  );
  if (!req) return false;
  const targets = await rawQuery<{ claim_id: string }>(
    `SELECT DISTINCT t.claim_id FROM request_targets t JOIN claims c ON c.id = t.claim_id
      WHERE t.request_id = $1 AND c.state = 'active'`,
    [requestId]
  );
  const named = `Request ${requestId} ("${req.ask.slice(0, 160)}")`;
  const where = opts.researchRunId
    ? ` The full report (findings with their evidence, sources, caveats, what would change it) and the run's notebook: get_research_run ${opts.researchRunId}.`
    : "";
  const keeper = req.keeper_kind === "steward" ? req.keeper_claim_id : null;
  let told = false;
  if (keeper) {
    await enqueueSteward({
      claimId: keeper,
      trigger: "request_returned",
      context: `${named}, which you keep: ${note}${where} Decide whether it has been met.`,
    });
    told = true;
  }
  for (const { claim_id } of targets) {
    if (claim_id === keeper) continue;
    await enqueueSteward({
      claimId: claim_id,
      trigger: "request_returned",
      context:
        `${named} bears on this node and is kept by ` +
        `${req.keeper_kind === "curator" ? "the Curator" : "another node's Steward"}: ${note}${where} ` +
        "Weigh what it found for this node; whether the request is met is its keeper's call.",
    });
    told = true;
  }
  if (req.keeper_kind === "curator") {
    const actionId = await ensureRequestCurateAction(requestId);
    if (actionId) {
      const { fundCurationNow } = await import("./maintenance-funding.js");
      await fundCurationNow(actionId);
      told = true;
    }
  }
  return told;
}

// ---------------------------------------------------------------------------
// Reads, in the shape the API serves (web/lib/types.ts RequestItem).
// ---------------------------------------------------------------------------

export interface RequestView {
  id: string;
  /** What it asks for in a line; null on a request filed without one. */
  title: string | null;
  ask: string;
  why: string;
  satisfied_by: string;
  who_could: string | null;
  addressed_to: string | null;
  /** The nodes it bears on, each with its importance (0..1) as the reader's layer has it. */
  bears_on: { id: string; text: string; kind: NodeKind; importance: number | null }[];
  /** The importance of the most important node it bears on; null when it bears on none. */
  importance: number | null;
  /** The topics of the nodes it bears on. */
  tags: { slug: string; name: string }[];
  bears_on_sources: { id: string; title: string; url: string | null }[];
  bears_on_text: string | null;
  filed_by: { kind: RequestFilerKind; label: string };
  keeper: { kind: "steward" | "curator"; label: string };
  state: RequestState;
  state_note: string | null;
  filed_at: Date;
  /** What doing it should cost, in USD; null until stated or quoted. */
  budget_usd: number | null;
  /**
   * Its standing on the action ledger: the row now open to funding (a
   * scoping pass, or the full work at its budget), what it costs and what
   * is behind it. Null when no row is open or running.
   */
  ledger: {
    action_id: string;
    variant: "scope" | "full";
    status: "open" | "running";
    cost_usd: number;
    backing_usd: number;
  } | null;
  /**
   * The work done on it. research_run_id names the Researcher's run, whose
   * full report and notebook get_research_run serves to the keeper and the
   * Stewards of what it bears on (#718); the public API leaves it out.
   * run_id is the agent run that did the work, which get_run and
   * list_run_steps read (they take either id). budget_usd and quote_usd
   * are set on a run of the full work: what it was funded at and what the
   * work was priced at then, and funding says so in words when the first
   * was below the second (#885), so a starved partial result can be told
   * from a real one.
   */
  work: {
    by: string;
    outcome: RequestOutcome | null;
    summary: string;
    at: Date;
    funded_by: string | null;
    research_run_id: string | null;
    run_id: string | null;
    budget_usd: number | null;
    quote_usd: number | null;
    funding: string | null;
  }[];
  /**
   * The accounts that have said they are taking the request up
   * (request-take-up-service.ts), each with what followed as the record
   * shows it. Such a statement is not work: it is listed here and not
   * above.
   */
  taken_up: TakenUp[];
  /**
   * Where the request was taken up from the layer below
   * (request-adoption-service.ts): the public graph's request, or the
   * request at a label this one's label reads. Absent on any other request.
   */
  taken_up_from?: { public_request_id: string } | { request_id: string; label: string };
  /**
   * That the request was taken up by work at a label the reader may not
   * read, as it came through the gate from there, and whether an answer
   * has come through or is still at the gate. Absent where nothing came.
   */
  taken_up_above?: { said_at: string; answer: "through the gate" | "at the gate" | "none yet"; answer_source_id?: string };
  /**
   * The requests at other labels that took this one up, for a reader who
   * reads those labels: each is where the work on it at that label is
   * recorded. Absent where the reader reads none, so a reader of this
   * request's own label alone is shown nothing.
   */
  taken_up_at?: { label: string; request_id: string; state: RequestState }[];
  /**
   * On a request that asked for work at a label above (ask-above-service.ts):
   * the face it was addressed to, whether it asked for one piece of work or
   * a mandate, and the budget its asker paid. This is the asker's record of
   * what was asked. What became of it there is not part of this request
   * until that label's gate lets it through.
   */
  asked_of?: { face_id: string; name: string; as: "work" | "mandate"; budget_usd: number };
  /**
   * Who it is asked of, where it is asked of one party and not by a face
   * (request-addressee.ts): on Minerval or not, the identifier it was
   * addressed by, the accounts that said they sent it to a party that is
   * not here, and all of that in words. Absent on a request open to anyone.
   */
  address?: RequestAddress;
  /**
   * On a request addressed to a mandate another graph published here
   * (published-mandate-service.ts): the mandate, its publisher, and where
   * the request stands with that publisher, read from this graph's own
   * record: taken up, declined with its reason, a page published on a node
   * the request bears on, or nothing yet, each with how long.
   */
  addressed_to_mandate?: { face_id: string; name: string; publisher: { account_id: string; name: string }; withdrawn: boolean; stands: string; in_words: string };
  /**
   * On a request taken up from one that paid for work here from a label
   * below: that label. The run that does the work is told (requestBrief).
   */
  paid_from_below?: { label: string };
  /**
   * The accounts and mandates the request matcher judged well placed to
   * supply what it asks for, each with its reason
   * (request-matching-service.ts). Null until a matching run has read it;
   * empty when it found no one.
   */
  matches: MatchView[] | null;
  /**
   * Why it is in the list "for" an account or a mandate, on that list
   * alone: asked of it, matched with it, or both.
   */
  for_reader?: { asked: boolean; matched: boolean; matches: MatchView[] };
}

interface RequestRowJoined extends AddresseeRow {
  id: string;
  title: string | null;
  ask: string;
  why: string;
  satisfied_by: string;
  who_could: string | null;
  addressed_to: string | null;
  bears_on_text: string | null;
  filer_kind: RequestFilerKind;
  filer_agent: string | null;
  contributor_name: string | null;
  keeper_kind: "steward" | "curator";
  keeper_node_kind: NodeKind | null;
  state: RequestState;
  state_note: string | null;
  created_at: Date;
  budget_micro_usd: string | null;
  asked_of_face_id: string | null;
  asked_publisher_id: string | null;
  asked_publisher_name: string | null;
  asked_face_withdrawn_at: Date | null;
  asked_as: "work" | "mandate" | null;
  asked_budget_micro_usd: string | null;
  asked_face_name: string | null;
  matches: StoredMatch[] | null;
}

const AGENT_LABELS: Record<string, string> = {
  claim_steward: "Claim Steward",
  question_steward: "Question Steward",
  artifact_steward: "Artifact Steward",
  curator: "Curator",
  reviewer: "Reviewer",
  consistency_checker: "Consistency Checker",
  researcher: "Researcher",
};

function filerLabel(r: RequestRowJoined): string {
  switch (r.filer_kind) {
    case "admin":
      return (r.filer_agent && AGENT_LABELS[r.filer_agent]) ?? r.filer_agent ?? "an administrator";
    case "contributor":
      return r.contributor_name ?? "a contributor";
    case "mandate":
      // §IV.5/§VI.3: the arrangement, never the party.
      return "a funded mandate";
  }
}

function keeperLabel(r: RequestRowJoined): string {
  if (r.keeper_kind === "curator") return "the Curator";
  return `the ${r.keeper_node_kind ?? "claim"}'s Steward`;
}

const REQUEST_SELECT = `
  SELECT r.id, r.title, r.ask, r.why, r.satisfied_by, r.who_could, r.addressed_to, r.bears_on_text,
         r.filer_kind, r.filer_agent, fc.display_name AS contributor_name,
         r.keeper_kind, kc.kind AS keeper_node_kind, r.state, r.state_note, r.created_at,
         r.budget_micro_usd, r.matches, r.asked_of_face_id, r.asked_as, r.asked_budget_micro_usd, lf.name AS asked_face_name,
         lf.publisher_account_id AS asked_publisher_id, pc.display_name AS asked_publisher_name, lf.withdrawn_at AS asked_face_withdrawn_at,
         ${ADDRESSEE_COLUMNS}
    FROM requests r${ADDRESSEE_JOINS}
    LEFT JOIN label_faces lf ON lf.id = r.asked_of_face_id
    LEFT JOIN contributors pc ON pc.id = lf.publisher_account_id
    LEFT JOIN contributors fc ON fc.id = r.filer_contributor_id
    LEFT JOIN claims kc ON kc.id = r.keeper_claim_id`;

/** Where a request addressed to a published mandate stands with the mandate's publisher, from this graph's own record. */
function addressedToMandate(r: RequestRowJoined, taken: TakenUp | null): NonNullable<RequestView["addressed_to_mandate"]> {
  const days = Math.max(0, Math.floor((Date.now() - new Date(r.created_at).getTime()) / 86_400_000));
  const since = days === 0 ? "the same day" : days === 1 ? "1 day on" : `${days} days on`;
  const publisher = r.asked_publisher_name ?? "its publisher";
  const addressed = `Addressed on ${new Date(r.created_at).toISOString().slice(0, 10)} to "${r.asked_face_name ?? ""}", a mandate ${publisher} published here.`;
  return {
    face_id: r.asked_of_face_id!,
    name: r.asked_face_name ?? "",
    publisher: { account_id: r.asked_publisher_id!, name: publisher },
    withdrawn: r.asked_face_withdrawn_at !== null,
    stands: taken ? taken.followed : "not_taken_up_yet",
    in_words: taken
      ? `${addressed} ${taken.in_words}`
      : `${addressed} ${publisher} has not said whether it takes this request up, ${since}.` +
        (r.asked_face_withdrawn_at ? " The mandate has since been withdrawn." : ""),
  };
}

async function assemble(rows: RequestRowJoined[]): Promise<RequestView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [nodes, tags, sources, work, ledger] = await Promise.all([
    rawQuery<{ request_id: string; id: string; text: string; kind: NodeKind; importance: number | null }>(
      `SELECT t.request_id, c.id, c.text, c.kind, ${importanceSql("c")} AS importance
         FROM request_targets t JOIN claims c ON c.id = t.claim_id
        WHERE t.request_id = ANY($1::uuid[]) ORDER BY t.id`,
      [ids]
    ),
    // The topics of the nodes it bears on: what a reader browsing by subject finds it under.
    rawQuery<{ request_id: string; slug: string; name: string }>(
      `SELECT DISTINCT t.request_id, g.slug, g.name
         FROM request_targets t
         JOIN taggings tg ON tg.subject_kind = 'claim' AND tg.subject_id = t.claim_id
         JOIN tags g ON g.id = tg.tag_id AND g.merged_into IS NULL
        WHERE t.request_id = ANY($1::uuid[]) ORDER BY g.name`,
      [ids]
    ),
    rawQuery<{ request_id: string; id: string; title: string; url: string | null }>(
      `SELECT t.request_id, s.id, s.title, s.url
         FROM request_targets t JOIN sources s ON s.id = t.source_id
        WHERE t.request_id = ANY($1::uuid[]) ORDER BY t.id`,
      [ids]
    ),
    rawQuery<{
      request_id: string;
      by_label: string;
      outcome: RequestOutcome | null;
      summary: string;
      created_at: Date;
      funded_by_job_id: string | null;
      research_run_id: string | null;
      run_id: string | null;
      budget_micro_usd: string | null;
      quote_micro_usd: string | null;
    }>(
      `SELECT w.request_id, w.by_label, w.outcome, w.summary, w.created_at, w.funded_by_job_id,
              w.research_run_id, rr.run_id, w.budget_micro_usd, w.quote_micro_usd
         FROM request_work w LEFT JOIN research_runs rr ON rr.id = w.research_run_id
        WHERE w.request_id = ANY($1::uuid[]) AND NOT w.taken_up AND w.sent_channel IS NULL ORDER BY w.created_at, w.id`,
      [ids]
    ),
    rawQuery<{
      request_id: string;
      id: string;
      variant: "scope" | "full";
      status: "open" | "running";
      cost: string;
      backing: string;
    }>(
      `SELECT a.target_ref AS request_id, a.id, a.variant, a.status,
              a.cost_est_micro_usd AS cost, ${COVERAGE_SQL} AS backing
         FROM actions a
        WHERE a.kind = 'request' AND a.target_ref = ANY($1::text[])
          AND a.status IN ('open', 'running')`,
      [ids]
    ),
  ]);
  const [takenUp, sent, matched] = await Promise.all([takenUpOn(ids), sentStatements(ids), matchViews(rows)]);
  // Read as the caller, like everything here: a take-up at a label the
  // reader does not read is not returned by the database.
  const adoptions = await rawQuery<{
    request_id: string; public_request_id: string | null; from_request_id: string | null;
    from_label: string | null; label: string; state: RequestState; from_paid: boolean;
  }>(
    `SELECT a.request_id, a.public_request_id, a.from_request_id, f.sensitivity_label AS from_label,
            a.sensitivity_label AS label, r.state, (f.asked_of_face_id IS NOT NULL) AS from_paid
       FROM adopted_requests a JOIN requests r ON r.id = a.request_id
       LEFT JOIN requests f ON f.id = a.from_request_id
      WHERE a.request_id = ANY($1::uuid[]) OR a.from_request_id = ANY($1::uuid[])
      ORDER BY a.adopted_at, a.id`,
    [ids]
  );
  // What has come to these requests through a gate from a label the reader may not read: that one was taken
  // up there, and an answer. The rows are this side's own and name nothing of the other (release-gate-service.ts).
  const fromAbove = (await import("./judgment-version-service.js")).oneLabelOnly()
    ? []
    : await rawQuery<{ reply_ref: string; kind: string; released_at: Date | null; source_id: string | null }>(
        `SELECT s.reply_ref, p.kind, p.released_at, p.source_id
           FROM received_pages p JOIN received_releases s ON s.id = p.release_id
          WHERE s.reply_ref = ANY($1::uuid[]) AND p.kind IN ('taken_up', 'answer') AND p.stage <> 'overtaken'
          ORDER BY p.opened_at`,
        [ids]
      );
  const jobIds = [...new Set(work.map((w) => w.funded_by_job_id).filter((j): j is string => !!j))];
  const fundingLabels = new Map<string, string | null>(
    await Promise.all(
      jobIds.map(async (j) => [j, (await getFundingLabelForJob(j))?.label ?? null] as const)
    )
  );
  const group = <T extends { request_id: string }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(x.request_id, [...(m.get(x.request_id) ?? []), x]);
    return m;
  };
  const nodesBy = group(nodes);
  const tagsBy = group(tags);
  const sourcesBy = group(sources);
  const workBy = group(work);
  const ledgerBy = new Map(ledger.map((l) => [l.request_id, l]));
  const usd = (micro: string | number) => Math.round(Number(micro) / 10_000) / 100;
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    ask: r.ask,
    why: r.why,
    satisfied_by: r.satisfied_by,
    who_could: r.who_could,
    addressed_to: r.addressed_to,
    bears_on: (nodesBy.get(r.id) ?? []).map(({ id, text, kind, importance }) => ({
      id,
      text,
      kind,
      importance: importance == null ? null : Number(importance),
    })),
    importance: (() => {
      const xs = (nodesBy.get(r.id) ?? []).map((n) => n.importance).filter((x): x is number => x != null).map(Number);
      return xs.length > 0 ? Math.max(...xs) : null;
    })(),
    tags: (tagsBy.get(r.id) ?? []).map(({ slug, name }) => ({ slug, name })),
    bears_on_sources: (sourcesBy.get(r.id) ?? []).map(({ id, title, url }) => ({ id, title, url })),
    bears_on_text: r.bears_on_text,
    filed_by: { kind: r.filer_kind, label: filerLabel(r) },
    keeper: { kind: r.keeper_kind, label: keeperLabel(r) },
    state: r.state,
    state_note: r.state_note,
    filed_at: r.created_at,
    budget_usd: r.budget_micro_usd == null ? null : usd(r.budget_micro_usd),
    ledger: (() => {
      const l = ledgerBy.get(r.id);
      return l
        ? { action_id: l.id, variant: l.variant, status: l.status, cost_usd: usd(l.cost), backing_usd: usd(l.backing) }
        : null;
    })(),
    work: (workBy.get(r.id) ?? []).map((w) => ({
      by: w.by_label,
      outcome: w.outcome,
      summary: w.summary,
      at: w.created_at,
      funded_by: w.funded_by_job_id ? (fundingLabels.get(w.funded_by_job_id) ?? null) : null,
      research_run_id: w.research_run_id ?? null,
      run_id: w.run_id ?? null,
      budget_usd: w.budget_micro_usd == null ? null : usd(w.budget_micro_usd),
      quote_usd: w.quote_micro_usd == null ? null : usd(w.quote_micro_usd),
      funding: underQuoteMark(
        w.budget_micro_usd == null ? null : Number(w.budget_micro_usd),
        w.quote_micro_usd == null ? null : Number(w.quote_micro_usd)
      ),
    })),
    taken_up: takenUp.get(r.id) ?? [],
    ...(() => {
      const from = adoptions.find((a) => a.request_id === r.id);
      const above = adoptions.filter((a) => a.from_request_id === r.id);
      return {
        ...(from
          ? {
              taken_up_from: from.from_request_id
                ? { request_id: from.from_request_id, label: from.from_label ?? "" }
                : { public_request_id: from.public_request_id! },
            }
          : {}),
        ...(above.length > 0
          ? { taken_up_at: above.map((a) => ({ label: a.label, request_id: a.request_id, state: a.state })) }
          : {}),
        ...takenUpAbove(fromAbove.filter((f) => f.reply_ref === r.id)),
        ...(r.asked_of_face_id && r.asked_as
          ? {
              asked_of: {
                face_id: r.asked_of_face_id,
                name: r.asked_face_name ?? r.addressed_to ?? "",
                as: r.asked_as,
                budget_usd: usd(r.asked_budget_micro_usd ?? 0),
              },
            }
          : {}),
        ...(() => {
          const address = requestAddress(r, sent.get(r.id) ?? []);
          return address ? { address } : {};
        })(),
        ...(r.asked_of_face_id && r.asked_publisher_id
          ? { addressed_to_mandate: addressedToMandate(r, (takenUp.get(r.id) ?? []).find((t) => t.account_id === r.asked_publisher_id) ?? null) }
          : {}),
        ...(from?.from_paid && from.from_label ? { paid_from_below: { label: from.from_label } } : {}),
      };
    })(),
    matches: r.matches == null ? null : (matched.get(r.id) ?? []),
  }));
}

/**
 * Whether a budget is below a quote, to the cent: a quote of $4.50 funded
 * at $4.50 is funded at its quote however the micro-dollars round.
 */
export function isUnderQuote(budgetMicroUsd: number | null, quoteMicroUsd: number | null): boolean {
  if (budgetMicroUsd == null || quoteMicroUsd == null || !(quoteMicroUsd > 0)) return false;
  return Math.round(budgetMicroUsd / 10_000) < Math.round(quoteMicroUsd / 10_000);
}

/**
 * How a run funded below what its work was priced at reads on the work log
 * (#885): "funded at $2.00 of a $5.00 quote". Null for a run funded at its
 * quote or above, and for work that carried no price.
 */
export function underQuoteMark(budgetMicroUsd: number | null, quoteMicroUsd: number | null): string | null {
  if (!isUnderQuote(budgetMicroUsd, quoteMicroUsd)) return null;
  const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;
  return `funded at ${usd(budgetMicroUsd!)} of a ${usd(quoteMicroUsd!)} quote`;
}

/** One piece of work as a brief lists it: who, the outcome, the funding mark when under quote. */
export function workLabel(w: RequestView["work"][number]): string {
  const marks = [w.outcome, w.funding].filter(Boolean).join("; ");
  return `${w.by}${marks ? ` (${marks})` : ""}`;
}

/**
 * What the payer of a commission on a request's full work is told about its
 * quote (#885), by every path that commissions one (commissionAction): the
 * quote, plainly whether the budget is below it and what that means for the
 * run, and the earlier runs on the request that were funded below theirs,
 * with how each ended. It informs and refuses nothing: a commission's
 * budget is its payer's choice, a stage of a large request is a fair thing
 * to buy, and the quote is an estimate. What it stops is paying for a
 * starved run, or a third one, without knowing.
 */
export async function requestQuoteNote(input: {
  requestId: string;
  budgetMicroUsd: number;
  quoteMicroUsd: number;
}): Promise<{ underQuote: boolean; note: string }> {
  const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;
  const earlier = await rawQuery<{ outcome: string | null; budget: string; quote: string }>(
    `SELECT outcome, budget_micro_usd AS budget, quote_micro_usd AS quote
       FROM request_work
      WHERE request_id = $1 AND outcome IS NOT NULL
        AND budget_micro_usd IS NOT NULL AND quote_micro_usd IS NOT NULL
      ORDER BY created_at, id`,
    [input.requestId]
  ).catch(() => []);
  const starved = earlier.filter((w) => isUnderQuote(Number(w.budget), Number(w.quote)));
  const history = starved.length
    ? ` ${starved.length === 1 ? "One earlier run" : `${starved.length} earlier runs`} on this request ${starved.length === 1 ? "was" : "were"} funded below ${starved.length === 1 ? "its" : "their"} quote: ` +
      starved.map((w) => `${usd(Number(w.budget))} of ${usd(Number(w.quote))} (${w.outcome})`).join(", ") +
      ". Another run below the quote is likely to end the same way; get_request shows what each left."
    : "";
  if (!isUnderQuote(input.budgetMicroUsd, input.quoteMicroUsd)) {
    return { underQuote: false, note: `The work is quoted at ${usd(input.quoteMicroUsd)}; this budget covers it.${history}` };
  }
  return {
    underQuote: true,
    note:
      `Below the quote: the work is quoted at ${usd(input.quoteMicroUsd)} and this commission gives it ${usd(input.budgetMicroUsd)}. ` +
      "It runs all the same, since the budget is yours to set, but the run is told it is funded below the quote and will do only the part of the plan this covers. " +
      `Its work is recorded on the request as "${underQuoteMark(input.budgetMicroUsd, input.quoteMicroUsd)}", and what it leaves needs a further commission.` +
      history,
  };
}

/**
 * What a run is told when the request it works was asked for and paid for
 * from a label below its own. It is a limit on the run, so it is stated in
 * its task with the reason: the payer does not read this label, so a
 * petition to it is information going down and waits at the gate.
 */
export function paidFromBelowNote(label: string): string {
  return (
    `This request was asked for and paid for from \`${label}\`, which this run's label reads. Its asker ` +
    `does not read this label: what you report reaches them only through this label's gate, where it may ` +
    `be redacted or held, so write the report as you would any other. A petition for more money ` +
    `(petition_mandate) goes to its payer the same way and may not be answered while this run lasts, so ` +
    `plan to finish within the budget you have.`
  );
}

/**
 * The brief a run that takes up (or scopes) a request works from: the
 * request as filed, verbatim, and the work already done on it. Whoever
 * funded it adds nothing to it.
 */
export function requestBrief(request: RequestView): string {
  return [
    `Request ${request.id}`,
    `Asks for: ${request.ask}`,
    `Why: ${request.why}`,
    `What would satisfy it: ${request.satisfied_by}`,
    request.who_could ? `Who could do it: ${request.who_could}` : null,
    request.addressed_to ? `Addressed to: ${request.addressed_to}` : null,
    request.bears_on.length
      ? `Bears on: ${request.bears_on.map((n) => `${n.kind} ${n.id} ("${n.text}")`).join("; ")}`
      : null,
    request.bears_on_sources.length
      ? `Bears on sources: ${request.bears_on_sources.map((src) => `${src.title}${src.url ? ` (${src.url})` : ""}`).join("; ")}`
      : null,
    request.bears_on_text ? `Bears on, in words: ${request.bears_on_text}` : null,
    request.work.length
      ? `Work already done on it: ${request.work.map((w) => `${workLabel(w)}: ${w.summary}`).join(" | ")}`
      : null,
    request.paid_from_below ? paidFromBelowNote(request.paid_from_below.label) : null,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The document a request asks to have reviewed (#865): the one source it
 * bears on, when it bears on that source and on no node. A run that takes
 * such a request up examines the document for its own sake, and its
 * findings go on the document's page. A request that bears on a source and
 * on nodes too is about those nodes; one on several sources is not one
 * document's review. Null for every other request.
 */
export function documentUnderReview(
  request: Pick<RequestView, "bears_on" | "bears_on_sources">
): { id: string; title: string; url: string | null } | null {
  if (request.bears_on.length > 0 || request.bears_on_sources.length !== 1) return null;
  return request.bears_on_sources[0]!;
}

export async function getRequest(id: string): Promise<RequestView | null> {
  const rows = await rawQuery<RequestRowJoined>(`${REQUEST_SELECT} WHERE r.id = $1`, [id]);
  return (await assemble(rows))[0] ?? null;
}

/**
 * Requests, newest first unless ordered otherwise. `live` keeps the ones
 * still open to work (open, addressed, in progress); `claimId` keeps the
 * ones that bear on that node; `facets` counts what each filter would leave.
 */
// The cosine similarity a request needs to match a query by meaning alone,
// the same floor claim search defaults to (claimSearchParams.min_similarity).
const REQUEST_MIN_SIMILARITY = 0.3;

/** How a list of requests is ordered: newest, by the importance of what it bears on, or closest to a search. */
export type RequestOrder = "recent" | "importance" | "relevance";

export interface ListRequestsOptions {
  state?: RequestState;
  live?: boolean;
  claimId?: string;
  /** Keep the ones that bear on this document. */
  sourceId?: string;
  /**
   * Who keeps it: the Curator (a request bearing on several nodes or on
   * none) or a node's Steward (#764), so the Curator can list what it keeps.
   */
  keeper?: "curator" | "steward";
  /** Keep the ones bearing on a node with this topic (a tag slug, or one merged into it). */
  tag?: string;
  /**
   * Keep the ones open to anyone, the ones put to a particular party (named
   * in words, or a mandate another graph published here), or the ones
   * asked of `accountId` or an organization it is a member of.
   */
  asked?: "anyone" | "named" | "me";
  /** The reader, for asked: "me" and the count of what is asked of them. */
  accountId?: string | null;
  /**
   * The requests for an account or a mandate: asked of the account (or an
   * organization it is a member of), or matched with it by the request
   * matcher (request-matching-service.ts). What is asked of it comes first,
   * then the order asked for; each item says which it is (for_reader).
   */
  forReader?: { accountId: string } | { mandateId: string };
  /** Keep the ones whose work is open on the ledger with nothing yet behind it. */
  waiting?: boolean;
  /**
   * A search over what requests ask and why: by meaning, and by keyword
   * (web-search syntax) for exact terms, ranked by meaning.
   */
  q?: string;
  /**
   * 'recent' (newest first, the default without a search), 'importance'
   * (the most important node it bears on first; a request bearing on no
   * node last), or 'relevance' (closest to the search, the default with one).
   */
  order?: RequestOrder;
  limit?: number;
  offset?: number;
}

/** Counts of what each value of a filter would leave, under the other filters in force. */
export interface RequestFacets {
  states: { state: RequestState; count: number }[];
  tags: { slug: string; name: string; count: number }[];
  /** mine: asked of the reader or an organization they are a member of; null where nobody is signed in. */
  asked: { anyone: number; named: number; mine: number | null };
  waiting: number;
}

type RequestFilterKey = "state" | "tag" | "asked" | "waiting";

// The importance of the most important node a request bears on, read as the
// reader's layer has it (overlay-service.ts). Null for a request bearing on
// no node: it sorts last under 'importance'.
const requestImportanceSql = (): string =>
  `(SELECT max(${importanceSql("c")}) FROM request_targets t JOIN claims c ON c.id = t.claim_id WHERE t.request_id = r.id)`;

const NAMED_SQL = `(r.addressed_to IS NOT NULL OR r.asked_of_face_id IS NOT NULL)`;
// Built when used, not at import: tests that mock the ledger stub it whole.
const waitingSql = (): string => `EXISTS (SELECT 1 FROM actions a
   WHERE a.kind = 'request' AND a.target_ref = r.id::text AND a.status = 'open' AND ${COVERAGE_SQL} <= 0)`;
// How many topics the facet lists; the rest are reached from a request's own.
const FACET_TAGS = 12;

/**
 * The WHERE clause for a list's filters, leaving out the one named in
 * `without`: a facet counts what each of its values would leave, so it is
 * counted under every filter but its own. The search is never left out.
 */
async function requestWhere(
  opts: ListRequestsOptions,
  embedding: number[] | null,
  without?: RequestFilterKey
): Promise<{ where: string[]; params: unknown[]; similarity: string | null; tsq: string | null; forParam: string | null }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (without !== "state") {
    if (opts.state) {
      params.push(opts.state);
      where.push(`r.state = $${params.length}`);
    } else if (opts.live) {
      where.push(`r.state IN ('open', 'in_progress')`);
    }
  }
  if (opts.keeper) {
    params.push(opts.keeper);
    where.push(`r.keeper_kind = $${params.length}`);
  }
  if (opts.claimId) {
    params.push(opts.claimId);
    where.push(`EXISTS (SELECT 1 FROM request_targets t WHERE t.request_id = r.id AND t.claim_id = $${params.length})`);
  }
  if (opts.sourceId) {
    params.push(opts.sourceId);
    where.push(`EXISTS (SELECT 1 FROM request_targets t WHERE t.request_id = r.id AND t.source_id = $${params.length})`);
  }
  if (opts.tag && without !== "tag") {
    params.push(opts.tag);
    const n = params.length;
    where.push(`EXISTS (
      SELECT 1 FROM request_targets t
        JOIN taggings tg ON tg.subject_kind = 'claim' AND tg.subject_id = t.claim_id
        JOIN tags g ON g.id = tg.tag_id
       WHERE t.request_id = r.id
         AND (g.slug = $${n} OR g.merged_into IN (SELECT id FROM tags WHERE slug = $${n})))`);
  }
  if (opts.asked && without !== "asked") {
    if (opts.asked === "me") {
      if (!opts.accountId) throw new RequestError("asked=me lists what is asked of the account reading, so it needs one signed in");
      params.push(opts.accountId);
      where.push(askedOfAccountSql("r", `$${params.length}`));
    } else {
      where.push(opts.asked === "named" ? NAMED_SQL : `NOT ${NAMED_SQL}`);
    }
  }
  let forParam: string | null = null;
  if (opts.forReader) {
    params.push("accountId" in opts.forReader ? opts.forReader.accountId : opts.forReader.mandateId);
    forParam = `$${params.length}`;
    const { asked, matched } = forReaderSql(opts.forReader, forParam);
    where.push(`(${asked} OR ${matched})`);
  }
  if (opts.waiting && without !== "waiting") where.push(waitingSql());
  // A search works as claim search does (search-service.ts): keyword OR
  // semantic match for recall. Without an embedding of the query it falls
  // back to keyword matching, loudly (listRequests).
  let similarity: string | null = null;
  let tsq: string | null = null;
  const q = opts.q?.trim();
  if (q) {
    params.push(q);
    tsq = `websearch_to_tsquery('english', $${params.length})`;
    if (embedding) {
      params.push(`[${embedding.join(",")}]`, REQUEST_MIN_SIMILARITY);
      similarity = `1 - (r.embedding <=> $${params.length - 1}::vector)`;
      where.push(`(r.text_search @@ ${tsq} OR ${similarity} > $${params.length})`);
    } else {
      where.push(await requestTextMatch("r", tsq));
    }
  }
  return { where, params, similarity, tsq, forParam };
}

const whereClause = (where: string[]) => (where.length ? `WHERE ${where.join(" AND ")}` : "");

async function requestFacets(opts: ListRequestsOptions, embedding: number[] | null): Promise<RequestFacets> {
  const [states, tags, asked, waiting] = await Promise.all([
    requestWhere(opts, embedding, "state"),
    requestWhere(opts, embedding, "tag"),
    requestWhere(opts, embedding, "asked"),
    requestWhere(opts, embedding, "waiting"),
  ]);
  const [stateRows, tagRows, askedRows, waitingRows, mineRows] = await Promise.all([
    rawQuery<{ state: RequestState; n: number }>(
      `SELECT r.state, count(*)::int AS n FROM requests r ${whereClause(states.where)} GROUP BY r.state`,
      states.params
    ),
    rawQuery<{ slug: string; name: string; n: number }>(
      `SELECT g.slug, g.name, count(DISTINCT r.id)::int AS n
         FROM requests r
         JOIN request_targets t ON t.request_id = r.id
         JOIN taggings tg ON tg.subject_kind = 'claim' AND tg.subject_id = t.claim_id
         JOIN tags g ON g.id = tg.tag_id AND g.merged_into IS NULL
        ${whereClause(tags.where)}
        GROUP BY g.slug, g.name ORDER BY count(DISTINCT r.id) DESC, g.name LIMIT ${FACET_TAGS}`,
      tags.params
    ),
    rawQuery<{ named: boolean; n: number }>(
      `SELECT ${NAMED_SQL} AS named, count(*)::int AS n FROM requests r ${whereClause(asked.where)} GROUP BY 1`,
      asked.params
    ),
    rawQuery<{ n: number }>(
      `SELECT count(*)::int AS n FROM requests r ${whereClause([...waiting.where, waitingSql()])}`,
      waiting.params
    ),
    opts.accountId
      ? rawQuery<{ n: number }>(
          `SELECT count(*)::int AS n FROM requests r ${whereClause([
            ...asked.where,
            askedOfAccountSql("r", `$${asked.params.length + 1}`),
          ])}`,
          [...asked.params, opts.accountId]
        )
      : Promise.resolve(null),
  ]);
  return {
    states: REQUEST_STATES.map((state) => ({ state, count: stateRows.find((s) => s.state === state)?.n ?? 0 })).filter(
      (s) => s.count > 0
    ),
    tags: tagRows.map((t) => ({ slug: t.slug, name: t.name, count: t.n })),
    asked: {
      anyone: askedRows.find((a) => !a.named)?.n ?? 0,
      named: askedRows.find((a) => a.named)?.n ?? 0,
      mine: mineRows ? (mineRows[0]?.n ?? 0) : null,
    },
    waiting: waitingRows[0]?.n ?? 0,
  };
}

export async function listRequests(
  opts: ListRequestsOptions & { facets?: boolean } = {}
): Promise<{ items: RequestView[]; total: number; facets: RequestFacets | null }> {
  const q = opts.q?.trim();
  let queryEmbedding: number[] | null = null;
  if (q) {
    try {
      queryEmbedding = await generateEmbedding(q);
    } catch (err) {
      console.warn(
        `Request search embedding failed; falling back to keyword-only matching: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  const { where, params, similarity, tsq, forParam } = await requestWhere(opts, queryEmbedding);
  // Under a search: cosine similarity to the query, then keyword rank (the
  // ask weighs most; see requests.text_search), then recency; a request with
  // no embedding ranks after every scored one. Without one, newest first.
  // 'importance' puts the most important node a request bears on first and
  // breaks ties the same way.
  const recent = "r.created_at DESC, r.id";
  const relevance = tsq
    ? similarity
      ? `COALESCE(${similarity}, 0) DESC, ts_rank(r.text_search, ${tsq}) DESC, ${recent}`
      : `ts_rank(r.text_search, ${tsq}) DESC, ${recent}`
    : recent;
  // For an account, what is asked of it comes before what it was matched with; neither is scored.
  const askedFirst =
    opts.forReader && "accountId" in opts.forReader && forParam
      ? `(${forReaderSql(opts.forReader, forParam).asked}) DESC, `
      : "";
  const order =
    askedFirst +
    (opts.order === "importance"
      ? `${requestImportanceSql()} DESC NULLS LAST, ${relevance}`
      : opts.order === "recent"
        ? recent
        : relevance);
  const clause = whereClause(where);
  const [[count], facets] = await Promise.all([
    rawQuery<{ n: number }>(`SELECT count(*)::int AS n FROM requests r ${clause}`, params),
    opts.facets ? requestFacets(opts, queryEmbedding) : Promise.resolve(null),
  ]);
  params.push(opts.limit ?? 50, opts.offset ?? 0);
  const rows = await rawQuery<RequestRowJoined>(
    `${REQUEST_SELECT} ${clause} ORDER BY ${order} LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const items = await assemble(rows);
  if (opts.forReader && items.length > 0) {
    const { asked, matched } = forReaderSql(opts.forReader, "$2");
    const flags = await rawQuery<{ id: string; asked: boolean; matched: boolean }>(
      `SELECT r.id, (${asked}) AS asked, (${matched}) AS matched FROM requests r WHERE r.id = ANY($1::uuid[])`,
      [items.map((i) => i.id), "accountId" in opts.forReader ? opts.forReader.accountId : opts.forReader.mandateId]
    );
    const byId = new Map(flags.map((f) => [f.id, f]));
    // Which of its matches are the reader's own: the account and its organizations, or the mandate.
    const own = new Set(
      "mandateId" in opts.forReader
        ? [opts.forReader.mandateId]
        : [
            opts.forReader.accountId,
            ...(
              await rawQuery<{ organization_id: string }>(
                `SELECT organization_id FROM organization_members WHERE account_id = $1 AND removed_at IS NULL`,
                [opts.forReader.accountId]
              )
            ).map((m) => m.organization_id),
          ]
    );
    for (const item of items) {
      const f = byId.get(item.id);
      item.for_reader = {
        asked: Boolean(f?.asked),
        matched: Boolean(f?.matched),
        matches: (item.matches ?? []).filter((m) => own.has(m.id)),
      };
    }
  }
  return { items, total: count?.n ?? 0, facets };
}

/**
 * SQL for whether request `r` is asked of, and matched with, an account (or
 * an organization it is a member of) or a mandate, given as a parameter.
 * A mandate is never an addressee here, so nothing is asked of it.
 */
function forReaderSql(reader: { accountId: string } | { mandateId: string }, param: string): { asked: string; matched: string } {
  if ("mandateId" in reader) return { asked: "false", matched: matchedWithMandateSql("r", param) };
  return {
    asked: `COALESCE(${askedOfAccountSql("r", param)}, false)`,
    matched: `EXISTS (SELECT 1 FROM (SELECT ${param}::uuid AS id UNION SELECT organization_id FROM organization_members
                       WHERE account_id = ${param}::uuid AND removed_at IS NULL) m
                WHERE ${matchedWithAccountSql("r", "m.id")})`,
  };
}

/**
 * Why a request cannot bear on these ids. A node that was merged names its
 * survivor (#884), so the filer can address the request to it.
 */
async function noActiveNodeMessage(missing: string[]): Promise<string> {
  const merged = await mergedAliasRefusals(missing);
  const gone = missing.filter((id) => !merged.has(id));
  return [
    ...[...merged.values()].map((m) => m.message),
    ...(gone.length > 0 ? [`No active node ${gone.join(", ")}`] : []),
  ].join(" ");
}

/** What the gate has let through to a request from a label its reader may not read, in fixed words. */
function takenUpAbove(rows: { kind: string; released_at: Date | null; source_id: string | null }[]): {
  taken_up_above?: { said_at: string; answer: "through the gate" | "at the gate" | "none yet"; answer_source_id?: string };
} {
  const told = rows.find((r) => r.kind === "taken_up" && r.released_at);
  const answers = rows.filter((r) => r.kind === "answer");
  const through = [...answers].reverse().find((r) => r.released_at);
  if (!told && !through) return {};
  return {
    taken_up_above: {
      said_at: (told?.released_at ?? through!.released_at!).toISOString(),
      answer: through ? "through the gate" : answers.length > 0 ? "at the gate" : "none yet",
      ...(through?.source_id ? { answer_source_id: through.source_id } : {}),
    },
  };
}
