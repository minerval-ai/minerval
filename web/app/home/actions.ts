"use server";

import { revalidatePath } from "next/cache";
import { auth } from "../../auth";
import { AccountApiError } from "../../lib/account-api";
import { submitSource } from "../../lib/admin-api";
import { listMyGraphs, makeMyGraph, setGraphLabelProviders } from "../../lib/your-graph";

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
  const where = String(form.get("label") ?? "").trim();
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("not a web address");
  } catch {
    return { error: "Give the source's address in full, starting http:// or https://." };
  }
  try {
    let label: string | undefined = where || undefined;
    let madeGraph = false;
    if (where === ONLY_YOU) {
      const graphs = await listMyGraphs(session.externalId);
      let own = graphs.find((g) => g.owner.kind === "person" && g.you_administer);
      if (!own) {
        own = await makeMyGraph(session.externalId);
        madeGraph = true;
      }
      label = own.base_label;
    }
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
    revalidatePath("/home/graph");
    return { saved: true };
  } catch (err) {
    if (err instanceof AccountApiError) return { error: err.message };
    console.error("[home] setting a label's providers failed:", err);
    return { error: "That did not work, and nothing was changed. Try again in a moment." };
  }
}
