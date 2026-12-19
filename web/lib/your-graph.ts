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
export async function makeMyGraph(externalId: string, gate?: { proposeNewNodes: boolean; mode?: GraphGateMode }): Promise<PrivateGraph> {
  const body = gate ? { propose_new_nodes: gate.proposeNewNodes, ...(gate.mode ? { gate_mode: gate.mode } : {}) } : {};
  return (await accountFetch<{ graph: PrivateGraph }>("/private-graphs", { method: "POST", actingUser: externalId, body })).graph;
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
  contribution_id: string | null;
  became_node_id: string | null;
  offered_at: string;
}

/** A graph's gate to the graph it is kept beside (the API's GraphGateView). */
export interface GraphGate {
  graph_id: string;
  you_administer: boolean;
  destination: { label: string; in_words: string };
  proposes_new_nodes: boolean;
  proposes_since: string | null;
  mode: GraphGateMode;
  acts_as: { contributor_id: string; name: string } | null;
  redactor_run_estimate_owls: number;
  boundaries: Array<{
    label: string;
    local_name: string;
    policy: { version: number; starting_text: boolean; categories: Array<{ name: string; covers: string; examples: string }>; refer_when: string[]; saved_at: string };
  }>;
  proposals: GraphProposal[];
}

export async function fetchGraphGate(externalId: string, graphId: string): Promise<GraphGate> {
  return (await accountFetch<{ gate: GraphGate }>(`/private-graphs/${pathSegment(graphId)}/gate`, { actingUser: externalId })).gate;
}

export async function setGraphGate(externalId: string, graphId: string, set: { proposeNewNodes: boolean; mode: GraphGateMode }): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate`, {
    method: "PUT",
    actingUser: externalId,
    body: { propose_new_nodes: set.proposeNewNodes, mode: set.mode },
  });
}

export async function decideGraphProposal(externalId: string, graphId: string, proposalId: string, decision: "propose" | "keep"): Promise<void> {
  await accountFetch(`/private-graphs/${pathSegment(graphId)}/gate/decisions`, {
    method: "POST",
    actingUser: externalId,
    body: { proposal_id: proposalId, decision },
  });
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
