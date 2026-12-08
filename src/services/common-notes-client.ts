/**
 * The Common Notes notewriter API (docs/common-notes.md).
 *
 * Common Notes (commonnotes.net) puts short sourced notes beside passages of
 * posts, and readers vote on them. Minerval is registered there as a
 * notewriter. The API is a set of database functions served over HTTP by
 * PostgREST: every call is a POST to `<base>/rest/v1/rpc/<function>` with a
 * JSON object of arguments, carrying the site's public key (as `apikey` and
 * as a bearer token) and our notewriter key (`X-Notewriter-Key`).
 *
 * The shapes below follow Common Notes' own client
 * (Goodheart-Labs/cn-return-bot, src/notewriters/client.ts) and its guide
 * (docs/notewriter-api.md), which say outside notewriters may copy them.
 *
 * This module only talks to the API. It reads no settings and writes
 * nothing of ours: src/services/common-notes-service.ts decides what to call
 * and keeps the record.
 */

export interface CommonNotesConnection {
  /** The site's address, such as https://<project>.supabase.co. */
  baseUrl: string;
  /** The site's public key. Not a secret; Supabase wants it on every call. */
  publicKey: string;
  /** Our notewriter key, `cnw_...`. Whoever holds it posts notes as us. */
  notewriterKey: string;
}

/** A post on a page of the list. */
export interface ListedPost {
  id: string;
  url: string;
  title: string | null;
  /** Where the post is from: "substack", "lesswrong", "youtube", ... */
  source: string;
  creator: string | null;
  published_at: string | null;
  /** A reader asked about it. Such posts go to Common Notes' own notewriters. */
  requested: boolean;
  creator_priority: boolean;
  creator_score: number;
  /** Different readers who opened the post in the last 24 hours. */
  readers: number;
  reservations: { notewriter: string; place: number; state: string }[];
}

/** The sort key of the last post on a page, passed back to get the next. */
export type ListCursor = [number, number, number, number, string];

export interface PostsPage {
  posts: ListedPost[];
  next: ListCursor | null;
}

/** A post with its whole text. For a video the text is its transcript. */
export interface Post {
  id: string;
  url: string;
  title: string | null;
  source: string;
  creator: string | null;
  published_at: string | null;
  requested: boolean;
  text: string;
  caption_cues: { start: number; end: number; text: string }[] | null;
}

export type ReserveResult =
  | { kind: "reserved"; reservation: string; place: number; deadline: string; post: Post }
  | { kind: "taken"; reservations: number };

export interface NoteSource {
  url: string;
  /** A sentence copied from the source. */
  quote?: string;
  /** What the source shows. */
  explanation?: string;
}

export interface NewNote {
  /** At least 20 characters copied exactly from the post's text. */
  passage: string;
  /** At most 1,000 characters. */
  note: string;
  /** 1 to 8. */
  sources: NoteSource[];
}

export type AddNoteResult = { kind: "posted"; note: string } | { kind: "not_posted"; reason: string };

export interface Me {
  notewriter: { id: string; name: string };
  /** null means no limit. */
  limits: { notes_per_day: number | null; max_open: number | null; lease_minutes: number };
  /** Notes we may still post, counted over the last 24 hours. null means no limit. */
  notes_left: number | null;
  open: { reservation: string; post: string; url: string; deadline: string }[];
  last_7_days: { done: number; skipped: number; failed: number; expired: number; notes: number };
}

export interface OwnNote {
  /** The note's id at Common Notes. */
  note: string;
  created_at: string;
  post: string;
  url: string;
  passage: string;
  text: string;
  helpful: number;
  somewhat_helpful: number;
  not_helpful: number;
}

export interface NotesPage {
  notes: OwnNote[];
  next: [string, string] | null;
}

/** A call Common Notes refused. `status` is its HTTP status. */
export class CommonNotesError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string
  ) {
    super(`Common Notes answered ${status}: ${message}`);
    this.name = "CommonNotesError";
  }
}

/** How long one call may take. The functions are cheap; a slow answer is a fault. */
const REQUEST_TIMEOUT_MS = 20_000;

/** The most posts one page of the list may hold (the API refuses more). */
export const POSTS_PAGE_LIMIT = 50;

export type Fetch = typeof fetch;

export function commonNotesClient(connection: CommonNotesConnection, fetchImpl: Fetch = fetch) {
  const base = connection.baseUrl.replace(/\/+$/, "");

  async function call<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const body = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    const res = await fetchImpl(`${base}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: connection.publicKey,
        Authorization: `Bearer ${connection.publicKey}`,
        "X-Notewriter-Key": connection.notewriterKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const raw = await res.text();
    if (!res.ok) {
      let parsed: { code?: string; message?: string } = {};
      try {
        parsed = JSON.parse(raw) as { code?: string; message?: string };
      } catch {
        parsed = { message: raw.slice(0, 300) };
      }
      throw new CommonNotesError(res.status, parsed.code, parsed.message ?? raw.slice(0, 300));
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new CommonNotesError(res.status, undefined, `an answer that is not JSON: ${raw.slice(0, 300)}`);
    }
  }

  return {
    /** Our limits, open reservations and recent numbers. */
    me: () => call<Me>("notewriter_api_me"),
    /** One page of the list: posts dated today or yesterday. */
    posts: (opts: { limit?: number; after?: ListCursor | null } = {}) =>
      call<PostsPage>("notewriter_api_posts", { p_limit: opts.limit, p_after: opts.after ?? undefined }),
    /** One post with its whole text, by id. Needs no reservation. */
    post: (id: string) => call<Post>("notewriter_api_post", { p_post: id }),
    /** Reserves a post if fewer than `atMost` reservations count on it. */
    reserve: (postId: string, atMost = 1) =>
      call<ReserveResult>("notewriter_api_reserve", { p_post: postId, p_at_most: atMost }),
    addNote: (reservation: string, note: NewNote) =>
      call<AddNoteResult>("notewriter_api_add_note", { p_reservation: reservation, p_note: note }),
    finish: (reservation: string, opts: { summary?: unknown; skipReason?: string } = {}) =>
      call<{ answered: number }>("notewriter_api_finish", {
        p_reservation: reservation,
        p_summary: opts.summary,
        p_skip_reason: opts.skipReason,
      }),
    fail: (reservation: string, reason: string) =>
      call<Record<string, never>>("notewriter_api_fail", { p_reservation: reservation, p_reason: reason }),
    /** Our notes, newest first, with readers' votes. */
    notes: (opts: { limit?: number; after?: [string, string] | null } = {}) =>
      call<NotesPage>("notewriter_api_notes", { p_limit: opts.limit, p_after: opts.after ?? undefined }),
  };
}

export type CommonNotesClient = ReturnType<typeof commonNotesClient>;
