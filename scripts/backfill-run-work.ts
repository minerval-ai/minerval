/**
 * Fill in agent_runs.work for the runs that wrote an assessment before runs
 * kept their own counts (migration 0249; services/run-work.ts),
 * so a card or a line of claims can say how much work stands behind those
 * assessments too (services/assessment-work-service.ts).
 *
 * Read from what each run already holds: its tool_results steps give the
 * documents opened, the web searches and the petitions, counted exactly as a
 * live run counts them (tallyRunWork); its llm_usage rows give what it
 * spent. The budget such a run was given was never stored on it, so
 * `budget_micro_usd` stays null: those assessments show what was spent, not
 * of how much. A run whose steps were not kept (TRACE_LEVEL was off) is left
 * as it is.
 *
 * Costs no model spend. Safe to run twice: it reads only runs whose `work`
 * is null.
 *
 *   npx tsx scripts/backfill-run-work.ts            # dry run: counts only
 *   npx tsx scripts/backfill-run-work.ts --confirm  # write
 */
import "../src/load-env.js";
import { rawQuery, closeDb } from "../src/db/client.js";
import { withSystemClearance } from "../src/db/clearance.js";
import { tallyRunWork, runWorkOf, type RunWorkTally } from "../src/services/run-work.js";

const BATCH = 200;

/** The web searches the provider ran inside an assistant step, wherever its blocks sit. */
function serverSearches(content: unknown): number {
  const blocks = Array.isArray(content)
    ? content
    : Array.isArray((content as { content?: unknown } | null)?.content)
      ? ((content as { content: unknown[] }).content)
      : [];
  return blocks.filter(
    (b) => (b as { type?: string; name?: string } | null)?.type === "server_tool_use" && (b as { name?: string }).name === "web_search"
  ).length;
}

async function main(): Promise<void> {
  const confirm = process.argv.includes("--confirm");
  let written = 0;
  let withoutSteps = 0;
  const seen = new Set<string>();

  for (;;) {
    const runs = await rawQuery<{ id: string }>(
      `SELECT r.id
         FROM agent_runs r
        WHERE r.work IS NULL AND r.finished_at IS NOT NULL
          AND EXISTS (SELECT 1 FROM assessments a WHERE a.run_id = r.id)
          AND NOT (r.id = ANY($1::uuid[]))
        ORDER BY r.started_at
        LIMIT ${BATCH}`,
      [[...seen]]
    );
    if (runs.length === 0) break;

    for (const run of runs) {
      seen.add(run.id);
      const steps = await rawQuery<{ kind: string; content: unknown }>(
        `SELECT kind, content FROM agent_steps WHERE run_id = $1 ORDER BY seq`,
        [run.id]
      );
      if (steps.length === 0) {
        withoutSteps++;
        continue;
      }
      const tally: { work?: RunWorkTally } = {};
      for (const step of steps) {
        if (step.kind === "tool_results" && Array.isArray(step.content)) {
          tallyRunWork(tally, step.content as Array<{ name: string; input: unknown; output: string }>, undefined);
        } else if (step.kind === "assistant") {
          tallyRunWork(tally, [], undefined, serverSearches(step.content));
        }
      }
      const spent = await rawQuery<{ spent: string | null }>(
        `SELECT sum(cost_micro_usd)::text AS spent FROM llm_usage WHERE run_id = $1`,
        [run.id]
      );
      const work = {
        ...(runWorkOf(tally) ?? { documents_opened: 0, searches: 0, petitions: 0 }),
        budget_micro_usd: null,
        spent_micro_usd: spent[0]?.spent == null ? null : Number(spent[0].spent),
      };
      if (confirm) {
        await rawQuery(`UPDATE agent_runs SET work = $2::jsonb WHERE id = $1 AND work IS NULL`, [run.id, JSON.stringify(work)]);
      }
      written++;
    }
    console.log(`${seen.size} runs read...`);
  }

  console.log(
    `${confirm ? "Wrote" : "Would write"} the work of ${written} runs. ` +
      `${withoutSteps} runs kept no steps and were left as they are.` +
      (confirm ? "" : " Pass --confirm to write.")
  );
}

withSystemClearance("Filling in runs' work counts reads and writes runs at every label; it shows nothing to anyone.", main)
  .then(() => closeDb())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
