/**
 * Operator control of the whole-graph map's layout (docs/graph-view.md).
 * No model is called.
 *
 *   npx tsx scripts/graph-layout.ts status
 *       The layout version, how many nodes have a place, how many wait.
 *   npx tsx scripts/graph-layout.ts relayout [--seed=N]
 *       Lay the graph out afresh, then place every other node. Every
 *       reader's map changes, so do this rarely: when the places made one
 *       at a time have drifted from what a fresh layout would give.
 *   npx tsx scripts/graph-layout.ts place
 *       Place every node waiting for a place now, instead of waiting for
 *       the worker.
 */
import "../src/load-env.js";
import { rawQuery, closeDb } from "../src/db/client.js";
import { withSystemClearance } from "../src/db/clearance.js";
import { graphLayoutTick, layOutGraph } from "../src/services/graph-layout-service.js";

const REASON = "The operator reads the map's layout at every label: counts only.";

async function status(): Promise<void> {
  const [row] = await withSystemClearance(REASON, () =>
    rawQuery<{ version: number | null; placed: number; waiting: number }>(
      `SELECT (SELECT max(layout_version) FROM graph_positions) AS version,
              (SELECT count(*)::int FROM graph_positions) AS placed,
              (SELECT count(*)::int FROM claims c
                WHERE c.state = 'active' AND c.merged_into IS NULL AND c.embedding IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM graph_positions p WHERE p.node_id = c.id)) AS waiting`
    )
  );
  console.log(`layout version ${row?.version ?? "none"}: ${row?.placed ?? 0} placed, ${row?.waiting ?? 0} waiting`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const seedArg = rest.find((a) => a.startsWith("--seed="));
  switch (command) {
    case "status":
      await status();
      break;
    case "relayout": {
      const seed = seedArg ? Number(seedArg.slice("--seed=".length)) : undefined;
      const { version, laidOut } = await layOutGraph({ seed });
      console.log(`laid out ${laidOut} nodes as version ${version}`);
      const { placed } = await graphLayoutTick();
      console.log(`placed ${placed} more among them`);
      break;
    }
    case "place": {
      const { laidOut, placed } = await graphLayoutTick();
      console.log(`laid out ${laidOut}, placed ${placed}`);
      break;
    }
    default:
      console.log("usage: graph-layout.ts status | relayout [--seed=N] | place");
      process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
