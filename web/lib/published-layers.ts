// A publisher's layer (docs/published-pages.md, "A publisher's layer"): the
// graph its published pages make, laid over the public graph. What the API
// serves of it, and the words the site uses for it in more than one place.
import { STATUS_ORDER, QUESTION_STANDING } from "./ontology";

export type Compared = "agrees" | "differs" | "not_assessed_on_the_public_graph" | "not_on_the_public_graph" | "held_here" | "not_compared";

export interface LayerPublisher {
  account_id: string;
  name: string;
  domain: string | null;
  runs_on: string | null;
  declared_interest: string | null;
  deployment: { id: string; name: string | null } | null;
}

export interface LayerCounts {
  nodes: number;
  on_the_public_graph: number;
  not_on_the_public_graph: number;
  differs: number;
  agrees: number;
  held: number;
}

export interface LayerNode {
  key: string;
  node_id: string | null;
  ref: string | null;
  published_page_id: string;
  node_kind: string | null;
  wording: string | null;
  state: string | null;
  verdict: Record<string, unknown> | null;
  /** The layer's judgment in a word: a status, a standing, "estimate" or "held". */
  here: string;
  public: { status: string | null; confidence: number | null; standing: string | null; estimate: Record<string, unknown> | null } | null;
  /** The public graph's judgment in a word: a status, a standing, "estimate", "not assessed" or "not on the public graph". */
  on_public: string;
  compared: Compared;
  /** The keys of the layer's nodes its page releases as subclaims. */
  subclaims: string[];
  /** Subclaims that are nodes of the publisher's graph whose page is not published here. Absent from an older API. */
  unpublished_subclaims?: number;
  release_id: string;
  received_at: string;
}

export interface PublishedLayerSummary {
  account_id: string;
  publisher: LayerPublisher | null;
  counts: LayerCounts;
  releases: number;
  first_received_at: string;
  last_received_at: string;
  recent: Array<Pick<LayerNode, "key" | "node_id" | "published_page_id" | "node_kind" | "wording" | "here" | "on_public" | "compared">>;
}

export interface PublishedLayer {
  account_id: string;
  publisher: LayerPublisher | null;
  counts: LayerCounts;
  table: Array<{ here: string; on_public: string; count: number }>;
  roots: Array<LayerNode & { under: number }>;
  roots_total: number;
  /** The records of keys its pages are read under, the newest first; more than one where a new key did not continue the old. Absent from an older API. */
  records?: Array<{ record: string; keys: string[]; from: string; nodes: number }>;
  releases: Array<{
    release_id: string;
    form: "once" | "standing";
    scope: string;
    asked_at: string;
    ended: null | { at: string; because: string };
    last_received_at: string;
  }>;
}

/** The order judgments are listed in, in the layer's table: statuses, then standings, then the rest. */
const ORDER: string[] = [...STATUS_ORDER, ...Object.keys(QUESTION_STANDING), "estimate", "held", "not assessed", "not on the public graph"];
export function judgmentOrder(a: string, b: string): number {
  const i = (s: string) => (ORDER.indexOf(s) === -1 ? ORDER.length : ORDER.indexOf(s));
  return i(a) - i(b) || a.localeCompare(b);
}

export const COMPARED_FILTERS: Array<{ key: Compared | "any"; label: string }> = [
  { key: "any", label: "Any" },
  { key: "differs", label: "Differs from the public graph" },
  { key: "not_on_the_public_graph", label: "Not on the public graph" },
];

/** A layer's address in Claims. */
export function claimsAt(accountId: string, extra: Record<string, string> = {}): string {
  return `/claims?${new URLSearchParams({ at: accountId, ...extra }).toString()}`;
}

/** The provenance line beside a publisher's judgment: what a reader must not miss. */
export function whose(name: string): string {
  return `${name}’s, not the public graph’s`;
}
