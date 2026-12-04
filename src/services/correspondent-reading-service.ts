/**
 * The reading room for Correspondents (#1281): finding them, reading what
 * they publish across all of them, and following them.
 *
 * Nothing here knows what kind of output a correspondent makes. An essay, a
 * note, a digest and an alert are the same row (title, optional summary,
 * Markdown body, items), and every list returns them the same way, so a
 * correspondent that takes up a new form needs nothing new here.
 *
 * What an output quotes from the graph is kept apart from what the
 * correspondent says. Each item carries the node's judgment when the output
 * was published (`then`, written by correspondent-service.ts) and, on every
 * read, as the graph holds it now (`now`), so a reader arriving later sees
 * both. Neither is the correspondent's own.
 *
 * Follows and saves are an account's own choices, kept at the label of what
 * they point at. The combined feed is fetched by a feed reader that cannot
 * sign in, so it is read at the published label only (src/labels.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { rawQuery } from "../db/client.js";
import { sameLabelOnly } from "../db/clearance.js";
import { getClaimCards } from "./claim-card-service.js";
import {
  CORRESPONDENT_COLUMNS,
  UPDATE_COLUMNS,
  isUuid,
  judgmentOf,
  type CorrespondentRow,
  type CorrespondentUpdateRow,
  type ItemJudgment,
} from "./correspondent-service.js";

const C_COLS = CORRESPONDENT_COLUMNS.map((c) => `c.${c}`).join(", ");

/** How often a correspondent wakes, as the directory filters it. */
export const CADENCES = ["daily", "weekly", "on_change"] as const;
export type Cadence = (typeof CADENCES)[number];

export const DIRECTORY_SORTS = ["recent", "newest"] as const;
export type DirectorySort = (typeof DIRECTORY_SORTS)[number];

function clamp(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : dflt;
}

/**
 * The directory: correspondents matching a search, a tag, a cadence, newest
 * output first (or newest correspondent first). Retired ones are left out
 * unless asked for.
 */
export async function listDirectory(opts: {
  q?: string;
  tagId?: string;
  cadence?: Cadence;
  sort?: DirectorySort;
  includeRetired?: boolean;
  limit?: number;
  offset?: number;
}): Promise<{ rows: CorrespondentRow[]; total: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (!opts.includeRetired) where.push(`c.status <> 'retired'`);
  const q = opts.q?.trim();
  if (q) {
    const like = p(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    where.push(`(c.title ILIKE ${like} OR c.name ILIKE ${like} OR c.audience ILIKE ${like} OR c.brief ILIKE ${like})`);
  }
  if (opts.tagId && isUuid(opts.tagId)) where.push(`${p(opts.tagId)}::uuid = ANY(c.scope_tag_ids)`);
  if (opts.cadence === "daily") where.push(`c.heartbeat_hours BETWEEN 1 AND 24`);
  if (opts.cadence === "weekly") where.push(`c.heartbeat_hours BETWEEN 25 AND 168`);
  if (opts.cadence === "on_change") where.push(`c.triggers ? 'graph_change'`);
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const order =
    opts.sort === "newest"
      ? "c.created_at DESC, c.id DESC"
      : "c.last_update_at DESC NULLS LAST, c.created_at DESC, c.id DESC";
  const limit = clamp(opts.limit, 1, 100, 25);
  const offset = clamp(opts.offset, 0, 1_000_000, 0);
  const whereParams = [...params];
  const page = `LIMIT ${p(limit)} OFFSET ${p(offset)}`;
  const [rows, [count]] = await Promise.all([
    rawQuery<CorrespondentRow>(`SELECT ${C_COLS} FROM correspondents c ${whereSql} ORDER BY ${order} ${page}`, params),
    rawQuery<{ n: number }>(`SELECT COUNT(*)::int AS n FROM correspondents c ${whereSql}`, whereParams),
  ]);
  return { rows, total: Number(count?.n ?? 0) };
}

// ---------------------------------------------------------------------------
// Outputs across correspondents
// ---------------------------------------------------------------------------

/** An output with the correspondent it is by, as a list shows it. */
export interface UpdateWithAuthor extends CorrespondentUpdateRow {
  correspondent_title: string;
  correspondent_name: string | null;
  correspondent_audience: string;
}

/** A position in a list of outputs, newest first: the last one shown. */
export function updatesCursor(u: Pick<CorrespondentUpdateRow, "id" | "created_at">): string {
  return Buffer.from(`${new Date(u.created_at).toISOString()}|${u.id}`).toString("base64url");
}

function decodeUpdatesCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  if (!at || !isUuid(id) || Number.isNaN(Date.parse(at))) return null;
  return { at, id };
}

/**
 * Outputs newest first: from everyone, from a list of correspondents, from
 * what an account follows (paused follows left out), or what it saved.
 */
export async function listUpdates(opts: {
  correspondentIds?: string[];
  followedBy?: string;
  savedBy?: string;
  before?: string;
  limit?: number;
}): Promise<{ updates: UpdateWithAuthor[]; next: string | null }> {
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (opts.correspondentIds) {
    where.push(`u.correspondent_id = ANY(${p(opts.correspondentIds.filter(isUuid))}::uuid[])`);
  }
  if (opts.followedBy) {
    where.push(
      `u.correspondent_id IN (SELECT correspondent_id FROM correspondent_follows WHERE account_id = ${p(opts.followedBy)} AND NOT paused)`
    );
  }
  if (opts.savedBy) {
    where.push(`u.id IN (SELECT update_id FROM correspondent_saved_updates WHERE account_id = ${p(opts.savedBy)})`);
  }
  const before = decodeUpdatesCursor(opts.before);
  if (before) where.push(`(u.created_at, u.id) < (${p(before.at)}::timestamptz, ${p(before.id)}::uuid)`);
  const limit = clamp(opts.limit, 1, 50, 20);
  const cols = UPDATE_COLUMNS.split(", ").map((c) => `u.${c}`).join(", ");
  const rows = await rawQuery<UpdateWithAuthor>(
    `SELECT ${cols}, c.title AS correspondent_title, c.name AS correspondent_name, c.audience AS correspondent_audience
       FROM correspondent_updates u JOIN correspondents c ON c.id = u.correspondent_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY u.created_at DESC, u.id DESC
      LIMIT ${p(limit + 1)}`,
    params
  );
  const updates = rows.slice(0, limit);
  return { updates, next: rows.length > limit ? updatesCursor(updates[updates.length - 1]!) : null };
}

/**
 * The graph's judgment now of the nodes these outputs quote, by claim id.
 * `perUpdate` bounds how many items of each are looked up: a list shows the
 * first few, a single output all of them.
 */
export async function judgmentsNow(
  updates: Array<Pick<CorrespondentUpdateRow, "items">>,
  perUpdate = Infinity
): Promise<Map<string, ItemJudgment>> {
  const ids = [...new Set(updates.flatMap((u) => (u.items ?? []).slice(0, perUpdate).map((i) => i.claim_id)))];
  const cards = await getClaimCards(ids);
  return new Map([...cards].map(([id, card]) => [id, judgmentOf(card)]));
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export interface CorrespondentRunRow {
  id: string;
  update_id: string | null;
  update_title: string | null;
  failed: boolean;
  note: string | null;
  created_at: Date;
}

/** Every run of a correspondent, newest first, with what it published, if anything. */
export async function listRuns(
  correspondentId: string,
  opts: { limit?: number; offset?: number } = {}
): Promise<{ runs: CorrespondentRunRow[]; total: number }> {
  const limit = clamp(opts.limit, 1, 100, 20);
  const offset = clamp(opts.offset, 0, 1_000_000, 0);
  const [runs, [count]] = await Promise.all([
    rawQuery<CorrespondentRunRow>(
      `SELECT r.id, r.update_id, u.title AS update_title, r.failed, r.note, r.created_at
         FROM correspondent_runs r LEFT JOIN correspondent_updates u ON u.id = r.update_id
        WHERE r.correspondent_id = $1
        ORDER BY r.created_at DESC, r.id DESC LIMIT $2 OFFSET $3`,
      [correspondentId, limit, offset]
    ),
    rawQuery<{ n: number }>(`SELECT COUNT(*)::int AS n FROM correspondent_runs WHERE correspondent_id = $1`, [
      correspondentId,
    ]),
  ]);
  return { runs, total: Number(count?.n ?? 0) };
}

// ---------------------------------------------------------------------------
// Following and saving
// ---------------------------------------------------------------------------

export interface FollowRow {
  correspondent_id: string;
  paused: boolean;
  created_at: Date;
  title: string;
  name: string | null;
  audience: string;
  status: string;
  last_update_at: Date | null;
}

/**
 * Follow a correspondent, or change a follow (pause, resume). The row is at
 * the correspondent's label. Null when the account cannot read it.
 */
export async function follow(accountId: string, correspondentId: string, paused = false): Promise<FollowRow | null> {
  if (!isUuid(correspondentId)) return null;
  const done = await rawQuery<{ correspondent_id: string }>(
    `INSERT INTO correspondent_follows (account_id, correspondent_id, paused, sensitivity_label)
     SELECT $1, id, $3, sensitivity_label FROM correspondents WHERE id = $2
     ON CONFLICT (account_id, correspondent_id) DO UPDATE SET paused = EXCLUDED.paused
     ${sameLabelOnly("correspondent_follows")}
     RETURNING correspondent_id`,
    [accountId, correspondentId, paused]
  );
  if (done.length === 0) return null;
  return (await listFollows(accountId)).find((f) => f.correspondent_id === correspondentId) ?? null;
}

export async function unfollow(accountId: string, correspondentId: string): Promise<boolean> {
  if (!isUuid(correspondentId)) return false;
  const rows = await rawQuery(
    `DELETE FROM correspondent_follows WHERE account_id = $1 AND correspondent_id = $2 RETURNING 1`,
    [accountId, correspondentId]
  );
  return rows.length > 0;
}

/** What an account follows, most recently published first. */
export async function listFollows(accountId: string): Promise<FollowRow[]> {
  return rawQuery<FollowRow>(
    `SELECT f.correspondent_id, f.paused, f.created_at, c.title, c.name, c.audience, c.status, c.last_update_at
       FROM correspondent_follows f JOIN correspondents c ON c.id = f.correspondent_id
      WHERE f.account_id = $1
      ORDER BY c.last_update_at DESC NULLS LAST, f.created_at DESC`,
    [accountId]
  );
}

/** Save an output to read again, at its label. False when the account cannot read it. */
export async function saveUpdate(accountId: string, updateId: string): Promise<boolean> {
  if (!isUuid(updateId)) return false;
  const rows = await rawQuery(
    `INSERT INTO correspondent_saved_updates (account_id, update_id, sensitivity_label)
     SELECT $1, id, sensitivity_label FROM correspondent_updates WHERE id = $2
     ON CONFLICT (account_id, update_id) DO NOTHING
     RETURNING 1`,
    [accountId, updateId]
  );
  if (rows.length > 0) return true;
  const [seen] = await rawQuery(`SELECT 1 FROM correspondent_updates WHERE id = $1`, [updateId]);
  return Boolean(seen);
}

export async function unsaveUpdate(accountId: string, updateId: string): Promise<boolean> {
  if (!isUuid(updateId)) return false;
  const rows = await rawQuery(
    `DELETE FROM correspondent_saved_updates WHERE account_id = $1 AND update_id = $2 RETURNING 1`,
    [accountId, updateId]
  );
  return rows.length > 0;
}

/** Which of these outputs an account saved. */
export async function savedAmong(accountId: string, updateIds: string[]): Promise<Set<string>> {
  if (updateIds.length === 0) return new Set();
  const rows = await rawQuery<{ update_id: string }>(
    `SELECT update_id FROM correspondent_saved_updates WHERE account_id = $1 AND update_id = ANY($2::uuid[])`,
    [accountId, updateIds]
  );
  return new Set(rows.map((r) => r.update_id));
}

// ---------------------------------------------------------------------------
// The combined feed
// ---------------------------------------------------------------------------

const FEED_KEY_PREFIX = "mcf_";

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * A new key for an account's combined feed; the old one, if any, stops
 * working. Only its hash is kept, so it is shown once.
 */
export async function resetFeedKey(accountId: string): Promise<string> {
  const key = FEED_KEY_PREFIX + randomBytes(24).toString("base64url");
  await rawQuery(
    `INSERT INTO correspondent_feed_keys (account_id, key_hash) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET key_hash = EXCLUDED.key_hash, created_at = now()`,
    [accountId, hashKey(key)]
  );
  return key;
}

/** The account a feed key belongs to, or null. */
export async function accountForFeedKey(key: string): Promise<string | null> {
  if (!key.startsWith(FEED_KEY_PREFIX)) return null;
  const [row] = await rawQuery<{ account_id: string }>(
    `SELECT account_id FROM correspondent_feed_keys WHERE key_hash = $1`,
    [hashKey(key)]
  );
  return row?.account_id ?? null;
}

function xmlEscape(s: string): string {
  return s.replace(/[<>&'"]/g, (ch) =>
    ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : ch === "'" ? "&apos;" : "&quot;"
  );
}

/** What an account follows, as an Atom feed: each entry links to its page on the site. */
export function combinedAtom(updates: UpdateWithAuthor[], opts: { webBase: string; selfUrl: string }): string {
  const updated = updates[0] ? new Date(updates[0].created_at).toISOString() : new Date().toISOString();
  const entries = updates
    .map((u) => {
      const href = `${opts.webBase}/correspondents/${u.correspondent_id}/updates/${u.id}`;
      const summary = u.summary ?? u.body.slice(0, 600);
      return (
        `  <entry>\n` +
        `    <id>urn:minerval:correspondent-update:${u.id}</id>\n` +
        `    <title>${xmlEscape(u.title)}</title>\n` +
        `    <author><name>${xmlEscape(u.correspondent_name ?? u.correspondent_title)}</name></author>\n` +
        `    <link href="${xmlEscape(href)}"/>\n` +
        `    <updated>${new Date(u.created_at).toISOString()}</updated>\n` +
        `    <summary type="text">${xmlEscape(summary)}</summary>\n` +
        `  </entry>`
      );
    })
    .join("\n");
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<feed xmlns="http://www.w3.org/2005/Atom">\n` +
    `  <title>Correspondents you follow</title>\n` +
    `  <id>${xmlEscape(opts.selfUrl.split("?")[0]!)}</id>\n` +
    `  <link rel="self" href="${xmlEscape(opts.selfUrl)}"/>\n` +
    `  <updated>${updated}</updated>\n` +
    (entries ? `${entries}\n` : "") +
    `</feed>\n`
  );
}

/** An OPML list of the feeds of what an account follows, for moving to a feed reader. */
export function followsOpml(follows: FollowRow[], opts: { apiBase: string }): string {
  const outlines = follows
    .map((f) => {
      const title = xmlEscape(f.name ?? f.title);
      const url = xmlEscape(`${opts.apiBase}/correspondents/${f.correspondent_id}/feed`);
      return `    <outline type="rss" text="${title}" title="${title}" xmlUrl="${url}"/>`;
    })
    .join("\n");
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<opml version="2.0">\n` +
    `  <head><title>Correspondents you follow</title></head>\n` +
    `  <body>\n` +
    (outlines ? `${outlines}\n` : "") +
    `  </body>\n` +
    `</opml>\n`
  );
}
