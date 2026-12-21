/**
 * The work a run counts of itself (docs/run-log.md, "The work a run
 * counts"): arithmetic only, no database. The tool loop counts each turn's
 * calls into the run's trace (llm/client.ts), and the run's row is given the
 * result when it closes (trace-service.ts, sealAgentRun).
 */

/**
 * How much work a run was, as its row keeps it (agent_runs.work). Counted
 * from the run's own tool calls, never stated by the agent. `budget_micro_usd`
 * and `spent_micro_usd` are null for a run no lane gave a budget.
 */
export interface RunWork {
  budget_micro_usd: number | null;
  spent_micro_usd: number | null;
  /** Distinct documents a reading tool returned text of (DOCUMENT_TOOLS). */
  documents_opened: number;
  /** Web searches made. */
  searches: number;
  /** Petitions for more budget made, granted or not. */
  petitions: number;
}

export interface RunWorkTally {
  documents: Set<string>;
  searches: number;
  petitions: number;
  /** The pass's budget, held by reference: its ceiling and meter move as the run goes. */
  budget?: { microUsd: number; meter: { billedMicroUsd: number } };
}

/** The tools that open a document, and the input that says which. */
const DOCUMENT_TOOLS: Record<string, readonly string[]> = {
  read_page: ["url"],
  read_arxiv_source: ["arxiv_id", "id", "url"],
  get_source_document: ["source_id", "id"],
};
const SEARCH_TOOL = "web_search";
const PETITION_TOOL = "petition_mandate";

/** Whether a tool's output is a result and not a refusal or an error. */
function toolSucceeded(output: string): boolean {
  if (output.startsWith("Error: ")) return false;
  try {
    const parsed = JSON.parse(output) as { success?: boolean; ok?: boolean; error?: unknown } | null;
    return parsed?.success !== false && parsed?.ok !== false && parsed?.error == null;
  } catch {
    return true;
  }
}

/**
 * Count one turn's tool calls into the run's work. A document read in
 * several windows, or twice, is one document. `serverSearches` is the
 * searches the provider ran inside the turn, which pass through no tool
 * of ours.
 */
export function tallyRunWork(
  run: { work?: RunWorkTally },
  executed: ReadonlyArray<{ name: string; input: unknown; output: string }>,
  budget: RunWorkTally["budget"] | undefined,
  serverSearches = 0
): void {
  const work = (run.work ??= { documents: new Set(), searches: 0, petitions: 0 });
  if (budget) work.budget = budget;
  work.searches += serverSearches;
  for (const call of executed) {
    if (call.name === PETITION_TOOL) work.petitions++;
    if (!toolSucceeded(call.output)) continue;
    if (call.name === SEARCH_TOOL) work.searches++;
    const keys = DOCUMENT_TOOLS[call.name];
    if (!keys) continue;
    const input = (call.input ?? {}) as Record<string, unknown>;
    const which = keys.map((k) => input[k]).find((v) => typeof v === "string" && v.length > 0);
    if (typeof which === "string") work.documents.add(`${call.name}:${which.split("#")[0]}`);
  }
}

/** The run's work as its row keeps it; null for a run that called no tool and had no budget. */
export function runWorkOf(run: { work?: RunWorkTally }): RunWork | null {
  const work = run.work;
  if (!work) return null;
  return {
    budget_micro_usd: work.budget ? Math.round(work.budget.microUsd) : null,
    spent_micro_usd: work.budget ? Math.round(work.budget.meter.billedMicroUsd) : null,
    documents_opened: work.documents.size,
    searches: work.searches,
    petitions: work.petitions,
  };
}
