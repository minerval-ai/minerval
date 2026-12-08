"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import type { FormState } from "@/components/admin/ActionForm";
import { AccountApiError } from "@/lib/account-api";
import { REPORT_STATUSES, grantSupport, removeSupport, triageReport, type ReportStatus } from "@/lib/operate-api";

// A holder of the permission to operate's acts from /operate
// (docs/operating.md). The acting identity comes from the server session,
// never from the form; the API checks the permission.

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

function failed(err: unknown, fallback: string): FormState {
  return { error: err instanceof AccountApiError ? err.message : fallback };
}

export async function triageAction(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const id = field(form, "report_id");
  const status = field(form, "status") as ReportStatus;
  if (!id) return { error: "No report." };
  if (!REPORT_STATUSES.includes(status)) return { error: "Choose a status." };
  const note = field(form, "triage_note");
  const duplicateOf = field(form, "duplicate_of_id");
  if (status === "duplicate" && !duplicateOf) return { error: "Give the id of the report this one duplicates." };
  try {
    await triageReport(session.externalId, id, {
      status,
      ...(note ? { triage_note: note } : {}),
      ...(status === "duplicate" ? { duplicate_of_id: duplicateOf } : {}),
    });
  } catch (err) {
    return failed(err, "The triage failed.");
  }
  revalidatePath("/operate");
  revalidatePath(`/operate/reports/${id}`);
  return { notice: `Marked ${status}.` };
}

export async function grantSupportAction(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const person = field(form, "external_id");
  if (!person) return { error: "Give the person's sign-in identity (github:…, google:…, orcid:…)." };
  try {
    await grantSupport(session.externalId, person);
  } catch (err) {
    return failed(err, "The grant failed.");
  }
  revalidatePath("/operate");
  return { notice: "Granted. They can work the support desk at /support/desk." };
}

export async function removeSupportAction(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const grantId = field(form, "grant_id");
  if (!grantId) return { error: "No grant." };
  try {
    await removeSupport(session.externalId, grantId);
  } catch (err) {
    return failed(err, "The removal failed.");
  }
  revalidatePath("/operate");
  return { notice: "Removed." };
}
