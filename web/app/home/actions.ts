"use server";

import { revalidatePath } from "next/cache";
import { auth } from "../../auth";
import { AccountApiError, proposeArtifact } from "../../lib/account-api";
import { submitSource } from "../../lib/admin-api";
import { decideGraphProposal, decideView, defineGraphLabel, fundGraphUpkeep, grantInGraph, makeOrganizationGraph, removeGraphGrant, listMyGraphs, makeMyGraph, saveGraphGatePolicy, setGraphGate, setGraphLabelProviders, setGraphUpkeepPace, setGraphViewMode, setViewRelease } from "../../lib/your-graph";

// What the signed-in home does for the person in the server's own session.
// The API decides what they may do and holds any charge.

/** The form value that asks for the person's own graph, made if they have none yet. */
const ONLY_YOU = "only-you";

export interface AddMaterialState {
  error?: string;
  submitted?: { sourceId: string; contributionId: string | null; where: "public" | "private"; madeGraph: boolean };
}

/**
 * File a source from the home page: on the public graph, or in a private
 * graph of the person's. Choosing "only you" with no graph yet makes it
 * first, so nobody has to set a graph up before keeping something private.
 */
export async function addMaterialAction(_previous: AddMaterialState, form: FormData): Promise<AddMaterialState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const url = String(form.get("url") ?? "").trim();
  const title = String(form.get("title") ?? "").trim();
  const content = String(form.get("content") ?? "");
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("not a web address");
  } catch {
    return { error: "Give the source's address in full, starting http:// or https://." };
  }
  try {
    const { label, madeGraph } = await labelChosen(session.externalId, form);
    const result = await submitSource(session.externalId, {
      url,
      ...(title ? { title } : {}),
      ...(content.trim() ? { content } : {}),
      ...(label ? { label } : {}),
    });
    revalidatePath("/home");
    return {
      submitted: {
        sourceId: result.source_id,
        contributionId: result.contribution_id ?? null,
        where: label ? "private" : "public",
        madeGraph,
      },
    };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] adding material failed:", err);
    return { error: "That did not work, and nothing was added. Try again in a moment." };
  }
}

/** The label a form's choice names, making the person's own graph where "only you" is chosen and they have none. */
async function labelChosen(externalId: string, form: FormData): Promise<{ label: string | undefined; madeGraph: boolean }> {
  const where = String(form.get("label") ?? "").trim();
  if (where !== ONLY_YOU) return { label: where || undefined, madeGraph: false };
  const graphs = await listMyGraphs(externalId);
  let own = graphs.find((g) => g.owner.kind === "person" && g.you_administer);
  let madeGraph = false;
  if (!own) {
    own = await makeMyGraph(externalId, { proposeNewNodes: form.get("propose") === "on", mode: "redactor" });
    madeGraph = true;
  }
  return { label: own.base_label, madeGraph };
}

const ARTIFACT_KINDS = ["other", "model", "list", "timeline", "view"] as const;

export interface AskForArtifactState {
  error?: string;
  asked?: { contributionId: string; where: "public" | "private"; madeGraph: boolean };
}

/**
 * Ask for an artifact from the home page: on the public graph, or in a
 * private graph of the person's. Nothing is made here: the proposal is
 * reviewed, and an artifact admitted is written by its Steward.
 */
export async function askForArtifactAction(_previous: AskForArtifactState, form: FormData): Promise<AskForArtifactState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const kind = ARTIFACT_KINDS.find((k) => k === form.get("kind"));
  const specification = String(form.get("specification") ?? "").trim();
  const material = String(form.get("material") ?? "").trim();
  if (!kind) return { error: "Choose what kind of artifact it is." };
  if (!specification) return { error: "Say what the artifact is." };
  if (specification.length > 2000) return { error: "Say what the artifact is in up to 2,000 characters." };
  const schemaText = kind === "view" ? String(form.get("json_schema") ?? "").trim() : "";
  let schema: unknown;
  try {
    if (schemaText) schema = JSON.parse(schemaText);
  } catch (err) {
    return { error: `The form is not JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const { label, madeGraph } = await labelChosen(session.externalId, form);
    const contribution = await proposeArtifact(session.externalId, {
      subtype: kind,
      specification,
      ...(material && (kind === "model" || kind === "other") ? { material } : {}),
      ...(schema !== undefined ? { parts: { json_schema: schema } } : {}),
      ...(label ? { label } : {}),
      // The home page is the person's own: what is filed from it is filed as them, as a source is.
    }, "self");
    revalidatePath("/home");
    return { asked: { contributionId: contribution.id, where: label ? "private" : "public", madeGraph } };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] asking for an artifact failed:", err);
    return { error: "That did not work, and nothing was proposed. Try again in a moment." };
  }
}

export interface ProvidersState {
  error?: string;
  saved?: true;
}

/** Set which providers and services may be sent the text at a label of a graph. */
export async function setProvidersAction(_previous: ProvidersState, form: FormData): Promise<ProvidersState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const graphId = String(form.get("graph_id") ?? "");
  const label = String(form.get("label") ?? "");
  const providers = form.getAll("provider").map(String);
  try {
    await setGraphLabelProviders(session.externalId, graphId, label, providers);
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] setting a label's providers failed:", err);
    return { error: "That did not work, and nothing was changed. Try again in a moment." };
  }
}

export interface GateState {
  error?: string;
  saved?: true;
}

/** Set whether a graph offers the wording of its new nodes at its gate, and who decides there. */
export async function setGateAction(_previous: GateState, form: FormData): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const mode = form.get("mode") === "redactor" ? "redactor" : "person";
  // The field is disabled, and so absent, while a person decides each wording: the waiting time then stays as it is.
  const typed = form.get("wait_hours");
  const waitHours = typed === null || String(typed).trim() === "" ? undefined : Number(typed);
  if (waitHours !== undefined && !(Number.isInteger(waitHours) && waitHours >= 0 && waitHours <= 2160)) {
    return { error: "Give the waiting time as a whole number of hours, from 0 (none) to 2,160 (ninety days)." };
  }
  try {
    await setGraphGate(session.externalId, String(form.get("graph_id") ?? ""), { proposeNewNodes: form.get("propose") === "on", mode, waitHours });
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] setting a graph's gate failed:", err);
    return { error: "That did not work, and nothing was changed. Try again in a moment." };
  }
}

/** Decide one wording waiting at a graph's gate: propose it, or keep it in the graph. */
export async function decideProposalAction(_previous: GateState, form: FormData): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const decision = form.get("decision") === "propose" ? "propose" : "keep";
  try {
    await decideGraphProposal(session.externalId, String(form.get("graph_id") ?? ""), String(form.get("proposal_id") ?? ""), decision);
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] deciding a proposal at a graph's gate failed:", err);
    return { error: "That did not work, and nothing was decided. Try again in a moment." };
  }
}

/** Run one act on a view a graph releases, and draw its pages again. */
async function onView(what: string, act: (externalId: string) => Promise<void>): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  try {
    await act(session.externalId);
    revalidatePath("/home", "layout");
    revalidatePath("/claims/[id]", "page");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error(`[home] ${what} failed:`, err);
    return { error: "That did not work, and nothing was changed. Try again in a moment." };
  }
}
const said = (form: FormData, name: string): string => String(form.get(name) ?? "");

/** Start releasing a view of a private graph to everyone, or stop. */
export async function releaseViewAction(_previous: GateState, form: FormData): Promise<GateState> {
  return onView("releasing a view", (who) => setViewRelease(who, said(form, "graph_id"), said(form, "view_id"), said(form, "releasing") === "yes"));
}

/** Release the version of a view that waits at a graph's gate, or hold it. */
export async function decideViewAction(_previous: GateState, form: FormData): Promise<GateState> {
  return onView("deciding a view at a graph's gate", (who) => decideView(who, said(form, "graph_id"), said(form, "view_id"), said(form, "decision") === "release" ? "release" : "hold"));
}

/** Say who decides whether a version of a released view goes. */
export async function setViewModeAction(_previous: GateState, form: FormData): Promise<GateState> {
  const mode = said(form, "view_mode");
  return onView("setting a graph's gate for views", (who) => setGraphViewMode(who, said(form, "graph_id"), mode === "open" || mode === "redactor" ? mode : "person"));
}

const owlsIn = (form: FormData, name: string): number | null => {
  const raw = String(form.get(name) ?? "").trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : NaN;
};

/** Put owls from the person's balance into their graph's upkeep mandate, and set its pace where one is given. */
export async function fundUpkeepAction(_previous: GateState, form: FormData): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const owls = owlsIn(form, "owls");
  const perDay = owlsIn(form, "owls_per_day");
  if (owls === null || Number.isNaN(owls)) return { error: "Give the amount in owls, above zero." };
  if (Number.isNaN(perDay)) return { error: "Give the pace as owls a day, above zero." };
  try {
    await fundGraphUpkeep(session.externalId, String(form.get("graph_id") ?? ""), owls, perDay ?? undefined);
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] funding a graph's upkeep failed:", err);
    return { error: "That did not work, and no owls were moved. Try again in a moment." };
  }
}

/** Set how many owls a graph's upkeep mandate may commit in a day. */
export async function paceUpkeepAction(_previous: GateState, form: FormData): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const perDay = owlsIn(form, "owls_per_day");
  if (perDay === null || Number.isNaN(perDay)) return { error: "Give the pace as owls a day, above zero." };
  try {
    await setGraphUpkeepPace(session.externalId, String(form.get("graph_id") ?? ""), perDay);
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] setting a graph's upkeep pace failed:", err);
    return { error: "That did not work, and nothing was changed. Try again in a moment." };
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Run one act of a graph's administrator from a form, with the API's own words where it refuses. */
async function graphAct(act: (externalId: string) => Promise<void>, what: string): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  try {
    await act(session.externalId);
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error(`[home] ${what} failed:`, err);
    return { error: "That did not work, and nothing was changed. Try again in a moment." };
  }
}

/** Make the private graph of an organization the person is an admin of. */
export async function makeOrganizationGraphAction(_previous: GateState, form: FormData): Promise<GateState> {
  const organizationId = String(form.get("organization_id") ?? "");
  return graphAct(async (me) => void (await makeOrganizationGraph(me, organizationId)), "making an organization's graph");
}

/** Define a label in a graph: a narrower set of readers inside it. */
export async function defineLabelAction(_previous: GateState, form: FormData): Promise<GateState> {
  const graphId = String(form.get("graph_id") ?? "");
  const name = String(form.get("name") ?? "").trim().toLowerCase();
  const description = String(form.get("description") ?? "").trim();
  if (!/^[a-z][a-z0-9_-]{0,40}$/.test(name)) return { error: "Name it in lower-case letters, digits, hyphens or underscores, starting with a letter." };
  if (!description) return { error: "Say what is filed there, for the people who will choose it." };
  const reads = form.get("reads_base") === "on" ? [String(form.get("base_label") ?? "")].filter(Boolean) : [];
  return graphAct((me) => defineGraphLabel(me, graphId, { name, description, ...(reads.length ? { reads } : {}) }), "defining a label");
}

/** Grant one account reading at a label of a graph. The account is named by its id or its profile's address. */
export async function grantReadingAction(_previous: GateState, form: FormData): Promise<GateState> {
  const graphId = String(form.get("graph_id") ?? "");
  const label = String(form.get("label") ?? "");
  const accountId = String(form.get("account") ?? "").match(UUID)?.[0];
  if (!accountId) return { error: "Name the account by the address of its profile page, or choose a member." };
  const permission = form.get("permission") === "read_sources" ? "read_sources" : "read";
  return graphAct((me) => grantInGraph(me, graphId, { permission, accountId, label }), "granting reading");
}

/** Remove a grant a graph's administrators made. */
export async function removeGrantAction(_previous: GateState, form: FormData): Promise<GateState> {
  const graphId = String(form.get("graph_id") ?? "");
  const grantId = String(form.get("grant_id") ?? "");
  return graphAct((me) => removeGraphGrant(me, graphId, grantId), "removing a grant");
}

/**
 * Save a new version of the policy the Redactor works under at one label's
 * boundary. A row left empty is left out; any other has a name and what it covers.
 */
export async function savePolicyAction(_previous: GateState, form: FormData): Promise<GateState> {
  const session = await auth();
  if (!session?.externalId) return { error: "You are not signed in." };
  const names = form.getAll("category_name").map((v) => String(v).trim());
  const covers = form.getAll("category_covers").map((v) => String(v).trim());
  const examples = form.getAll("category_examples").map((v) => String(v).trim());
  const categories = names.map((name, i) => ({ name, covers: covers[i] ?? "", examples: examples[i] ?? "" })).filter((c) => c.name || c.covers);
  if (categories.some((c) => !c.name || !c.covers)) return { error: "Give each thing the policy protects a name and what it covers, or remove it." };
  const referWhen = String(form.get("refer_when") ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  try {
    await saveGraphGatePolicy(session.externalId, String(form.get("graph_id") ?? ""), { label: String(form.get("label") ?? ""), categories, referWhen });
    revalidatePath("/home", "layout");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] saving a graph's gate policy failed:", err);
    return { error: "That did not work, and the policy is as it was. Try again in a moment." };
  }
}
