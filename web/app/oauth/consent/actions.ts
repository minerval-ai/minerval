"use server";

import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { approveOAuthRequest, denyOAuthRequest } from "../../../lib/account-api";
import { consentError } from "./consent-error";

// The consenting identity always comes from the server session, never the
// form — same rule as API-key minting. The redirect target comes back from
// the API, which only ever builds it from the client's registered
// redirect_uri.

export async function approveConsentAction(formData: FormData): Promise<void> {
  const session = await auth();
  const requestId = String(formData.get("request_id") ?? "");
  if (!session?.externalId || !requestId) redirect("/signin");
  let redirectTo: string;
  try {
    const actingFor = String(formData.get("acting_for") ?? "").trim() || undefined;
    // The label the client's tokens are made at, on a members-only deployment
    // that holds more than one (the page asks only there).
    const label = String(formData.get("label") ?? "").trim() || undefined;
    // The organizations its calls may name. The page offers them under "you",
    // so they are left out where the client is made for one organization or
    // inside one private graph, which it does not leave.
    const ticked = formData.getAll("may_act_for").map(String).filter(Boolean);
    const mayActFor = !actingFor && !label && ticked.length > 0 ? ticked : undefined;
    redirectTo = await approveOAuthRequest(session.externalId, requestId, { actingFor, mayActFor, label });
  } catch (err) {
    redirect(
      `/oauth/consent?request_id=${encodeURIComponent(requestId)}&error=${consentError(err)}`
    );
  }
  redirect(redirectTo);
}

export async function denyConsentAction(formData: FormData): Promise<void> {
  const requestId = String(formData.get("request_id") ?? "");
  if (!requestId) redirect("/");
  let redirectTo: string;
  try {
    redirectTo = await denyOAuthRequest(requestId);
  } catch {
    redirect("/");
  }
  redirect(redirectTo);
}
