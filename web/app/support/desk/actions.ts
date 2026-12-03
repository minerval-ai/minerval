"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import type { FormState } from "@/components/admin/ActionForm";
import { AccountApiError } from "@/lib/account-api";
import { addHelpMessage, closeHelpRequest, supportAct, supportPaths } from "@/lib/support-api";

// A supporter's acts from /support/desk (docs/support.md). The acting
// identity comes from the server session, never from the form; the API checks
// that the person supports accounts and holds every act to its rules.

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

function failed(err: unknown, fallback: string): FormState {
  return { error: err instanceof AccountApiError ? err.message : fallback };
}

async function act(form: FormData, path: (accountId: string) => string, extra: Record<string, unknown>, done: string): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const accountId = field(form, "account_id");
  const reason = field(form, "reason");
  if (!accountId) return { error: "No account." };
  if (!reason) return { error: "Give a reason. The account reads it." };
  const helpRequestId = field(form, "help_request_id") || undefined;
  try {
    await supportAct(session.externalId, path(accountId), { reason, help_request_id: helpRequestId, ...extra });
  } catch (err) {
    return failed(err, "The act failed.");
  }
  revalidatePath("/support/desk");
  return { notice: done };
}

export async function correctBalanceAction(_prev: FormState, form: FormData): Promise<FormState> {
  const owls = Number(field(form, "owls"));
  if (!Number.isFinite(owls) || owls <= 0) return { error: "Give a number of owls above zero." };
  const entryId = field(form, "entry_id");
  return act(form, supportPaths.correction, { entry_id: entryId, owls }, `Returned ${owls} owls.`);
}

export async function releaseJobAction(_prev: FormState, form: FormData): Promise<FormState> {
  const jobId = field(form, "job_id");
  return act(form, (a) => supportPaths.releaseJob(a, jobId), {}, "Released.");
}

export async function releaseOrderAction(_prev: FormState, form: FormData): Promise<FormState> {
  const orderId = field(form, "order_id");
  return act(form, (a) => supportPaths.releaseOrder(a, orderId), {}, "Released.");
}

export async function fulfilPurchaseAction(_prev: FormState, form: FormData): Promise<FormState> {
  const sessionId = field(form, "session_id");
  return act(form, (a) => supportPaths.fulfil(a, sessionId), {}, "Credited.");
}

export async function revokeKeyAction(_prev: FormState, form: FormData): Promise<FormState> {
  const keyId = field(form, "key_id");
  return act(form, (a) => supportPaths.revokeKey(a, keyId), {}, "Revoked.");
}

export async function revokeAppAction(_prev: FormState, form: FormData): Promise<FormState> {
  const grantId = field(form, "grant_id");
  return act(form, (a) => supportPaths.revokeApp(a, grantId), {}, "Revoked.");
}

export async function holdAction(_prev: FormState, form: FormData): Promise<FormState> {
  return act(form, supportPaths.hold, {}, "The account is held.");
}

export async function liftHoldAction(_prev: FormState, form: FormData): Promise<FormState> {
  return act(form, supportPaths.lift, {}, "The hold is lifted.");
}

export async function replyAction(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const id = field(form, "help_request_id");
  const body = field(form, "body");
  if (!body) return { error: "Write a reply." };
  try {
    await addHelpMessage(session.externalId, id, body);
  } catch (err) {
    return failed(err, "The reply was not sent.");
  }
  revalidatePath(`/support/desk/requests/${id}`);
  revalidatePath(`/account/help/${id}`);
  return { notice: "Sent." };
}

export async function closeRequestAction(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const id = field(form, "help_request_id");
  try {
    await closeHelpRequest(session.externalId, id);
  } catch (err) {
    return failed(err, "The request was not closed.");
  }
  revalidatePath(`/support/desk/requests/${id}`);
  revalidatePath(`/account/help/${id}`);
  revalidatePath("/support/desk");
  revalidatePath("/account/help");
  return { notice: "Closed." };
}
