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
 * Edges are the subclaims a page releases. A subclaim the public graph holds
 * is cited by its public id (#1157); any other by the publisher's ref for it
 * (#1334), which joins it to the node's own page in the layer where one is
 * published, and is otherwise a node of the layer whose page is not
 * published. A node proposed to this graph and admitted is the public node
 * once a page of it names that node, and the edges that cite its ref follow.
 *
 * A layer is one account's, and holds a record for each line of keys that
 * continue one another (published-page-service.ts, recordsOf). A key that
 * does not continue an earlier one starts a record of its own: refs are
 * joined within a record and never across, so a node of its publisher's
 * graph read under two such keys is two nodes here.
 *
 * The layer is computed when it is read. That is enough while publishers
 * release hundreds of pages; a read model kept on admission is the next step
 * when they release more (#1334, "Storage on the public graph").
 */
import { rawQuery } from "../db/client.js";
import { shapeOfPublishedPage, type PublishedPageShape } from "../published-page/shape.js";
import { HOSTING_WORDS, currentPackage, type Hosting, type PublishedPagePackage } from "../published-page/verify.js";
import { getClaimCards, type ClaimCard } from "./claim-card-service.js";
import { recordsOf } from "./published-page-service.js";

/** How a node of a layer stands against the public graph. */
export type Compared = "agrees" | "differs" | "not_assessed_on_the_public_graph" | "not_on_the_public_graph" | "held_here" | "not_compared";
export const COMPARED: readonly Compared[] = ["agrees", "differs", "not_assessed_on_the_public_graph", "not_on_the_public_graph", "held_here", "not_compared"];

export interface LayerNode {
  /**
   * The node's key in the layer: its public id where this graph holds it,
   * else the publisher's ref for it, with its record's first key before it
   * where the record is not the account's newest.
   */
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
  /** The keys of the layer's nodes the page releases as subclaims. */
  subclaims: string[];
  /** How many subclaims it releases that are nodes of the publisher's graph whose page is not published here. */
  unpublished_subclaims: number;
  /** The record of keys it is read under: the first key of those that continue one another. */
  record: string;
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
  return (await layerIndex(accountId)).nodes;
}

interface LayerIndex {
  nodes: LayerNode[];
  /** The shape of the page each node shows, by its key. */
  shapes: Map<string, PublishedPageShape | null>;
  /** The key of the node a publisher's ref names within a record, where a page of it is published. */
  refKey: (record: string, ref: string) => string | undefined;
}

/** Every node of an account's layer, newest first, with the pages they show and how refs resolve. */
async function layerIndex(accountId: string): Promise<LayerIndex> {
  const rows = await latestPackages(accountId);
  const records = await recordsOf(accountId);
  const recordOf = (keyId: string) => records.get(keyId) ?? keyId;
  // The account's newest record is read without a prefix on its keys.
  const newest = rows.length > 0 ? recordOf([...rows].sort((a, b) => (a.received_at < b.received_at ? 1 : -1))[0]!.key_id) : null;
  const keyOf = (record: string, nodeId: string | null, ref: string | null, id: string) =>
    nodeId ?? (ref ? (record === newest ? ref : `${record.slice(0, 16)}:${ref}`) : id);
  const byKey = new Map<string, { row: LatestRow; pkg: PublishedPagePackage; record: string }>();
  // Each publisher's ref, within its record, to the key of the node it names in the layer.
  const byRef = new Map<string, string>();
  for (const row of rows) {
    const pkg = currentPackage(row.package);
    const record = recordOf(row.key_id);
    const ref = row.node_ref ?? pkg.node.ref ?? null;
    const key = keyOf(record, row.node_id, ref, row.id);
    if (ref) byRef.set(`${record}\u0000${ref}`, key);
    const had = byKey.get(key);
    if (!had || had.row.received_at < row.received_at) byKey.set(key, { row, pkg, record });
  }
  const publicIds = [...byKey.values()].map((v) => v.row.node_id).filter((id): id is string => !!id);
  const cards = new Map<string, ClaimCard>();
  for (let i = 0; i < publicIds.length; i += 100) {
    for (const [id, card] of await getClaimCards(publicIds.slice(i, i + 100))) cards.set(id, card);
  }
  const out: LayerNode[] = [];
  const shapes = new Map<string, PublishedPageShape | null>();
  for (const [key, { row, pkg, record }] of byKey) {
    const shape = shapeOfPublishedPage(pkg);
    shapes.set(key, shape);
    const subclaims: string[] = [];
    let unpublished = 0;
    for (const s of shape?.subclaims ?? []) {
      if (s.node_id) subclaims.push(s.node_id);
      else if (s.ref) {
        const to = byRef.get(`${record}\u0000${s.ref}`);
        if (to) subclaims.push(to);
        else unpublished++;
      }
    }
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
      subclaims: [...new Set(subclaims)],
      unpublished_subclaims: unpublished,
      record,
      release_id: row.release_id,
      received_at: row.received_at.toISOString(),
    });
  }
  out.sort((a, b) => (a.received_at < b.received_at ? 1 : a.received_at > b.received_at ? -1 : a.key < b.key ? -1 : 1));
  return { nodes: out, shapes, refKey: (record, ref) => byRef.get(`${record}\u0000${ref}`) };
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
  return nodes.filter((n) => !cited.has(n.key));
}

/** How many nodes of the layer sit under a node, through the subclaims its pages release. */
function underCount(node: LayerNode, byKey: Map<string, LayerNode>): number {
  const seen = new Set<string>();
  const walk = (n: LayerNode) => {
    for (const id of n.subclaims) {
      if (seen.has(id)) continue;
      seen.add(id);
      const next = byKey.get(id);
      if (next) walk(next);
    }
  };
  walk(node);
  return seen.size;
}

/** The records a layer's nodes are read under, with when each began and how many nodes it holds, the newest first. */
async function recordsSummary(accountId: string, nodes: LayerNode[]): Promise<Array<{ record: string; keys: string[]; from: string; nodes: number }>> {
  const records = await recordsOf(accountId);
  const keys = await rawQuery<{ key_id: string; first: Date }>(
    `SELECT key_id, min(registered_at) AS first FROM publishers WHERE account_id = $1 GROUP BY key_id`,
    [accountId]
  );
  const out = new Map<string, { record: string; keys: string[]; from: Date; nodes: number }>();
  for (const k of keys) {
    const record = records.get(k.key_id) ?? k.key_id;
    const had = out.get(record) ?? { record, keys: [], from: k.first, nodes: 0 };
    had.keys.push(k.key_id);
    if (k.first < had.from) had.from = k.first;
    out.set(record, had);
  }
  for (const n of nodes) {
    const had = out.get(n.record);
    if (had) had.nodes++;
  }
  return [...out.values()]
    .filter((r) => r.nodes > 0)
    .sort((a, b) => (a.from < b.from ? 1 : -1))
    .map((r) => ({ record: r.record, keys: r.keys, from: r.from.toISOString(), nodes: r.nodes }));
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
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const table = new Map<string, number>();
  for (const n of nodes) table.set(`${n.here}\u0000${n.on_public}`, (table.get(`${n.here}\u0000${n.on_public}`) ?? 0) + 1);
  const releaseRows = await rawQuery<{ release_id: string; package: PublishedPagePackage; pages: string; last: Date }>(
    `SELECT DISTINCT ON (p.release_id) p.release_id, k.package, count(*) OVER (PARTITION BY p.release_id) AS pages, k.received_at AS last
       FROM published_pages p JOIN published_page_packages k ON k.published_page_id = p.id
      WHERE p.account_id = $1 ORDER BY p.release_id, k.received_at DESC`,
    [accountId]
  );
  const roots = rootsOf(nodes)
    .map((n) => ({ ...n, under: underCount(n, byKey) }))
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
    // Each record of keys its pages are read under, the newest first. More than one where a key did not continue the
    // one before: its pages are this publisher's, and not joined to the earlier record's.
    records: await recordsSummary(accountId, nodes),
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

/** A node's direct subclaims on this graph, each once, in the order they were added. */
async function publicChildren(parentIds: string[]): Promise<Map<string, Array<{ id: string; relation: string }>>> {
  const out = new Map<string, Array<{ id: string; relation: string }>>();
  if (parentIds.length === 0) return out;
  const rows = await rawQuery<{ parent_id: string; id: string; relation: string }>(
    `SELECT parent_id, id, relation FROM (
       SELECT DISTINCT ON (cr.parent_claim_id, cr.child_claim_id) cr.parent_claim_id AS parent_id, cr.child_claim_id AS id,
              cr.relation_type AS relation, cr.created_at, cr.id AS edge_id
         FROM claim_relationships cr JOIN claims c ON c.id = cr.child_claim_id
        WHERE cr.parent_claim_id = ANY($1::uuid[]) AND c.state = 'active'
        ORDER BY cr.parent_claim_id, cr.child_claim_id, cr.created_at, cr.id) e
      ORDER BY created_at, edge_id`,
    [parentIds]
  );
  for (const r of rows) out.set(r.parent_id, [...(out.get(r.parent_id) ?? []), { id: r.id, relation: r.relation }]);
  return out;
}

/** One subclaim of a public node, read at a publisher's layer. */
export interface LayerSubclaim {
  /** The node on this graph, where it holds it. */
  node_id: string | null;
  /** The node's key in the layer, where the layer holds it. */
  key: string | null;
  /** The publisher's ref, for a node of its graph this graph does not hold. */
  ref: string | null;
  wording: string | null;
  /** How it bears: the public graph's edge where it has one, else as the publisher's page releases it. */
  relation: string | null;
  /** Why it bears, as the publisher's page of the parent releases it. */
  reasoning: string | null;
  /** Under the node on the public graph. */
  on_public_decomposition: boolean;
  /** Under the node on the publisher's page of it. Null where that page does not release its subclaims whole. */
  on_layer_page: boolean | null;
  /**
   * Whose judgment the row reads: the layer's where it judges the subclaim
   * (or holds it with no page published), else the public graph's.
   */
  read_at: "layer" | "public_graph";
  /** That judgment in a word: a status, a standing, "estimate", "held", or "not assessed". */
  judgment: string;
  /** The public graph's judgment in a word, for comparison. */
  on_public: string;
  compared: Compared | null;
  /** The publisher's page of the subclaim, where one is published. */
  published_page_id: string | null;
}

/** How a public node's subclaims stand at a layer: what it adds, and what of the public graph's its page leaves out. */
interface Composed {
  subclaims: LayerSubclaim[];
  /** Subclaim parts of the layer's page that are held: what they cite is not shown. */
  held_subclaims: number;
  /** Public subclaims the layer's page does not release as subclaims. Null where its page does not release its subclaims whole. */
  leaves_out: number | null;
}

/**
 * A public node's subclaims read at a layer: the public graph's, each with
 * the layer's judgment of it where the layer judges it, and those the
 * layer's page of the node releases that the public graph does not hold
 * under it.
 */
function compose(
  index: LayerIndex,
  nodeId: string,
  children: Array<{ id: string; relation: string }>,
  cards: Map<string, ClaimCard>
): Composed {
  const byNodeId = new Map(index.nodes.filter((n) => n.node_id).map((n) => [n.node_id!, n]));
  const byKey = new Map(index.nodes.map((n) => [n.key, n]));
  const own = byNodeId.get(nodeId);
  const shape = own ? index.shapes.get(own.key) ?? null : null;
  const parts = shape?.subclaims ?? [];
  const held = parts.filter((s) => s.held).length;
  // The page releases its subclaims whole when it has some, holds none, and took none out.
  const whole = parts.length > 0 && held === 0 && !(shape?.removals?.subclaim ?? 0);
  const row = (n: LayerNode | undefined, nodeIdOf: string | null): Pick<LayerSubclaim, "read_at" | "judgment" | "on_public" | "compared" | "published_page_id" | "key"> => {
    const card = nodeIdOf ? cards.get(nodeIdOf) : undefined;
    const onPublic = publicWord(card);
    return n
      ? { key: n.key, read_at: "layer", judgment: n.here, on_public: onPublic, compared: n.compared, published_page_id: n.published_page_id }
      : { key: null, read_at: "public_graph", judgment: onPublic, on_public: onPublic, compared: null, published_page_id: null };
  };
  const out: LayerSubclaim[] = [];
  const seen = new Map<string, LayerSubclaim>();
  for (const c of children) {
    const sub: LayerSubclaim = {
      node_id: c.id,
      ref: null,
      wording: cards.get(c.id)?.text ?? null,
      relation: c.relation,
      reasoning: null,
      on_public_decomposition: true,
      on_layer_page: whole ? false : null,
      ...row(byNodeId.get(c.id), c.id),
    };
    out.push(sub);
    seen.set(c.id, sub);
  }
  for (const s of parts) {
    if (s.held) continue;
    // A ref resolves to the node its own page names, the public node where one was admitted since.
    const resolved = s.node_id ? byNodeId.get(s.node_id) : s.ref && own ? byKey.get(index.refKey(own.record, s.ref) ?? "") : undefined;
    const publicId = s.node_id ?? resolved?.node_id ?? null;
    const had = publicId ? seen.get(publicId) : undefined;
    if (had) {
      had.on_layer_page = true;
      had.reasoning = s.reasoning;
      continue;
    }
    const sub: LayerSubclaim = {
      node_id: publicId,
      ref: s.ref,
      wording: (publicId ? cards.get(publicId)?.text : null) ?? resolved?.wording ?? s.wording ?? null,
      relation: s.relation,
      reasoning: s.reasoning,
      on_public_decomposition: false,
      on_layer_page: true,
      ...(resolved || !publicId
        ? resolved
          ? row(resolved, publicId)
          : // A node of the publisher's graph whose page is not published here.
            { key: null, read_at: "layer" as const, judgment: "held", on_public: "not on the public graph", compared: "not_on_the_public_graph" as const, published_page_id: null }
        : row(undefined, publicId)),
    };
    out.push(sub);
    if (publicId) seen.set(publicId, sub);
  }
  return {
    subclaims: out,
    held_subclaims: held,
    leaves_out: whole ? out.filter((s) => s.on_public_decomposition && s.on_layer_page === false).length : null,
  };
}

async function cardsOf(ids: string[]): Promise<Map<string, ClaimCard>> {
  const cards = new Map<string, ClaimCard>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 100) {
    for (const [id, card] of await getClaimCards(unique.slice(i, i + 100))) cards.set(id, card);
  }
  return cards;
}

/**
 * A node of this graph read at a publisher's layer: the layer's judgment of
 * it, where the layer judges it, and its subclaims composed at the layer
 * (compose). Null where the account has published nothing or this graph
 * does not hold the node.
 */
export async function readNodeAtLayer(accountId: string, nodeId: string): Promise<Record<string, unknown> | null> {
  const index = await layerIndex(accountId);
  if (index.nodes.length === 0) return null;
  const [exists] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [nodeId]);
  if (!exists) return null;
  const children = (await publicChildren([nodeId])).get(nodeId) ?? [];
  const own = index.nodes.find((n) => n.node_id === nodeId) ?? null;
  const shape = own ? index.shapes.get(own.key) ?? null : null;
  const cards = await cardsOf([
    ...children.map((c) => c.id),
    ...(shape?.subclaims ?? []).map((s) => s.node_id).filter((id): id is string => !!id),
    ...index.nodes.map((n) => n.node_id).filter((id): id is string => !!id),
  ]);
  const composed = compose(index, nodeId, children, cards);
  const publisher = (await publishersOf([accountId])).get(accountId) ?? null;
  return {
    account_id: accountId,
    node_id: nodeId,
    publisher: publisher ? { account_id: publisher.account_id, name: publisher.name } : null,
    node: own,
    subclaims: composed.subclaims,
    counts: {
      subclaims: composed.subclaims.length,
      on_public_decomposition: composed.subclaims.filter((s) => s.on_public_decomposition).length,
      added: composed.subclaims.filter((s) => !s.on_public_decomposition).length,
      read_at_layer: composed.subclaims.filter((s) => s.read_at === "layer").length,
      held_subclaims: composed.held_subclaims,
    },
    leaves_out: composed.leaves_out,
  };
}

function firstText(blocks: Array<{ text?: string; held?: unknown }> | undefined): { text: string | null; held: boolean } {
  const b = blocks?.[0];
  if (!b) return { text: null, held: false };
  return b.held ? { text: null, held: true } : { text: b.text ?? null, held: false };
}

/**
 * Where a publisher's layer differs from the public graph: the nodes both
 * judge with different judgments, side by side, and the public nodes it
 * judges whose subclaims on its page are not the public graph's. Null for
 * an account that has published nothing.
 */
export async function readLayerDifferences(accountId: string): Promise<Record<string, unknown> | null> {
  const index = await layerIndex(accountId);
  if (index.nodes.length === 0) return null;
  const publisher = (await publishersOf([accountId])).get(accountId) ?? null;
  const onPublic = index.nodes.filter((n) => n.node_id !== null);
  const children = await publicChildren(onPublic.map((n) => n.node_id!));
  const cards = await cardsOf([
    ...onPublic.map((n) => n.node_id!),
    ...[...children.values()].flat().map((c) => c.id),
    ...[...index.shapes.values()].flatMap((s) => (s?.subclaims ?? []).map((x) => x.node_id)).filter((id): id is string => !!id),
  ]);
  const differs = onPublic.filter((n) => n.compared === "differs");
  const summaries = new Map(
    (
      await rawQuery<{ claim_id: string; summary: string | null; assessed_at: Date }>(
        `SELECT claim_id, summary, assessed_at FROM assessments_in_force WHERE claim_id = ANY($1::uuid[])`,
        [differs.map((n) => n.node_id!)]
      )
    ).map((r) => [r.claim_id, r])
  );
  const structure: Array<Record<string, unknown>> = [];
  for (const n of onPublic) {
    const shape = index.shapes.get(n.key);
    if (!shape || shape.subclaims.length === 0) continue;
    const c = compose(index, n.node_id!, children.get(n.node_id!) ?? [], cards);
    const added = c.subclaims.filter((s) => !s.on_public_decomposition);
    if (added.length === 0 && !c.leaves_out) continue;
    structure.push({
      node_id: n.node_id,
      wording: n.wording,
      published_page_id: n.published_page_id,
      here: n.here,
      on_public: n.on_public,
      adds: added.length,
      adds_unpublished: added.filter((s) => s.judgment === "held" && !s.published_page_id).length,
      leaves_out: c.leaves_out,
    });
  }
  return {
    account_id: accountId,
    publisher: publisher ? { account_id: publisher.account_id, name: publisher.name } : null,
    counts: {
      judged_on_both: onPublic.filter((n) => n.compared === "agrees" || n.compared === "differs").length,
      differs: differs.length,
      agrees: onPublic.filter((n) => n.compared === "agrees").length,
    },
    differs: differs.map((n) => {
      const shape = index.shapes.get(n.key);
      const pub = summaries.get(n.node_id!);
      const summary = firstText(shape?.summary);
      return {
        node_id: n.node_id,
        wording: n.wording,
        published_page_id: n.published_page_id,
        here: {
          judgment: n.here,
          verdict: n.verdict,
          summary: summary.text,
          summary_held: summary.held,
          assessed: shape?.version_of ?? null,
          held_parts: shape?.held_parts ?? 0,
        },
        public: {
          judgment: n.on_public,
          confidence: n.public?.confidence ?? null,
          summary: pub?.summary ?? null,
          assessed_at: pub?.assessed_at ? pub.assessed_at.toISOString() : null,
        },
      };
    }),
    structure,
  };
}
