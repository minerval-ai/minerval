/**
 * The operator's console (docs/operating.md): what a holder of the
 * permission to operate reads and does. The reports raised about the
 * machinery, with where each went and, for one that never reached the
 * public tracker, why; the people who support accounts and what they did;
 * and the corrections the operator key made above the ceilings.
 *
 * Reports are read at the caller's clearance, as every read is: on a
 * deployment that holds material at more than one label, a report filed at
 * a label the caller does not read does not exist for them.
 */
import { loadConfig } from "../config.js";
import { rawQuery } from "../db/client.js";
import { publishedLabel } from "../labels.js";
import { githubIssuesConfigured } from "./github-issue-service.js";
import { REPORT_COLUMNS_R, formatAgentReport, type AgentReportRow } from "./report-service.js";
import { microUsdToOwls } from "./owl.js";

/**
 * Where a report went: filed as a public issue, or kept here, and why. The
 * order is the order of the rules in github-issue-service.ts, the lasting
 * reasons first.
 */
export const REPORT_WHERE = {
  on_github: "Filed as an issue in the public tracker.",
  not_public_label: "Filed by work at a label other than public: it stays inside the deployment.",
  private_run: "Raised from a run that is not public (the Assistant's, or one that read private material): it stays here.",
  sent_private: "Its sender asked that it be kept to the maintainers (a private deployment's reports come this way).",
  not_configured: "This deployment files no issues: no tracker is set (GITHUB_ISSUES_REPO and a GitHub credential).",
  outside_reports_off: "Raised by an outside caller, and outside reports are not filed (GITHUB_ISSUES_INCLUDE_EXTERNAL).",
  not_yet_filed: "Not filed yet: the filing failed or is waiting, and the sync worker tries again.",
} as const;

export type ReportWhere = keyof typeof REPORT_WHERE;

export interface OperatorReport extends Record<string, unknown> {
  where: ReportWhere;
  /** Why it is where it is, in words. */
  where_why: string;
}

const WHERE_SQL = `
  CASE
    WHEN r.github_issue_number IS NOT NULL THEN 'on_github'
    WHEN r.sensitivity_label <> $1 THEN 'not_public_label'
    WHEN COALESCE(cardinality(ar.private_reasons) > 0, false) THEN 'private_run'
    WHEN (r.context_refs->>'private') = 'true' THEN 'sent_private'
    WHEN NOT $2::boolean THEN 'not_configured'
    WHEN r.origin = 'external' AND NOT $3::boolean THEN 'outside_reports_off'
    ELSE 'not_yet_filed'
  END`;

function whereParams(): [string, boolean, boolean] {
  return [publishedLabel(), githubIssuesConfigured(), loadConfig().githubIssuesIncludeExternal];
}

function toOperatorReport(row: AgentReportRow & { went: ReportWhere }): OperatorReport {
  const { went, ...report } = row;
  return { ...formatAgentReport(report as AgentReportRow), where: went, where_why: REPORT_WHERE[went] };
}

export interface OperatorReportFilter {
  /** "off_github" (the default): those the public tracker never got; "on_github"; or "all". */
  show?: "off_github" | "on_github" | "all";
  status?: string;
  kind?: string;
  severity?: string;
  origin?: string;
  limit?: number;
  offset?: number;
}

/** Reports, most recently seen first, each with where it went and why. */
export async function listOperatorReports(filter: OperatorReportFilter = {}): Promise<OperatorReport[]> {
  const values: unknown[] = whereParams();
  const conditions: string[] = [];
  const show = filter.show ?? "off_github";
  if (show === "off_github") conditions.push(`x.went <> 'on_github'`);
  if (show === "on_github") conditions.push(`x.went = 'on_github'`);
  for (const [column, value] of [
    ["status", filter.status],
    ["kind", filter.kind],
    ["severity", filter.severity],
    ["origin", filter.origin],
  ] as const) {
    if (!value) continue;
    values.push(value);
    conditions.push(`x.${column} = $${values.length}`);
  }
  const limit = Math.max(1, Math.min(100, filter.limit ?? 50));
  const offset = Math.max(0, filter.offset ?? 0);
  values.push(limit, offset);
  const rows = await rawQuery<AgentReportRow & { went: ReportWhere }>(
    `SELECT x.* FROM (
       SELECT ${REPORT_COLUMNS_R}, ${WHERE_SQL} AS went
         FROM agent_reports r LEFT JOIN agent_runs ar ON ar.id = r.run_id
     ) x
     ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
     ORDER BY x.last_seen_at DESC, x.occurrence_count DESC
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return rows.map(toOperatorReport);
}

/** One report with where it went, or null. */
export async function getOperatorReport(id: string): Promise<OperatorReport | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await rawQuery<AgentReportRow & { went: ReportWhere }>(
    `SELECT ${REPORT_COLUMNS_R}, ${WHERE_SQL} AS went
       FROM agent_reports r LEFT JOIN agent_runs ar ON ar.id = r.run_id
      WHERE r.id = $4`,
    [...whereParams(), id]
  );
  return row ? toOperatorReport(row) : null;
}

/** How many reports are where, among those not yet triaged and all of them. */
export async function reportCounts(): Promise<Array<{ where: ReportWhere; new: number; total: number }>> {
  const rows = await rawQuery<{ went: ReportWhere; untriaged: string; total: string }>(
    `SELECT x.went, count(*) FILTER (WHERE x.status = 'new') AS untriaged, count(*) AS total
       FROM (SELECT r.status, ${WHERE_SQL} AS went
               FROM agent_reports r LEFT JOIN agent_runs ar ON ar.id = r.run_id) x
      GROUP BY x.went`,
    whereParams()
  );
  return rows.map((r) => ({ where: r.went, new: Number(r.untriaged), total: Number(r.total) }));
}

export interface SupporterRow {
  grant_id: string;
  account_id: string;
  display_name: string;
  external_id: string | null;
  granted_at: Date;
  /** Who granted it: "the operator key", or the name of the holder of operate who did. */
  granted_by: string;
  removed_at: Date | null;
  removed_by: string | null;
  acts_30d: number;
  owls_returned_30d: number;
  /** Acts made by an agent with their credential, of acts_30d (support-service.ts, made_through). */
  agent_acts_30d: number;
}

/** Every grant of support, live ones first, with what each supporter did in the last 30 days. */
export async function listSupportGrants(): Promise<SupporterRow[]> {
  const rows = await rawQuery<
    Omit<SupporterRow, "acts_30d" | "owls_returned_30d" | "agent_acts_30d" | "granted_by" | "removed_by"> & {
      granted_by_name: string | null;
      removed_by_name: string | null;
      granted_via: string;
      removed_at: Date | null;
      acts: string;
      returned: string;
      agent_acts: string;
    }
  >(
    `SELECT g.id AS grant_id, g.account_id, c.display_name, c.external_id, g.granted_at, g.granted_via,
            gb.display_name AS granted_by_name, g.removed_at, rb.display_name AS removed_by_name,
            COALESCE(a.acts, 0) AS acts, COALESCE(a.returned, 0) AS returned, COALESCE(a.agent_acts, 0) AS agent_acts
       FROM permission_grants g
       JOIN contributors c ON c.id = g.account_id
       LEFT JOIN contributors gb ON gb.id = g.granted_by
       LEFT JOIN contributors rb ON rb.id = g.removed_by
       LEFT JOIN LATERAL (
         SELECT count(*) AS acts, sum(s.owls_micro_usd) AS returned,
                count(*) FILTER (WHERE s.made_through <> 'page') AS agent_acts
           FROM support_acts s
          WHERE s.actor_id = g.account_id AND s.created_at > now() - interval '30 days'
       ) a ON g.removed_at IS NULL
      WHERE g.permission = 'support'
      ORDER BY (g.removed_at IS NULL) DESC, g.granted_at, g.id`
  );
  return rows.map((r) => ({
    grant_id: r.grant_id,
    account_id: r.account_id,
    display_name: r.display_name,
    external_id: r.external_id,
    granted_at: r.granted_at,
    granted_by: r.granted_by_name ?? (r.granted_via === "operator" ? "the operator key" : r.granted_via),
    removed_at: r.removed_at,
    removed_by: r.removed_at ? (r.removed_by_name ?? "the operator key") : null,
    acts_30d: Number(r.acts),
    owls_returned_30d: microUsdToOwls(Number(r.returned)),
    agent_acts_30d: Number(r.agent_acts),
  }));
}

export interface OperatorCorrection {
  id: string;
  account_id: string;
  account_name: string;
  owls: number;
  reason: string;
  created_at: Date;
}

/** The operator key's corrections above the ceilings, newest first. */
export async function listOperatorCorrections(limit = 20): Promise<OperatorCorrection[]> {
  const rows = await rawQuery<Omit<OperatorCorrection, "owls"> & { owls_micro_usd: string }>(
    `SELECT s.id, s.account_id, c.display_name AS account_name, s.owls_micro_usd, s.reason, s.created_at
       FROM support_acts s JOIN contributors c ON c.id = s.account_id
      WHERE s.via = 'operator'
      ORDER BY s.created_at DESC, s.id
      LIMIT $1`,
    [Math.max(1, Math.min(100, limit))]
  );
  return rows.map(({ owls_micro_usd, ...r }) => ({ ...r, owls: microUsdToOwls(Number(owls_micro_usd)) }));
}
