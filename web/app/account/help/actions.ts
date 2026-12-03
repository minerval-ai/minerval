"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import type { FormState } from "@/components/admin/ActionForm";
import { AccountApiError } from "@/lib/account-api";
import { openHelpRequest } from "@/lib/support-api";

// A person asking for help with their own account (docs/support.md, "Asking
// for help"). The acting identity comes from the server session; the API
// checks that the item the request names is the person's own.

export async function openHelpAction(_prev: FormState, form: FormData): Promise<FormState> {
  const session = await auth();
  if (!session?.externalId) return { error: "Not signed in." };
  const message = String(form.get("message") ?? "").trim();
  if (!message) return { error: "Say what went wrong." };
  const subjectKind = String(form.get("subject_kind") ?? "").trim() || undefined;
  const subjectId = String(form.get("subject_id") ?? "").trim() || undefined;
  const share = form.get("share_content") === "on";
  let id: string;
  try {
    const opened = await openHelpRequest(session.externalId, {
      message,
      subject_kind: subjectKind,
      subject_id: subjectKind ? subjectId : undefined,
      share_content: share || undefined,
    });
    id = opened.id;
  } catch (err) {
    return { error: err instanceof AccountApiError ? err.message : "The request was not sent." };
  }
  revalidatePath("/account/help");
  redirect(`/account/help/${id}`);
}
