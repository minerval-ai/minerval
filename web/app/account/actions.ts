"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auth, signOut } from "../../auth";
import {
  createApiKey,
  createOwlPackCheckout,
  revokeApiKey,
  topUpBudgetJob,
  cancelBudgetJob,
  approveGrant,
  topUpGrant,
  cancelGrant,
  setCapabilityNote,
  AccountApiError,
} from "../../lib/account-api";

export interface CreateKeyState {
  plaintext?: string;
  name?: string;
  label?: string;
  /** The organization the new key acts as, where it was made for one. */
  actingFor?: string;
  readOnly?: boolean;
  error?: string;
}

// The acting identity always comes from the server session — never from the
// form — so a forged request can only ever operate on its own account.
export async function createKeyAction(
  _prev: CreateKeyState,
  formData: FormData
): Promise<CreateKeyState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "Give the key a name." };
  // Named where the deployment holds material at more than one label.
  const label = String(formData.get("label") ?? "").trim() || undefined;
  // An organization the key is to act as, where the person chose one.
  const actingFor = String(formData.get("acting_for") ?? "").trim() || undefined;
  // A key that only reads, or reads the one view it is made for.
  const viewId = String(formData.get("view_id") ?? "").trim() || undefined;
  const readOnly = formData.get("does") === "read";
  try {
    const created = await createApiKey(session.externalId, name, label, actingFor, viewId ? { viewId } : readOnly ? {} : undefined);
    revalidatePath("/account");
    return { plaintext: created.key, name: created.name, label: created.label, actingFor: created.acting_for ?? undefined, readOnly: created.read_only };
  } catch (err) {
    const message =
      err instanceof AccountApiError ? err.message : "Key creation failed.";
    return { error: message };
  }
}

export async function revokeKeyAction(formData: FormData): Promise<void> {
  const session = await auth();
  if (!session?.externalId) return;
  const keyId = String(formData.get("key_id") ?? "");
  if (!keyId) return;
  try {
    await revokeApiKey(session.externalId, keyId);
  } catch (err) {
    console.error("[account] revoke failed:", err);
  }
  revalidatePath("/account");
}

export interface BuyOwlsState {
  error?: string;
}

// Sends the buyer to Stripe-hosted Checkout; on success the webhook credits
// the owl ledger and Stripe redirects back to /account. The acting identity
// comes from the server session, so the only user-controlled input is the
// pack id — which the API validates against its configured pack list.
export async function buyOwlsAction(
  _prev: BuyOwlsState,
  formData: FormData
): Promise<BuyOwlsState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const packId = String(formData.get("pack_id") ?? "");
  if (!packId) return { error: "Pick a pack." };
  // Where to come back to once paid (the claim being funded); the API
  // honours only a same-site path.
  const returnTo = String(formData.get("return_to") ?? "") || null;
  let checkoutUrl: string;
  try {
    checkoutUrl = await createOwlPackCheckout(session.externalId, packId, returnTo);
  } catch (err) {
    const message =
      err instanceof AccountApiError
        ? err.message
        : "Could not start the purchase.";
    return { error: message };
  }
  redirect(checkoutUrl);
}

export interface JobActionState {
  error?: string;
  ok?: boolean;
}

// Top up a budget job (a paused job resumes). The acting identity comes from
// the server session; the API re-validates ownership and balance.
export async function topUpJobAction(
  _prev: JobActionState,
  formData: FormData
): Promise<JobActionState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const jobId = String(formData.get("job_id") ?? "");
  const owls = Number(formData.get("owls"));
  if (!jobId || !Number.isFinite(owls) || owls <= 0) {
    return { error: "Enter how many owls to add." };
  }
  try {
    await topUpBudgetJob(session.externalId, jobId, owls, "self");
  } catch (err) {
    return {
      error:
        err instanceof AccountApiError ? err.message : "Top-up failed.",
    };
  }
  revalidatePath(`/account/jobs/${jobId}`);
  return { ok: true };
}

export async function cancelJobAction(formData: FormData): Promise<void> {
  const session = await auth();
  if (!session?.externalId) return;
  const jobId = String(formData.get("job_id") ?? "");
  if (!jobId) return;
  try {
    await cancelBudgetJob(session.externalId, jobId, "self");
  } catch (err) {
    console.error("[account] job cancel failed:", err);
  }
  revalidatePath(`/account/jobs/${jobId}`);
}

export interface CapabilityNoteState {
  saved?: boolean;
  error?: string;
}

export async function saveCapabilityNoteAction(_prev: CapabilityNoteState, formData: FormData): Promise<CapabilityNoteState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Sign in first." };
  const note = String(formData.get("note") ?? "").trim();
  try {
    await setCapabilityNote(session.externalId, note || null);
  } catch (err) {
    return { error: err instanceof AccountApiError ? err.message : "It could not be saved. Try again." };
  }
  revalidatePath("/account");
  return { saved: true };
}

export async function approveGrantAction(formData: FormData): Promise<void> {
  const session = await auth();
  if (!session?.externalId) return;
  const grantId = String(formData.get("grant_id") ?? "");
  if (!grantId) return;
  try {
    await approveGrant(session.externalId, grantId);
  } catch (err) {
    console.error("[account] grant approval failed:", err);
  }
  revalidatePath(`/account/grants/${grantId}`);
  revalidatePath(`/mandates/${grantId}`);
}

export async function topUpGrantAction(
  _prev: JobActionState,
  formData: FormData
): Promise<JobActionState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const grantId = String(formData.get("grant_id") ?? "");
  const owls = Number(formData.get("owls"));
  if (!grantId || !Number.isFinite(owls) || owls <= 0) {
    return { error: "Enter how many owls to add." };
  }
  try {
    await topUpGrant(session.externalId, grantId, owls);
  } catch (err) {
    return {
      error: err instanceof AccountApiError ? err.message : "Top-up failed.",
    };
  }
  revalidatePath(`/account/grants/${grantId}`);
  revalidatePath(`/mandates/${grantId}`);
  return { ok: true };
}

export async function cancelGrantAction(formData: FormData): Promise<void> {
  const session = await auth();
  if (!session?.externalId) return;
  const grantId = String(formData.get("grant_id") ?? "");
  if (!grantId) return;
  try {
    await cancelGrant(session.externalId, grantId);
  } catch (err) {
    console.error("[account] grant cancel failed:", err);
  }
  revalidatePath(`/account/grants/${grantId}`);
  revalidatePath(`/mandates/${grantId}`);
}

export async function signOutAction(): Promise<void> {
  await signOut({ redirectTo: "/" });
}
