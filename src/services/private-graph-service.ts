/**
 * Private graphs (docs/private-graphs.md): labels that belong to an account
 * or an organization, and the people who administer them.
 *
 * A private graph is a row in `private_graphs`, owned by one account: a
 * person, or an organization. Its labels are rows in `labels` that name it
 * (labels.graph_id). Its administrators are the person, or the
 * organization's admins; they define its labels, say which reads which and
 * grant reading at them. A deployment's administrators do none of that:
 * label-admin-service.ts and permission-service.ts work on the deployment's
 * own labels and refuse a graph's as labels they do not know.
 *
 * Who reads a graph with no grant: the person reads every label of their
 * own graph, and each member of an organization reads its graph's base
 * label. Anything further is a grant a graph's administrator made
 * (permission_grants, granted_via 'graph_administrator').
 *
 * The database holds the same lines for every connection (migration 0244):
 * a label reads labels of its own graph, and a boundary stays inside one
 * graph or runs from it to the deployment's base label.
 */
import { randomBytes } from "node:crypto";
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { armEnforcement, enforcementFacts, enforcementProblems } from "../db/enforcement.js";
import { baseLabel, isOpenLabel } from "../labels.js";
import { clearanceFixedBySettings, clearedLabels, describeProviders, knownProviderNames } from "../provider-labels.js";
import { loadConfig } from "../config.js";
import { membersOnly } from "../permissions.js";

const WALL_REASON =
  "A private graph's labels and what they read are the wall itself, so they are written on the owner's connection. The caller has checked that the actor administers the graph.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(WALL_REASON, fn);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** What a graph's people call a label. The name its rows carry is another (insertLabel). */
export const LOCAL_NAME_PATTERN = "^[a-z][a-z0-9_-]{0,40}$";
const LOCAL_NAME_RE = new RegExp(LOCAL_NAME_PATTERN);
export const GRAPH_LABEL_DESCRIPTION_MAX_CHARS = 500;
/** The local name of the label a graph is made with. */
export const GRAPH_BASE_LOCAL_NAME = "base";

export class PrivateGraphError extends Error {
  constructor(
    public code:
      | "NOT_FOUND"
      | "NOT_YOURS"
      | "PRIVATE_GRAPHS_OFF"
      | "GRAPH_EXISTS"
      | "NOT_AN_ACCOUNT"
      | "INVALID_NAME"
      | "INVALID_DESCRIPTION"
      | "LABEL_EXISTS"
      | "UNKNOWN_LABEL"
      | "BASE_READS_NOTHING"
      | "READS_ITSELF"
      | "ALREADY_READS"
      | "DATABASE_NOT_READY"
      | "FIXED_BY_SETTINGS"
      | "UNKNOWN_PROVIDER"
      | "NOT_READ",
    message: string,
    public status: number = 422
  ) {
    super(message);
  }
}

/** A private graph as one account stands to it. */
export interface GraphStanding {
  id: string;
  key: string;
  owner_id: string;
  owner_kind: "person" | "organization";
  base_label: string;
  /** Defines its labels and grants reading at them: the person, or an admin of the organization. */
  administers: boolean;
}

/**
 * The private graphs an account belongs to: its own, and that of each
 * organization it is a live member of.
 */
export async function graphsOf(accountId: string): Promise<GraphStanding[]> {
  if (!UUID_RE.test(accountId)) return [];
  return rawQuery<GraphStanding>(
    `SELECT g.id, g.key, g.owner_id, c.kind AS owner_kind, g.base_label,
            ((g.owner_id = $1 AND c.kind = 'person') OR m.role = 'admin') AS administers
       FROM private_graphs g
       JOIN contributors c ON c.id = g.owner_id
       LEFT JOIN organization_members m
              ON m.organization_id = g.owner_id AND m.account_id = $1 AND m.removed_at IS NULL
      WHERE g.base_label IS NOT NULL AND ((g.owner_id = $1 AND c.kind = 'person') OR m.id IS NOT NULL)
      ORDER BY (g.owner_id = $1) DESC, g.created_at, g.id`,
    [accountId]
  );
}

/**
 * The labels an account reads in private graphs with no grant: every label
 * of its own graph, and the base label of each organization's graph it is a
 * member of. Its sources are opened raw at the same labels.
 *
 * An organization's own account reads nothing by this rule and administers
 * nothing: a request made as an organization carries the organization's id
 * (server/plugins/auth.ts, "acting as an organization"), and a member acting
 * for it reads no more of its graph than they read as themselves.
 */
export async function labelsReadWithoutAGrant(accountId: string): Promise<string[]> {
  if (!UUID_RE.test(accountId)) return [];
  const rows = await rawQuery<{ name: string }>(
    `SELECT l.name
       FROM private_graphs g
       JOIN labels l ON l.graph_id = g.id
       JOIN contributors c ON c.id = g.owner_id AND c.kind = 'person'
      WHERE g.owner_id = $1
     UNION
     SELECT g.base_label
       FROM private_graphs g
       JOIN organization_members m
         ON m.organization_id = g.owner_id AND m.account_id = $1 AND m.removed_at IS NULL
      WHERE g.base_label IS NOT NULL`,
    [accountId]
  );
  return rows.map((r) => r.name).sort();
}

/** The graph a label belongs to, or null for a label of the deployment's own, and for no label at all. */
export async function graphOfLabel(label: string): Promise<string | null> {
  const [row] = await rawQuery<{ graph_id: string | null }>(`SELECT graph_id FROM labels WHERE name = $1`, [label]);
  return row?.graph_id ?? null;
}

/** Each of `labels` that belongs to a private graph, with the graph. */
export async function graphsOfLabels(labels: readonly string[]): Promise<Map<string, string>> {
  if (labels.length === 0) return new Map();
  const rows = await rawQuery<{ name: string; graph_id: string }>(
    `SELECT name, graph_id FROM labels WHERE name = ANY($1::text[]) AND graph_id IS NOT NULL`,
    [[...labels]]
  );
  return new Map(rows.map((r) => [r.name, r.graph_id]));
}

/** Every label of the private graph an account owns, its base label first; none where it has no graph. */
export async function labelsOfGraphOwnedBy(ownerId: string): Promise<string[]> {
  const rows = await rawQuery<{ name: string }>(
    `SELECT l.name FROM private_graphs g JOIN labels l ON l.graph_id = g.id
      WHERE g.owner_id = $1 ORDER BY (l.name = g.base_label) DESC, l.name`,
    [ownerId]
  );
  return rows.map((r) => r.name);
}

/**
 * The graph, as the account stands to it. Refused as not found for an
 * account that does not belong to it, and, with `administer`, as not theirs
 * for one that belongs and does not administer.
 */
export async function requireGraph(graphId: string, accountId: string, need: "belong" | "administer" = "belong"): Promise<GraphStanding> {
  const found = UUID_RE.test(graphId) ? (await graphsOf(accountId)).find((g) => g.id === graphId) : undefined;
  if (!found) throw new PrivateGraphError("NOT_FOUND", "No private graph of yours has that id.", 404);
  if (need === "administer" && !found.administers) {
    throw new PrivateGraphError(
      "NOT_YOURS",
      "This graph is an organization's, and its admins define its labels and grant reading at them. You are a member of the organization and not an admin of it.",
      403
    );
  }
  return found;
}

export interface GraphLabelView {
  name: string;
  local_name: string;
  description: string;
  /** The labels of the graph a holder of this one also reads, as recorded: one step. */
  reads: string[];
  is_base: boolean;
  /**
   * The model providers and outside services that may be sent text at this
   * label, as in force now (docs/architecture.md, "Providers cleared by
   * label"). Work at the label is served by these alone.
   */
  providers: string[];
  created_at: string;
}

export interface GraphView {
  id: string;
  owner: { id: string; display_name: string; kind: "person" | "organization" };
  base_label: string;
  you_administer: boolean;
  created_at: string;
  /** The labels of the graph the reader may read; all of them for an administrator. */
  labels: GraphLabelView[];
  /**
   * The model providers and outside services set up where this graph is
   * hosted: the ones a label of it can be cleared for, each with what it is
   * sent text for.
   */
  providers_here: Array<{ name: string; kind: "model_provider" | "outside_service"; description: string }>;
  /** Whether the host's settings fix which providers each label is cleared for, so the graph cannot change it. */
  providers_fixed: boolean;
}

async function viewOf(graph: GraphStanding, clearance: readonly string[]): Promise<GraphView> {
  return asOwner(async () => {
    const [head] = await rawQuery<{ display_name: string; created_at: Date }>(
      `SELECT c.display_name, g.created_at FROM private_graphs g JOIN contributors c ON c.id = g.owner_id WHERE g.id = $1`,
      [graph.id]
    );
    const rows = await rawQuery<{ name: string; local_name: string; description: string; created_at: Date; reads: string[] | null }>(
      `SELECT l.name, l.local_name, l.description, l.created_at,
              (SELECT array_agg(lr.reads ORDER BY lr.reads)
                 FROM label_reads lr JOIN labels r ON r.name = lr.reads
                WHERE lr.label = l.name AND r.graph_id = l.graph_id) AS reads
         FROM labels l
        WHERE l.graph_id = $1
        ORDER BY (l.name = $2) DESC, l.local_name`,
      [graph.id, graph.base_label]
    );
    const may = new Set(clearance);
    const config = loadConfig();
    const { readStoredClearance } = await import("./provider-clearance-service.js");
    const stored = clearanceFixedBySettings(config) ? {} : await readStoredClearance();
    const known = knownProviderNames(config);
    return {
      id: graph.id,
      owner: { id: graph.owner_id, display_name: head?.display_name ?? "", kind: graph.owner_kind },
      base_label: graph.base_label,
      you_administer: graph.administers,
      created_at: (head?.created_at ?? new Date()).toISOString(),
      providers_here: describeProviders(config)
        .filter((p) => p.configured)
        .map((p) => ({ name: p.name, kind: p.kind, description: p.description })),
      providers_fixed: clearanceFixedBySettings(config),
      labels: rows
        .filter((r) => graph.administers || may.has(r.name))
        .map((r) => ({
          name: r.name,
          local_name: r.local_name,
          description: r.description,
          reads: graph.administers ? (r.reads ?? []) : (r.reads ?? []).filter((x) => may.has(x)),
          is_base: r.name === graph.base_label,
          providers: known.filter((p) => clearedLabels(p, config, stored).includes(r.name)),
          created_at: r.created_at.toISOString(),
        })),
    };
  });
}

/** The private graphs the account belongs to, each with the labels of it the account reads. */
export async function listGraphs(accountId: string, clearance: readonly string[], ownedBy?: string): Promise<GraphView[]> {
  const out: GraphView[] = [];
  for (const g of await graphsOf(accountId)) if (!ownedBy || g.owner_id === ownedBy) out.push(await viewOf(g, clearance));
  return out;
}

/**
 * Whose belonging decides what a request sees of private graphs. A request
 * made as an organization carries the organization's id, which belongs to no
 * graph: the member acting for it does, and the request is about that
 * organization's graph alone (`ownedBy`), not their own or another's.
 */
export function graphReaderOf(auth: { userId: string | null; actingMember?: { accountId: string } }): { accountId: string; ownedBy?: string } {
  return auth.actingMember ? { accountId: auth.actingMember.accountId, ownedBy: auth.userId! } : { accountId: auth.userId! };
}

/** The account a request reads one graph as; not found where it is made as an organization the graph is not of. */
export async function readerOfGraph(auth: { userId: string | null; actingMember?: { accountId: string } }, graphId: string): Promise<string> {
  const { accountId, ownedBy } = graphReaderOf(auth);
  if (ownedBy && (await requireGraph(graphId, accountId)).owner_id !== ownedBy) {
    throw new PrivateGraphError("NOT_FOUND", "The organization you are acting as has no private graph with that id.", 404);
  }
  return accountId;
}

export async function getGraph(graphId: string, accountId: string, clearance: readonly string[]): Promise<GraphView> {
  return viewOf(await requireGraph(graphId, accountId), clearance);
}

/** Write one event to a graph's own log, inside the transaction that makes the change. */
async function logGraphEvent(
  tx: TxQuery,
  graphId: string,
  action: "graph_made" | "label_defined" | "label_read_added" | "label_read_removed" | "provider_clearance_set",
  actorId: string,
  detail: Record<string, string | null>
): Promise<void> {
  await tx.query(
    `INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ($1, $2, $3::jsonb, $4)`,
    [action, actorId, JSON.stringify(detail), graphId]
  );
}

/**
 * What a new label of a graph is cleared for: the providers and outside
 * services the deployment's base label is cleared for now, under the stored
 * choice. The host cleared those for its members' own work, and a graph it
 * hosts starts from the same. On an open graph the base label is `public`,
 * which every provider is cleared for and nothing is stored for, so the
 * label starts with the providers and services the host has set up: the
 * ones its own agents are served by. The graph's administrators see the
 * list on the graph and narrow it (setGraphLabelProviders). Where the
 * deployment's settings fix the clearance (PROVIDER_LABELS) nothing is
 * stored and the label is served by what the settings name for it.
 */
async function startingProviders(tx: TxQuery): Promise<string[]> {
  const config = loadConfig();
  if (clearanceFixedBySettings(config)) return [];
  if (isOpenLabel(baseLabel())) {
    return describeProviders(config)
      .filter((p) => p.configured)
      .map((p) => p.name)
      .sort();
  }
  const rows = await tx.query<{ provider: string }>(
    `SELECT provider FROM provider_clearances WHERE label = $1 ORDER BY provider`,
    [baseLabel()]
  );
  return rows.map((r) => r.provider);
}

async function insertLabel(
  tx: TxQuery,
  input: { graph: { id: string; key: string }; localName: string; description: string; actorId: string }
): Promise<string> {
  // The name rows carry says nothing: the graph's key and a number. The
  // base label is the first, `-0`.
  const name = `${input.graph.key}-${input.localName === GRAPH_BASE_LOCAL_NAME ? "0" : randomBytes(4).toString("hex")}`;
  await tx.query(`INSERT INTO labels (name, description, graph_id, local_name) VALUES ($1, $2, $3, $4)`, [
    name,
    input.description,
    input.graph.id,
    input.localName,
  ]);
  await logGraphEvent(tx, input.graph.id, "label_defined", input.actorId, { label: name });
  // A run at the label reads what every member of the deployment reads.
  const base = baseLabel();
  if (!isOpenLabel(base)) {
    await tx.query(`INSERT INTO label_reads (label, reads) VALUES ($1, $2)`, [name, base]);
  }
  const providers = await startingProviders(tx);
  for (const provider of providers) {
    await tx.query(`INSERT INTO provider_clearances (provider, label, cleared_by) VALUES ($1, $2, $3)`, [
      provider,
      name,
      input.actorId,
    ]);
  }
  if (providers.length > 0) {
    await logGraphEvent(tx, input.graph.id, "provider_clearance_set", input.actorId, {
      label: name,
      cleared: providers.join("\n"),
      no_longer_cleared: "",
    });
  }
  return name;
}

/**
 * Whether a graph may be made here now (PRIVATE_GRAPHS). Left unset, they
 * are made in a members-only deployment and not on an open graph. Graphs
 * that exist are read and administered either way.
 */
export function graphsMayBeMade(): boolean {
  const config = loadConfig();
  const setting = config.privateGraphs ?? "auto";
  return setting === "on" || (setting === "auto" && membersOnly(config));
}

/**
 * Make the private graph of an account: the actor's own, or that of an
 * organization the actor is an admin of. An account has one. The graph is
 * made with its base label.
 */
export async function createGraph(input: { ownerId: string; actorId: string }): Promise<GraphStanding> {
  if (!UUID_RE.test(input.ownerId)) throw new PrivateGraphError("NOT_AN_ACCOUNT", "No account has that id.", 404);
  const [owner] = await rawQuery<{ kind: string; display_name: string }>(
    `SELECT kind, display_name FROM contributors WHERE id = $1`,
    [input.ownerId]
  );
  if (!owner || (owner.kind !== "person" && owner.kind !== "organization")) {
    throw new PrivateGraphError("NOT_AN_ACCOUNT", "A private graph belongs to a person's account or to an organization.", 404);
  }
  if (input.ownerId !== input.actorId) {
    const { isLiveAdmin } = await import("./organization-service.js");
    if (owner.kind !== "organization" || !(await isLiveAdmin(input.ownerId, input.actorId))) {
      throw new PrivateGraphError(
        "NOT_YOURS",
        "You make a private graph for your own account, or for an organization you are an admin of.",
        403
      );
    }
  } else if (owner.kind !== "person") {
    throw new PrivateGraphError("NOT_YOURS", "An organization's graph is made by one of its admins, signed in as themselves.", 403);
  }
  if (!graphsMayBeMade()) {
    throw new PrivateGraphError(
      "PRIVATE_GRAPHS_OFF",
      "Private graphs are not made here yet. Whoever runs this graph turns them on (PRIVATE_GRAPHS).",
      403
    );
  }
  // Reads are held to a clearance from the moment a second label exists
  // (label-admin-service.ts, defineLabel); a graph's first label may be it.
  await armEnforcement();
  // A graph is not made in a database that is not holding reads as it
  // should (a table without its policy, a view that reads as the owner, a
  // cleared role nothing binds): its first row would be private in name
  // only, and the API would refuse to start again once the label existed
  // (db/prepare-database.ts). The problems are for whoever runs the
  // database, and are listed in the API's log.
  const problems = enforcementProblems(await enforcementFacts());
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[labels] ${problem}`);
    throw new PrivateGraphError(
      "DATABASE_NOT_READY",
      "No private graph was made: this graph's database is not yet holding reads to a clearance as it must. " +
        "Whoever runs it has the reasons in the API's log.",
      503
    );
  }
  const key = `g${randomBytes(5).toString("hex")}`;
  const made = await asOwner(() =>
    withTransaction(async (tx) => {
      const existing = await tx.query(`SELECT 1 FROM private_graphs WHERE owner_id = $1 FOR UPDATE`, [input.ownerId]);
      if (existing.length > 0) return null;
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO private_graphs (owner_id, key, created_by) VALUES ($1, $2, $3)
         ON CONFLICT (owner_id) DO NOTHING RETURNING id`,
        [input.ownerId, key, input.actorId]
      );
      if (inserted.length === 0) return null;
      const id = inserted[0]!.id;
      await logGraphEvent(tx, id, "graph_made", input.actorId, { owner_id: input.ownerId });
      const base = await insertLabel(tx, {
        graph: { id, key },
        localName: GRAPH_BASE_LOCAL_NAME,
        description:
          owner.kind === "organization"
            ? `The private graph of ${owner.display_name}: what every member of the organization reads.`
            : `The private graph of ${owner.display_name}.`,
        actorId: input.actorId,
      });
      await tx.query(`UPDATE private_graphs SET base_label = $2 WHERE id = $1`, [id, base]);
      return id;
    })
  );
  if (!made) {
    throw new PrivateGraphError("GRAPH_EXISTS", "That account already has its private graph. An account has one.", 409);
  }
  const { readStoredClearance } = await import("./provider-clearance-service.js");
  await asOwner(() => readStoredClearance());
  return (await graphsOf(input.actorId)).find((g) => g.id === made)!;
}

/** The full name of a label of the graph, given as its full name or as what the graph's people call it; null where the graph has none such. */
async function labelInGraph(tx: TxQuery, graphId: string, given: string): Promise<string | null> {
  const [row] = await tx.query<{ name: string }>(
    `SELECT name FROM labels WHERE graph_id = $1 AND (name = $2 OR local_name = $2)`,
    [graphId, given.trim()]
  );
  return row?.name ?? null;
}

/**
 * Define a label in a graph, with the labels of the graph its holders also
 * read. Nobody reads it but the person whose graph it is, until a grant
 * names it.
 */
export async function defineGraphLabel(input: {
  graphId: string;
  localName: string;
  description: string;
  reads?: readonly string[];
  actorId: string;
}): Promise<GraphLabelView> {
  const graph = await requireGraph(input.graphId, input.actorId, "administer");
  const localName = input.localName.trim();
  if (!LOCAL_NAME_RE.test(localName)) {
    throw new PrivateGraphError(
      "INVALID_NAME",
      "A label's name is a short lower-case word of at most 41 characters: letters, digits, hyphens and underscores, starting with a letter."
    );
  }
  const description = input.description.trim();
  if (!description || description.length > GRAPH_LABEL_DESCRIPTION_MAX_CHARS) {
    throw new PrivateGraphError(
      "INVALID_DESCRIPTION",
      `A label needs a description of at most ${GRAPH_LABEL_DESCRIPTION_MAX_CHARS} characters: what it is for and who should read it.`
    );
  }
  const wanted = [...new Set((input.reads ?? []).map((r) => r.trim()).filter((r) => r.length > 0))];
  const name = await asOwner(() =>
    withTransaction(async (tx) => {
      if (await labelInGraph(tx, graph.id, localName)) {
        throw new PrivateGraphError("LABEL_EXISTS", `This graph already has a label named "${localName}".`, 409);
      }
      const reads: string[] = [];
      for (const given of wanted) {
        const found = await labelInGraph(tx, graph.id, given);
        if (!found) throw new PrivateGraphError("UNKNOWN_LABEL", `This graph has no label named "${given}".`);
        reads.push(found);
      }
      const made = await insertLabel(tx, { graph, localName, description, actorId: input.actorId });
      for (const read of [...new Set(reads)]) {
        await tx.query(`INSERT INTO label_reads (label, reads) VALUES ($1, $2)`, [made, read]);
        await logGraphEvent(tx, graph.id, "label_read_added", input.actorId, { label: made, reads: read });
      }
      return made;
    })
  );
  const { readStoredClearance } = await import("./provider-clearance-service.js");
  await asOwner(() => readStoredClearance());
  const view = await viewOf(graph, []);
  return view.labels.find((l) => l.name === name)!;
}

/** Record that holders of one label of the graph also read another. */
export async function addGraphLabelRead(input: { graphId: string; label: string; reads: string; actorId: string }): Promise<void> {
  const graph = await requireGraph(input.graphId, input.actorId, "administer");
  await asOwner(() =>
    withTransaction(async (tx) => {
      const label = await labelInGraph(tx, graph.id, input.label);
      const reads = await labelInGraph(tx, graph.id, input.reads);
      for (const [given, found] of [[input.label, label], [input.reads, reads]] as const) {
        if (!found) throw new PrivateGraphError("UNKNOWN_LABEL", `This graph has no label named "${given.trim()}".`);
      }
      if (label === reads) throw new PrivateGraphError("READS_ITSELF", "A label always reads itself; that needs no pair.");
      if (label === graph.base_label) {
        throw new PrivateGraphError(
          "BASE_READS_NOTHING",
          "The graph's base label is made to read no other label of the graph: whatever it read, everyone who reads the base label would read."
        );
      }
      const inserted = await tx.query(
        `INSERT INTO label_reads (label, reads) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING label`,
        [label, reads]
      );
      if (inserted.length === 0) throw new PrivateGraphError("ALREADY_READS", `"${input.label.trim()}" already reads "${input.reads.trim()}".`, 409);
      await logGraphEvent(tx, graph.id, "label_read_added", input.actorId, { label, reads });
    })
  );
}

/** Take back a pair inside the graph. */
export async function removeGraphLabelRead(input: { graphId: string; label: string; reads: string; actorId: string }): Promise<void> {
  const graph = await requireGraph(input.graphId, input.actorId, "administer");
  await asOwner(() =>
    withTransaction(async (tx) => {
      const label = await labelInGraph(tx, graph.id, input.label);
      const reads = await labelInGraph(tx, graph.id, input.reads);
      const deleted =
        label && reads
          ? await tx.query(`DELETE FROM label_reads WHERE label = $1 AND reads = $2 RETURNING label`, [label, reads])
          : [];
      if (deleted.length === 0) throw new PrivateGraphError("NOT_READ", `"${input.label.trim()}" does not read "${input.reads.trim()}".`, 404);
      await logGraphEvent(tx, graph.id, "label_read_removed", input.actorId, { label, reads });
    })
  );
}

/**
 * Set which providers and outside services may be sent text at a label of
 * the graph: exactly those given, so an empty list clears none and no run
 * at the label is served. Its administrators', and logged in the graph's
 * own log.
 */
export async function setGraphLabelProviders(input: {
  graphId: string;
  label: string;
  providers: readonly string[];
  actorId: string;
}): Promise<{ label: string; providers: string[] }> {
  const graph = await requireGraph(input.graphId, input.actorId, "administer");
  const config = loadConfig();
  if (clearanceFixedBySettings(config)) {
    throw new PrivateGraphError(
      "FIXED_BY_SETTINGS",
      "Which providers may be sent each label's text is fixed by the settings of whoever runs this graph (PROVIDER_LABELS), so it is not changed here.",
      409
    );
  }
  const wanted = [...new Set(input.providers.map((p) => p.trim()).filter((p) => p.length > 0))].sort();
  const known = knownProviderNames(config);
  const unknown = wanted.filter((p) => !known.includes(p));
  if (unknown.length > 0) {
    throw new PrivateGraphError(
      "UNKNOWN_PROVIDER",
      `${unknown.map((p) => `"${p}"`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not a model provider or outside service here. They are: ${known.join(", ")}.`,
      422
    );
  }
  const name = await asOwner(() =>
    withTransaction(async (tx) => {
      const label = await labelInGraph(tx, graph.id, input.label);
      if (!label) return null;
      const before = (
        await tx.query<{ provider: string }>(`SELECT provider FROM provider_clearances WHERE label = $1 ORDER BY provider FOR UPDATE`, [label])
      ).map((r) => r.provider);
      const cleared = wanted.filter((p) => !before.includes(p));
      const noLonger = before.filter((p) => !wanted.includes(p));
      if (noLonger.length > 0) {
        await tx.query(`DELETE FROM provider_clearances WHERE label = $1 AND provider = ANY($2::text[])`, [label, noLonger]);
      }
      for (const provider of cleared) {
        await tx.query(`INSERT INTO provider_clearances (provider, label, cleared_by) VALUES ($1, $2, $3)`, [provider, label, input.actorId]);
      }
      if (cleared.length > 0 || noLonger.length > 0) {
        await logGraphEvent(tx, graph.id, "provider_clearance_set", input.actorId, {
          label,
          cleared: cleared.join("\n"),
          no_longer_cleared: noLonger.join("\n"),
        });
      }
      return label;
    })
  );
  if (!name) throw new PrivateGraphError("UNKNOWN_LABEL", "This graph has no label of that name.", 404);
  const { readStoredClearance } = await import("./provider-clearance-service.js");
  await asOwner(() => readStoredClearance());
  return { label: name, providers: wanted };
}

/** The full name of a label of the graph, for a caller that names it either way. */
export async function resolveGraphLabel(graphId: string, given: string): Promise<string | null> {
  return asOwner(() => withTransaction((tx) => labelInGraph(tx, graphId, given)));
}

export interface GraphLogEntry {
  event: string;
  at: string;
  by: { id: string; display_name: string } | null;
  detail: Record<string, string | null>;
}

/**
 * A graph's own log, newest first: its labels defined, pairs added and
 * taken back, and each grant made and removed in it. Its administrators
 * read it; the deployment's log (permission-service.ts) holds none of it.
 */
export async function graphLog(graphId: string, accountId: string, limit = 200): Promise<GraphLogEntry[]> {
  const graph = await requireGraph(graphId, accountId, "administer");
  const size = Math.min(Math.max(1, Math.trunc(limit)), 500);
  const rows = await asOwner(() =>
    rawQuery<{ event: string; at: Date; by_id: string | null; by_name: string | null; detail: Record<string, string | null> }>(
      `SELECT log.* FROM (
         SELECT e.action AS event, e.created_at AS at, e.actor_id AS by_id, a.display_name AS by_name, e.detail, e.id::text AS tiebreak
           FROM administrative_events e LEFT JOIN contributors a ON a.id = e.actor_id
          WHERE e.graph_id = $1
         UNION ALL
         SELECT 'granted', g.granted_at, g.granted_by, gb.display_name,
                jsonb_build_object('permission', g.permission, 'label', g.label, 'account_id', g.account_id::text, 'account', acc.display_name),
                g.id::text
           FROM permission_grants g
           JOIN labels l ON l.name = g.label AND l.graph_id = $1
           LEFT JOIN contributors gb ON gb.id = g.granted_by
           LEFT JOIN contributors acc ON acc.id = g.account_id
         UNION ALL
         SELECT 'removed', g.removed_at, g.removed_by, rb.display_name,
                jsonb_build_object('permission', g.permission, 'label', g.label, 'account_id', g.account_id::text, 'account', acc.display_name),
                g.id::text
           FROM permission_grants g
           JOIN labels l ON l.name = g.label AND l.graph_id = $1
           LEFT JOIN contributors rb ON rb.id = g.removed_by
           LEFT JOIN contributors acc ON acc.id = g.account_id
          WHERE g.removed_at IS NOT NULL
       ) log
       ORDER BY log.at DESC, log.tiebreak DESC
       LIMIT $2`,
      [graph.id, size]
    )
  );
  return rows.map((r) => ({
    event: r.event,
    at: r.at.toISOString(),
    by: r.by_id ? { id: r.by_id, display_name: r.by_name ?? "" } : null,
    detail: r.detail,
  }));
}
