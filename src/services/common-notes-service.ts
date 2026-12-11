/**
 * Common Notes: posts in, notes out, votes back (docs/common-notes.md).
 *
 * Common Notes (commonnotes.net) puts short sourced notes beside passages of
 * posts. The public graph is registered there as a notewriter. Three things
 * happen here, each through the notewriter API (common-notes-client.ts):
 *
 *   Reading. A lookout follows Common Notes as a feed of kind
 *   'common_notes' (feed-service.ts). Each poll lists the posts Common
 *   Notes covers and reads a new post's text once, which is stored as the
 *   item's page, so an ingest extracts from the very text a note's passage
 *   has to be copied from. Video is left out: its text is a transcript, and
 *   a note on it needs times this does not record.
 *
 *   Proposing. A Correspondent whose outlet is 'common_notes' reads the
 *   instances the graph recorded on those posts with the graph's judgment
 *   of each (passagesOnPosts), and proposes a note beside a passage
 *   (proposeCommonNote), citing the node the passage states or one it
 *   implies or bears on. Which passages call for a note is the
 *   correspondent's judgment under its prompt (prompts/common-notes.ts),
 *   and the manager's when deciding. The proposal is held.
 *
 *   Deciding. The mandate's manager lets a held note through or holds it
 *   back (decideCommonNote). Letting it through reserves the post at Common
 *   Notes, posts the note and finishes the reservation, in that order and
 *   only then: a reservation is never held for reading. A posted note cannot
 *   be changed or withdrawn at Common Notes.
 *
 *   Votes. readCommonNotesVotes copies readers' votes onto our rows. They
 *   are a record of how the notes serve their readers, read by the
 *   correspondent and its Grantmaker, and touch no claim.
 *
 * Only the public graph does any of this: notes go out under the graph's
 * name on someone else's site.
 */
import { rawQuery } from "../db/client.js";
import { loadConfig, type Config } from "../config.js";
import { membersOnly } from "../permissions.js";
import { currentLabel } from "../llm/usage-context.js";
import { getClaimCards } from "./claim-card-service.js";
import {
  commonNotesClient,
  CommonNotesError,
  POSTS_PAGE_LIMIT,
  type CommonNotesClient,
  type ListCursor,
  type Me,
  type NoteSource,
} from "./common-notes-client.js";
import type { ParsedFeed, ParsedFeedItem } from "./feed-service.js";

/** Common Notes' own site. A feed added with this address is its post list. */
export const COMMON_NOTES_SITE = "https://commonnotes.net";

/** Limits Common Notes sets on a note (its guide, docs/notewriter-api.md there). */
export const COMMON_NOTES_LIMITS = {
  passageMinChars: 20,
  noteMaxChars: 1000,
  sourcesMax: 8,
  sourceFieldMaxChars: 1500,
} as const;

/**
 * How many pages of the list one poll reads. The list holds the posts of
 * today and yesterday, a few hundred; this only stops a list that never
 * ends from holding the poller.
 */
const MAX_LIST_PAGES = 40;

/**
 * How many reservations may already count on a post when we reserve it to
 * post a note. Reservations are not exclusive at Common Notes, and the first
 * note on a passage wins whoever reserved first, so a post others hold is
 * still worth a note on a passage they left alone.
 */
const RESERVE_AT_MOST = 5;

/** Where Common Notes says a post is a video: its text is a transcript. */
const VIDEO_SOURCES = new Set(["youtube"]);

/**
 * Why Common Notes cannot be used here, or null when it can. The public
 * graph only, and only with both keys set and the notewriter key one
 * Common Notes issued (cnw_...).
 */
export function commonNotesUnavailable(config: Config = loadConfig()): string | null {
  if (membersOnly(config)) {
    return "Common Notes is used only by the public graph: notes there go out under the graph's name.";
  }
  if (!config.commonNotesNotewriterKey || !config.commonNotesPublicKey) {
    return "Common Notes is not set up on this deployment (its notewriter key and public key are not set).";
  }
  // Common Notes issues notewriter keys as cnw_...; anything else is a
  // placeholder (the public graph's Secrets Manager entry holds one until
  // the real key is pasted in), and calling with it would only fail.
  if (!config.commonNotesNotewriterKey.startsWith("cnw_")) {
    return "Common Notes is not set up on this deployment (its notewriter key is not one Common Notes issued: those start cnw_).";
  }
  return null;
}

export function commonNotesClientFromConfig(config: Config = loadConfig()): CommonNotesClient {
  return commonNotesClient({
    baseUrl: config.commonNotesUrl,
    publicKey: config.commonNotesPublicKey,
    notewriterKey: config.commonNotesNotewriterKey,
  });
}

/** The address a Common Notes feed is recorded under: the list's own function. */
export function commonNotesFeedUrl(config: Config = loadConfig()): string {
  return `${config.commonNotesUrl.replace(/\/+$/, "")}/rest/v1/rpc/notewriter_api_posts`;
}

/** Whether an address given for a feed names Common Notes. */
export function isCommonNotesAddress(raw: string, config: Config = loadConfig()): boolean {
  const text = raw.trim();
  if (text.toLowerCase() === "common notes") return true;
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "commonnotes.net") return true;
    return url.href.replace(/\/+$/, "") === commonNotesFeedUrl(config);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * The post list as a feed. `withText` says which posts (by id) to read the
 * text of now, at most `maxTexts` of them; the rest carry no text. A post
 * whose text could not be read is still listed, without it.
 */
export async function readCommonNotesFeed(opts: {
  withText: (postId: string) => boolean;
  maxTexts?: number;
  client?: CommonNotesClient;
}): Promise<ParsedFeed> {
  const client = opts.client ?? commonNotesClientFromConfig();
  const items: ParsedFeedItem[] = [];
  let after: ListCursor | null = null;
  let texts = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await client.posts({ limit: POSTS_PAGE_LIMIT, after });
    for (const post of res.posts) {
      if (VIDEO_SOURCES.has(post.source)) continue;
      let text: string | null = null;
      if (opts.withText(post.id) && texts < (opts.maxTexts ?? Infinity)) {
        texts++;
        text = await client
          .post(post.id)
          .then((p) => (typeof p.text === "string" && p.text.trim() ? p.text : null))
          .catch(() => null);
      }
      items.push({
        key: post.id,
        url: post.url,
        title: post.title,
        author: post.creator,
        published: post.published_at ? new Date(post.published_at) : null,
        content: text,
        summary: text ? text.slice(0, 400) : null,
        body: text,
      });
    }
    if (!res.next || res.posts.length === 0) break;
    after = res.next;
  }
  return { format: "common_notes", title: "Common Notes", siteUrl: COMMON_NOTES_SITE, items };
}

// ---------------------------------------------------------------------------
// What the graph holds of passages in the posts it has read
// ---------------------------------------------------------------------------

/** What the graph held of a node, as a note reports it and the record keeps it. */
export interface NoteJudgment {
  kind: string;
  status: string | null;
  credence: number | null;
  estimate: Record<string, unknown> | null;
  assessed_at: string | null;
}

export interface PostPassage {
  post_id: string;
  post_url: string;
  post_title: string | null;
  instance_id: string;
  /** The passage as the graph recorded it. */
  verbatim: string;
  stance: string;
  claim_id: string;
  claim_text: string;
  page_url: string;
  judgment: NoteJudgment;
  /** A note already proposed for this instance, and what became of it. */
  proposed: { id: string; status: string } | null;
}

/**
 * The instances the graph recorded on Common Notes posts first listed in
 * the last `days` days, with the graph's judgment of each node. Optionally
 * for one post.
 */
export async function passagesOnPosts(opts: { days?: number; postId?: string; limit?: number } = {}): Promise<PostPassage[]> {
  const days = opts.days !== undefined && opts.days > 0 ? opts.days : 3;
  const limit = opts.limit !== undefined && opts.limit > 0 ? Math.floor(opts.limit) : null;
  const rows = await rawQuery<{
    post_id: string;
    post_url: string;
    post_title: string | null;
    instance_id: string;
    verbatim: string | null;
    stance: string;
    claim_id: string;
  }>(
    `SELECT DISTINCT ON (ci.id)
            i.item_key AS post_id, i.url AS post_url, i.title AS post_title,
            ci.id AS instance_id, ci.verbatim_text AS verbatim, ci.stance, ci.claim_id
       FROM lookout_feed_items i
       JOIN lookout_feeds f ON f.id = i.feed_id AND f.kind = 'common_notes'
       JOIN sources s ON s.url = i.url
       JOIN claim_instances ci ON ci.source_id = s.id AND ci.detached_at IS NULL
      WHERE i.first_seen_at > now() - $1::float8 * interval '1 day'
        AND ($2::text IS NULL OR i.item_key = $2)
      ORDER BY ci.id, i.first_seen_at DESC
      LIMIT $3::int`,
    [days, opts.postId ?? null, limit]
  );
  if (rows.length === 0) return [];
  const claimIds = [...new Set(rows.map((r) => r.claim_id))];
  const [cards, credences, proposed] = await Promise.all([
    getClaimCards(claimIds),
    credencesOf(claimIds),
    rawQuery<{ instance_id: string; id: string; status: string }>(
      `SELECT DISTINCT ON (instance_id) instance_id, id, status FROM common_notes
        WHERE instance_id = ANY($1::uuid[]) ORDER BY instance_id, created_at DESC`,
      [rows.map((r) => r.instance_id)]
    ),
  ]);
  const proposedBy = new Map(proposed.map((p) => [p.instance_id, { id: p.id, status: p.status }]));
  const out: PostPassage[] = [];
  for (const r of rows) {
    const card = cards.get(r.claim_id);
    if (!card || !r.verbatim) continue;
    const judgment: NoteJudgment = {
      kind: card.kind,
      status: card.assessment_status,
      credence: credences.get(r.claim_id) ?? null,
      estimate: card.estimate,
      assessed_at: card.assessed_at,
    };
    out.push({
      post_id: r.post_id,
      post_url: r.post_url,
      post_title: r.post_title,
      instance_id: r.instance_id,
      verbatim: r.verbatim,
      stance: r.stance,
      claim_id: r.claim_id,
      claim_text: card.text,
      page_url: card.page_url,
      judgment,
      proposed: proposedBy.get(r.instance_id) ?? null,
    });
  }
  return out;
}

/** The credence in force for each claim that states one. */
async function credencesOf(claimIds: string[]): Promise<Map<string, number>> {
  if (claimIds.length === 0) return new Map();
  const rows = await rawQuery<{ claim_id: string; claim_credence: number | null }>(
    `SELECT claim_id, claim_credence FROM assessments_in_force WHERE claim_id = ANY($1::uuid[])`,
    [claimIds]
  );
  return new Map(rows.filter((r) => r.claim_credence !== null).map((r) => [r.claim_id, Number(r.claim_credence)]));
}

/** Folds case and runs of space, as Common Notes does when it finds a passage. */
export function foldText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** One character as a passage is compared: case, curly quotes and dashes folded. */
function foldChar(ch: string): string {
  if (ch === "\u2018" || ch === "\u2019") return "'";
  if (ch === "\u201c" || ch === "\u201d") return '"';
  if (ch === "\u2013" || ch === "\u2014") return "-";
  const lower = ch.toLowerCase();
  return lower.length === 1 ? lower : ch;
}

/**
 * The passage as the text has it: the stretch of `text` that matches
 * `passage` with case, runs of space, curly quotes and dashes folded, or
 * null where there is none. What is stored and sent is that stretch, so
 * it is the post's own characters.
 */
export function findPassage(text: string, passage: string): string | null {
  const folded: string[] = [];
  const at: number[] = [];
  let space = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (!space && folded.length > 0) {
        folded.push(" ");
        at.push(i);
      }
      space = true;
      continue;
    }
    space = false;
    folded.push(foldChar(ch));
    at.push(i);
  }
  const needle = passage.replace(/\s+/g, " ").trim().split("").map(foldChar).join("");
  if (!needle) return null;
  const start = folded.join("").indexOf(needle);
  if (start < 0) return null;
  const end = start + needle.length - 1;
  return text.slice(at[start], at[end]! + 1);
}

// ---------------------------------------------------------------------------
// Proposing
// ---------------------------------------------------------------------------

export type ProposeResult =
  | { ok: true; id: string; status: "held"; note: string }
  | {
      ok: false;
      code: string;
      problem: string;
      /** On a passage Common Notes' copy does not hold: that copy, so the proposer can see what readers see. */
      common_notes_text?: string;
    };

/**
 * Propose a note on a passage the graph recorded. Checked against Common
 * Notes' own rules, then held for the mandate's manager. The node's page is always the first source.
 */
export async function proposeCommonNote(input: {
  correspondentId: string;
  /** The recorded instance the note answers, where there is one. */
  instanceId?: string;
  /** The post and the node the note cites, where the note answers no recorded instance. */
  postId?: string;
  claimId?: string;
  passage: string;
  note: string;
  sources?: NoteSource[];
}): Promise<ProposeResult> {
  const unavailable = commonNotesUnavailable();
  if (unavailable) return { ok: false, code: "UNAVAILABLE", problem: unavailable };
  const [c] = await rawQuery<{ id: string; grant_id: string; outlet: string | null; status: string }>(
    `SELECT id, grant_id, outlet, status FROM correspondents WHERE id = $1`,
    [input.correspondentId]
  );
  if (!c || c.outlet !== "common_notes" || c.status !== "active") {
    return { ok: false, code: "NO_OUTLET", problem: "This correspondent does not write for Common Notes." };
  }
  // The note sits beside a passage of one post, and cites one node: the
  // claim the passage states, or one it implies or bears on. Which node
  // helps the reader is the correspondent's judgment; the instance, where
  // the graph recorded one, keeps how the passage stands toward the node.
  let instance: { id: string; stance: string; claim_id: string; post_id: string } | null = null;
  if (input.instanceId) {
    const [i] = await rawQuery<{ id: string; stance: string; claim_id: string; post_id: string }>(
      `SELECT ci.id, ci.stance, ci.claim_id, i.item_key AS post_id
         FROM claim_instances ci
         JOIN sources s ON s.id = ci.source_id
         JOIN lookout_feed_items i ON i.url = s.url
         JOIN lookout_feeds f ON f.id = i.feed_id AND f.kind = 'common_notes'
        WHERE ci.id = $1 AND ci.detached_at IS NULL
        ORDER BY i.first_seen_at DESC LIMIT 1`,
      [input.instanceId]
    );
    if (!i) return { ok: false, code: "NOT_FOUND", problem: "No instance with that id on a Common Notes post the graph has read." };
    instance = i;
  }
  const postId = instance?.post_id ?? input.postId;
  const claimId = input.claimId ?? instance?.claim_id;
  if (!postId || !claimId) {
    return { ok: false, code: "NOT_FOUND", problem: "Give the passage's instance_id, or a post_id and the claim_id the note cites." };
  }
  if (instance && instance.claim_id !== claimId) instance = null;
  const [row] = await rawQuery<{ post_id: string; post_url: string; post_title: string | null; body: string | null }>(
    `SELECT i.item_key AS post_id, i.url AS post_url, i.title AS post_title, i.body
       FROM lookout_feed_items i
       JOIN lookout_feeds f ON f.id = i.feed_id AND f.kind = 'common_notes'
      WHERE i.item_key = $1
      ORDER BY i.first_seen_at DESC LIMIT 1`,
    [postId]
  );
  if (!row) return { ok: false, code: "NOT_FOUND", problem: "No Common Notes post with that id that the graph has read." };
  let passage = input.passage.trim();
  if (passage.length < COMMON_NOTES_LIMITS.passageMinChars) {
    return { ok: false, code: "PASSAGE", problem: `The passage must be at least ${COMMON_NOTES_LIMITS.passageMinChars} characters of the post.` };
  }
  // Common Notes finds the passage in its own copy of the post, which can
  // differ from the page the graph read (a post listed before its text was
  // read is fetched from its address, with whatever else that page carries).
  // So the passage is looked for there, and stored as Common Notes has it.
  let postText: string | null = null;
  try {
    const p = await commonNotesClientFromConfig().post(row.post_id);
    postText = typeof p.text === "string" ? p.text : null;
  } catch (err) {
    return { ok: false, code: "UNAVAILABLE", problem: `Common Notes' copy of the post could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  const exact = postText ? findPassage(postText, passage) : null;
  if (!exact) {
    return {
      ok: false,
      code: "PASSAGE",
      problem:
        "The passage is not in Common Notes' copy of the post, which is what readers see beside the note; that copy " +
        "is common_notes_text. It can differ from the page the graph read, for one an earlier version saved before " +
        "the author edited the post. Copy a passage from it. Where what the note answers is not in it, readers of " +
        "Common Notes never see it, and there is nothing there for the note to sit beside.",
      ...(postText ? { common_notes_text: postText } : {}),
    };
  }
  passage = exact;
  const note = input.note.trim();
  if (!note || note.length > COMMON_NOTES_LIMITS.noteMaxChars) {
    return { ok: false, code: "NOTE", problem: `A note is at most ${COMMON_NOTES_LIMITS.noteMaxChars} characters.` };
  }
  const cards = await getClaimCards([claimId]);
  const card = cards.get(claimId);
  if (!card) return { ok: false, code: "NOT_FOUND", problem: "No node with that claim_id in the graph." };
  const judgment: NoteJudgment = {
    kind: card.kind,
    status: card.assessment_status,
    credence: (await credencesOf([claimId])).get(claimId) ?? null,
    estimate: card.estimate,
    assessed_at: card.assessed_at,
  };
  const extra = (input.sources ?? []).slice(0, COMMON_NOTES_LIMITS.sourcesMax - 1);
  for (const s of extra) {
    if (!/^https?:\/\/\S+$/i.test(s.url ?? "")) return { ok: false, code: "SOURCES", problem: `A source needs a web address: ${s.url}` };
    for (const v of [s.url, s.quote, s.explanation]) {
      if (v && v.length > COMMON_NOTES_LIMITS.sourceFieldMaxChars) {
        return { ok: false, code: "SOURCES", problem: `A source's fields are at most ${COMMON_NOTES_LIMITS.sourceFieldMaxChars} characters.` };
      }
    }
  }
  const sources: NoteSource[] = [
    { url: card.page_url, explanation: graphSourceExplanation(card.text, judgment) },
    ...extra.filter((s) => s.url !== card.page_url).map((s) => ({ url: s.url, ...(s.quote ? { quote: s.quote } : {}), ...(s.explanation ? { explanation: s.explanation } : {}) })),
  ];
  const [dup] = await rawQuery<{ id: string }>(
    `SELECT id FROM common_notes WHERE post_id = $1 AND lower(passage) = lower($2) AND status IN ('held', 'posted')`,
    [row.post_id, passage]
  );
  if (dup) return { ok: false, code: "ALREADY_PROPOSED", problem: "A note on this passage is already held or posted." };
  const [ins] = await rawQuery<{ id: string }>(
    `INSERT INTO common_notes
       (correspondent_id, grant_id, post_id, post_url, post_title, passage, claim_id,
        instance_id, stance, judgment, note, sources, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      c.id, c.grant_id, row.post_id, row.post_url, row.post_title, passage, claimId,
      instance?.id ?? null, instance?.stance ?? "related", JSON.stringify(judgment), note, JSON.stringify(sources), currentLabel(),
    ]
  );
  return {
    ok: true,
    id: ins!.id,
    status: "held",
    note: "Held for the mandate's manager, who lets it through or holds it back. Nothing has been sent to Common Notes.",
  };
}

/** What the node's page shows, said in the note's first source. */
export function graphSourceExplanation(claimText: string, j: NoteJudgment): string {
  const what =
    j.kind === "quantity"
      ? "Minerval's estimate of this quantity"
      : `Minerval's assessment finds this claim ${j.status}${j.credence !== null ? ` (credence ${Math.round(j.credence * 100)}%)` : ""}`;
  return `${what}: "${claimText}". The page shows the evidence and reasoning.`.slice(0, COMMON_NOTES_LIMITS.sourceFieldMaxChars);
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

export interface CommonNoteRow {
  id: string;
  correspondent_id: string;
  grant_id: string;
  post_id: string;
  post_url: string;
  post_title: string | null;
  passage: string;
  claim_id: string;
  instance_id: string | null;
  stance: string;
  judgment: NoteJudgment;
  note: string;
  sources: NoteSource[];
  status: "held" | "posted" | "not_posted" | "declined";
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  external_note_id: string | null;
  outcome: string | null;
  posted_at: Date | null;
  helpful: number;
  somewhat_helpful: number;
  not_helpful: number;
  votes_read_at: Date | null;
  created_at: Date;
}

const NOTE_COLUMNS = `id, correspondent_id, grant_id, post_id, post_url, post_title, passage, claim_id,
  instance_id, stance, judgment, note, sources, status, decided_by, decided_at, decision_note,
  external_note_id, outcome, posted_at, helpful, somewhat_helpful, not_helpful, votes_read_at, created_at`;

export async function getCommonNote(id: string): Promise<CommonNoteRow | null> {
  const [row] = await rawQuery<CommonNoteRow>(`SELECT ${NOTE_COLUMNS} FROM common_notes WHERE id = $1`, [id]);
  return row ?? null;
}

export async function listCommonNotes(opts: {
  correspondentId?: string;
  /** The mandate whose correspondents proposed them. */
  grantId?: string;
  status?: string;
  limit?: number;
  offset?: number;
} = {}): Promise<CommonNoteRow[]> {
  return rawQuery<CommonNoteRow>(
    `SELECT ${NOTE_COLUMNS} FROM common_notes
      WHERE ($1::uuid IS NULL OR correspondent_id = $1) AND ($2::text IS NULL OR status = $2)
        AND ($5::uuid IS NULL OR grant_id = $5)
      ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
    [
      opts.correspondentId ?? null,
      opts.status ?? null,
      Math.min(Math.max(opts.limit ?? 50, 1), 200),
      Math.max(opts.offset ?? 0, 0),
      opts.grantId ?? null,
    ]
  );
}

/**
 * Whether what the graph holds of a note's node has moved since the note was
 * proposed: its status for a claim, its estimate for a quantity. A posted
 * note that is stale says what the graph no longer holds.
 */
export async function staleness(notes: Pick<CommonNoteRow, "id" | "claim_id" | "judgment">[]): Promise<Map<string, NoteJudgment | null>> {
  const out = new Map<string, NoteJudgment | null>();
  if (notes.length === 0) return out;
  const ids = [...new Set(notes.map((n) => n.claim_id))];
  const [cards, credences] = await Promise.all([getClaimCards(ids), credencesOf(ids)]);
  for (const n of notes) {
    const card = cards.get(n.claim_id);
    const now: NoteJudgment | null = card
      ? { kind: card.kind, status: card.assessment_status, credence: credences.get(n.claim_id) ?? null, estimate: card.estimate, assessed_at: card.assessed_at }
      : null;
    const moved =
      !now ||
      now.status !== n.judgment.status ||
      JSON.stringify(now.estimate ?? null) !== JSON.stringify(n.judgment.estimate ?? null);
    out.set(n.id, moved ? now : null);
  }
  return out;
}

export type DecideResult =
  | { ok: true; note: CommonNoteRow }
  | { ok: false; code: string; problem: string; status?: number };

/**
 * The mandate's manager decides a held note. "post" reserves the post at
 * Common Notes, posts the note and finishes the reservation; "decline"
 * holds it back with a reason. Either way the note leaves the held list,
 * except when Common Notes was busy (the post taken, or a limit reached),
 * where it stays held to be tried again.
 */
export async function decideCommonNote(input: {
  id: string;
  accountId: string;
  decision: "post" | "decline";
  reason?: string | null;
  client?: CommonNotesClient;
}): Promise<DecideResult> {
  const row = await getCommonNote(input.id);
  if (!row) return { ok: false, code: "NOT_FOUND", problem: "No such note", status: 404 };
  if (row.status !== "held") return { ok: false, code: "NOT_HELD", problem: `The note is ${row.status}, not held.`, status: 409 };
  const reason = input.reason?.trim() || null;

  if (input.decision === "decline") {
    if (!reason) return { ok: false, code: "REASON", problem: "Holding a note back needs a reason, for the correspondent to read.", status: 400 };
    await rawQuery(
      `UPDATE common_notes SET status = 'declined', decided_by = $2, decided_at = now(), decision_note = $3
        WHERE id = $1 AND status = 'held'`,
      [row.id, input.accountId, reason]
    );
    return { ok: true, note: (await getCommonNote(row.id))! };
  }

  const unavailable = commonNotesUnavailable();
  if (unavailable) return { ok: false, code: "UNAVAILABLE", problem: unavailable, status: 409 };
  const client = input.client ?? commonNotesClientFromConfig();

  const busy = async (problem: string): Promise<DecideResult> => {
    await rawQuery(`UPDATE common_notes SET outcome = $2 WHERE id = $1`, [row.id, problem]);
    return { ok: false, code: "BUSY", problem, status: 409 };
  };
  const settle = async (status: "posted" | "not_posted", outcome: string, externalId: string | null) => {
    await rawQuery(
      `UPDATE common_notes
          SET status = $2, outcome = $3, external_note_id = $4,
              posted_at = CASE WHEN $2 = 'posted' THEN now() END,
              decided_by = $5, decided_at = now(), decision_note = $6
        WHERE id = $1 AND status = 'held'`,
      [row.id, status, outcome, externalId, input.accountId, reason]
    );
  };

  let reservation: string;
  try {
    const reserved = await client.reserve(row.post_id, RESERVE_AT_MOST);
    if (reserved.kind !== "reserved") {
      return busy(`Common Notes did not reserve the post: ${reserved.reservations} other reservations count on it. Try again later.`);
    }
    reservation = reserved.reservation;
  } catch (err) {
    if (err instanceof CommonNotesError && err.status === 429) return busy(`Common Notes refused for now: ${err.message}`);
    if (err instanceof CommonNotesError && err.status === 404) {
      await settle("not_posted", `Common Notes no longer has the post: ${err.message}`, null);
      return { ok: true, note: (await getCommonNote(row.id))! };
    }
    return { ok: false, code: "COMMON_NOTES", problem: err instanceof Error ? err.message : String(err), status: 502 };
  }

  try {
    const added = await client.addNote(reservation, { passage: row.passage, note: row.note, sources: row.sources });
    if (added.kind === "posted") {
      await settle("posted", "posted", added.note);
      await client.finish(reservation, { summary: { notes: 1 } }).catch(() => undefined);
    } else {
      await settle("not_posted", added.reason, null);
      await client.finish(reservation, { skipReason: `note not posted: ${added.reason}`.slice(0, 500) }).catch(() => undefined);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof CommonNotesError && (err.status === 400 || err.status === 409)) {
      // The note broke one of Common Notes' rules, or the passage already has
      // a note: this note will not go up as it is.
      await settle("not_posted", message, null);
      await client.finish(reservation, { skipReason: `note not posted: ${message}`.slice(0, 500) }).catch(() => undefined);
    } else {
      await client.fail(reservation, `could not post the note: ${message}`.slice(0, 500)).catch(() => undefined);
      if (err instanceof CommonNotesError && err.status === 429) return busy(`Common Notes refused for now: ${message}`);
      return { ok: false, code: "COMMON_NOTES", problem: message, status: 502 };
    }
  }
  return { ok: true, note: (await getCommonNote(row.id))! };
}

// ---------------------------------------------------------------------------
// Votes and limits
// ---------------------------------------------------------------------------

/** Copy readers' votes onto our rows. Returns how many rows it updated. */
export async function readCommonNotesVotes(client: CommonNotesClient = commonNotesClientFromConfig()): Promise<number> {
  let after: [string, string] | null = null;
  let updated = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await client.notes({ limit: 50, after });
    for (const n of res.notes) {
      const rows = await rawQuery<{ id: string }>(
        `UPDATE common_notes SET helpful = $2, somewhat_helpful = $3, not_helpful = $4, votes_read_at = now()
          WHERE external_note_id = $1 RETURNING id`,
        [n.note, n.helpful, n.somewhat_helpful, n.not_helpful]
      );
      updated += rows.length;
    }
    if (!res.next || res.notes.length === 0) break;
    after = res.next;
  }
  return updated;
}

/**
 * Where Common Notes' limits stand for us, said to the correspondent with
 * every run (CLAUDE.md, "Constraints on agents"). Null when it cannot be read.
 */
export async function commonNotesStanding(client: CommonNotesClient = commonNotesClientFromConfig()): Promise<Me | null> {
  return client.me().catch(() => null);
}
