// The words of the signed-in home (app/home/page.tsx), kept apart from the
// page so they can be tested without a server.
import { isOpenLabel } from "./label-layers";

export interface YourGraphChange {
  change_id: string;
  at: string;
  claim_id: string;
  claim_text: string;
  kind: string;
  summary?: string;
  status: string | null;
  prev_status: string | null;
  credence: number | null;
  prev_credence: number | null;
  page_url: string;
}

export interface YourGraphAddition {
  contribution_id: string;
  kind: string;
  claim_id: string | null;
  claim_text: string | null;
  source_id: string | null;
  source_title: string | null;
  source_url: string | null;
  review_status: string;
  label: string;
  submitted_at: string;
}

export interface YourGraphLabel {
  name: string;
  local_name: string;
  description: string;
  is_base: boolean;
  nodes: number;
  sources: number;
}

export interface YourGraphView {
  /** Whether the person may make a private graph of their own now. */
  may_make_graph: boolean;
  graphs: Array<{
    id: string;
    owner: { id: string; display_name: string; kind: "person" | "organization" };
    you_administer: boolean;
    kept?: "running" | "out_of_money" | "not_started" | null;
    labels: YourGraphLabel[];
  }>;
  added: { nodes: number; sources: number; contributions: number; pending: number };
  recent: YourGraphAddition[];
  material: YourGraphAddition[];
  changes: { since: string; following: number; changes: YourGraphChange[]; has_more: boolean };
  connections: {
    api_keys: Array<{ label: string; keys: number }>;
    apps: Array<{ label: string; apps: number }>;
  };
}

const STATUS_WORDS: Record<string, string> = {
  verified: "Verified",
  supported: "Supported",
  inconclusive: "Inconclusive",
  doubtful: "Doubtful",
  contradicted: "Contradicted",
  unknown: "Unknown",
};

/** A verdict as the site writes it; a status this page has no word for is shown as stored. */
export function statusWord(status: string | null): string | null {
  if (!status) return null;
  return STATUS_WORDS[status] ?? status.replace(/_/g, " ");
}

const percent = (c: number) => `${Math.round(c * 100)}%`;

/** What happened to a node, in a line: the verdict's move, or the change's own summary. */
export function changeLine(c: YourGraphChange): string {
  if (c.summary) return c.summary;
  const now = statusWord(c.status);
  const was = statusWord(c.prev_status);
  if (now && was && now !== was) return `${was} → ${now}`;
  if (c.credence !== null && c.prev_credence !== null && c.credence !== c.prev_credence) {
    return `${now ?? "Credence"} · ${percent(c.prev_credence)} → ${percent(c.credence)}`;
  }
  if (now && !was) return `First assessed: ${now}`;
  return now ? `Reassessed: ${now}` : "Changed";
}

const KIND_WORDS: Record<string, string> = {
  propose_claim: "Claim proposed",
  propose_question: "Question proposed",
  propose_quantity: "Quantity proposed",
  propose_artifact: "Artifact proposed",
  propose_source: "Source filed",
};

/** What an addition was, in two or three words. */
export function additionKind(kind: string): string {
  return KIND_WORDS[kind] ?? `${kind.charAt(0).toUpperCase()}${kind.slice(1).replace(/_/g, " ")}`;
}

const REVIEW_WORDS: Record<string, string> = {
  pending: "awaiting review",
  accepted: "accepted",
  rejected: "not accepted",
  merged: "merged",
};

export function reviewWord(status: string): string {
  return REVIEW_WORDS[status] ?? status.replace(/_/g, " ");
}

/** Where an addition lives on the site: its node, its source, or its own record. */
export function additionHref(a: YourGraphAddition): string {
  if (a.claim_id) return `/claims/${a.claim_id}`;
  if (a.source_id && a.review_status === "accepted") return `/sources/${a.source_id}`;
  return `/contributions/${a.contribution_id}`;
}

/** What an addition is shown as: the node's text, the source's title, or what it was. */
export function additionTitle(a: YourGraphAddition): string {
  return a.claim_text ?? a.source_title ?? a.source_url ?? additionKind(a.kind);
}

/** Whether anyone reads a label, or only the people of a private graph (lib/label-layers.ts). */
export function readByAnyone(label: string): boolean {
  return isOpenLabel(label);
}

/** What a label is called on this page: the graph's own name for it, or "Public graph". */
export function labelWord(label: string, view: Pick<YourGraphView, "graphs">): string {
  if (readByAnyone(label)) return "Public graph";
  for (const g of view.graphs) {
    const found = g.labels.find((l) => l.name === label);
    if (!found) continue;
    const whose = g.owner.kind === "organization" ? g.owner.display_name : "Only you";
    return found.is_base ? whose : `${whose} · ${found.local_name}`;
  }
  return "Private";
}

/** The page's opening line: what the person's graph holds, in a sentence. */
export function holdingLine(view: YourGraphView): string {
  const privateNodes = view.graphs.reduce((n, g) => n + g.labels.reduce((m, l) => m + l.nodes, 0), 0);
  const privateSources = view.graphs.reduce((n, g) => n + g.labels.reduce((m, l) => m + l.sources, 0), 0);
  const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
  const added = view.added.nodes + view.added.sources + view.added.contributions;
  if (added === 0 && privateNodes === 0 && privateSources === 0) {
    return "Nothing of yours is in the graph yet. What you ask, add and fund is gathered here, with what the graph makes of it.";
  }
  const parts: string[] = [];
  if (view.added.nodes > 0) parts.push(`proposed ${count(view.added.nodes, "node")}`);
  if (view.added.sources > 0) parts.push(`filed ${count(view.added.sources, "source")}`);
  if (view.added.contributions > 0) parts.push(`made ${count(view.added.contributions, "contribution")}`);
  const listed = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
  const first = listed ? `You have ${listed}.` : "";
  const inside = [privateNodes > 0 ? count(privateNodes, "node") : null, privateSources > 0 ? count(privateSources, "source") : null].filter(Boolean);
  const held =
    inside.length > 0
      ? ` ${inside.join(" and ")} ${privateNodes + privateSources === 1 ? "is" : "are"} read only inside ${view.graphs.length === 1 ? "your private graph" : "your private graphs"}.`
      : "";
  const waiting = view.added.pending > 0 ? ` ${count(view.added.pending, "addition")} ${view.added.pending === 1 ? "awaits" : "await"} review.` : "";
  return `${first}${held}${waiting}`.trim();
}
