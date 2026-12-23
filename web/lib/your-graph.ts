import "server-only";
import { accountFetch, pathSegment } from "./account-api";
import type { YourGraphView } from "./your-graph-words";

// The signed-in home's one read (the API's GET /users/me/graph,
// src/services/your-graph-service.ts): what the person added, their private
// graphs, what changed under their nodes, and what they have connected.
export async function fetchYourGraph(externalId: string): Promise<YourGraphView> {
  return accountFetch<YourGraphView>("/users/me/graph", { actingUser: externalId });
}

/** A label of a private graph as its settings page shows it (the API's GraphLabelView). */
export interface GraphLabel {
  name: string;
  local_name: string;
  description: string;
  reads: string[];
  is_base: boolean;
  providers: string[];
  created_at: string;
}

export interface PrivateGraph {
  id: string;
  owner: { id: string; display_name: string; kind: "person" | "organization" };
  base_label: string;
  you_administer: boolean;
  created_at: string;
  labels: GraphLabel[];
  providers_here: Array<{ name: string; kind: "model_provider" | "outside_service"; description: string }>;
  providers_fixed: boolean;
}

export interface GraphLogEntry {
  event: string;
  at: string;
  by: { id: string; display_name: string } | null;
  detail: Record<string, string | null>;
}

/** The private graphs the person belongs to. */
export async function listMyGraphs(externalId: string): Promise<PrivateGraph[]> {
  return (await accountFetch<{ graphs: PrivateGraph[] }>("/private-graphs", { actingUser: externalId })).graphs;
}

/**
 * Make the person's own private graph, with its base label. With
 * `proposeNewNodes`, its gate is set in the same request so that the
 * wording of each node made in it is offered to the public graph.
 */
export async function makeMyGraph(externalId: string, gate?: { proposeNewNodes: boolean; mode?: GraphGateMode; waitHours?: number; fundsPublicWork?: { stake: string } }): Promise<PrivateGraph> {
  const body = gate
    ? { propose_new_nodes: gate.proposeNewNodes, ...(gate.mode ? { gate_mode: gate.mode } : {}), ...(gate.waitHours !== undefined ? { gate_wait_hours: gate.waitHours } : {}), ...(gate.fundsPublicWork ? { funds_public_work: true, funder_stake: gate.fundsPublicWork.stake } : {}) }
    : {};
  return (await accountFetch<{ graph: PrivateGraph }>("/private-graphs", { method: "POST", actingUser: externalId, body })).graph;
}

/** Make an organization's private graph, as one of its admins signed in as themselves. Nothing is offered at its gate until its admins say so. */
export async function makeOrganizationGraph(externalId: string, organizationId: string): Promise<PrivateGraph> {
  return (await accountFetch<{ graph: PrivateGraph }>("/private-graphs", { method: "POST", actingUser: externalId, body: { owner_id: organizationId } })).graph;
}

/** Define a label in a graph. Nobody reads it until a grant names them, its definer included. */
export async function defineGraphLabel(externalId: string, graphId: string, label: { name: string; description: string; reads?: string[] }): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/labels`, { method: "POST", actingUser: externalId, body: label });
}

/** A grant a graph's administrators made (the API's GrantView, the parts shown). */
export interface GraphGrant {
  id: string;
  permission: "read" | "read_sources";
  account: { id: string; display_name: string } | null;
  label: string | null;
  granted_by: { id: string; display_name: string } | null;
  granted_at: string;
}

export async function listGraphGrants(externalId: string, graphId: string): Promise<GraphGrant[]> {
  return (await accountFetch<{ grants: GraphGrant[] }>(`/private-graphs/${pathSegment(graphId)}/grants`, { actingUser: externalId })).grants;
}

export async function grantInGraph(externalId: string, graphId: string, grant: { permission: "read" | "read_sources"; accountId: string; label: string }): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/grants`, {
    method: "POST",
    actingUser: externalId,
    body: { permission: grant.permission, account_id: grant.accountId, label: grant.label },
  });
}

export async function removeGraphGrant(externalId: string, graphId: string, grantId: string): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/grants/${pathSegment(grantId)}`, { method: "DELETE", actingUser: externalId });
}

export type GraphGateMode = "redactor" | "person";

/** One wording a graph offered at its gate, and where it stands (the API's GraphProposalView). */
export interface GraphProposal {
  id: string;
  node_id: string;
  node_kind: string;
  text: string;
  standing: string;
  in_words: string;
  note: string | null;
  reads_at_gate: string | null;
  /** When its waiting time is over, where it stands at `waiting_to_go`. */
  goes_at: string | null;
  contribution_id: string | null;
  became_node_id: string | null;
  offered_at: string;
}

export type ViewGateMode = "open" | GraphGateMode;

/** A view a graph releases, or released, and where its last version stands (the API's ViewReleaseView). */
export interface ViewRelease {
  view_id: string;
  title: string;
  label: string;
  page_url: string;
  api_url: string;
  releasing: boolean;
  began_at: string;
  ended_at: string | null;
  standing: string;
  in_words: string;
  notes: Array<{ part: string; what: string; passage: string | null }>;
  goes_at: string | null;
  offered_at: string | null;
  serving: { schema_version: number; revision: number; released_at: string } | null;
}

/** A graph's gate to the graph it is kept beside (the API's GraphGateView). */
export interface GraphGate {
  graph_id: string;
  you_administer: boolean;
  destination: { label: string; in_words: string };
  proposes_new_nodes: boolean;
  proposes_since: string | null;
  mode: GraphGateMode;
  wait_hours: number;
  acts_as: { contributor_id: string; name: string } | null;
  redactor_run_estimate_owls: number;
  boundaries: Array<{
    label: string;
    local_name: string;
    /** How this label's gate treats a view the graph releases. Absent from an API older than the release of views. */
    view_mode?: ViewGateMode;
    policy: { version: number; starting_text: boolean; categories: Array<{ name: string; covers: string; examples: string }>; refer_when: string[]; saved_at: string };
  }>;
  proposals: GraphProposal[];
  /** Absent from an API older than the release of views. */
  view_mode?: ViewGateMode;
  views?: ViewRelease[];
  /** What the graph's mandates pay for on the other side. Absent from an API older than that. */
  funds_public_work?: boolean;
  named_as_funder?: boolean;
  /** Null where the owner has not been asked, "" where it declared none. */
  funder_stake?: string | null;
  public_fundings?: PublicFunding[];
}

/** A payment from a private graph for work on the graph everyone reads. */
export interface PublicFunding {
  id: string;
  kind: "node" | "mandate" | "new_mandate";
  node_id: string | null;
  mandate_id: string | null;
  title: string | null;
  owls: number;
  state: "waiting" | "held" | "placed" | "not_placed";
  note: string | null;
  reason: string | null;
  paid_by_mandate: string | null;
  made_at: string;
}

export async function setGraphFunding(externalId: string, graphId: string, set: { funds: boolean; named: boolean; stake: string }): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate`, {
    method: "PUT",
    actingUser: externalId,
    body: { funds_public_work: set.funds, named_as_funder: set.named, funder_stake: set.stake },
  });
}

export async function fetchGraphGate(externalId: string, graphId: string): Promise<GraphGate> {
  return (await accountFetch<{ gate: GraphGate }>(`/private-graphs/${pathSegment(graphId)}/gate`, { actingUser: externalId })).gate;
}

export async function setGraphGate(externalId: string, graphId: string, set: { proposeNewNodes: boolean; mode: GraphGateMode; waitHours?: number }): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate`, {
    method: "PUT",
    actingUser: externalId,
    body: { propose_new_nodes: set.proposeNewNodes, mode: set.mode, ...(set.waitHours !== undefined ? { wait_hours: set.waitHours } : {}) },
  });
}

/** Save a new version of the policy at the boundary from one label of a graph. */
export async function saveGraphGatePolicy(
  externalId: string,
  graphId: string,
  policy: { label: string; categories: Array<{ name: string; covers: string; examples: string }>; referWhen: string[] }
): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate/policy`, {
    method: "PUT",
    actingUser: externalId,
    body: { label: policy.label, categories: policy.categories, refer_when: policy.referWhen },
  });
}

/** Start releasing a view of a graph to everyone, or stop. */
export async function setViewRelease(externalId: string, graphId: string, viewId: string, releasing: boolean): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate/views/${pathSegment(viewId)}`, { method: "PUT", actingUser: externalId, body: { releasing } });
}

export async function decideView(externalId: string, graphId: string, viewId: string, decision: "release" | "hold"): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate/views/${pathSegment(viewId)}/decisions`, { method: "POST", actingUser: externalId, body: { decision } });
}

export async function decideGraphProposal(externalId: string, graphId: string, proposalId: string, decision: "propose" | "keep"): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate/decisions`, {
    method: "POST",
    actingUser: externalId,
    body: { proposal_id: proposalId, decision },
  });
}

/** The mandate that keeps a private graph assessed (docs/private-graphs.md, "Keeping a graph assessed"). */
export interface GraphUpkeep {
  graph_id: string;
  you_pay: boolean;
  not_offered: string | null;
  /** Whose balance pays: the graph's owner. */
  paid_by: { kind: "person" | "organization"; display_name: string };
  your_balance_owls: number | null;
  starting_owls_per_day: number;
  mandate: {
    id: string;
    title: string | null;
    objective: string | null;
    state: string;
    in_words: string;
    put_in_owls: number;
    left_owls: number;
    owls_per_day: number | null;
    pace_in_words: string;
    started_at: string;
    lookouts: Array<{ id: string; title: string; status: string; budget_owls: number }>;
  } | null;
}

export async function fetchGraphUpkeep(externalId: string, graphId: string): Promise<GraphUpkeep> {
  return (await accountFetch<{ upkeep: GraphUpkeep }>(`/private-graphs/${pathSegment(graphId)}/upkeep`, { actingUser: externalId })).upkeep;
}

export async function fundGraphUpkeep(externalId: string, graphId: string, owls: number, owlsPerDay?: number): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/upkeep/fund`, {
    method: "POST",
    actingUser: externalId,
    body: { owls, ...(owlsPerDay !== undefined ? { owls_per_day: owlsPerDay } : {}) },
  });
}

export async function setGraphUpkeepPace(externalId: string, graphId: string, owlsPerDay: number): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/upkeep/pace`, { method: "PUT", actingUser: externalId, body: { owls_per_day: owlsPerDay } });
}

export async function setGraphLabelProviders(
  externalId: string,
  graphId: string,
  label: string,
  providers: string[]
): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/labels/${pathSegment(label)}/providers`, {
    method: "PUT",
    actingUser: externalId,
    body: { providers },
  });
}

export async function fetchGraphLog(externalId: string, graphId: string): Promise<GraphLogEntry[]> {
  return (await accountFetch<{ entries: GraphLogEntry[] }>(`/private-graphs/${pathSegment(graphId)}/log`, { actingUser: externalId })).entries;
}
