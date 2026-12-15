/**
 * Starting budgets for the lookouts posted before lookouts held budgets
 * (migration 0239_lookout_budgets; docs/allocation.md, "A lookout's
 * budget").
 *
 * Until then a lookout's poster paid for its runs one at a time: a mandate
 * from its escrow, a node from its fund. Now a lookout's budget pays for its
 * runs and what they buy, and a lookout whose budget cannot pay for a run
 * pauses. Each lookout the migration marked (budget_seed_pending) is given,
 * once, a starting budget of about two weeks of runs at its cadence at the
 * run cap, moved from the money its poster paid its runs from (the node's
 * fund, each share keeping its funder, or the mandate's escrow within its
 * pace), capped by what that holds. That continues the poster's own choice
 * to pay for the watch. One the source cannot cover a run for is paused, and
 * one its poster had paused is left without money. Every poster is told, in
 * one note, what was done for each of its lookouts and how to change it.
 *
 * Run on the executor's tick, before lookouts' runs are paid for, so a
 * marked lookout is never paused for want of a budget before it is seeded.
 * Not SQL in the migration: the run cap is a setting, and the move goes
 * through the commission path, which keeps funders and the pace.
 */
import { rawQuery } from "../db/client.js";
import { runAtLabel } from "../llm/usage-context.js";
import { workLabelFor } from "../labels.js";
import { NODE_FUND_GROUP } from "./node-fund-group.js";
import { microUsdToOwls } from "./owl.js";
import { addToLookoutBudget, LOOKOUT_BUDGET_COMMISSIONER } from "./lookout-budget-service.js";
import { lookoutRunCostMicroUsd, lookoutRunFloorMicroUsd } from "./lookout-service.js";

/** How many days of runs a starting budget is sized to. */
export const SEED_DAYS = 14;

/**
 * Runs in SEED_DAYS at a lookout's heartbeat. A lookout with no heartbeat
 * runs on its triggers alone, and is sized at one run a day.
 */
export function seedRuns(heartbeatHours: number): number {
  return heartbeatHours > 0 ? Math.ceil((SEED_DAYS * 24) / heartbeatHours) : SEED_DAYS;
}

/** About how many days `budgetMicroUsd` lasts at a lookout's cadence if every run costs the cap. */
export function seedDaysLasting(budgetMicroUsd: number, heartbeatHours: number, capMicroUsd: number): number {
  const runs = Math.floor(budgetMicroUsd / capMicroUsd);
  return heartbeatHours > 0 ? Math.floor((runs * heartbeatHours) / 24) : runs;
}

interface SeedRow {
  id: string;
  grant_id: string | null;
  node_id: string | null;
  title: string;
  status: string;
  paused_for_fund: boolean;
  heartbeat_hours: number;
  sensitivity_label: string;
  owner_active: boolean;
}

const owls = (micro: number) => microUsdToOwls(Math.max(0, micro));

/**
 * Seed the marked lookouts' budgets and tell their posters. Each lookout is
 * unmarked before its money moves, so it is seeded at most once. Returns how
 * many lookouts were taken up.
 */
export async function seedLookoutBudgets(): Promise<number> {
  const rows = await rawQuery<SeedRow>(
    `SELECT l.id, l.grant_id, l.node_id, l.title, l.status, l.paused_for_fund, l.heartbeat_hours, l.sensitivity_label,
            COALESCE(g.status = 'active', n.state = 'active', false) AS owner_active
       FROM lookouts l
       LEFT JOIN grants g ON g.id = l.grant_id
       LEFT JOIN claims n ON n.id = l.node_id
      WHERE l.budget_seed_pending
      ORDER BY l.created_at
      LIMIT 200`
  );
  if (rows.length === 0) return 0;
  const cap = lookoutRunCostMicroUsd();
  const floor = lookoutRunFloorMicroUsd();
  // One note per poster and label: what was done for each of its lookouts.
  const notes = new Map<string, { row: SeedRow; lines: string[] }>();
  let taken = 0;
  for (const l of rows) {
    const [claimed] = await rawQuery<{ id: string }>(
      `UPDATE lookouts SET budget_seed_pending = false WHERE id = $1 AND budget_seed_pending RETURNING id`,
      [l.id]
    );
    if (!claimed) continue;
    taken++;
    // Retired, or its poster gone: nothing to pay for and nobody to tell.
    if (l.status === "retired" || !l.owner_active) continue;
    const source = l.node_id ? "this node's fund" : "the mandate's escrow";
    const cadence =
      l.heartbeat_hours > 0 ? `a run every ${l.heartbeat_hours}h` : "no heartbeat (counted as one run a day)";
    let line: string;
    if (l.status === "paused" && !l.paused_for_fund) {
      line =
        `"${l.title}" (${l.id}): you had paused it, so no money was moved. If you resume it, give it a budget ` +
        `with update_lookout budget_owls.`;
    } else {
      const target = seedRuns(l.heartbeat_hours) * cap;
      const available = await availableFrom(l);
      const amount = Math.floor(Math.min(target, available));
      const moved =
        amount >= floor
          ? await runAtLabel(l.sensitivity_label, `lookout ${l.id}`, () =>
              addToLookoutBudget({
                lookoutId: l.id,
                amountMicroUsd: amount,
                reason: `A starting budget for the lookout "${l.title}", about ${SEED_DAYS} days of its runs, from the money that paid for them run by run.`,
              })
            ).catch((err: unknown) => ({ ok: false as const, code: "ERROR", message: err instanceof Error ? err.message : String(err) }))
          : null;
      if (moved?.ok) {
        const days = seedDaysLasting(moved.movedMicroUsd, l.heartbeat_hours, cap);
        line =
          `"${l.title}" (${l.id}): ${owls(moved.movedMicroUsd)} owls moved from ${source} into its budget` +
          (moved.movedMicroUsd < target
            ? ` (two weeks of runs at the cap would be ${owls(target)} owls; ${source} had no more room)`
            : "") +
          `. At ${cadence}, that lasts about ${days} day${days === 1 ? "" : "s"} if every run costs the cap, before anything it commissions.`;
      } else {
        await rawQuery(
          `UPDATE lookouts SET status = 'paused', paused_for_fund = true, updated_at = now()
            WHERE id = $1 AND status = 'active'`,
          [l.id]
        );
        line =
          `"${l.title}" (${l.id}): paused, and no money was moved: ${source} had room for ${owls(available)} owls, ` +
          `less than a run needs (${owls(floor)})` +
          (moved && !moved.ok ? ` (${moved.message})` : "") +
          `. It resumes on its own once you give it a budget.`;
      }
    }
    const key = `${l.grant_id ?? l.node_id}|${l.sensitivity_label}`;
    const note = notes.get(key) ?? { row: l, lines: [] };
    note.lines.push(`- ${line}`);
    notes.set(key, note);
  }
  for (const { row, lines } of notes.values()) {
    const source = row.node_id ? "this node's fund" : "the mandate's escrow";
    const body =
      `Lookouts now hold a budget of their own, which pays for their runs and for whatever they commission; a ` +
      `lookout whose budget cannot pay for a run pauses until it can. Until now ${source} paid for your lookouts' ` +
      `runs one at a time, so each was given a starting budget from it, sized to about ${SEED_DAYS} days of runs ` +
      `at its cadence at the run cap (${owls(cap)} owls a run) and capped by what ${source} had room for:\n` +
      lines.join("\n") +
      `\nupdate_lookout budget_owls raises or lowers a lookout's budget (0 gives all of it back where it came ` +
      `from), budget_guidance says how you want it spent, and status retired retires the lookout and gives its ` +
      `budget back.`;
    await runAtLabel(row.sensitivity_label, `lookout ${row.id}`, async () => {
      if (row.node_id) {
        const { postMessage } = await import("./inbox-service.js");
        await postMessage({ nodeId: row.node_id, trigger: "lookout_flag", sender: { kind: "system" }, body });
      } else if (row.grant_id) {
        const { raiseToMandate } = await import("./mandate-inbox-service.js");
        await raiseToMandate({ grantId: row.grant_id, kind: "notice", source: "the system", summary: body });
      }
    }).catch((err: unknown) =>
      console.warn(`[lookouts] telling a poster of its lookouts' budgets failed: ${err instanceof Error ? err.message : String(err)}`)
    );
  }
  return taken;
}

/** What the money a lookout's runs were paid from has room for now. */
async function availableFrom(l: SeedRow): Promise<number> {
  if (l.node_id) {
    const { fundGroupLeftMicroUsd } = await import("./node-fund-service.js");
    return fundGroupLeftMicroUsd(NODE_FUND_GROUP(l.node_id, workLabelFor(l.sensitivity_label)));
  }
  const { paceRoom, committerFor } = await import("./pace-service.js");
  const room = await paceRoom(l.grant_id!, committerFor(LOOKOUT_BUDGET_COMMISSIONER));
  return room ? Math.max(0, room.availableMicroUsd) : 0;
}
