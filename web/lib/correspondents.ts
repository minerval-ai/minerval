// The reading room for Correspondents (#1281): the shapes the API returns, and
// the small rules every page that shows an output shares. There is one card
// and one output page; each shows whichever fields an output has, so a
// correspondent that takes up a new form needs nothing here.

/** The graph's judgment of a node an output quotes, as published or as it is now. */
export interface ItemJudgment {
  kind: string;
  status: string | null;
  confidence: number | null;
  standing: string | null;
  estimate: Record<string, unknown> | null;
  assessed_at: string | null;
}

export interface OutputItem {
  claim_id: string;
  reason: string;
  change_ids: string[];
  then: ItemJudgment | null;
  /** Looked up on each read; absent where the list did not look it up. */
  now?: ItemJudgment | null;
}

export interface CorrespondentRef {
  id: string;
  title: string;
  name: string | null;
  audience: string;
}

/** An output as a list shows it. */
export interface ListedOutput {
  id: string;
  correspondent: CorrespondentRef;
  title: string;
  summary: string | null;
  body: string;
  items: OutputItem[];
  not_covered_total: number;
  created_at: string;
  saved?: boolean;
}

/** One output, whole. */
export interface Output {
  id: string;
  correspondent_id: string;
  mandate_id: string;
  funded_by: { title: string; url: string };
  title: string;
  summary: string | null;
  body: string;
  items: OutputItem[];
  not_covered: {
    changes: Array<{ id: string; claim_id?: string; kind?: string; summary?: string }>;
    changes_total: number;
    more_after_window: boolean;
    unexamined: string;
  } | null;
  /** The output as an agent reads it. */
  text: string;
  changes_from: string;
  changes_to: string;
  created_at: string;
}

export interface Correspondent {
  id: string;
  mandate_id: string;
  title: string;
  name: string | null;
  brief: string;
  audience: string;
  scope_claim_ids: string[];
  scope_tag_ids: string[];
  status: string;
  heartbeat_hours: number;
  triggers: Array<Record<string, unknown>>;
  min_wake_hours: number | null;
  runs: number;
  updates: number;
  last_update_at: string | null;
  last_run_at: string | null;
  last_note: string | null;
  feed_path: string;
  created_at: string;
  mandate?: { title: string; url: string };
  /** Whether it can be followed by email here: email is on and it publishes at the public label. */
  email_follow?: boolean;
  plan?: Array<{ id: string; status: string; text: string; note: string | null }>;
}

export interface CorrespondentRun {
  id: string;
  at: string;
  failed: boolean;
  update: { id: string; title: string } | null;
  note: string | null;
}

export interface Follow {
  correspondent_id: string;
  title: string;
  name: string | null;
  audience: string;
  status: string;
  paused: boolean;
  last_update_at: string | null;
  followed_at: string;
}

export const CADENCES = ["daily", "weekly", "on_change"] as const;
export type Cadence = (typeof CADENCES)[number];

/** What a correspondent is called in a byline: its short name, else its title. */
export function nameOf(c: { title: string; name: string | null }): string {
  return c.name?.trim() || c.title;
}

/** Two letters for its mark, from the name it goes by. */
export function initialsOf(c: { title: string; name: string | null }): string {
  const words = nameOf(c).replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  const picked = words.filter((w) => !/^(the|a|an|of|on|for|and|in)$/i.test(w));
  const use = picked.length > 0 ? picked : words;
  return use.slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "C";
}

/** How it wakes, in a word or two. */
export function cadenceOf(c: { heartbeat_hours: number; triggers: unknown[] }): string {
  const h = c.heartbeat_hours;
  const beat = h <= 24 ? "daily" : h <= 24 * 7 ? "weekly" : `every ${Math.round(h / 24)} days`;
  return c.triggers.length > 0 ? `${beat}, and on change` : beat;
}

/** A body under this many characters is shown whole on a card. */
export const WHOLE_ON_A_CARD = 600;

/** The card's text under the title: the summary, a short body whole, or a long body's opening. */
export function cardText(o: { summary: string | null; body: string }): { text: string; markdown: boolean } | null {
  if (o.summary?.trim()) return { text: o.summary.trim(), markdown: false };
  const body = o.body.trim();
  if (!body) return null;
  if (body.length <= WHOLE_ON_A_CARD) return { text: body, markdown: true };
  return { text: openingOf(body), markdown: false };
}

/** The first paragraph of Markdown as plain text, cut to about 300 characters. */
export function openingOf(markdown: string): string {
  const para =
    markdown
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .find((p) => p && !/^(#|>|\||```|---)/.test(p)) ?? markdown;
  const plain = para
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= 300) return plain;
  return `${plain.slice(0, 300).replace(/\s+\S*$/, "")}…`;
}

/** Minutes to read, at 230 words a minute; null under a minute. */
export function readingMinutes(o: { summary: string | null; body: string }): number | null {
  const words = `${o.summary ?? ""} ${o.body}`.split(/\s+/).filter(Boolean).length;
  const minutes = Math.round(words / 230);
  return minutes >= 1 ? minutes : null;
}

/** Whether the graph's judgment of a node has moved since the output quoted it. */
export function judgmentMoved(then: ItemJudgment | null, now: ItemJudgment | null | undefined): boolean {
  if (!then || !now) return false;
  return then.status !== now.status || then.standing !== now.standing ||
    JSON.stringify(then.estimate ?? null) !== JSON.stringify(now.estimate ?? null);
}

// Following without an account (#1281, "Following"): kept in this browser
// until the reader signs in, when the account takes them over.
export const BROWSER_FOLLOWS_KEY = "minerval.correspondents.following";

export function browserFollows(): string[] {
  try {
    const raw = window.localStorage.getItem(BROWSER_FOLLOWS_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function setBrowserFollows(ids: string[]): void {
  try {
    if (ids.length === 0) window.localStorage.removeItem(BROWSER_FOLLOWS_KEY);
    else window.localStorage.setItem(BROWSER_FOLLOWS_KEY, JSON.stringify([...new Set(ids)]));
  } catch {
    // A browser that keeps nothing follows nothing; the page still reads.
  }
  window.dispatchEvent(new Event("minerval:follows"));
}
