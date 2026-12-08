import "server-only";
import { accountFetch, pathSegment } from "./account-api";

// Operating the deployment's support and reports (docs/operating.md). Every
// call acts for the signed-in person through the service key, and the API
// checks that they hold the permission to operate. Granting that permission,
// and a correction above the supporters' ceilings, stay with the operator key,
// which the web tier never holds.

export type ReportWhere =
  | "on_github"
  | "not_public_label"
  | "private_run"
  | "sent_private"
  | "not_configured"
  | "outside_reports_off"
  | "not_yet_filed";

/** Short words for where a report went, for a column or a filter. */
export const WHERE_WORDS: Record<ReportWhere, string> = {
  on_github: "On GitHub",
  not_public_label: "Not public",
  private_run: "Private run",
  sent_private: "Sent private",
  not_configured: "No tracker set",
  outside_reports_off: "Outside, not filed",
  not_yet_filed: "Not filed yet",
};

export const REPORT_STATUSES = ["new", "triaged", "duplicate", "actioned", "wontfix", "withdrawn"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export interface OperatorReport {
  id: string;
  kind: "system_failure" | "tool_gap" | "improvement";
  severity: "blocking" | "degraded" | "annoyance" | "idea";
  title: string;
  body: string;
  surface: string | null;
  origin: "internal" | "external";
  agent: string | null;
  model: string | null;
  reporter_contributor_id: string | null;
  context_refs: Record<string, unknown>;
  run_id: string | null;
  job_id: string | null;
  claim_id: string | null;
  status: ReportStatus;
  triage_note: string | null;
  triaged_by: string | null;
  triaged_at: string | null;
  duplicate_of_id: string | null;
  github_issue_number: number | null;
  github_issue_url: string | null;
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
  where: ReportWhere;
  where_why: string;
}

export interface ReportSighting {
  id: string;
  kind: string;
  body: string | null;
  context_refs: Record<string, unknown>;
  agent: string | null;
  model: string | null;
  run_id: string | null;
  job_id: string | null;
  claim_id: string | null;
  seen_at: string;
}

export interface SupporterGrant {
  grant_id: string;
  account_id: string;
  display_name: string;
  external_id: string | null;
  granted_at: string;
  granted_by: string;
  removed_at: string | null;
  removed_by: string | null;
  acts_30d: number;
  owls_returned_30d: number;
  agent_acts_30d: number;
}

export interface OperatorCorrection {
  id: string;
  account_id: string;
  account_name: string;
  owls: number;
  reason: string;
  created_at: string;
}

export interface OperateOverview {
  reports: Array<{ where: ReportWhere; new: number; total: number }>;
  supporters: number;
  corrections: OperatorCorrection[];
}

export type ReportShow = "off_github" | "on_github" | "all";

/** The console at a glance, or null when the caller does not hold the permission to operate. */
export async function fetchOperateOverview(externalId: string): Promise<OperateOverview | null> {
  try {
    return await accountFetch<OperateOverview>("/operate/overview", { actingUser: externalId });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 403 || status === 404) return null;
    throw err;
  }
}

export async function listReports(
  externalId: string,
  filter: { show: ReportShow; status?: string; kind?: string; severity?: string; origin?: string; offset?: number }
): Promise<OperatorReport[]> {
  const q = new URLSearchParams({ show: filter.show, limit: "50" });
  for (const k of ["status", "kind", "severity", "origin"] as const) if (filter[k]) q.set(k, filter[k]!);
  if (filter.offset) q.set("offset", String(filter.offset));
  const r = await accountFetch<{ reports: OperatorReport[] }>(`/operate/reports?${q}`, { actingUser: externalId });
  return r.reports;
}

export async function fetchReport(externalId: string, id: string) {
  try {
    return await accountFetch<{ report: OperatorReport; sightings: ReportSighting[] }>(
      `/operate/reports/${pathSegment(id)}`,
      { actingUser: externalId }
    );
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

export async function triageReport(
  externalId: string,
  id: string,
  body: { status: ReportStatus; triage_note?: string; duplicate_of_id?: string }
): Promise<OperatorReport> {
  const r = await accountFetch<{ report: OperatorReport }>(`/operate/reports/${pathSegment(id)}`, {
    method: "PATCH",
    body,
    actingUser: externalId,
  });
  return r.report;
}

export async function listSupporterGrants(externalId: string): Promise<SupporterGrant[]> {
  const r = await accountFetch<{ supporters: SupporterGrant[] }>("/operate/supporters", { actingUser: externalId });
  return r.supporters;
}

export async function grantSupport(externalId: string, personExternalId: string): Promise<void> {
  await accountFetch("/operate/supporters", { method: "POST", body: { external_id: personExternalId }, actingUser: externalId });
}

export async function removeSupport(externalId: string, grantId: string): Promise<void> {
  await accountFetch(`/operate/supporters/${pathSegment(grantId)}`, { method: "DELETE", actingUser: externalId });
}

export async function listCorrections(externalId: string): Promise<OperatorCorrection[]> {
  const r = await accountFetch<{ corrections: OperatorCorrection[] }>("/operate/corrections?limit=50", {
    actingUser: externalId,
  });
  return r.corrections;
}
