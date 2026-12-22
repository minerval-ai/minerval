"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auth } from "../../auth";
import type { FormState } from "../../components/admin/ActionForm";
import { AccountApiError } from "../../lib/account-api";
import {
  askRelease,
  decideAtGate,
  endGateSetting,
  endRelease,
  holdReleasePage,
  payForReleaseWork,
  registerPublisherOutside,
  savePolicy,
  sendOutside,
  setGate,
  setGateMode,
  writeProposal,
  type GateDecision,
  type PolicyCategory,
} from "../../lib/inside-api";

// What the forms on the pages for releases, the gates, a boundary's
// policy and sending outside do. Each acts for the person in the server's
// own session, never for anyone a form names, and the API decides whether
// they may. What the API refuses is said beside the form in the API's own
// words.

const NOT_SIGNED_IN: FormState = { error: "You are not signed in." };

async function actingUser(): Promise<string | null> {
  const session = await auth();
  return session?.externalId ?? null;
}

function refused(err: unknown): FormState {
  if (err instanceof AccountApiError) {
    // A refused policy version comes with each category's problem; the API's message may already say them.
    const problems = (err.payload?.problems ?? []) as Array<{ category?: string; problem?: string }>;
    const more = problems.map((p) => `"${p.category}": ${p.problem}`).filter((line) => !err.message.includes(line));
    if (more.length > 0) return { error: `${err.message} ${more.join(" ")}` };
    return { error: err.message };
  }
  console.error("[releases] an action failed:", err);
  return { error: "That did not work, and nothing was changed. Try again in a moment." };
}

const text = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

// --- asking, ending, holding, paying ----------------------------------------------

export async function askReleaseAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const nodeId = text(form, "node_id");
  const pageLabel = text(form, "page_label");
  const to = text(form, "to");
  const formOf = text(form, "form");
  const scope = text(form, "scope");
  if (!pageLabel) return { error: "Choose which assessment's page is to be released." };
  if (!to) return { error: "Choose who the page is to be released to." };
  if (formOf !== "once" && formOf !== "standing") return { error: "Choose once or standing." };
  if (scope !== "node" && scope !== "under") return { error: "Choose what the release covers." };
  const outside = to === "outside";
  let releaseId: string;
  try {
    const asked = await askRelease(user, {
      node_id: nodeId,
      page_label: pageLabel,
      form: formOf,
      scope,
      ...(outside ? { outside: true } : { to_label: to.replace(/^label:/, "") }),
    });
    releaseId = asked.release_id;
  } catch (err) {
    return refused(err);
  }
  revalidatePath("/releases");
  redirect(`/releases/${releaseId}`);
}

export async function endReleaseAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const reason = text(form, "reason");
  if (!reason) return { error: "Choose a reason. It is recorded with the date, where the people the page is released to can read it." };
  try {
    await endRelease(user, text(form, "release_id"), reason);
  } catch (err) {
    return refused(err);
  }
  revalidatePath("/releases", "layout");
  return { notice: "Ended. Later assessments no longer follow, and what was released stays released." };
}

export async function holdPageAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const lift = text(form, "lift") === "true";
  const reason = text(form, "reason");
  if (!lift && !reason) return { error: "Choose a reason for the hold. It is all the other side is told." };
  try {
    await holdReleasePage(user, text(form, "release_id"), text(form, "page_id"), lift ? { lift: true } : { reason });
  } catch (err) {
    return refused(err);
  }
  revalidatePath("/releases", "layout");
  return { notice: lift ? "The hold is lifted. It stays on the record." : "Held. The hold shows on the other side with its date and its reason." };
}

export async function payForWorkAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const owls = Number(text(form, "owls"));
  if (!Number.isFinite(owls) || owls <= 0) return { error: "Give a budget in owls, more than zero." };
  try {
    const paid = await payForReleaseWork(user, text(form, "release_id"), text(form, "page_id"), owls);
    revalidatePath("/releases", "layout");
    return { notice: paid.note ?? `Paid for ${paid.work}. It runs now; what it does not spend comes back to you.` };
  } catch (err) {
    return refused(err);
  }
}

// --- at the gate ------------------------------------------------------------------

const DECISIONS: readonly GateDecision[] = ["consent", "approve", "hold", "lift", "delay", "remove", "restore"];

/** The removal a "Put back" button names: `<item>:<part>:<removal>`. */
function restoring(value: string): { item_id: string; part: number; removal_id: string } {
  const [itemId, part, removalId] = value.split(":");
  return { item_id: itemId!, part: Number(part), removal_id: removalId! };
}

export async function decideAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  // "Put back" on a removal is its own button, naming the item, the part and the removal; nothing need be ticked.
  const restore = text(form, "restore");
  // "Lift hold" or "Lift delay" on one part is its own button too, naming `<item>:<part>`.
  const liftOne = text(form, "lift_one");
  const decision = (restore ? "restore" : liftOne ? "lift" : text(form, "decision")) as GateDecision;
  if (!DECISIONS.includes(decision)) return { error: "Choose what to do with the ticked items." };
  const reason = text(form, "reason");
  if (decision === "hold" && !reason) return { error: "A hold gives a reason from the list. It is all the other side is told." };
  const until = text(form, "until");
  if (decision === "delay" && !until) return { error: "A delay gives the date and time it runs until." };
  const items: Array<{ item_id: string; part: number | null; removal_id?: string }> = restore
    ? [restoring(restore)]
    : (liftOne ? [liftOne] : form.getAll("item").map(String))
        .filter(Boolean)
        .map((value) => {
          const [itemId, part] = value.split(":");
          return { item_id: itemId!, part: part === "page" ? null : Number(part) };
        });
  if (items.length === 0) return { error: "Tick at least one item." };
  if (decision === "remove") {
    const passage = String(form.get("passage") ?? "");
    const category = text(form, "category");
    if (!passage || !category) return { error: "Give the passage exactly as it appears in the part, and the policy's category that covers it." };
    for (const item of items) Object.assign(item, { passage, category });
  }
  try {
    const result = await decideAtGate(user, {
      ...(text(form, "party_id") ? { party_id: text(form, "party_id") } : {}),
      decision,
      ...(decision === "hold" ? { reason } : {}),
      ...(decision === "delay" ? { until: new Date(until).toISOString() } : {}),
      items,
    });
    revalidatePath("/gate");
    revalidatePath("/gates");
    revalidatePath("/releases", "layout");
    const n = result.decided;
    const s = n === 1 ? "" : "s";
    const done =
      decision === "consent"
        ? `Consented to ${n} part${s}. Consent is not taken back.`
        : decision === "approve"
          ? `Approved ${n} item${s} as the Redactor left ${n === 1 ? "it" : "them"}. What it held or delayed stays back.`
          : decision === "hold"
            ? `Held ${n} part${s}. Each hold shows on the other side and can be lifted.`
            : decision === "delay"
              ? `Delayed ${n} item${s}. ${n === 1 ? "It goes" : "They go"} when the time comes, unless someone holds ${n === 1 ? "it" : "them"}.`
              : decision === "remove"
                ? `Removed the passage from ${n} part${s}, with the category's mark in its place.`
                : decision === "restore"
                  ? "Put the passage back as written. Audit did not check this, and its answer says so."
                  : `Lifted the hold or delay on ${n} part${s}.`;
    const nowReleased = result.released.length > 0 ? ` ${result.released.length === 1 ? "An item is" : `${result.released.length} items are`} now released.` : "";
    const same = result.unchanged > 0 ? ` ${result.unchanged} already stood that way.` : "";
    const not = result.refused.length > 0 ? ` Not done for ${result.refused.length}: ${[...new Set(result.refused.map((r) => r.why))].join(" ")}` : "";
    return n === 0 && result.refused.length > 0 ? { error: not.trim() } : { notice: `${done}${nowReleased}${same}${not}` };
  } catch (err) {
    return refused(err);
  }
}

// --- setting a gate ----------------------------------------------------------------

/** Whole hours from a form field, or 0 where it is empty or not a number. */
function hoursOf(form: FormData, name: string): number {
  const n = Math.round(Number(text(form, name)));
  return Number.isFinite(n) && n > 0 ? Math.min(2160, n) : 0;
}

export async function setGateModeAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const mode = text(form, "mode");
  if (!mode) return { error: "Choose how the gate treats it." };
  const scope = text(form, "scope") || "boundary";
  const scopeRef = text(form, "scope_ref");
  if (scope !== "boundary" && !scopeRef) return { error: "Give the id of the mandate, the node or the request the setting is for." };
  try {
    const set = await setGateMode(user, text(form, "gate_id"), {
      mode,
      kind: text(form, "kind") || "*",
      scope,
      ...(scope !== "boundary" ? { scope_ref: scopeRef } : {}),
      ...(text(form, "party_id") ? { party_id: text(form, "party_id") } : {}),
      ...(hoursOf(form, "delay_hours") ? { delay_hours: hoursOf(form, "delay_hours") } : {}),
      ...(hoursOf(form, "batch_hours") ? { batch_hours: hoursOf(form, "batch_hours") } : {}),
    });
    revalidatePath("/gates");
    revalidatePath("/gate");
    return {
      notice: set.changed
        ? `Set. ${set.applies}${set.let_through_now > 0 ? ` ${set.let_through_now} part${set.let_through_now === 1 ? "" : "s"} went through just now.` : ""}`
        : "That is how it already stands. Nothing changed.",
    };
  } catch (err) {
    return refused(err);
  }
}

export async function endGateSettingAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  try {
    await endGateSetting(user, text(form, "setting_id"));
  } catch (err) {
    return refused(err);
  }
  revalidatePath("/gates");
  revalidatePath("/gate");
  return { notice: "Ended. What it covered now falls under the next widest setting, or the gate's starting position." };
}

export async function setGateAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const flow = text(form, "flow");
  const mandate = text(form, "keep_current_mandate");
  if (mandate && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mandate)) return { error: "Give the mandate by its id." };
  const owls = Number(text(form, "keep_current_owls"));
  try {
    await setGate(user, text(form, "gate_id"), {
      ...(flow ? { flow } : {}),
      // A private graph's gate has the flow to set and nothing besides (docs/private-graphs.md).
      ...(form.has("graph") ? {} : { backlog_visible: form.get("backlog_visible") === "on" }),
      ...(form.has("outside") ? { send_as_released: form.get("send_as_released") === "on" } : {}),
      ...(form.has("keep_current_mandate") ? { keep_current_mandate: mandate || null } : {}),
      ...(form.has("keep_current_owls") && Number.isFinite(owls) && owls >= 0 ? { keep_current_owls: owls } : {}),
    });
  } catch (err) {
    return refused(err);
  }
  revalidatePath("/gates");
  return { notice: "Saved." };
}

// --- a boundary's policy -----------------------------------------------------------

export async function savePolicyAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const names = form.getAll("category_name").map(String);
  const covers = form.getAll("category_covers").map(String);
  const examples = form.getAll("category_examples").map(String);
  const categories: PolicyCategory[] = names
    .map((name, i) => ({ name: name.trim(), covers: (covers[i] ?? "").trim(), examples: (examples[i] ?? "").trim() }))
    .filter((c) => c.name || c.covers);
  const to = text(form, "to");
  let savedId: string;
  try {
    const saved = await savePolicy(user, {
      from_label: text(form, "from_label"),
      ...(to === "outside" ? { outside: true } : { to_label: to }),
      categories,
    });
    savedId = saved.policy_id;
  } catch (err) {
    return refused(err);
  }
  revalidatePath("/redaction-policies", "layout");
  // The page of the version just saved, which is now the one in force.
  redirect(`/redaction-policies/${savedId}`);
}

// --- sending outside ---------------------------------------------------------------

export async function sendOutsideAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  try {
    const report = await sendOutside(user, text(form, "release_id"));
    revalidatePath("/outbound");
    revalidatePath("/releases", "layout");
    if (report.sent.length === 0 && report.proposals.length === 0) return { notice: "Nothing was waiting to be sent." };
    const admitted = report.sent.filter((s) => s.result === "admitted").length;
    const not = report.sent.filter((s) => s.result !== "admitted");
    return {
      ...(not.length > 0
        ? { error: `${not.length} package${not.length === 1 ? " was" : "s were"} not taken by the public graph: ${not.map((s) => s.detail ?? s.result).join(" ")}` }
        : {}),
      notice: `${admitted} package${admitted === 1 ? "" : "s"} sent and taken by the public graph.${report.proposals.length > 0 ? ` ${report.proposals.length} proposal${report.proposals.length === 1 ? "" : "s"} of a node went with ${report.proposals.length === 1 ? "it" : "them"}.` : ""}`,
    };
  } catch (err) {
    return refused(err);
  }
}

export async function registerPublisherAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  try {
    const done = await registerPublisherOutside(user, text(form, "declared_interest") || undefined);
    revalidatePath("/outbound");
    return {
      notice: `Registered: pages this deployment publishes are now submitted under ${done.account.name ?? done.account.external_id} on the public graph.${done.in_words ? ` ${done.in_words}` : ""}`,
    };
  } catch (err) {
    return refused(err);
  }
}

export async function writeProposalAction(_previous: FormState, form: FormData): Promise<FormState> {
  const user = await actingUser();
  if (!user) return NOT_SIGNED_IN;
  const words = text(form, "text");
  try {
    const written = await writeProposal(user, {
      release_id: text(form, "release_id"),
      node_id: text(form, "node_id"),
      ...(words ? { text: words } : {}),
    });
    revalidatePath("/outbound");
    return { notice: written.in_words };
  } catch (err) {
    return refused(err);
  }
}
