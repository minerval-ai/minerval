/**
 * Requests for help (docs/support.md, "Asking for help").
 *
 * A person asks from /account, about one item of theirs or about nothing in
 * particular, and a supporter answers in the same thread. A request about an
 * item opens a supporter's view on that row (the account's support page,
 * scrolled to it).
 *
 * What a supporter may read of what the person wrote. The account's
 * Assistant conversations and granting conversations quote what the person
 * wrote. A supporter reads one only when the person asked for help with it
 * and ticked that the supporter may read it (shares_content), and only while
 * the request is open; each reading is a support act the person is shown.
 * Otherwise a supporter sees the facts of each row and none of its words.
 *
 * How many a person may have open: OPEN_REQUESTS_MAX. A request asks for a
 * person's attention, which no owl prices, so this is a count (CLAUDE.md,
 * "Constraints on agents"); the route says it up front.
 */
import { rawQuery, withTransaction } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { agentNote, recordSupportAct, type MadeThrough } from "./support-service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The most requests one account may have open at once; a supporter's attention is what it guards. */
export const OPEN_REQUESTS_MAX = 5;
export const HELP_MESSAGE_MAX_CHARS = 4000;

/**
 * What a request may be about, with the table and column that say whose the
 * row is. `content` marks the kinds whose rows quote what the person wrote.
 */
export const HELP_SUBJECTS = {
  ledger_entry: { table: "owl_ledger", owner: "user_id", content: false, noun: "owl entry" },
  order: { table: "assessment_orders", owner: "user_id", content: false, noun: "assessment order" },
  budget_job: { table: "budget_jobs", owner: "user_id", content: false, noun: "funded job" },
  mandate: { table: "grants", owner: "funder_user_id", content: false, noun: "mandate" },
  purchase: { table: "checkout_sessions", owner: "user_id", content: false, noun: "purchase" },
  api_key: { table: "api_keys", owner: "user_id", content: false, noun: "API key" },
  contribution: { table: "contributions", owner: "contributor_id", content: false, noun: "contribution" },
  appeal: { table: "appeals", owner: "appellant_id", content: false, noun: "appeal" },
  run: { table: "agent_runs", owner: "user_id", content: false, noun: "run" },
  assistant_conversation: { table: "assistant_conversations", owner: "user_id", content: true, noun: "conversation with the Assistant" },
  grant_conversation: { table: "grant_conversations", owner: "user_id", content: true, noun: "conversation with a Grantmaker" },
} as const;

export type HelpSubjectKind = keyof typeof HELP_SUBJECTS;

export function isHelpSubjectKind(value: unknown): value is HelpSubjectKind {
  return typeof value === "string" && value in HELP_SUBJECTS;
}

type Result<T, C extends string> = { ok: true; value: T } | { ok: false; code: C; message: string };
function fail<C extends string>(code: C, message: string): { ok: false; code: C; message: string } {
  return { ok: false, code, message };
}

/**
 * Whose a row is, whatever label it carries. A person names rows of their
 * own; the check reads only the owner column, never the row's text.
 */
function rowOwner(kind: HelpSubjectKind, id: string): Promise<string | null> {
  const subject = HELP_SUBJECTS[kind];
  return withSystemClearance(
    "Whose a row is, read from its owner column alone, to check that a request for help names a row of the person's own.",
    async () => {
      const [row] = await rawQuery<{ owner: string }>(
        `SELECT ${subject.owner}::text AS owner FROM ${subject.table} WHERE id::text = $1`,
        [id]
      );
      return row?.owner ?? null;
    }
  );
}

export interface HelpMessageView {
  id: string;
  from_support: boolean;
  /** The author's display name; a supporter's, or the person's own. */
  author: string | null;
  /** How it was written: in a page, or by an agent through a credential (support-service.ts, MADE_THROUGH). */
  made_through: string;
  /** A message from support that an agent wrote with a supporter's credential. The person is shown this. */
  by_agent: boolean;
  /** The author as the thread names them: "Rae Okafor", or "Rae Okafor (an agent, with an API key)". */
  author_label: string | null;
  body: string;
  created_at: Date;
}

export interface HelpRequestView {
  id: string;
  account_id: string;
  account_name: string;
  subject_kind: string | null;
  subject_id: string | null;
  /** What the subject is, in words. */
  subject: string | null;
  shares_content: boolean;
  status: string;
  opened_at: Date;
  closed_at: Date | null;
  closed_by_support: boolean | null;
  last_message_at: Date | null;
  last_from_support: boolean | null;
  /**
   * Whose turn it is on an open request: "support" when the person wrote last
   * (or support has not answered), "person" when support did; null once closed.
   */
  waiting_on: "support" | "person" | null;
  /** When it was passed to a person on the support team, and why; null when it was not, or a supporter at the desk has answered since. */
  handed_over_at: Date | null;
  handover_note: string | null;
  messages?: HelpMessageView[];
}

const SELECT_REQUEST = `
  SELECT h.*, c.display_name AS account_name,
         (h.closed_by IS NOT NULL AND h.closed_by <> h.account_id) AS closed_by_support,
         (SELECT max(m.created_at) FROM help_request_messages m WHERE m.help_request_id = h.id) AS last_message_at,
         (SELECT m.from_support FROM help_request_messages m WHERE m.help_request_id = h.id
           ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_from_support
    FROM help_requests h JOIN contributors c ON c.id = h.account_id`;

type RequestRow = {
  id: string;
  account_id: string;
  account_name: string;
  subject_kind: string | null;
  subject_id: string | null;
  shares_content: boolean;
  status: string;
  opened_at: Date;
  closed_at: Date | null;
  closed_by_support: boolean | null;
  last_message_at: Date | null;
  last_from_support: boolean | null;
  handed_over_at: Date | null;
  handover_note: string | null;
};

function view(r: RequestRow): HelpRequestView {
  return {
    id: r.id,
    account_id: r.account_id,
    account_name: r.account_name,
    subject_kind: r.subject_kind,
    subject_id: r.subject_id,
    subject: r.subject_kind && isHelpSubjectKind(r.subject_kind) ? HELP_SUBJECTS[r.subject_kind].noun : null,
    shares_content: r.shares_content,
    status: r.status,
    opened_at: r.opened_at,
    closed_at: r.closed_at,
    closed_by_support: r.status === "closed" ? r.closed_by_support : null,
    last_message_at: r.last_message_at,
    last_from_support: r.last_from_support,
    waiting_on: r.status !== "open" ? null : r.last_from_support ? "person" : "support",
    handed_over_at: r.handed_over_at,
    handover_note: r.handover_note,
  };
}

async function messagesOf(requestId: string): Promise<HelpMessageView[]> {
  const rows = await rawQuery<Omit<HelpMessageView, "by_agent" | "author_label">>(
    `SELECT m.id, m.from_support, c.display_name AS author, m.made_through, m.body, m.created_at
       FROM help_request_messages m LEFT JOIN contributors c ON c.id = m.author_id
      WHERE m.help_request_id = $1
      ORDER BY m.created_at, m.id`,
    [requestId]
  );
  return rows.map((m) => {
    // Only support's messages are marked: what the person sends through an
    // agent of their own is still theirs.
    const note = m.from_support ? agentNote(m.made_through) : null;
    return { ...m, by_agent: note !== null, author_label: note && m.author ? `${m.author} (${note})` : m.author };
  });
}

export type OpenFailure =
  | "MESSAGE_REQUIRED"
  | "UNKNOWN_SUBJECT_KIND"
  | "UNKNOWN_SUBJECT"
  | "NOTHING_TO_SHARE"
  | "TOO_MANY_OPEN";

/** Open a request for help, with its first message. */
export async function openHelpRequest(input: {
  accountId: string;
  message: string;
  subjectKind?: string | null;
  subjectId?: string | null;
  shareContent?: boolean;
  madeThrough?: MadeThrough;
}): Promise<Result<HelpRequestView, OpenFailure>> {
  const message = input.message.trim();
  if (message.length === 0 || message.length > HELP_MESSAGE_MAX_CHARS) {
    return fail("MESSAGE_REQUIRED", `Say what you need help with, in at most ${HELP_MESSAGE_MAX_CHARS} characters.`);
  }
  const kind = input.subjectKind?.trim() || null;
  const subjectId = input.subjectId?.trim() || null;
  if ((kind === null) !== (subjectId === null)) {
    return fail("UNKNOWN_SUBJECT", "A request about an item names both its kind (subject_kind) and its id (subject_id).");
  }
  if (kind !== null) {
    if (!isHelpSubjectKind(kind)) {
      return fail("UNKNOWN_SUBJECT_KIND", `A request may be about one of: ${Object.keys(HELP_SUBJECTS).join(", ")}.`);
    }
    if ((await rowOwner(kind, subjectId!)) !== input.accountId) {
      return fail("UNKNOWN_SUBJECT", `This account has no ${HELP_SUBJECTS[kind].noun} with that id.`);
    }
  }
  const share = input.shareContent === true;
  if (share && (kind === null || !HELP_SUBJECTS[kind as HelpSubjectKind].content)) {
    return fail(
      "NOTHING_TO_SHARE",
      "Only a request about a conversation (with the Assistant or a Grantmaker) can let a supporter read what was written."
    );
  }
  const id = await withTransaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('help-requests:' || $1, 0))`, [input.accountId]);
    const [open] = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM help_requests WHERE account_id = $1 AND status = 'open'`,
      [input.accountId]
    );
    if ((open?.n ?? 0) >= OPEN_REQUESTS_MAX) return null;
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO help_requests (account_id, subject_kind, subject_id, shares_content)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [input.accountId, kind, subjectId, share]
    );
    await tx.query(
      `INSERT INTO help_request_messages (help_request_id, author_id, from_support, body, made_through)
       VALUES ($1, $2, false, $3, $4)`,
      [row!.id, input.accountId, message, input.madeThrough ?? "page"]
    );
    return row!.id;
  });
  if (!id) {
    return fail(
      "TOO_MANY_OPEN",
      `An account may have ${OPEN_REQUESTS_MAX} requests for help open at once. Add to one of them, or close one that is answered.`
    );
  }
  return { ok: true, value: (await getHelpRequest(id))! };
}

export async function getHelpRequest(id: string): Promise<HelpRequestView | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await rawQuery<RequestRow>(`${SELECT_REQUEST} WHERE h.id = $1`, [id]);
  if (!row) return null;
  return { ...view(row), messages: await messagesOf(id) };
}

/** The account's own requests, newest first. */
export async function listMyHelpRequests(accountId: string): Promise<HelpRequestView[]> {
  const rows = await rawQuery<RequestRow>(`${SELECT_REQUEST} WHERE h.account_id = $1 ORDER BY h.opened_at DESC LIMIT 100`, [
    accountId,
  ]);
  return rows.map(view);
}

/**
 * The supporters' queue: open requests oldest first, or closed ones newest
 * first, or every request of one account. On open requests, `waitingOn`
 * keeps those whose turn it is ("support": the person wrote last) and
 * `handedOver` those passed, or not passed, to a person on the team: an
 * agent working the queue asks for waiting_on "support" and handed_over
 * false, and leaves the rest to people.
 */
export async function listHelpRequests(opts: {
  status?: "open" | "closed";
  accountId?: string;
  limit?: number;
  waitingOn?: "support" | "person";
  handedOver?: boolean;
}): Promise<HelpRequestView[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  if (opts.accountId) {
    const rows = await rawQuery<RequestRow>(`${SELECT_REQUEST} WHERE h.account_id = $1 ORDER BY h.opened_at DESC LIMIT $2`, [
      opts.accountId,
      limit,
    ]);
    return rows.map(view);
  }
  const status = opts.status ?? "open";
  const rows = await rawQuery<RequestRow>(
    `${SELECT_REQUEST} WHERE h.status = $1
       AND ($3::boolean IS NULL OR (h.handed_over_at IS NOT NULL) = $3)
     ORDER BY h.opened_at ${status === "open" ? "ASC" : "DESC"} LIMIT $2`,
    [status, limit, status === "open" ? (opts.handedOver ?? null) : null]
  );
  const views = rows.map(view);
  return status === "open" && opts.waitingOn ? views.filter((v) => v.waiting_on === opts.waitingOn) : views;
}

export type ReplyFailure = "NOT_FOUND" | "CLOSED" | "MESSAGE_REQUIRED";

/**
 * Add a message. `asSupport` when a supporter writes; the person who opened
 * the request writes as themselves. A closed request takes no more: the
 * person opens a new one.
 */
export async function addHelpMessage(input: {
  requestId: string;
  authorId: string;
  asSupport: boolean;
  body: string;
  madeThrough?: MadeThrough;
}): Promise<Result<HelpRequestView, ReplyFailure>> {
  const body = input.body.trim();
  if (body.length === 0 || body.length > HELP_MESSAGE_MAX_CHARS) {
    return fail("MESSAGE_REQUIRED", `A message is between 1 and ${HELP_MESSAGE_MAX_CHARS} characters.`);
  }
  const request = await getHelpRequest(input.requestId);
  if (!request) return fail("NOT_FOUND", "No request for help has that id.");
  if (request.status !== "open") return fail("CLOSED", "This request is closed. Open a new one to ask again.");
  const through = input.madeThrough ?? "page";
  await withTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO help_request_messages (help_request_id, author_id, from_support, body, made_through)
       VALUES ($1, $2, $3, $4, $5)`,
      [input.requestId, input.authorId, input.asSupport, body, through]
    );
    // A person on the team answering at the desk has taken up what was
    // handed over to them.
    if (input.asSupport && through === "page") {
      await tx.query(
        `UPDATE help_requests SET handed_over_at = NULL, handed_over_by = NULL, handover_note = NULL
          WHERE id = $1 AND handed_over_at IS NOT NULL`,
        [input.requestId]
      );
    }
  });
  return { ok: true, value: (await getHelpRequest(input.requestId))! };
}

export const HANDOVER_NOTE_MAX_CHARS = 2000;

/**
 * Pass an open request to a person on the support team: an agent working
 * the queue does this with what it cannot or should not settle (a correction
 * above its ceilings, a judgment it is unsure of, a person who asks for a
 * human). The note is for supporters and is not shown to the person; tell
 * the person in a reply that a person will pick it up. It stays handed over
 * until a supporter answers at the desk.
 */
export async function handOverHelpRequest(input: {
  requestId: string;
  by: string;
  note: string;
}): Promise<Result<HelpRequestView, "NOT_FOUND" | "CLOSED" | "NOTE_REQUIRED">> {
  const note = input.note.trim();
  if (note.length === 0 || note.length > HANDOVER_NOTE_MAX_CHARS) {
    return fail("NOTE_REQUIRED", `Say what a person needs to know, in at most ${HANDOVER_NOTE_MAX_CHARS} characters.`);
  }
  if (!UUID_RE.test(input.requestId)) return fail("NOT_FOUND", "No request for help has that id.");
  const rows = await rawQuery(
    `UPDATE help_requests SET handed_over_at = now(), handed_over_by = $2, handover_note = $3
      WHERE id = $1 AND status = 'open' RETURNING id`,
    [input.requestId, input.by, note]
  );
  if (rows.length === 0) {
    const exists = await getHelpRequest(input.requestId);
    return exists ? fail("CLOSED", "This request is closed.") : fail("NOT_FOUND", "No request for help has that id.");
  }
  return { ok: true, value: (await getHelpRequest(input.requestId))! };
}

export async function closeHelpRequest(input: {
  requestId: string;
  closedBy: string;
}): Promise<Result<HelpRequestView, "NOT_FOUND" | "CLOSED">> {
  if (!UUID_RE.test(input.requestId)) return fail("NOT_FOUND", "No request for help has that id.");
  const rows = await rawQuery(
    `UPDATE help_requests SET status = 'closed', closed_at = now(), closed_by = $2
      WHERE id = $1 AND status = 'open' RETURNING id`,
    [input.requestId, input.closedBy]
  );
  if (rows.length === 0) {
    const exists = await getHelpRequest(input.requestId);
    return exists ? fail("CLOSED", "This request is already closed.") : fail("NOT_FOUND", "No request for help has that id.");
  }
  return { ok: true, value: (await getHelpRequest(input.requestId))! };
}

export type SharedFailure = "NOT_FOUND" | "NOT_SHARED" | "CLOSED" | "GONE";

/**
 * The conversation a person shared in a request for help, for a supporter:
 * only when the request is about a conversation, says it may be read, and is
 * still open. Each reading is a support act the person is shown.
 */
export async function readSharedContent(input: {
  requestId: string;
  supporterId: string;
  madeThrough?: MadeThrough;
}): Promise<Result<{ kind: string; id: string; title: string | null; messages: unknown }, SharedFailure>> {
  const request = await getHelpRequest(input.requestId);
  if (!request) return fail("NOT_FOUND", "No request for help has that id.");
  if (!request.shares_content || !request.subject_kind || !request.subject_id) {
    return fail("NOT_SHARED", "The person did not share what they wrote in this request. Ask them to, in a new request.");
  }
  if (request.status !== "open") return fail("CLOSED", "What was shared can be read only while the request is open.");
  const kind = request.subject_kind as HelpSubjectKind;
  const table = HELP_SUBJECTS[kind].table;
  const titleColumn = kind === "assistant_conversation" ? "title" : "NULL::text";
  const row = await withSystemClearance(
    "A conversation its person shared in an open request for help, read for a supporter, whatever label it was at; the reading is a support act the person is shown.",
    async () => {
      const [found] = await rawQuery<{ title: string | null; messages: unknown }>(
        `SELECT ${titleColumn} AS title, messages FROM ${table} WHERE id = $1 AND user_id = $2`,
        [request.subject_id, request.account_id]
      );
      return found ?? null;
    }
  );
  if (!row) return fail("GONE", "The conversation is no longer there.");
  await withTransaction((tx) =>
    recordSupportAct(tx, {
      accountId: request.account_id,
      actor: { kind: "supporter", id: input.supporterId, through: input.madeThrough ?? "page" },
      act: "shared_content_read",
      reason: "Read the conversation the person shared in their request for help.",
      subjectKind: kind,
      subjectId: request.subject_id,
      helpRequestId: request.id,
    })
  );
  return { ok: true, value: { kind, id: request.subject_id, title: row.title, messages: row.messages } };
}
