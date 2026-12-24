/**
 * A private graph's gate to the graph its host serves (#1535;
 * docs/private-graphs.md, "Acting on the public graph").
 *
 * A private graph kept in a deployment's database reads the graph everyone
 * there reads, and nothing it holds is read from there. What goes the other
 * way passes a gate, as anything going from a label to readers who do not
 * read it does (docs/the-gate.md): the boundary from each of the graph's
 * labels to the deployment's base label, which on an open graph is `public`.
 * It is the same gate a deployment's labels have, with the same items,
 * policy, Redactor, acts and record. This file is what is particular to a
 * graph's:
 *
 *  - Its authorities are the graph's administrators, and no one else's. The
 *    party the graph's own material rests on is the graph's, and its
 *    administrators consent for it.
 *  - Two things flow to it. One is a view its administrators release
 *    (view-release-service.ts). The other is the words its agents send in
 *    acting on the other side by their own judgment (graph-acts.ts): the
 *    words that go with a payment (public-funding-service.ts), a
 *    contribution (public-contribution-service.ts), and a node of the graph
 *    an agent proposes there, which the rest of this file is about. The
 *    wordings offered between two looks are one item, each a part.
 *  - A wording that comes through as written is filed on the other side as
 *    a proposed node, a contribution reviewed like any other, by a
 *    contributor made for the graph, so that it does not carry its owner's
 *    name. One a passage was removed from is not proposed.
 *  - When the proposal is admitted, the graph's node and the node it became
 *    are one (constitution §VIII.2): the graph's node is merged into it, at
 *    the graph's label, unless review found that it says the opposite or is
 *    of another kind. Then the two stay two, and a Curator settles it.
 *  - The Redactor's run is paid from the owner's balance where no mandate
 *    pays (release-service.ts, payForGateWork).
 *  - Where the Redactor decides, its administrators may set a waiting time:
 *    what the Redactor lets through waits that long before it is proposed,
 *    and an administrator may keep a wording in the graph until then. It is
 *    the standing delay of the gate's setting (docs/the-gate.md, "Delay and
 *    batches").
 */
import { randomUUID } from "node:crypto";
import { currentReadClearance, rawQuery, withTransaction } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { baseLabel, isOpenLabel } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import { GATE_MODES, HOLD_REASONS, REFER_RECOMMENDATIONS, STARTING_MODE_GRAPH, type GateMode, type HoldReason } from "./gate-kinds.js";
import { requireGraph, type GraphStanding } from "./private-graph-service.js";
import { gateModeAt, graphContributor, graphOfLabel, tellTheAsker } from "./graph-acts.js";
import type { PreparedContribution } from "./contribution-service.js";
import { followPublicContributions, publicContributionsAt, type PublicContributionView } from "./public-contribution-service.js";
import { followPublicFundings, pendingNodeSettled, publicFundingsAt, type PublicFundingView } from "./public-funding-service.js";
import { offerViews, viewItemAtGate, viewReleasesAt, viewsBeingReleased, type ViewReleaseView } from "./view-release-service.js";
import { ensureBoundaryPolicy, policyProblems, referWhenProblems, savePolicyVersion, type PolicyCategory, type PolicyView } from "./redaction-policy.js";

const REASON =
  "A private graph's gate keeps rows on both sides of its boundary, the graph's label and the label everyone here reads, and the two share no reader but the graph's own. The caller has checked that the actor administers the graph, or is the scheduler's look at every graph's gate.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

export class GraphGateError extends Error {
  constructor(
    public code: "BAD_MODE" | "NOT_AT_THE_GATE" | "BAD_DECISION" | "BAD_REASON" | "POLICY_REFUSED" | "VIEW_NOT_FOUND",
    message: string,
    public status: number = 422
  ) {
    super(message);
  }
}

/** How a graph's gate may be set for a wording: the Redactor decides, or its owner decides as well. */
export const GRAPH_GATE_MODES = ["redactor", "person"] as const;
export type GraphGateMode = (typeof GRAPH_GATE_MODES)[number];
/** How it may be set for the views it releases: also open, where each version goes as written and no Redactor runs. */
export const VIEW_GATE_MODES = ["open", "redactor", "person"] as const;
export type ViewGateMode = (typeof VIEW_GATE_MODES)[number];

/**
 * How many wordings one item carries at most. The wordings of one look are
 * one item so that one Redactor's run reads them together; past this many a
 * run could not read them in one pass, and the rest are the next item.
 * It bounds an item, and nothing about how many are offered.
 */
export const WORDINGS_IN_ONE_ITEM = 40;

/** Where a proposal stands, in the words its owner is shown. */
export const PROPOSAL_STANDINGS = {
  waiting_for_funds: "Waiting for funds: the Redactor's run at the gate is paid from your balance, which does not cover it.",
  with_the_redactor: "With the Redactor, which has not finished.",
  waiting_on_you: "Waiting for you to decide.",
  referred_to_you: "The Redactor asks you to decide.",
  held: "Held at the gate. It stays in your graph.",
  waiting_to_go: "Let through at the gate. It is proposed when its waiting time is over, unless you keep it in your graph.",
  through: "Through the gate, and about to be proposed.",
  proposed: "Proposed, and waiting for review.",
  admitted: "Admitted: your node is now this node.",
  not_admitted: "Not admitted. It stays in your graph.",
  not_proposed: "Not proposed: a passage was removed from the wording at the gate. It stays in your graph.",
} as const;
export type ProposalStanding = keyof typeof PROPOSAL_STANDINGS;

interface GraphRow {
  id: string;
  key: string;
  owner_id: string;
  base_label: string;
  contributor_id: string | null;
  acts_in_public: boolean;
  named_in_public: boolean;
  declared_stake: string | null;
}

const GRAPH_COLUMNS = `id, key, owner_id, base_label, contributor_id, acts_in_public, named_in_public, declared_stake`;

/** How long what an owner declares of its stake may be. It is shown whole beside each thing the graph pays for. */
export const STAKE_MAX_CHARS = 500;

/** Where a graph's gate leads, in the words its owner is shown. */
export function destinationInWords(): string {
  return isOpenLabel(baseLabel()) ? "the public graph" : "the graph every member here reads";
}

/**
 * A label of a private graph in words, for the person asking: whose graph
 * it is, and the label's own name where it is not the graph's first. Null
 * for a label that is not a graph's.
 */
export async function graphLabelInWords(label: string, askerId: string): Promise<string | null> {
  const [row] = await asOwner(() =>
    rawQuery<{ local_name: string; is_base: boolean; owner_id: string; owner_kind: string; owner_name: string | null }>(
      `SELECT l.local_name, (g.base_label = l.name) AS is_base, g.owner_id, c.kind AS owner_kind, c.display_name AS owner_name
         FROM labels l JOIN private_graphs g ON g.id = l.graph_id JOIN contributors c ON c.id = g.owner_id
        WHERE l.name = $1`,
      [label]
    )
  );
  if (!row) return null;
  const whose = row.owner_kind === "person" && row.owner_id === askerId ? "your graph" : `the private graph of ${row.owner_name ?? "its owner"}`;
  return row.is_base ? whose : `${whose}, at "${row.local_name}"`;
}

/**
 * Record in a graph's own log that a setting of its gate was changed or
 * ended through the gate's routes (docs/the-gate.md), as setGraphGate does
 * for one changed through the graph's. Nothing for a gate that is not a graph's.
 */
export async function logGraphGateSetting(settingId: string, actorId: string): Promise<void> {
  const { graphOfGate } = await import("./gate-settings-service.js");
  const [s] = await asOwner(() =>
    rawQuery<{ boundary_id: string; kind: string; mode: string; delay_hours: number; ended: boolean }>(
      `SELECT boundary_id, kind, mode, delay_hours, ended_at IS NOT NULL AS ended FROM gate_settings WHERE id = $1`,
      [settingId]
    )
  );
  const graphId = s ? await graphOfGate(s.boundary_id) : null;
  if (!s || graphId === null) return;
  // Ended, the kind is where a gate starts.
  const mode = s.ended ? STARTING_MODE_GRAPH[s.kind as keyof typeof STARTING_MODE_GRAPH] : s.mode;
  const detail: Record<string, string> = s.kind === "view" ? { view_mode: mode } : { mode, wait_hours: String(s.ended ? 0 : s.delay_hours) };
  await asOwner(() => rawQuery(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ('graph_gate_set', $1, $2::jsonb, $3)`, [actorId, JSON.stringify(detail), graphId]));
}

/** The party that stands for the graph's own material at its gate, made the first time it is needed. Called as the owner. */
async function graphParty(graph: Pick<GraphRow, "id" | "key">): Promise<string> {
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO parties (name, graph_id) VALUES ($1, $2)
     ON CONFLICT (graph_id) WHERE graph_id IS NOT NULL DO UPDATE SET name = parties.name RETURNING id`,
    [`Private graph ${graph.key}`, graph.id]
  );
  return row!.id;
}

/** The parties that stand for these graphs at their gates, each made where it is first needed. */
export async function partiesOfGraphs(graphIds: readonly string[]): Promise<string[]> {
  if (graphIds.length === 0) return [];
  return asOwner(async () => {
    const graphs = await rawQuery<Pick<GraphRow, "id" | "key">>(`SELECT id, key FROM private_graphs WHERE id = ANY($1::uuid[])`, [[...graphIds]]);
    const out: string[] = [];
    for (const g of graphs) out.push(await graphParty(g));
    return out;
  });
}

/** Make the boundary from each label of these graphs to the base label, where there is none, so that their gates can be listed and set. */
export async function ensureGraphBoundaries(graphIds: readonly string[]): Promise<void> {
  await asOwner(async () => {
    for (const id of graphIds) await boundariesOf(id);
  });
}

/** Whether a graph's agents act on the graph its host serves by their own judgment. Called as the owner. */
export async function graphActsInPublic(graphId: string): Promise<boolean> {
  const [row] = await rawQuery<{ acts_in_public: boolean }>(`SELECT acts_in_public FROM private_graphs WHERE id = $1`, [graphId]);
  return row?.acts_in_public ?? false;
}

/** The boundary from each label of the graph to the base label, with its policy, made where there is none. Called as the owner. */
async function boundariesOf(graphId: string): Promise<Array<{ label: string; local_name: string; policy: PolicyView }>> {
  const labels = await rawQuery<{ name: string; local_name: string }>(`SELECT name, local_name FROM labels WHERE graph_id = $1 ORDER BY created_at, name`, [graphId]);
  const out: Array<{ label: string; local_name: string; policy: PolicyView }> = [];
  for (const l of labels) out.push({ label: l.name, local_name: l.local_name, policy: await ensureBoundaryPolicy({ from: l.name, to: baseLabel() }) });
  return out;
}

/**
 * How the boundary is set for the words the graph's agents send: the setting its administrators made, or where a graph's gate starts
 * (STARTING_MODE_GRAPH), with no waiting time.
 */
async function settingOf(boundaryId: string): Promise<{ mode: GraphGateMode; waitHours: number }> {
  const [row] = await rawQuery<{ mode: string; delay_hours: number }>(
    `SELECT mode, delay_hours FROM gate_settings WHERE boundary_id = $1 AND ended_at IS NULL AND kind = 'proposal' AND scope = 'boundary' AND party_id IS NULL
      ORDER BY set_at DESC LIMIT 1`,
    [boundaryId]
  );
  return { mode: (row?.mode ?? STARTING_MODE_GRAPH.proposal) as GraphGateMode, waitHours: row?.delay_hours ?? 0 };
}

/** How the boundary is set for a view: the setting its administrators made, or where a gate starts. */
async function viewModeOf(boundaryId: string): Promise<ViewGateMode> {
  const [row] = await rawQuery<{ mode: ViewGateMode }>(
    `SELECT mode FROM gate_settings WHERE boundary_id = $1 AND ended_at IS NULL AND kind = 'view' AND scope = 'boundary' AND party_id IS NULL ORDER BY set_at DESC LIMIT 1`,
    [boundaryId]
  );
  return row?.mode ?? (STARTING_MODE_GRAPH.view as ViewGateMode);
}

async function actorOf(graph: GraphStanding, accountId: string) {
  const party = await graphParty(graph);
  // An administrator of this graph and of nothing else: the gate services ask whose gate it is (administersGate).
  return { id: accountId, holding: ["graph_administrator"], administer: false, graphs: [graph.id], consentParties: [party], clearance: [] as string[], direct: true };
}

// ---- what its administrators are shown and set ----------------------------------

export interface GraphProposalView {
  id: string;
  node_id: string;
  node_kind: string;
  /** The wording as it was offered. */
  text: string;
  label: string;
  standing: ProposalStanding;
  in_words: string;
  /** What the Redactor would do with what it referred, and why; or why it is held. */
  note: string | null;
  /** The wording as it would go, where the Redactor removed a passage. */
  reads_at_gate: string | null;
  /** When its waiting time is over, where it waits to go. */
  goes_at: string | null;
  contribution_id: string | null;
  became_node_id: string | null;
  offered_at: string;
  settled_at: string | null;
}

export interface GraphGateView {
  graph_id: string;
  you_administer: boolean;
  destination: { label: string; in_words: string };
  /** Whether the graph's agents act there by their own judgment (constitution §VIII.6): pay for work, contribute, and propose nodes. */
  acts_in_public: boolean;
  /** How the graph is shown there: by its owner's name, or as a private graph. */
  named_in_public: boolean;
  /** The stake its owner declared, shown either way; null where it declared none. */
  declared_stake: string | null;
  mode: GraphGateMode;
  mode_in_words: string;
  modes: Record<GraphGateMode, string>;
  /** Where the Redactor decides: how many hours what it lets through waits before it is proposed. */
  wait_hours: number;
  /** The contributor the graph's proposals are filed by, once the gate has been set. */
  acts_as: { contributor_id: string; name: string } | null;
  /** What the Redactor's run on one item is estimated to cost, in owls, paid from the owner's balance. */
  redactor_run_estimate_owls: number;
  boundaries: Array<{ label: string; local_name: string; view_mode: ViewGateMode; policy: { id: string; version: number; starting_text: boolean; categories: PolicyCategory[]; refer_when: string[]; saved_at: string } }>;
  counts: Partial<Record<ProposalStanding, number>>;
  proposals: GraphProposalView[];
  /** How the gate treats a view it releases. */
  view_mode: ViewGateMode;
  view_modes: Record<ViewGateMode, string>;
  /** Each view being released, or that was, with where its last version stands. */
  views: ViewReleaseView[];
  /** The newest payments made for work there, at the labels the reader reads. */
  public_fundings: PublicFundingView[];
  /** The newest contributions made there, likewise. */
  public_contributions: PublicContributionView[];
}

interface ProposalRow {
  id: string;
  graph_id: string;
  node_id: string;
  node_kind: string;
  text: string;
  batch_id: string;
  item_id: string | null;
  state: "offered" | "proposed" | "admitted" | "not_admitted" | "not_proposed";
  contribution_id: string | null;
  public_node_id: string | null;
  grant_id: string | null;
  from_node_id: string | null;
  offered_at: Date;
  settled_at: Date | null;
  label: string;
}

const PROPOSAL_COLUMNS = `id, graph_id, node_id, node_kind, text, batch_id, item_id, state, contribution_id, public_node_id, grant_id, from_node_id, offered_at, settled_at, sensitivity_label AS label`;

async function viewsOf(rows: readonly ProposalRow[], mode: GraphGateMode): Promise<GraphProposalView[]> {
  const { partStandings } = await import("./release-gate-service.js");
  const atGate = await partStandings(rows.filter((r) => r.state === "offered" && r.item_id).map((r) => r.item_id!));
  const byRef = new Map(atGate.filter((p) => p.ref_id).map((p) => [p.ref_id!, p]));
  return rows.map((r) => {
    let standing: ProposalStanding;
    let note: string | null = null;
    const part = byRef.get(r.id);
    if (r.state !== "offered") standing = r.state;
    else if (!part) standing = "with_the_redactor";
    else if (part.released) standing = "through";
    else if (part.stage === "to_redact") standing = part.waiting_for_funds ? "waiting_for_funds" : "with_the_redactor";
    else if (part.held) {
      standing = "held";
      note = part.held.reason && part.held.reason in HOLD_REASONS ? `Held ${part.held.by === "redactor" ? "by the Redactor" : "by you"}: ${HOLD_REASONS[part.held.reason as HoldReason]}.` : null;
    } else if (part.referred) {
      standing = "referred_to_you";
      const would = part.referred.would && part.referred.would in REFER_RECOMMENDATIONS ? REFER_RECOMMENDATIONS[part.referred.would as keyof typeof REFER_RECOMMENDATIONS] : null;
      // The record's own sentence says what the Redactor would do; the recommendation alone is said where it gave no more.
      note = part.referred.why || (would ? `The Redactor would ${would}.` : null);
    } else if (part.delayed_until && (part.consented || mode === "redactor")) standing = "waiting_to_go";
    else standing = part.consented ? "through" : "waiting_on_you";
    return {
      id: r.id,
      node_id: r.node_id,
      node_kind: r.node_kind,
      text: r.text,
      label: r.label,
      standing,
      in_words: PROPOSAL_STANDINGS[standing],
      note,
      reads_at_gate: part && part.removals > 0 ? part.reads : null,
      goes_at: standing === "waiting_to_go" ? part!.delayed_until!.toISOString() : null,
      contribution_id: r.contribution_id,
      became_node_id: r.public_node_id,
      offered_at: r.offered_at.toISOString(),
      settled_at: r.settled_at?.toISOString() ?? null,
    };
  });
}

/** A graph's gate as its members are shown it: how it is set, its policy, and where each proposal stands. */
export async function graphGate(graphId: string, accountId: string): Promise<GraphGateView> {
  const standing = await requireGraph(graphId, accountId);
  return asOwner(async () => {
    const [graph] = await rawQuery<GraphRow>(`SELECT ${GRAPH_COLUMNS} FROM private_graphs WHERE id = $1`, [graphId]);
    const boundaries = await boundariesOf(graphId);
    const { mode, waitHours } = boundaries[0] ? await settingOf(boundaries[0].policy.boundary_id) : { mode: STARTING_MODE_GRAPH.proposal as GraphGateMode, waitHours: 0 };
    const viewModes: ViewGateMode[] = [];
    for (const b of boundaries) viewModes.push(await viewModeOf(b.policy.boundary_id));
    const [actsAs] = graph!.contributor_id
      ? await rawQuery<{ id: string; display_name: string }>(`SELECT id, display_name FROM contributors WHERE id = $1`, [graph!.contributor_id])
      : [];
    // A member of an organization's graph is shown the proposals at the labels they read; its administrators, every one.
    const { labelsReadWithoutAGrant } = await import("./private-graph-service.js");
    const reads = standing.administers ? boundaries.map((b) => b.label) : (await labelsReadWithoutAGrant(accountId)).filter((l) => boundaries.some((b) => b.label === l));
    const rows = await rawQuery<ProposalRow>(
      `SELECT ${PROPOSAL_COLUMNS} FROM graph_proposals WHERE graph_id = $1 AND sensitivity_label = ANY($2::text[]) ORDER BY offered_at DESC, id LIMIT 200`,
      [graphId, reads]
    );
    const proposals = await viewsOf(rows, mode);
    const counts: Partial<Record<ProposalStanding, number>> = {};
    for (const p of proposals) counts[p.standing] = (counts[p.standing] ?? 0) + 1;
    const { estimateLedgerKindCostMicroUsd } = await import("./cost-estimate-service.js");
    const estimate = await runAtLabel(graph!.base_label, "the estimate of a Redactor's run at a graph's gate", () => estimateLedgerKindCostMicroUsd("redact")).catch(() => 0);
    return {
      graph_id: graphId,
      you_administer: standing.administers,
      destination: { label: baseLabel(), in_words: destinationInWords() },
      acts_in_public: graph!.acts_in_public,
      named_in_public: graph!.named_in_public,
      declared_stake: graph!.declared_stake?.trim() || null,
      mode,
      mode_in_words: GATE_MODES[mode as GateMode],
      modes: { redactor: GATE_MODES.redactor, person: GATE_MODES.person },
      wait_hours: waitHours,
      acts_as: actsAs ? { contributor_id: actsAs.id, name: actsAs.display_name } : null,
      redactor_run_estimate_owls: Math.round(estimate / 10_000) / 100,
      boundaries: boundaries.map((b, i) => ({
        label: b.label,
        local_name: b.local_name,
        view_mode: viewModes[i]!,
        policy: {
          id: b.policy.id,
          version: b.policy.version,
          starting_text: b.policy.starting_text,
          categories: b.policy.categories,
          refer_when: b.policy.refer_when,
          saved_at: b.policy.saved_at,
        },
      })),
      counts,
      proposals,
      view_mode: viewModes[0] ?? (STARTING_MODE_GRAPH.view as ViewGateMode),
      view_modes: { open: GATE_MODES.open, redactor: GATE_MODES.redactor, person: GATE_MODES.person },
      views: await viewReleasesAt(reads),
      public_fundings: await publicFundingsAt(graphId, reads),
      public_contributions: await publicContributionsAt(graphId, reads),
    };
  });
}

/**
 * Set how far a graph's agents act on the graph its host serves, and how
 * its gate treats what they send. `actsInPublic` is the owner's choice for
 * the graph (constitution §VIII.6); turned off, nothing more is sent or
 * paid, and what is at the gate already stays for its administrators to
 * decide. `waitHours` is how long what the Redactor lets through waits
 * before it goes, counted from when it was offered; it applies to items that
 * reach the gate from then on, and a mode or waiting time left out stays as
 * it is.
 */
export async function setGraphGate(input: {
  graphId: string;
  actorId: string;
  actsInPublic?: boolean;
  mode?: string;
  waitHours?: number;
  /** How the gate treats a view the graph releases, from then on. */
  viewMode?: string;
  namedInPublic?: boolean;
  declaredStake?: string;
}): Promise<{ changed: boolean }> {
  const standing = await requireGraph(input.graphId, input.actorId, "administer");
  if (input.mode !== undefined && !(GRAPH_GATE_MODES as readonly string[]).includes(input.mode)) {
    throw new GraphGateError("BAD_MODE", `A graph's gate is set to one of: ${GRAPH_GATE_MODES.join(", ")}.`);
  }
  if (input.viewMode !== undefined && !(VIEW_GATE_MODES as readonly string[]).includes(input.viewMode)) {
    throw new GraphGateError("BAD_MODE", `For a view, a graph's gate is set to one of: ${VIEW_GATE_MODES.join(", ")}.`);
  }
  return asOwner(async () => {
    const [graph] = await rawQuery<GraphRow>(`SELECT ${GRAPH_COLUMNS} FROM private_graphs WHERE id = $1`, [input.graphId]);
    let changed = false;
    const actor = await actorOf(standing, input.actorId);
    await graphContributor(graph!);
    const boundaries = await boundariesOf(input.graphId);
    if (input.mode !== undefined || input.waitHours !== undefined) {
      const { setGateMode } = await import("./gate-settings-service.js");
      for (const b of boundaries) {
        const now = await settingOf(b.policy.boundary_id);
        const set = await setGateMode({ boundaryId: b.policy.boundary_id, kind: "proposal", mode: input.mode ?? now.mode, delayHours: input.waitHours ?? now.waitHours, actor });
        changed ||= set.changed;
      }
    }
    if (input.viewMode !== undefined) {
      const { setGateMode } = await import("./gate-settings-service.js");
      for (const b of boundaries) changed = (await setGateMode({ boundaryId: b.policy.boundary_id, kind: "view", mode: input.viewMode, actor })).changed || changed;
    }
    const stake = input.declaredStake?.trim().slice(0, STAKE_MAX_CHARS);
    const own = {
      ...(input.actsInPublic !== undefined && input.actsInPublic !== graph!.acts_in_public ? { acts_in_public: String(input.actsInPublic) } : {}),
      ...(input.namedInPublic !== undefined && input.namedInPublic !== graph!.named_in_public ? { named_in_public: String(input.namedInPublic) } : {}),
      ...(stake !== undefined && stake !== graph!.declared_stake ? { declared_stake: stake } : {}),
    };
    const detail = {
      ...own,
      ...(changed && input.mode !== undefined ? { mode: input.mode } : {}),
      ...(changed && input.waitHours !== undefined ? { wait_hours: String(input.waitHours) } : {}),
      ...(changed && input.viewMode !== undefined ? { view_mode: input.viewMode } : {}),
    };
    if (Object.keys(detail).length === 0) return { changed };
    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE private_graphs SET acts_in_public = COALESCE($2, acts_in_public), named_in_public = COALESCE($3, named_in_public), declared_stake = COALESCE($4, declared_stake) WHERE id = $1`,
        [input.graphId, input.actsInPublic ?? null, input.namedInPublic ?? null, stake ?? null]
      );
      await tx.query(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ('graph_gate_set', $1, $2::jsonb, $3)`, [input.actorId, JSON.stringify(detail), input.graphId]);
    });
    return { changed: true };
  });
}

/** Save a new version of the policy at the boundary from one of the graph's labels. */
export async function saveGraphGatePolicy(input: {
  graphId: string;
  actorId: string;
  label: string;
  categories: readonly PolicyCategory[];
  referWhen?: readonly string[];
}): Promise<PolicyView> {
  await requireGraph(input.graphId, input.actorId, "administer");
  const { resolveGraphLabel } = await import("./private-graph-service.js");
  const label = await asOwner(() => resolveGraphLabel(input.graphId, input.label));
  if (!label) throw new GraphGateError("NOT_AT_THE_GATE", "This graph has no label of that name.", 404);
  const problems = [...policyProblems(input.categories), ...referWhenProblems(input.referWhen ?? [])];
  const saved = problems.length === 0 ? await savePolicyVersion({ boundary: { from: label, to: baseLabel() }, categories: input.categories, referWhen: input.referWhen, savedBy: input.actorId, ofGraphGate: true }) : null;
  if (!saved || !saved.ok) {
    throw new GraphGateError("POLICY_REFUSED", saved && !saved.ok ? saved.message : "This version was not saved. " + problems.map((p) => `"${p.category}": ${p.problem}`).join(" "));
  }
  await asOwner(() =>
    rawQuery(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ('graph_gate_policy_saved', $1, $2::jsonb, $3)`, [
      input.actorId,
      JSON.stringify({ label, version: String(saved.policy.version) }),
      input.graphId,
    ])
  );
  return saved.policy;
}

/**
 * An administrator of the graph decides one proposal at its gate: `propose`
 * lets the wording go as the Redactor left it, lifting the Redactor's hold
 * where there is one; `keep` holds it, with a reason from the gate's list.
 * Both are acts at the gate, on its record (release-gate-service.ts). A
 * wording in its waiting time is kept the same way; one let go there goes
 * when the time is over, with the rest of its item.
 */
export async function decideGraphProposal(input: {
  graphId: string;
  actorId: string;
  proposalId: string;
  decision: string;
  reason?: string;
}): Promise<{ standing: ProposalStanding; in_words: string }> {
  const standing = await requireGraph(input.graphId, input.actorId, "administer");
  if (input.decision !== "propose" && input.decision !== "keep") {
    throw new GraphGateError("BAD_DECISION", "Say what to do with the proposal: propose, or keep.");
  }
  const reason = input.reason ?? "no_reason_given";
  if (input.decision === "keep" && !(reason in HOLD_REASONS)) {
    throw new GraphGateError("BAD_REASON", `A reason for keeping it is one of: ${Object.keys(HOLD_REASONS).join(", ")}.`);
  }
  return asOwner(async () => {
    const [row] = /^[0-9a-f-]{36}$/i.test(input.proposalId)
      ? await rawQuery<ProposalRow>(`SELECT ${PROPOSAL_COLUMNS} FROM graph_proposals WHERE id = $1 AND graph_id = $2`, [input.proposalId, input.graphId])
      : [];
    if (!row) throw new GraphGateError("NOT_AT_THE_GATE", "This graph has offered no proposal with that id.", 404);
    const [boundary] = (await boundariesOf(input.graphId)).filter((b) => b.label === row.label);
    const mode = boundary ? (await settingOf(boundary.policy.boundary_id)).mode : (STARTING_MODE_GRAPH.proposal as GraphGateMode);
    const [before] = await viewsOf([row], mode);
    if (row.state !== "offered" || !row.item_id || before!.standing === "with_the_redactor" || before!.standing === "waiting_for_funds" || before!.standing === "through") {
      throw new GraphGateError("NOT_AT_THE_GATE", `This proposal is not waiting at the gate. ${before!.in_words}`, 409);
    }
    if (before!.standing === "waiting_to_go" && input.decision === "propose") {
      throw new GraphGateError("NOT_AT_THE_GATE", `This proposal is let through and goes when its waiting time is over, ${before!.goes_at}. Until then it can be kept.`, 409);
    }
    const [part] = await rawQuery<{ position: number }>(`SELECT position FROM release_parts WHERE page_id = $1 AND ref_id = $2`, [row.item_id, row.id]);
    const actor = await actorOf(standing, input.actorId);
    const { decideAtGate } = await import("./release-gate-service.js");
    const item = { item_id: row.item_id, part: part!.position };
    if (input.decision === "propose") {
      if (before!.standing === "held") await decideAtGate({ actor, items: [{ ...item, decision: "lift" }] });
      // The item itself carries no words of the graph's: what is always shown of it is how many wordings it has and
      // of what kinds. It is consented with the first wording a person lets through.
      await decideAtGate({ actor, items: [{ item_id: row.item_id, part: null, decision: "consent" }, { ...item, decision: "consent" }] });
    } else {
      await decideAtGate({ actor, items: [{ ...item, decision: "hold", reason }] });
    }
    const [now] = await rawQuery<ProposalRow>(`SELECT ${PROPOSAL_COLUMNS} FROM graph_proposals WHERE id = $1`, [row.id]);
    const [after] = await viewsOf([now!], mode);
    return { standing: after!.standing, in_words: after!.in_words };
  });
}

/** A view at one of the graph's labels, or the refusal that there is none. Called as the owner. */
async function viewOfGraph(graphId: string, viewId: string): Promise<{ label: string }> {
  const [row] = await rawQuery<{ label: string }>(
    `SELECT c.sensitivity_label AS label FROM claims c JOIN labels l ON l.name = c.sensitivity_label AND l.graph_id = $2
       JOIN artifact_specs s ON s.claim_id = c.id AND s.subtype = 'view' WHERE c.id = $1 LIMIT 1`,
    [viewId, graphId]
  );
  if (!row) throw new GraphGateError("VIEW_NOT_FOUND", "This graph holds no view with that id. A view at the label everyone here reads is read by everyone already.", 404);
  return row;
}

/**
 * Start releasing a view of the graph, or stop. Started, each version its
 * Steward has judged is offered at the gate, the one that stands now first.
 * Stopped, no later version is released, and what was released stays where
 * anyone reads it: a release is not recalled (constitution §VIII.6).
 */
export async function setViewRelease(input: { graphId: string; viewId: string; actorId: string; releasing: boolean }): Promise<{ changed: boolean; view: ViewReleaseView | null }> {
  const standing = await requireGraph(input.graphId, input.actorId, "administer");
  return asOwner(async () => {
    const { label } = await viewOfGraph(input.graphId, input.viewId);
    const live = async () => (await rawQuery<{ id: string }>(`SELECT id FROM releases WHERE kind = 'view' AND subject_ref = $1 AND ended_at IS NULL AND NOT to_outside`, [input.viewId]))[0]?.id ?? null;
    const actor = await actorOf(standing, input.actorId);
    let release = await live();
    const changed = input.releasing !== (release !== null);
    if (changed && input.releasing) {
      const [graph] = await rawQuery<GraphRow>(`SELECT ${GRAPH_COLUMNS} FROM private_graphs WHERE id = $1`, [input.graphId]);
      await graphContributor(graph!);
      const boundary = (await boundariesOf(input.graphId)).find((b) => b.label === label)!;
      const { startOffering } = await import("./gate-service.js");
      release = await withTransaction(async (tx) => {
        // Two people starting it at once start one release.
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`release-view:${input.viewId}`]);
        return (
          (await live()) ??
          startOffering({ kind: "view", subjectRef: input.viewId, fromLabel: label, toLabel: baseLabel(), boundaryId: boundary.policy.boundary_id, askedBy: { id: actor.id, holding: actor.holding } })
        );
      });
      await offerViews(release);
    } else if (changed) {
      const { endRelease } = await import("./release-service.js");
      await endRelease({ releaseId: release!, reason: "no_longer_needed", actor });
    }
    if (changed) {
      await rawQuery(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ($1, $2, $3::jsonb, $4)`, [
        input.releasing ? "graph_view_release_started" : "graph_view_release_ended",
        input.actorId,
        JSON.stringify({ view_id: input.viewId }),
        input.graphId,
      ]);
    }
    return { changed, view: (await viewReleasesAt([label], input.viewId))[0] ?? null };
  });
}

/**
 * An administrator of the graph decides the version of a view that is at
 * its gate. `release` lets it go as its Steward wrote it: each passage the
 * Redactor removed is put back and each hold lifted, since a view goes whole
 * or not at all. `hold` keeps that version here, with a reason from the
 * gate's list. Each is an act at the gate, on its record.
 */
export async function decideView(input: { graphId: string; viewId: string; actorId: string; decision: string; reason?: string }): Promise<ViewReleaseView> {
  const standing = await requireGraph(input.graphId, input.actorId, "administer");
  if (input.decision !== "release" && input.decision !== "hold") throw new GraphGateError("BAD_DECISION", "Say what to do with the view: release, or hold.");
  const reason = input.reason ?? "no_reason_given";
  if (input.decision === "hold" && !(reason in HOLD_REASONS)) throw new GraphGateError("BAD_REASON", `A reason for holding it is one of: ${Object.keys(HOLD_REASONS).join(", ")}.`);
  return asOwner(async () => {
    const { label } = await viewOfGraph(input.graphId, input.viewId);
    const at = await viewItemAtGate(input.viewId);
    if (!at) throw new GraphGateError("NOT_AT_THE_GATE", "No version of this view is waiting at the gate for a decision.", 409);
    const actor = await actorOf(standing, input.actorId);
    const { decideAtGate } = await import("./release-gate-service.js");
    const item_id = at.item_id;
    const parts = await rawQuery<{ position: number }>(`SELECT position FROM release_parts WHERE page_id = $1 ORDER BY position`, [item_id]);
    const every = [null, ...parts.map((p) => p.position)];
    const refused = async (done: ReturnType<typeof decideAtGate>) => {
      const first = (await done).refused[0];
      if (first) throw new GraphGateError("NOT_AT_THE_GATE", first.why, 409);
    };
    if (input.decision === "hold") {
      await refused(decideAtGate({ actor, items: [{ item_id, part: null, decision: "hold", reason }] }));
    } else {
      const removals = await rawQuery<{ id: string; position: number }>(
        `SELECT r.id, p.position FROM release_removals r JOIN release_parts p ON p.id = r.part_id WHERE p.page_id = $1 AND r.taken_back_at IS NULL`,
        [item_id]
      );
      if (removals.length > 0) await refused(decideAtGate({ actor, items: removals.map((r) => ({ item_id, part: r.position, decision: "restore", removal_id: r.id })) }));
      await refused(decideAtGate({ actor, items: every.map((part) => ({ item_id, part, decision: "lift" })) }));
      await refused(decideAtGate({ actor, items: every.map((part) => ({ item_id, part, decision: "consent" })) }));
    }
    return (await viewReleasesAt([label], input.viewId))[0]!;
  });
}

// ---- the flow -----------------------------------------------------------------------

/**
 * Put the nodes offered since the last look to the gate
 * (public-contribution-service.ts, offerOwnNodes): those offered at one
 * label with one payer are one item, so that one Redactor's run reads them
 * together. Called as the owner; returns how many were put.
 */
export async function putProposalsToTheGate(): Promise<number> {
  const found = await rawQuery<{ id: string; key: string; graph_id: string; label: string; grant_id: string | null }>(
    `SELECT p.id, g.key, p.graph_id, p.sensitivity_label AS label, p.grant_id FROM graph_proposals p JOIN private_graphs g ON g.id = p.graph_id
      WHERE p.state = 'offered' AND p.item_id IS NULL ORDER BY p.offered_at, p.id`
  );
  if (found.length === 0) return 0;
  const { offerToGate } = await import("./gate-service.js");
  const groups = new Map<string, typeof found>();
  for (const f of found) groups.set(`${f.label} ${f.grant_id}`, [...(groups.get(`${f.label} ${f.grant_id}`) ?? []), f]);
  let put = 0;
  for (const nodes of groups.values()) {
    const first = nodes[0]!;
    await graphParty({ id: first.graph_id, key: first.key });
    for (let i = 0; i < nodes.length; i += WORDINGS_IN_ONE_ITEM) {
      const batch = nodes.slice(i, i + WORDINGS_IN_ONE_ITEM).map((n) => n.id);
      const batchId = randomUUID();
      await rawQuery(`UPDATE graph_proposals SET batch_id = $2 WHERE id = ANY($1::uuid[])`, [batch, batchId]);
      const item = await offerToGate({
        kind: "proposal",
        fromLabel: first.label,
        toLabel: baseLabel(),
        subject: { graphBatchId: batchId },
        ...(first.grant_id ? { payer: { grantId: first.grant_id } } : {}),
      }).catch((err: unknown) => {
        console.error(`[graph-gate] offering the wordings at ${first.label} failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      // One the gate did not take is found again on the next look.
      if (!item) continue;
      await rawQuery(`UPDATE graph_proposals SET item_id = $2 WHERE batch_id = $1`, [batchId, item.item_id]);
      put += batch.length;
    }
  }
  return put;
}

/** Tell whoever offered a node what became of it, and settle what waited for it. */
async function proposalSettled(p: Pick<ProposalRow, "node_id" | "text" | "label" | "grant_id" | "from_node_id">, publicId: string | null, what: string): Promise<void> {
  await pendingNodeSettled(p.node_id, publicId);
  await tellTheAsker({ label: p.label, grantId: p.grant_id, nodeId: p.from_node_id, targetNodeId: publicId ?? p.node_id, summary: `The node "${p.text}" (${p.node_id}), proposed to the public graph, ${what}` });
}

/**
 * The parts of an item that have come through the gate: each wording that
 * went as written is filed as a proposed node at the destination, by the
 * graph's contributor, and one a passage was removed from is recorded as
 * not proposed. The mandate behind the run that offered it pays for its
 * review; where none does, it is a free contribution, and one the count on
 * those keeps back is filed on a later look
 * (public-contribution-service.ts, fileThere). Called inside the gate's own
 * bothSides, and by the look.
 */
export async function proposalsCameThrough(itemId: string): Promise<number> {
  const through = await rawQuery<{ id: string; graph_id: string; node_id: string; node_kind: string; text: string; grant_id: string | null; from_node_id: string | null; label: string; reads: string | null; marks: unknown[] | null }>(
    `SELECT p.id, p.graph_id, p.node_id, p.node_kind, p.text, p.grant_id, p.from_node_id, p.sensitivity_label AS label, rc.text AS reads, rc.marks
       FROM graph_proposals p
       JOIN release_parts rp ON rp.page_id = p.item_id AND rp.ref_id = p.id
       JOIN received_parts rc ON rc.id = rp.id
      WHERE p.item_id = $1 AND p.state = 'offered' AND rc.released_at IS NOT NULL
      ORDER BY rp.position`,
    [itemId]
  );
  if (through.length === 0) return 0;
  const { fileThere } = await import("./public-contribution-service.js");
  let filed = 0;
  for (const p of through) {
    if ((p.marks ?? []).length > 0 || (p.reads ?? "").trim() !== p.text) {
      await rawQuery(`UPDATE graph_proposals SET state = 'not_proposed', settled_at = now() WHERE id = $1 AND state = 'offered'`, [p.id]);
      await proposalSettled(p, null, "was not proposed: a passage was removed from its wording at this graph's gate. It stays here.");
      continue;
    }
    const prepared: PreparedContribution = {
      type: p.node_kind === "quantity" || p.node_kind === "question" ? `propose_${p.node_kind}` : "propose_claim",
      // A proposal is its wording alone, as one made at any door is (intake-service.ts, createClaimProposal).
      content: "",
      claimId: null,
      proposedText: p.text,
      urls: [],
      mergeTarget: null,
      argumentId: null,
      mergeTargetArgumentId: null,
      proposedArtifact: null,
    };
    // Two looks at once file it once: the row is taken first, and given back where nothing was filed.
    const [mine] = await rawQuery<{ id: string }>(`UPDATE graph_proposals SET state = 'proposed', proposed_at = now() WHERE id = $1 AND state = 'offered' RETURNING id`, [p.id]);
    if (!mine) continue;
    const contribution = await fileThere(p.graph_id, p.grant_id, prepared).catch((err: unknown) => {
      console.error(`[graph-gate] proposal ${p.id} was not filed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    });
    if (!contribution) {
      await rawQuery(`UPDATE graph_proposals SET state = 'offered', proposed_at = NULL WHERE id = $1`, [p.id]);
      continue;
    }
    await rawQuery(`UPDATE graph_proposals SET contribution_id = $2 WHERE id = $1`, [p.id, contribution]);
    filed++;
  }
  return filed;
}

/**
 * Take in what review made of each proposal that was filed. An admitted
 * one names the node it became, and the graph's node is then that node
 * (constitution §VIII.2): it is merged into it at the graph's label, each
 * row on it keeping its label, unless the two are of different kinds or
 * review found that the proposal denies the node, which is a Curator's to
 * settle. Called as the owner.
 */
export async function settleGraphProposals(): Promise<number> {
  const waiting = await rawQuery<ProposalRow & { review_status: string; claim_id: string | null; admitted_stance: string | null }>(
    `SELECT ${PROPOSAL_COLUMNS.split(", ").map((c) => `p.${c}`).join(", ")}, c.review_status, c.claim_id, c.admitted_stance
       FROM graph_proposals p JOIN contributions c ON c.id = p.contribution_id
      WHERE p.state = 'proposed' AND c.review_status IN ('accepted', 'rejected')`
  );
  let settled = 0;
  for (const p of waiting) {
    if (p.review_status === "rejected") {
      await rawQuery(`UPDATE graph_proposals SET state = 'not_admitted', settled_at = now() WHERE id = $1`, [p.id]);
      await proposalSettled(p, null, "was not admitted there. It stays here.");
      settled++;
      continue;
    }
    if (!p.claim_id) continue;
    await rawQuery(`UPDATE graph_proposals SET state = 'admitted', public_node_id = $2, settled_at = now() WHERE id = $1`, [p.id, p.claim_id]);
    settled++;
    const joined = await becomeThatNode(p, p.claim_id, p.admitted_stance).catch((err: unknown) => {
      console.error(`[graph-gate] proposal ${p.id} was admitted and the graph's node was not joined to the node it became: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    await proposalSettled(
      p,
      p.claim_id,
      joined
        ? `is public node ${p.claim_id} from now on. Links to it lead there.`
        : `was matched there to public node ${p.claim_id}, which this graph's node was not joined to: ${p.admitted_stance === "denies" ? "the proposal says the opposite of what that node says" : "the two are not the same in kind or wording"}. Whether they are one is a Curator's to judge.`
    );
  }
  return settled;
}

/** Merge the graph's node into the node its proposal became; false where the two stay two. */
async function becomeThatNode(p: ProposalRow, admittedId: string, stance: string | null): Promise<boolean> {
  const [mine] = await rawQuery<{ text: string; kind: string; state: string }>(`SELECT text, kind, state FROM claims WHERE id = $1`, [p.node_id]);
  const [theirs] = await rawQuery<{ text: string; kind: string }>(`SELECT text, kind FROM claims WHERE id = $1`, [admittedId]);
  if (!mine || !theirs || mine.state !== "active") return false;
  const same = mine.kind === theirs.kind && (mine.text.trim() === theirs.text.trim() || stance === "affirms");
  // The Matcher found that the public node is the proposition proposed, in whatever words. Where it found the
  // negation, or no finding is recorded and the words differ, whether the two are one is a Curator's judgment, and a
  // Curator runs only where an agent asks for one (tests/unit/workers/curation-trigger-lockdown.test.ts).
  if (!same) return false;
  await runAtLabel(p.label, `joining node ${p.node_id} to the node its proposal became`, async () => {
    const { mergeClaims } = await import("./reconciliation-service.js");
    await mergeClaims({
      survivorId: admittedId,
      loserId: p.node_id,
      stanceRelation: "same",
      reasoning: `This node's wording was proposed to ${destinationInWords()} through this graph's gate and admitted there as this node, so the two are one node (constitution §VIII.2). What this graph recorded on it stays at this graph's label.`,
    });
  });
  return true;
}

/**
 * The scheduler's look at every graph's gate. It puts there what was offered, files
 * what came through and was kept back by the count on free contributions,
 * and takes in what review decided. Where the deployment defines no label
 * of its own, the gate's general upkeep does not run (the deployment has no
 * gates), so the two steps of it a graph's gate needs run here: paying
 * again for a Redactor's run the owner's balance could not cover, and
 * letting through what a changed setting was keeping. Returns what it did,
 * for the log.
 */
export async function followGraphGates(): Promise<{ offered: number; filed: number; settled: number; views: number }> {
  // The gate's own code does nothing in a process that has not yet learned
  // that a label besides the one everyone reads exists; this asks.
  await currentReadClearance();
  return asOwner(async () => {
    const [any] = await rawQuery<{ n: number }>(
      `SELECT (SELECT count(*) FROM graph_contributions WHERE state IN ('offered', 'filed'))::int
            + (SELECT count(*) FROM graph_proposals WHERE state IN ('offered', 'proposed'))::int
            + (SELECT count(*) FROM graph_fundings WHERE state IN ('waiting', 'held'))::int AS n`
    );
    if ((any?.n ?? 0) + (await viewsBeingReleased()) === 0) return { offered: 0, filed: 0, settled: 0, views: 0 };
    const views = await offerViews();
    const offered = await putProposalsToTheGate();
    const { deploymentDefinesLabels } = await import("../db/clearance.js");
    if (!deploymentDefinesLabels()) {
      const { retryGatePayments } = await import("./release-service.js");
      const { settleWaiting } = await import("./release-gate-service.js");
      await retryGatePayments();
      await settleWaiting();
    }
    let filed = 0;
    const items = await rawQuery<{ item_id: string }>(`SELECT DISTINCT item_id FROM graph_proposals WHERE state = 'offered' AND item_id IS NOT NULL`);
    for (const i of items) filed += await proposalsCameThrough(i.item_id);
    const settled = (await settleGraphProposals()) + (await followPublicContributions()) + (await followPublicFundings());
    return { offered, filed, settled, views };
  });
}

// ---- what a run in the graph is told --------------------------------------------

/**
 * The passage of the label note (llm/label-note.ts) for a run at a label of
 * a private graph: whether it may act on the graph its host serves, how
 * (llm/public-acts.ts), who decides at the gate, and how the graph is shown
 * there; and the views it releases. "" for any other label. Each setting is
 * named as it is when the run starts.
 */
export async function graphGateNote(label: string): Promise<string> {
  if (label === baseLabel()) return "";
  return [await actsNote(label), await viewNote(label)].filter(Boolean).join(" ");
}

async function actsNote(label: string): Promise<string> {
  const g = await graphOfLabel(label);
  if (!g) return "";
  const there = destinationInWords();
  if (!g.acts_in_public) return `This graph's owner has set it so that its agents do not act on ${there} (§VIII.6).`;
  const { mode, waitHours } = await gateModeAt(label);
  const who =
    mode === "redactor"
      ? `The words you send pass this graph's gate, where the Redactor decides${waitHours > 0 ? `; what it lets through waits ${waitHours} ${waitHours === 1 ? "hour" : "hours"}, and this graph's administrators may keep it here until then` : ""}.`
      : `The words you send, and each payment, wait at this graph's gate for its administrators to decide.`;
  return (
    `You may act on ${there} by your own judgment, as §VIII.6 describes. Any of your tools that takes \`public\` does so when it is true: ` +
    `the act happens there and not here. ${who} The graph is shown there ${g.named && g.owner_name ? "under its owner's name where it pays" : "as a private graph, not by name"}. ` +
    `You are told in the inbox what became of what you sent.`
  );
}

/** What a run at a graph's label is told of the views its administrators release; "" where there is none. */
async function viewNote(label: string): Promise<string> {
  const releasing = (await asOwner(() => viewReleasesAt([label]))).filter((v) => v.releasing);
  if (releasing.length === 0) return "";
  return (
    `This graph's administrators release ${releasing.length === 1 ? "a view" : `${releasing.length} views`} of it to every reader of ` +
    `${destinationInWords()}, through its gate: ${releasing.map((v) => `"${v.title}" (${v.view_id})`).join(", ")}. Each version is offered ` +
    `there once its Steward has judged it: its title, specification, schema and content, the wording and judgment of each node in it, and ` +
    `the summary and gaps of the view's own judgment, whose reasoning is not offered (§VIII.6).`
  );
}
