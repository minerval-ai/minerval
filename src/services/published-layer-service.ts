/**
 * Published layers on the graph that receives them (docs/published-pages.md,
 * "A publisher's layer").
 *
 * What one organization publishes is a graph of its own laid over this one:
 * its judgments of nodes this graph holds, kept beside this graph's and never
 * replacing them, and nodes this graph does not hold, joined by the subclaims
 * its pages release. Read whole, it is a layer, the same thing a label is
 * inside a deployment (lib/label-layers.ts, services/overlay-service.ts).
 *
 * The layer is read from the packages already received; nothing here is a
 * new record. Each node of the layer is one node of the publisher's graph:
 * the public node where a page names one, else the publisher's own ref for
 * it. Where the publisher has released the same node under several releases,
 * the newest package received is the layer's.
 *
 * Edges are the subclaims a page releases with the public id of the node they
 * cite (#1157). A subclaim held only in the publisher's graph has no id that
 * crosses yet, so it is not an edge here (#1334, the package format /4).
 *
 * The layer is computed when it is read. That is enough while publishers
 * release hundreds of pages; a read model kept on admission is the next step
 * when they release more (#1334, "Storage on the public graph").
 */
import { rawQuery } from "../db/client.js";
import { shapeOfPublishedPage } from "../published-page/shape.js";
import { HOSTING_WORDS, currentPackage, type Hosting, type PublishedPagePackage } from "../published-page/verify.js";
import { getClaimCards, type ClaimCard } from "./claim-card-service.js";

/** How a node of a layer stands against the public graph. */
export type Compared = "agrees" | "differs" | "not_assessed_on_the_public_graph" | "not_on_the_public_graph" | "held_here" | "not_compared";
export const COMPARED: readonly Compared[] = ["agrees", "differs", "not_assessed_on_the_public_graph", "not_on_the_public_graph", "held_here", "not_compared"];

export interface LayerNode {
  /** The node's key in the layer: its public id where this graph holds it, else the publisher's ref for it. */
  key: string;
  node_id: string | null;
  /** The publisher's ref for the node, where the package carries one. */
  ref: string | null;
  published_page_id: string;
  node_kind: string | null;
  /** The node's wording: this graph's where it holds the node, else the page's own where the page releases it. */
  wording: string | null;
  /** The node's state in the publisher's graph now. */
  state: string | null;
  /** The publisher's judgment, as the page shown carries it; null where no page is shown. */
  verdict: Record<string, unknown> | null;
  /** The judgment in a word, for a claim its status, for a question its standing; "estimate" for a quantity; "held" where no page is shown. */
  here: string;
  /** This graph's judgment of the node, where it holds the node. */
  public: { status: string | null; confidence: number | null; standing: string | null; estimate: Record<string, unknown> | null } | null;
  /** The public judgment in a word: its status or standing, "estimate", "not assessed", or "not on the public graph". */
  on_public: string;
  compared: Compared;
  /** The public ids of the nodes the page releases as subclaims. */
  subclaims: string[];
  release_id: string;
  received_at: string;
}

interface LatestRow {
  id: string;
  account_id: string;
  key_id: string;
  release_id: string;
  node_id: string | null;
  node_ref: string | null;
  first_received_at: Date;
  package: PublishedPagePackage;
  received_at: Date;
}

/** The newest package of each of an account's publications, or every account's. */
async function latestPackages(accountId: string | null): Promise<LatestRow[]> {
  return rawQuery<LatestRow>(
    `SELECT DISTINCT ON (p.id) p.id, p.account_id, p.key_id, p.release_id, p.node_id, p.node_ref, p.first_received_at, k.package, k.received_at
       FROM published_pages p JOIN published_page_packages k ON k.published_page_id = p.id
      WHERE ($1::uuid IS NULL OR p.account_id = $1)
      ORDER BY p.id, k.sequence DESC`,
    [accountId]
  );
}

function hereWord(kind: string | null, verdict: Record<string, unknown> | null): string {
  if (!verdict) return "held";
  if ("status" in verdict && verdict.status) return String(verdict.status);
  if ("standing" in verdict && verdict.standing) return String(verdict.standing);
  if ("estimate" in verdict) return "estimate";
  return kind === "quantity" ? "estimate" : "held";
}

function publicWord(card: ClaimCard | undefined): string {
  if (!card) return "not on the public graph";
  if (card.kind === "claim") return card.assessment_status ?? "not assessed";
  if (card.kind === "question") return card.standing ?? "not assessed";
  return card.estimate ? "estimate" : "not assessed";
}

function comparedOf(here: string, card: ClaimCard | undefined, kind: string | null): Compared {
  if (!card) return "not_on_the_public_graph";
  if (here === "held") return "held_here";
  const pub = publicWord(card);
  if (pub === "not assessed") return "not_assessed_on_the_public_graph";
  // Two estimates of a quantity are not reduced to agreeing or not: they are shown side by side.
  if ((kind ?? card.kind) === "quantity" || here === "estimate") return "not_compared";
  return here === pub ? "agrees" : "differs";
}

/** Every node of an account's layer, newest first. */
async function layerOf(accountId: string): Promise<LayerNode[]> {
  const rows = await latestPackages(accountId);
  const byKey = new Map<string, { row: LatestRow; pkg: PublishedPagePackage }>();
  for (const row of rows) {
    const pkg = currentPackage(row.package);
    const key = row.node_id ?? row.node_ref ?? pkg.node.ref ?? row.id;
    const had = byKey.get(key);
    if (!had || had.row.received_at < row.received_at) byKey.set(key, { row, pkg });
  }
  const publicIds = [...byKey.values()].map((v) => v.row.node_id).filter((id): id is string => !!id);
  const cards = new Map<string, ClaimCard>();
  for (let i = 0; i < publicIds.length; i += 100) {
    for (const [id, card] of await getClaimCards(publicIds.slice(i, i + 100))) cards.set(id, card);
  }
  const out: LayerNode[] = [];
  for (const [key, { row, pkg }] of byKey) {
    const shape = shapeOfPublishedPage(pkg);
    const card = row.node_id ? cards.get(row.node_id) : undefined;
    const kind = shape?.node_kind ?? card?.kind ?? null;
    const verdict = shape?.verdict ?? null;
    const here = hereWord(kind, verdict);
    const ownWording = shape?.wording && !shape.wording.held ? shape.wording.text ?? null : null;
    out.push({
      key,
      node_id: row.node_id,
      ref: row.node_ref ?? pkg.node.ref ?? null,
      published_page_id: row.id,
      node_kind: kind,
      wording: card?.text ?? ownWording,
      state: pkg.state ?? null,
      verdict,
      here,
      public: card ? { status: card.assessment_status, confidence: card.assessment_confidence, standing: card.standing, estimate: card.estimate } : null,
      on_public: publicWord(card),
      compared: comparedOf(here, card, kind),
      subclaims: (shape?.subclaims ?? []).map((s) => s.node_id).filter((id): id is string => !!id),
      release_id: row.release_id,
      received_at: row.received_at.toISOString(),
    });
  }
  return out.sort((a, b) => (a.received_at < b.received_at ? 1 : a.received_at > b.received_at ? -1 : a.key < b.key ? -1 : 1));
}

interface PublisherFacts {
  account_id: string;
  name: string;
  domain: string | null;
  runs_on: string | null;
  declared_interest: string | null;
  deployment: { id: string; name: string | null } | null;
}

async function publishersOf(accountIds: string[]): Promise<Map<string, PublisherFacts>> {
  if (accountIds.length === 0) return new Map();
  const rows = await rawQuery<{
    account_id: string;
    name: string;
    hosting: Hosting | null;
    declared_interest: string | null;
    deployment_id: string | null;
    deployment_name: string | null;
    domain: string | null;
  }>(
    `SELECT c.id AS account_id, c.display_name AS name, p.hosting, p.declared_interest, p.deployment_id,
            (SELECT d.name FROM deployments d WHERE d.id = p.deployment_id) AS deployment_name,
            (SELECT od.domain FROM organization_domains od WHERE od.organization_id = c.id AND od.removed_at IS NULL AND od.confirmed_at IS NOT NULL
                AND (od.failing_since IS NULL OR od.failing_since > now() - interval '7 days')
              ORDER BY od.failing_since IS NOT NULL, od.confirmed_at DESC LIMIT 1) AS domain
       FROM contributors c
       LEFT JOIN LATERAL (SELECT * FROM publishers x WHERE x.account_id = c.id ORDER BY x.retired_at IS NOT NULL, x.registered_at DESC LIMIT 1) p ON true
      WHERE c.id = ANY($1::uuid[])`,
    [accountIds]
  );
  return new Map(
    rows.map((r) => [
      r.account_id,
      {
        account_id: r.account_id,
        name: r.name,
        domain: r.domain,
        runs_on: r.hosting ? HOSTING_WORDS[r.hosting] : null,
        declared_interest: r.declared_interest,
        deployment: r.deployment_id ? { id: r.deployment_id, name: r.deployment_name } : null,
      },
    ])
  );
}

function counts(nodes: LayerNode[]) {
  const by = (c: Compared) => nodes.filter((n) => n.compared === c).length;
  return {
    nodes: nodes.length,
    on_the_public_graph: nodes.filter((n) => n.node_id !== null).length,
    not_on_the_public_graph: by("not_on_the_public_graph"),
    differs: by("differs"),
    agrees: by("agrees"),
    held: nodes.filter((n) => n.here === "held").length,
  };
}

/** Every published layer: one per publisher that has published a page, the one most recently added to first. */
export async function listPublishedLayers(): Promise<Array<Record<string, unknown>>> {
  const accounts = await rawQuery<{ account_id: string; last: Date; first: Date }>(
    `SELECT p.account_id, max(k.received_at) AS last, min(p.first_received_at) AS first
       FROM published_pages p JOIN published_page_packages k ON k.published_page_id = p.id
      GROUP BY p.account_id ORDER BY max(k.received_at) DESC`
  );
  const publishers = await publishersOf(accounts.map((a) => a.account_id));
  const out: Array<Record<string, unknown>> = [];
  for (const a of accounts) {
    const nodes = await layerOf(a.account_id);
    const releases = new Map<string, LayerNode[]>();
    for (const n of nodes) releases.set(n.release_id, [...(releases.get(n.release_id) ?? []), n]);
    out.push({
      account_id: a.account_id,
      publisher: publishers.get(a.account_id) ?? null,
      counts: counts(nodes),
      releases: releases.size,
      first_received_at: a.first.toISOString(),
      last_received_at: a.last.toISOString(),
      // A few of its nodes, the newest, so the index can show what the layer is about.
      recent: nodes.slice(0, 3).map(({ key, node_id, published_page_id, node_kind, wording, here, on_public, compared }) => ({
        key,
        node_id,
        published_page_id,
        node_kind,
        wording,
        here,
        on_public,
        compared,
      })),
    });
  }
  return out;
}

/** Nodes of the layer no other node of it releases as a subclaim: where its pages start. */
function rootsOf(nodes: LayerNode[]): LayerNode[] {
  const cited = new Set(nodes.flatMap((n) => n.subclaims));
  return nodes.filter((n) => !(n.node_id && cited.has(n.node_id)));
}

/** How many nodes of the layer sit under a node, through the subclaims its pages release. */
function underCount(node: LayerNode, byId: Map<string, LayerNode>): number {
  const seen = new Set<string>();
  const walk = (n: LayerNode) => {
    for (const id of n.subclaims) {
      if (seen.has(id)) continue;
      seen.add(id);
      const next = byId.get(id);
      if (next) walk(next);
    }
  };
  walk(node);
  return seen.size;
}

/**
 * One publisher's layer: who publishes it, what its releases cover, its
 * roots, and how its judgments stand against the public graph's, as a table
 * of status here against status there. Null for an account that has
 * published nothing.
 */
export async function readPublishedLayer(accountId: string): Promise<Record<string, unknown> | null> {
  const nodes = await layerOf(accountId);
  if (nodes.length === 0) return null;
  const publisher = (await publishersOf([accountId])).get(accountId) ?? null;
  const byId = new Map(nodes.filter((n) => n.node_id).map((n) => [n.node_id!, n]));
  const table = new Map<string, number>();
  for (const n of nodes) table.set(`${n.here}\u0000${n.on_public}`, (table.get(`${n.here}\u0000${n.on_public}`) ?? 0) + 1);
  const releaseRows = await rawQuery<{ release_id: string; package: PublishedPagePackage; pages: string; last: Date }>(
    `SELECT DISTINCT ON (p.release_id) p.release_id, k.package, count(*) OVER (PARTITION BY p.release_id) AS pages, k.received_at AS last
       FROM published_pages p JOIN published_page_packages k ON k.published_page_id = p.id
      WHERE p.account_id = $1 ORDER BY p.release_id, k.received_at DESC`,
    [accountId]
  );
  const roots = rootsOf(nodes)
    .map((n) => ({ ...n, under: underCount(n, byId) }))
    .sort((a, b) => b.under - a.under || (a.received_at < b.received_at ? 1 : -1));
  return {
    account_id: accountId,
    publisher,
    counts: counts(nodes),
    // Status in this layer against status on the public graph, one cell per pair that occurs.
    table: [...table.entries()].map(([k, count]) => {
      const [here, on_public] = k.split("\u0000");
      return { here, on_public, count };
    }),
    roots: roots.slice(0, 12),
    roots_total: roots.length,
    releases: releaseRows
      .map((r) => {
        const pkg = currentPackage(r.package);
        return {
          release_id: r.release_id,
          form: pkg.release.form,
          scope: pkg.release.scope,
          asked_at: pkg.release.asked_at,
          ended: pkg.release.ended,
          last_received_at: r.last.toISOString(),
        };
      })
      .sort((a, b) => (a.last_received_at < b.last_received_at ? 1 : -1)),
  };
}

/**
 * The nodes of a publisher's layer, newest first, narrowed by how they stand
 * against the public graph, by the judgment here or there, or by words in
 * their wording. Null for an account that has published nothing.
 */
export async function listLayerNodes(
  accountId: string,
  opts: { compared?: Compared; here?: string; onPublic?: string; q?: string; nodeIds?: string[]; limit?: number; offset?: number } = {}
): Promise<{ nodes: LayerNode[]; total: number } | null> {
  const all = await layerOf(accountId);
  if (all.length === 0) return null;
  const q = opts.q?.trim().toLowerCase();
  const ids = opts.nodeIds ? new Set(opts.nodeIds) : null;
  const picked = all.filter(
    (n) =>
      (!opts.compared || n.compared === opts.compared) &&
      (!opts.here || n.here === opts.here) &&
      (!opts.onPublic || n.on_public === opts.onPublic) &&
      (!q || (n.wording ?? "").toLowerCase().includes(q)) &&
      (!ids || (n.node_id !== null && ids.has(n.node_id)))
  );
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  return { nodes: picked.slice(offset, offset + limit), total: picked.length };
}
