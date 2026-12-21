/**
 * How much work stands behind a claim's assessment in force, for the places
 * that show a claim in a line or a card.
 *
 * A status alone does not say whether a pass read eleven documents on eight
 * owls or one abstract on half an owl. The run that wrote an assessment
 * keeps its own counts (agent_runs.work, services/run-work.ts), and this
 * reads them beside the claim's credence, in one query however many nodes
 * are asked for. Counts only: what was read, and what the Steward made of
 * it, are the claim page's and the run's.
 */
import { rawQuery } from "../db/client.js";
import { microUsdToOwls } from "./owl.js";
import type { RunWork } from "./run-work.js";

export interface AssessmentWork {
  /** What the pass spent, in owls; null where the run had no budget set. */
  spent_owls: number | null;
  /** The budget the pass was given, in owls, as it stood when the run closed; null where none was set. */
  budget_owls: number | null;
  /** Whether the pass spent its whole budget. */
  spent_all: boolean;
  documents_opened: number;
  searches: number;
  petitions: number;
}

/** What a read's schema says of the two fields. */
export const ASSESSMENT_CREDENCE_DESCRIPTION =
  "The probability the claim is true as the assessment in force states it (§IV.2), 0..1. Null when the claim is " +
  "unassessed, when its assessment states none, and for a node that is not a claim.";
export const ASSESSMENT_WORK_DESCRIPTION =
  "How much work the pass that wrote the assessment in force was, counted from its run's own tool calls: " +
  "`spent_owls` of `budget_owls` (both null where the run had no budget set), `spent_all` (it spent the whole " +
  "budget), `documents_opened` (distinct documents a reading tool returned text of), `searches` (web searches) " +
  "and `petitions` (requests for more budget, granted or not). Null when the claim is unassessed, for a node " +
  "that is not a claim, and for an assessment whose run kept no count (one from before runs kept them, or " +
  "written outside a run).";

/** The JSON schema of `assessment_work`, for a route's response. */
export const ASSESSMENT_WORK_JSON_SCHEMA = {
  type: "object",
  nullable: true,
  description: ASSESSMENT_WORK_DESCRIPTION,
  properties: {
    spent_owls: { type: "number", nullable: true },
    budget_owls: { type: "number", nullable: true },
    spent_all: { type: "boolean" },
    documents_opened: { type: "integer" },
    searches: { type: "integer" },
    petitions: { type: "integer" },
  },
} as const;

export function toAssessmentWork(work: RunWork | null | undefined): AssessmentWork | null {
  if (!work || typeof work !== "object") return null;
  const budget = work.budget_micro_usd;
  const spent = work.spent_micro_usd;
  return {
    spent_owls: spent == null ? null : microUsdToOwls(spent),
    budget_owls: budget == null ? null : microUsdToOwls(budget),
    spent_all: budget != null && spent != null && budget > 0 && spent >= budget,
    documents_opened: Number(work.documents_opened) || 0,
    searches: Number(work.searches) || 0,
    petitions: Number(work.petitions) || 0,
  };
}

/**
 * Set `assessment_credence` and `assessment_work` on each row, from its node's
 * assessment in force: both null where there is none. Rows are changed in
 * place and returned. A read failure leaves both null on every row: the
 * list is still the list.
 */
export async function attachAssessmentWork<T extends object>(
  rows: readonly T[],
  idOf: (row: T) => string | null | undefined
): Promise<readonly T[]> {
  if (rows.length === 0) return rows;
  const ids = [...new Set(rows.map(idOf).filter((id): id is string => typeof id === "string"))];
  let found: Array<{ claim_id: string; claim_credence: number | null; work: RunWork | null }> = [];
  try {
    const read = await rawQuery<(typeof found)[number]>(
      `SELECT DISTINCT ON (a.claim_id) a.claim_id, a.claim_credence, r.work
         FROM assessments_in_force a
         LEFT JOIN agent_runs r ON r.id = a.run_id
        WHERE a.claim_id = ANY($1::uuid[])
        ORDER BY a.claim_id, a.assessed_at DESC`,
      [ids]
    );
    if (Array.isArray(read)) found = read.filter((f) => typeof f?.claim_id === "string");
  } catch (err) {
    console.warn("[assessment-work] reading credence and work failed:", err instanceof Error ? err.message : err);
  }
  const byId = new Map(found.map((f) => [f.claim_id.toLowerCase(), f]));
  for (const row of rows) {
    const f = byId.get((idOf(row) ?? "").toLowerCase());
    Object.assign(row, {
      assessment_credence: f?.claim_credence ?? null,
      assessment_work: toAssessmentWork(f?.work),
    });
  }
  return rows;
}
