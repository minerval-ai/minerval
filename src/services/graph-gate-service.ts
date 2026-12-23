/**
 * A private graph's gate to the graph its host serves (#1535;
 * docs/private-graphs.md, "What leaves a graph").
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
 *  - Three things flow to it. One is a view its administrators release
 *    (view-release-service.ts). One is the words that go with a payment for
 *    work on the other side (public-funding-service.ts). The third, which
 *    the rest of this file is about, is the wording of each node made at
 *    one of the graph's labels,
 *    offered as a proposal. It flows only once an
 *    administrator of the graph has turned that on, and for nodes made from
 *    then on. The wordings found on one look are one item, each a part.
 *  - A wording that comes through as written is filed on the other side as
 *    a proposed node, a contribution reviewed like any other, by a
 *    contributor made for the graph, so that it does not carry its owner's
 *    name. One a passage was removed from is not proposed.
 *  - When the proposal is admitted, the graph's node and the node it became
 *    are one (constitution §VIII.2): where the words are the same the
 *    graph's node is merged into it, at the graph's label, and otherwise the
 *    pair is put to the Curator there.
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
import { followPublicFundings, publicFundingsAt, type PublicFundingView } from "./public-funding-service.js";
import { offerViews, viewItemAtGate, viewReleasesAt, viewsBeingReleased, type ViewReleaseView } from "./view-release-service.js";
import { ensureBoundaryPolicy, policyProblems, referWhenProblems, savePolicyVersion, type PolicyCategory, type PolicyView } from "./redaction-policy.js";

const REASON =
  "A private graph's gate keeps rows on both sides of its boundary, the graph's label and the label everyone here reads, and the two share no reader but the graph's own. The caller has checked that the actor administers the graph, or is the scheduler's look at every graph's gate.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

export class GraphGateError extends Error {
  constructor(
    public code: "BAD_MODE" | "STAKE_NEEDED" | "NOT_AT_THE_GATE" | "BAD_DECISION" | "BAD_REASON" | "POLICY_REFUSED" | "VIEW_NOT_FOUND",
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
  proposes_new_nodes: boolean;
  proposes_since: Date | null;
  contributor_id: string | null;
  funds_public_work: boolean;
  named_as_funder: boolean;
  funder_stake: string | null;
}

const GRAPH_COLUMNS = `id, key, owner_id, base_label, proposes_new_nodes, proposes_since, contributor_id, funds_public_work, named_as_funder, funder_stake`;

/** How long what an owner declares of its stake may be. It is shown whole beside each thing the graph paid for. */
export const FUNDER_STAKE_MAX_CHARS = 500;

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
  const detail: Record<string, string> = s.kind === "view" ? { view_mode: mode } : s.kind === "payment_words" ? { payment_words_mode: mode } : { mode, wait_hours: String(s.ended ? 0 : s.delay_hours) };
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

/**
 * The contributor the graph acts as on the other side. Its name says that
 * it is a private graph and gives a handle of its own, which is not the
 * graph's key and names nothing in the graph. Called as the owner.
 */
async function graphContributor(graph: GraphRow): Promise<string> {
  if (graph.contributor_id) return graph.contributor_id;
  const handle = randomUUID().replace(/-/g, "").slice(0, 8);
  const [made] = await rawQuery<{ id: string }>(
    `INSERT INTO contributors (external_id, kind, display_name) VALUES ($1, 'person', $2) RETURNING id`,
    [`private-graph:${handle}`, `A private graph (${handle})`]
  );
  const [kept] = await rawQuery<{ contributor_id: string }>(
    `UPDATE private_graphs SET contributor_id = COALESCE(contributor_id, $2) WHERE id = $1 RETURNING contributor_id`,
    [graph.id, made!.id]
  );
  return kept!.contributor_id;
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

/** Whether the wording of each new node flows to a graph's gate (private_graphs.proposes_new_nodes). Called as the owner. */
export async function graphProposesNewNodes(graphId: string): Promise<boolean> {
  const [row] = await rawQuery<{ proposes_new_nodes: boolean }>(`SELECT proposes_new_nodes FROM private_graphs WHERE id = $1`, [graphId]);
  return row?.proposes_new_nodes ?? false;
}

/** The boundary from each label of the graph to the base label, with its policy, made where there is none. Called as the owner. */
async function boundariesOf(graphId: string): Promise<Array<{ label: string; local_name: string; policy: PolicyView }>> {
  const labels = await rawQuery<{ name: string; local_name: string }>(`SELECT name, local_name FROM labels WHERE graph_id = $1 ORDER BY created_at, name`, [graphId]);
  const out: Array<{ label: string; local_name: string; policy: PolicyView }> = [];
  for (const l of labels) out.push({ label: l.name, local_name: l.local_name, policy: await ensureBoundaryPolicy({ from: l.name, to: baseLabel() }) });
  return out;
}

/**
 * How the boundary is set for a wording: the setting its administrators made, or where a graph's gate starts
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
  /** Whether the wording of each new node flows to the gate, and from when. */
  proposes_new_nodes: boolean;
  proposes_since: string | null;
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
  /** Whether the graph's mandates may pay for work on the other side, and how the graph is shown there as a funder (constitution §VIII.5). */
  funds_public_work: boolean;
  named_as_funder: boolean;
  /** The stake its owner declared; "" where it declared that it has none, null where it has not been asked. */
  funder_stake: string | null;
  /** The newest payments made for work there, at the labels the reader reads. */
  public_fundings: PublicFundingView[];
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
  offered_at: Date;
  settled_at: Date | null;
  label: string;
}

const PROPOSAL_COLUMNS = `id, graph_id, node_id, node_kind, text, batch_id, item_id, state, contribution_id, public_node_id, offered_at, settled_at, sensitivity_label AS label`;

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
      proposes_new_nodes: graph!.proposes_new_nodes,
      proposes_since: graph!.proposes_since?.toISOString() ?? null,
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
      funds_public_work: graph!.funds_public_work,
      named_as_funder: graph!.named_as_funder,
      funder_stake: graph!.funder_stake,
      public_fundings: await publicFundingsAt(graphId, reads),
    };
  });
}

/**
 * Set what flows to a graph's gate and how the gate treats it. Turning the
 * flow on offers the wording of each node made from now on; nothing the
 * graph already holds is offered. Turning it off offers nothing more, and
 * what is already at the gate or through it stays where it is. `waitHours`
 * is how long what the Redactor lets through waits before it is proposed,
 * counted from when the wording was offered; it applies to items that reach
 * the gate from then on, and a mode or waiting time left out stays as it is.
 * The two hold for everything the graph's agents offer there: a node's
 * wording, and the words that go with a payment.
 *
 * `fundsPublicWork` is the owner's choice for the graph that its mandates may
 * pay for work on the other side (constitution §VIII.5), with how the graph
 * is shown there. It is turned on with a statement of the owner's stake,
 * empty where there is none: what is shown says what was declared.
 */
export async function setGraphGate(input: {
  graphId: string;
  actorId: string;
  proposesNewNodes?: boolean;
  mode?: string;
  waitHours?: number;
  /** How the gate treats a view the graph releases, from then on. */
  viewMode?: string;
  fundsPublicWork?: boolean;
  namedAsFunder?: boolean;
  funderStake?: string;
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
    if (input.fundsPublicWork && input.funderStake === undefined && graph!.funder_stake === null) {
      throw new GraphGateError("STAKE_NEEDED", "Say what stake you have in what your mandates will pay for there, or give it empty for none. It is shown with everything the graph pays for (constitution §VIII.5).");
    }
    let changed = false;
    const actor = await actorOf(standing, input.actorId);
    await graphContributor(graph!);
    const boundaries = await boundariesOf(input.graphId);
    // Turned on, the words that go with a payment start as the graph's other wordings are set.
    const both = input.mode !== undefined || input.waitHours !== undefined;
    if (both || (input.fundsPublicWork && !graph!.funds_public_work)) {
      const { setGateMode } = await import("./gate-settings-service.js");
      for (const b of boundaries) {
        const now = await settingOf(b.policy.boundary_id);
        for (const kind of both ? ["proposal", "payment_words"] : ["payment_words"]) {
          const set = await setGateMode({ boundaryId: b.policy.boundary_id, kind, mode: input.mode ?? now.mode, delayHours: input.waitHours ?? now.waitHours, actor });
          changed ||= set.changed;
        }
      }
    }
    if (input.viewMode !== undefined) {
      const { setGateMode } = await import("./gate-settings-service.js");
      for (const b of boundaries) changed = (await setGateMode({ boundaryId: b.policy.boundary_id, kind: "view", mode: input.viewMode, actor })).changed || changed;
    }
    const stake = input.funderStake?.trim().slice(0, FUNDER_STAKE_MAX_CHARS);
    const funding = {
      ...(input.fundsPublicWork !== undefined && input.fundsPublicWork !== graph!.funds_public_work ? { funds_public_work: String(input.fundsPublicWork) } : {}),
      ...(input.namedAsFunder !== undefined && input.namedAsFunder !== graph!.named_as_funder ? { named_as_funder: String(input.namedAsFunder) } : {}),
      ...(stake !== undefined && stake !== graph!.funder_stake ? { funder_stake: stake } : {}),
    };
    if (Object.keys(funding).length > 0) {
      await withTransaction(async (tx) => {
        await tx.query(
          `UPDATE private_graphs SET funds_public_work = COALESCE($2, funds_public_work), named_as_funder = COALESCE($3, named_as_funder), funder_stake = COALESCE($4, funder_stake) WHERE id = $1`,
          [input.graphId, input.fundsPublicWork ?? null, input.namedAsFunder ?? null, stake ?? null]
        );
        await tx.query(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ('graph_gate_set', $1, $2::jsonb, $3)`, [input.actorId, JSON.stringify(funding), input.graphId]);
      });
    }
    if (input.proposesNewNodes !== undefined && input.proposesNewNodes !== graph!.proposes_new_nodes) {
      await withTransaction(async (tx) => {
        await tx.query(
          `UPDATE private_graphs SET proposes_new_nodes = $2, proposes_since = CASE WHEN $2 THEN now() ELSE proposes_since END WHERE id = $1`,
          [input.graphId, input.proposesNewNodes]
        );
        await tx.query(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ('graph_gate_set', $1, $2::jsonb, $3)`, [
          input.actorId,
          JSON.stringify({ proposes_new_nodes: String(input.proposesNewNodes), ...(input.viewMode !== undefined ? { view_mode: input.viewMode } : {}) }),
          input.graphId,
        ]);
      });
      changed = true;
    } else if (changed) {
      await rawQuery(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ('graph_gate_set', $1, $2::jsonb, $3)`, [
        input.actorId,
        JSON.stringify({ ...(input.mode !== undefined ? { mode: input.mode } : {}), ...(input.waitHours !== undefined ? { wait_hours: String(input.waitHours) } : {}), ...(input.viewMode !== undefined ? { view_mode: input.viewMode } : {}) }),
        input.graphId,
      ]);
    }
    return { changed: changed || Object.keys(funding).length > 0 };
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
 * Offer the wording of each node made at a label of a graph whose gate has
 * that flow, since the flow was turned on and not yet offered. The wordings
 * found at one label on one look are one item. A node that came through a
 * gate, or that is no longer a node of its own (merged, retracted), is not
 * offered, and neither is an artifact, which is not proposed by its wording
 * alone. Called as the owner; returns how many wordings were offered.
 */
export async function offerNewGraphNodes(): Promise<number> {
  const found = await rawQuery<{ graph_id: string; key: string; label: string; node_id: string; kind: string; text: string }>(
    `SELECT g.id AS graph_id, g.key, c.sensitivity_label AS label, c.id AS node_id, c.kind, c.text
       FROM private_graphs g
       JOIN labels l ON l.graph_id = g.id
       JOIN claims c ON c.sensitivity_label = l.name
      WHERE g.proposes_new_nodes AND c.created_at >= g.proposes_since
        AND c.state = 'active' AND c.merged_into IS NULL
        AND c.kind IN ('claim', 'quantity', 'question') AND c.created_by <> 'gate'
        AND NOT EXISTS (SELECT 1 FROM graph_proposals p WHERE p.node_id = c.id)
      ORDER BY g.id, c.sensitivity_label, c.created_at, c.id`
  );
  if (found.length === 0) return 0;
  const { offerToGate } = await import("./gate-service.js");
  let offered = 0;
  const byLabel = new Map<string, typeof found>();
  for (const f of found) byLabel.set(f.label, [...(byLabel.get(f.label) ?? []), f]);
  for (const [label, nodes] of byLabel) {
    await graphParty({ id: nodes[0]!.graph_id, key: nodes[0]!.key });
    for (let i = 0; i < nodes.length; i += WORDINGS_IN_ONE_ITEM) {
      const batch = nodes.slice(i, i + WORDINGS_IN_ONE_ITEM);
      const batchId = randomUUID();
      const kept = await withTransaction(async (tx) => {
        let n = 0;
        for (const node of batch) {
          const rows = await tx.query(
            `INSERT INTO graph_proposals (graph_id, node_id, node_kind, text, batch_id, sensitivity_label)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (node_id) DO NOTHING RETURNING id`,
            [node.graph_id, node.node_id, node.kind, node.text.trim(), batchId, label]
          );
          n += rows.length;
        }
        return n;
      });
      if (kept === 0) continue;
      // A batch with no item at the gate would never be decided, so one the
      // gate did not take is undone and found again on the next look.
      const item = await offerToGate({ kind: "proposal", fromLabel: label, toLabel: baseLabel(), subject: { graphBatchId: batchId } }).catch((err: unknown) => {
        console.error(`[graph-gate] offering the wordings at ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
      if (!item) {
        await rawQuery(`DELETE FROM graph_proposals WHERE batch_id = $1 AND item_id IS NULL`, [batchId]);
        continue;
      }
      await rawQuery(`UPDATE graph_proposals SET item_id = $2 WHERE batch_id = $1`, [batchId, item.item_id]);
      offered += kept;
    }
  }
  return offered;
}

/**
 * The parts of an item that have come through the gate: each wording that
 * went as written is filed as a proposed node at the destination, by the
 * graph's contributor, and one a passage was removed from is recorded as
 * not proposed. The proposal is made without an assessment being bought
 * with it, as a free contribution is, so it is held to the count free
 * contributions are held to: a wording that count keeps back is filed on a
 * later look. Called inside the gate's own bothSides, and by the look.
 */
export async function proposalsCameThrough(itemId: string): Promise<number> {
  const through = await rawQuery<{ id: string; graph_id: string; node_kind: string; text: string; reads: string | null; marks: unknown[] | null }>(
    `SELECT p.id, p.graph_id, p.node_kind, p.text, rc.text AS reads, rc.marks
       FROM graph_proposals p
       JOIN release_parts rp ON rp.page_id = p.item_id AND rp.ref_id = p.id
       JOIN received_parts rc ON rc.id = rp.id
      WHERE p.item_id = $1 AND p.state = 'offered' AND rc.released_at IS NOT NULL
      ORDER BY rp.position`,
    [itemId]
  );
  if (through.length === 0) return 0;
  const [graph] = await rawQuery<GraphRow>(`SELECT ${GRAPH_COLUMNS} FROM private_graphs WHERE id = $1`, [through[0]!.graph_id]);
  const contributorId = await graphContributor(graph!);
  const [contributor] = await rawQuery<{ id: string; reputationScore: number; createdAt: Date; is_suspended: boolean; standing: string }>(
    `SELECT id, reputation_score AS "reputationScore", created_at AS "createdAt", is_suspended, contribution_standing AS standing FROM contributors WHERE id = $1`,
    [contributorId]
  );
  const { checkContributionRateLimit } = await import("./reputation-service.js");
  const { createClaimProposal } = await import("./intake-service.js");
  let filed = 0;
  for (const p of through) {
    if ((p.marks ?? []).length > 0 || (p.reads ?? "").trim() !== p.text) {
      await rawQuery(`UPDATE graph_proposals SET state = 'not_proposed', settled_at = now() WHERE id = $1 AND state = 'offered'`, [p.id]);
      continue;
    }
    // A contributor that is suspended or must pay to contribute files nothing, as at any door (contributor-gate.ts).
    if (contributor!.is_suspended || contributor!.standing === "must_pay") break;
    if (checkContributionRateLimit(contributor!).limited) break;
    const kind = p.node_kind === "quantity" || p.node_kind === "question" ? p.node_kind : "claim";
    const contribution = await runAtLabel(baseLabel(), `filing a private graph's proposal ${p.id}`, () =>
      createClaimProposal({ claimText: p.text, contributorId, kind, assessOnAccept: false })
    );
    await rawQuery(`UPDATE graph_proposals SET state = 'proposed', contribution_id = $2, proposed_at = now() WHERE id = $1 AND state = 'offered'`, [p.id, contribution.id]);
    filed++;
  }
  return filed;
}

/**
 * Take in what review made of each proposal that was filed. An admitted
 * one names the node it became, and the graph's node is then that node
 * (constitution §VIII.2): where the two have the same words and kind the
 * graph's node is merged into it at the graph's label, each row on it
 * keeping its label; otherwise the pair is put to the Curator at that
 * label, whose judgment it is. Called as the owner.
 */
export async function settleGraphProposals(): Promise<number> {
  const waiting = await rawQuery<ProposalRow & { review_status: string; claim_id: string | null }>(
    `SELECT ${PROPOSAL_COLUMNS.split(", ").map((c) => `p.${c}`).join(", ")}, c.review_status, c.claim_id
       FROM graph_proposals p JOIN contributions c ON c.id = p.contribution_id
      WHERE p.state = 'proposed' AND c.review_status IN ('accepted', 'rejected')`
  );
  let settled = 0;
  for (const p of waiting) {
    if (p.review_status === "rejected") {
      await rawQuery(`UPDATE graph_proposals SET state = 'not_admitted', settled_at = now() WHERE id = $1`, [p.id]);
      settled++;
      continue;
    }
    if (!p.claim_id) continue;
    await rawQuery(`UPDATE graph_proposals SET state = 'admitted', public_node_id = $2, settled_at = now() WHERE id = $1`, [p.id, p.claim_id]);
    settled++;
    await becomeThatNode(p, p.claim_id).catch((err: unknown) =>
      console.error(`[graph-gate] proposal ${p.id} was admitted and the graph's node was not joined to the node it became: ${err instanceof Error ? err.message : String(err)}`)
    );
  }
  return settled;
}

async function becomeThatNode(p: ProposalRow, admittedId: string): Promise<void> {
  const [mine] = await rawQuery<{ text: string; kind: string; state: string }>(`SELECT text, kind, state FROM claims WHERE id = $1`, [p.node_id]);
  const [theirs] = await rawQuery<{ text: string; kind: string }>(`SELECT text, kind FROM claims WHERE id = $1`, [admittedId]);
  if (!mine || !theirs || mine.state !== "active") return;
  const same = mine.text.trim() === theirs.text.trim() && mine.kind === theirs.kind;
  // Admitted as a node whose words or kind differ, the two stay two here,
  // each shown with the other: whether they are one node is a Curator's
  // judgment, and a Curator runs only where an agent asks for one
  // (tests/unit/workers/curation-trigger-lockdown.test.ts).
  if (!same) return;
  await runAtLabel(p.label, `joining node ${p.node_id} to the node its proposal became`, async () => {
    const { mergeClaims } = await import("./reconciliation-service.js");
    await mergeClaims({
      survivorId: admittedId,
      loserId: p.node_id,
      stanceRelation: "same",
      reasoning: `This node's wording was proposed to ${destinationInWords()} through this graph's gate and admitted there in the same words, so the two are one node (constitution §VIII.2). What this graph recorded on it stays at this graph's label.`,
    });
  });
}

/**
 * The scheduler's look at every graph's gate. It offers what is new, files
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
      `SELECT (SELECT count(*) FROM private_graphs WHERE proposes_new_nodes)::int
            + (SELECT count(*) FROM graph_proposals WHERE state IN ('offered', 'proposed'))::int
            + (SELECT count(*) FROM graph_fundings WHERE state IN ('waiting', 'held'))::int AS n`
    );
    if ((any?.n ?? 0) + (await viewsBeingReleased()) === 0) return { offered: 0, filed: 0, settled: 0, views: 0 };
    const views = await offerViews();
    const offered = await offerNewGraphNodes();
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
    const settled = (await settleGraphProposals()) + (await followPublicFundings());
    return { offered, filed, settled, views };
  });
}

// ---- what a run in the graph is told --------------------------------------------

/**
 * The passage of the label note (llm/label-note.ts) for a run at a label of
 * a private graph: what its gate does with the wording of a node the run
 * creates, after the run and not as its act, and who decides; the views it
 * releases; and whether the graph's mandates may pay for work on the other
 * side. "" for any other label. Each setting is named as it is when the run
 * starts.
 */
export async function graphGateNote(label: string): Promise<string> {
  if (label === baseLabel()) return "";
  return [await wordingNote(label), await viewNote(label), await fundingNote(label)].filter(Boolean).join(" ");
}

/** What a run at a graph's label is told of paying for work on the other side. */
async function fundingNote(label: string): Promise<string> {
  const [g] = await asOwner(() =>
    rawQuery<{ on: boolean; named: boolean }>(
      `SELECT g.funds_public_work AS "on", g.named_as_funder AS named FROM labels l JOIN private_graphs g ON g.id = l.graph_id WHERE l.name = $1`,
      [label]
    )
  );
  if (!g) return "";
  const there = destinationInWords();
  return g.on
    ? `This graph's owner lets its mandates pay for work on ${there} (§VIII.5): fund_public_work does it. The graph is shown there as the funder, ` +
        `${g.named ? "under its owner's name" : "as a private graph, not by name"}. Words sent with a payment pass this graph's gate first.`
    : `This graph's owner has not allowed its mandates to pay for work on ${there} (§VIII.5).`;
}

async function wordingNote(label: string): Promise<string> {
  const [row] = await asOwner(() =>
    rawQuery<{ mode: string | null }>(
      `SELECT (SELECT s.mode || ':' || s.delay_hours
                 FROM redaction_policies p
                 JOIN gate_settings s ON s.boundary_id = p.boundary_id
                WHERE p.side = 'page' AND p.from_label = l.name AND p.to_label = $2
                  AND s.ended_at IS NULL AND s.kind = 'proposal' AND s.scope = 'boundary' AND s.party_id IS NULL
                ORDER BY s.set_at DESC LIMIT 1) AS mode
         FROM labels l
         JOIN private_graphs g ON g.id = l.graph_id
        WHERE l.name = $1 AND g.proposes_new_nodes`,
      [label, baseLabel()]
    )
  );
  if (!row) return "";
  const there = destinationInWords();
  const [mode, wait] = (row.mode ?? STARTING_MODE_GRAPH.proposal).split(":");
  const hours = Number(wait) || 0;
  const who =
    mode === "redactor"
      ? `the Redactor decides whether the wording goes` +
        (hours > 0 ? `, what it lets through waits ${hours} ${hours === 1 ? "hour" : "hours"} first, and this graph's administrators may keep a wording here until then` : "")
      : `the Redactor proposes whether the wording goes and this graph's administrators decide`;
  return (
    `This graph's gate to ${there} is set so that the wording of each new node is offered there as a ` +
    `proposal. That happens after this run and is not its act: ${who}, and review there decides whether ` +
    `it is admitted. Nothing else of the node is offered. A node you create is worded as §II.3 and §III.1 ` +
    `ask, whether or not its wording will be offered (§VIII.6).`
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
