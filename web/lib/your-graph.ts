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

/** Make the person's own private graph, with its base label. */
export async function makeMyGraph(externalId: string): Promise<PrivateGraph> {
  return (await accountFetch<{ graph: PrivateGraph }>("/private-graphs", { method: "POST", actingUser: externalId, body: {} })).graph;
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
