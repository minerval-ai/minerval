/**
 * The mandate that keeps a private graph (docs/private-graphs.md, "Keeping
 * a graph assessed").
 *
 * A label's upkeep is paid by the General mandate at that label
 * (allocation-policy-service.ts, getGeneralMandate): maintenance, sweeps,
 * the passes contributions wait on, and the Redactor's run at a gate. A
 * label of a deployment gets one from its administrators, out of owls the
 * deployment creates (standing-mandates.ts). A private graph's base label
 * gets one here, out of its owner's balance: the same kind of mandate, with
 * terms written for a graph, a steady pace its owner sets, and a lookout on
 * the graph everyone reads where this graph touches it.
 *
 * It is made the first time its owner puts owls in. Until then the graph's
 * upkeep waits: a source the owner files is read out of what its submission
 * holds, and nothing pays for what follows.
 *
 * The owner pays. A person funds their own graph. An organization's graph
 * is funded from the organization's balance by one of its admins, signed in
 * as themselves, as the Redactor's run at its gate is already charged
 * (release-service.ts, payForGateWork).
 */
import { rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { baseLabel, isOpenLabel } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import { getJobRemainingMicroUsd, topUpBudgetJob } from "./budget-job-service.js";
import { FUNDING_CALL_MAX_OWLS, microUsdToOwls } from "./owl.js";
import { describePace, parsePace, validatePace } from "./pace-service.js";
import { requireGraph } from "./private-graph-service.js";
import { createStandingMandate, type StandingMandate } from "./standing-mandates.js";

const REASON =
  "A private graph's upkeep mandate is at the graph's label and is paid from its owner's balance. The caller has checked that the actor is the graph's owner, or belongs to the graph for a read.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

/** The key a graph's upkeep mandate is stored under (mandate.seed_key). */
export const GRAPH_UPKEEP_KEY = "graph-upkeep";

/** The pace a graph's mandate starts at where its owner names none, in owls per rolling day. */
export const STARTING_OWLS_PER_DAY = 5;

export class GraphUpkeepError extends Error {
  constructor(
    public code: "NOT_THE_OWNER" | "BAD_AMOUNT" | "BAD_PACE" | "INSUFFICIENT_OWLS" | "NOT_STARTED" | "NOT_FUNDABLE",
    message: string,
    public statusCode = 422
  ) {
    super(message);
  }
}

/** Where the graph is kept, in the words of the mandate's terms. */
const beside = (): string => (isOpenLabel(baseLabel()) ? "the public graph" : "the graph every member here reads");

/**
 * The terms a graph's mandate starts with. They are what its owner approves
 * by funding it (constitution §VI.3); its Grantmaker writes the operating
 * policy from them. They say what the money is for and cite the
 * constitution for what belongs in the graph and what leaves it.
 */
export function graphUpkeepMandate(ownerName: string, owlsPerDay: number): StandingMandate {
  const there = beside();
  return {
    key: GRAPH_UPKEEP_KEY,
    title: `Keep ${ownerName}'s graph`,
    objective:
      `Keep this private graph sound and current for its owner (constitution §VIII.1, §VIII.5). Have the material its owner ` +
      `adds read, and what it yields matched, assessed and kept assessed at this label. Watch ${there} where this graph's ` +
      `nodes rest on it or sit beside it, and have reassessed here what a change there bears on (§VIII.4). The budget is ` +
      `its owner's own money, put in at a pace the owner set.`,
    scopeQuery: null,
    strategy:
      "First what its owner is waiting on: a source just added, a node with no judgment yet, a request or a message. " +
      "Then what changed under a judgment here, in this graph or in the graph it reads. Then the upkeep whose value is " +
      "spread across the graph: curation with a concrete concern and the consistency sweeps that are due. Commission " +
      "each piece of work whole, at what the costing skill shows it needs.",
    budgetOwls: 0,
    policy: "general",
    dailyBudgetOwls: owlsPerDay,
    skills: [],
    allocationPolicy: null,
    lookouts: [
      {
        title: `Changes in ${there} that bear on this graph`,
        brief:
          `Watch ${there} where this graph touches it: the nodes there that a node of this graph rests on, records a judgment ` +
          `beside, or was drawn from the same material as. When one of them changes (its verdict, its wording, its structure, ` +
          `a merge or a retraction), judge whether the change bears on what this graph holds, and where it does, have that ` +
          `reassessed at this label or tell this mandate's Grantmaker what you found. A change that bears on nothing here ` +
          `needs no act.`,
        heartbeatHours: 24,
        triggers: ["graph"],
        budgetOwls: 2,
        budgetGuidance:
          "A look that finds nothing costs little. Spend on a reassessment where a change there would move a judgment here, " +
          "at what the costing skill shows the pass needs.",
      },
    ],
  };
}

interface MandateRow {
  id: string;
  budget_job_id: string;
  status: string;
  job_status: string;
  budget_micro_usd: string;
  pace: unknown;
  title: string | null;
  objective: string | null;
  created_at: Date;
}

async function mandateOf(label: string): Promise<MandateRow | null> {
  const [row] = await rawQuery<MandateRow>(
    `SELECT g.id, g.budget_job_id, g.status, j.status AS job_status, j.budget_micro_usd, g.pace,
            g.mandate->>'title' AS title, g.mandate->>'objective' AS objective, g.created_at
       FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
      WHERE g.sensitivity_label = $1 AND g.is_platform AND g.policy = 'general'
        AND g.mandate->>'seed_key' = $2 AND g.status = 'active'
      ORDER BY g.created_at LIMIT 1`,
    [label, GRAPH_UPKEEP_KEY]
  );
  return row ?? null;
}

export interface GraphUpkeepView {
  graph_id: string;
  /** Whether the reader may put the owner's owls in: the person whose graph it is, or an admin of the organization whose it is. */
  you_pay: boolean;
  /** Whose balance pays: the graph's owner. */
  paid_by: { kind: "person" | "organization"; display_name: string };
  /** Why this graph can have no upkeep mandate here, where it cannot. */
  not_offered: string | null;
  /** The owner's balance, in owls, shown to those who may put it in. */
  your_balance_owls: number | null;
  starting_owls_per_day: number;
  mandate: {
    id: string;
    title: string | null;
    objective: string | null;
    /** `running`, or `paused_budget` where the money has run out. */
    state: string;
    in_words: string;
    put_in_owls: number;
    left_owls: number;
    owls_per_day: number | null;
    pace_in_words: string;
    started_at: string;
    lookouts: Array<{ id: string; title: string; status: string; budget_owls: number }>;
  } | null;
}

/**
 * Whether an account may put the owner's owls into the graph's mandate and
 * set its pace: the person whose graph it is, or an admin of the
 * organization whose it is, who spends from the whole of its balance as an
 * admin does everywhere (docs/organizations.md, "Spending").
 */
function mayPay(standing: { owner_kind: string; owner_id: string; administers: boolean }, accountId: string): boolean {
  return standing.owner_kind === "person" ? standing.owner_id === accountId : standing.administers;
}

/** A graph's upkeep as the people who belong to it are shown it. */
export async function graphUpkeep(graphId: string, accountId: string): Promise<GraphUpkeepView> {
  const standing = await requireGraph(graphId, accountId);
  const youPay = mayPay(standing, accountId);
  return asOwner(async () => {
    const [owner] = await rawQuery<{ display_name: string | null }>(`SELECT display_name FROM contributors WHERE id = $1`, [standing.owner_id]);
    const row = await mandateOf(standing.base_label);
    let balance: number | null = null;
    if (youPay) {
      const { getOwlBalanceMicroUsd } = await import("./owl-ledger-service.js");
      balance = microUsdToOwls(await getOwlBalanceMicroUsd(standing.owner_id));
    }
    const base: Omit<GraphUpkeepView, "mandate"> = {
      graph_id: graphId,
      you_pay: youPay,
      paid_by: { kind: standing.owner_kind === "organization" ? "organization" : "person", display_name: owner?.display_name?.trim() || "its owner" },
      not_offered: null,
      your_balance_owls: balance,
      starting_owls_per_day: STARTING_OWLS_PER_DAY,
    };
    if (!row) return { ...base, mandate: null };
    const pace = parsePace(row.pace);
    const left = await getJobRemainingMicroUsd(row.budget_job_id);
    const lookouts = await rawQuery<{ id: string; title: string; status: string }>(`SELECT id, title, status FROM lookouts WHERE grant_id = $1 ORDER BY created_at`, [row.id]);
    const { lookoutBudgetState } = await import("./lookout-budget-service.js");
    const shown = [];
    for (const l of lookouts) {
      const b = await lookoutBudgetState(l.id);
      shown.push({ id: l.id, title: l.title, status: l.status, budget_owls: microUsdToOwls(b.heldMicroUsd + b.outMicroUsd) });
    }
    const empty = row.job_status !== "running" || left <= 0;
    return {
      ...base,
      mandate: {
        id: row.id,
        title: row.title,
        objective: row.objective,
        state: row.job_status,
        in_words: empty
          ? "Out of money. The graph's upkeep waits until more is put in."
          : "Running. Its Grantmaker decides what each owl is spent on, within the pace.",
        put_in_owls: microUsdToOwls(Number(row.budget_micro_usd)),
        left_owls: microUsdToOwls(left),
        owls_per_day: pace.kind === "steady" && pace.period_hours === 24 ? pace.owls : null,
        pace_in_words: describePace(pace),
        started_at: row.created_at.toISOString(),
        lookouts: shown,
      },
    };
  });
}

function paceFor(owlsPerDay: number): { kind: "steady"; owls: number; period_hours: number; reason: string } {
  const checked = validatePace({ kind: "steady", owls: owlsPerDay, period_hours: 24 });
  if (!checked.ok || !(owlsPerDay <= FUNDING_CALL_MAX_OWLS)) {
    throw new GraphUpkeepError("BAD_PACE", `Give the pace as owls per day, above zero and at most ${FUNDING_CALL_MAX_OWLS}.`);
  }
  return { kind: "steady", owls: owlsPerDay, period_hours: 24, reason: "the pace the graph's owner set" };
}

async function logged(graphId: string, actorId: string, action: string, detail: Record<string, string | null>): Promise<void> {
  await rawQuery(`INSERT INTO administrative_events (action, actor_id, detail, graph_id) VALUES ($1, $2, $3::jsonb, $4)`, [action, actorId, JSON.stringify(detail), graphId]);
}

/** The lookouts the terms name: made where missing, and given their budget where the mandate has room and they hold none. */
async function standUpLookouts(m: StandingMandate, grantId: string): Promise<void> {
  const { createLookout } = await import("./lookout-service.js");
  const { lookoutBudgetState, setLookoutBudget } = await import("./lookout-budget-service.js");
  for (const l of m.lookouts ?? []) {
    let [row] = await rawQuery<{ id: string }>(`SELECT id FROM lookouts WHERE grant_id = $1 AND title = $2`, [grantId, l.title]);
    if (!row) {
      const made = await createLookout({ grantId, title: l.title, brief: l.brief, heartbeatHours: l.heartbeatHours, triggers: l.triggers, budgetGuidance: l.budgetGuidance, createdBy: "platform" });
      if (!made.ok) {
        console.error(`[graph-upkeep] the lookout "${l.title}" was not made: ${made.message}`);
        continue;
      }
      row = { id: made.lookoutId };
    }
    const held = await lookoutBudgetState(row.id);
    if (held.heldMicroUsd + held.outMicroUsd > 0) continue;
    const set = await setLookoutBudget({ lookoutId: row.id, totalMicroUsd: Math.round(l.budgetOwls * 1_000_000), reason: `The budget put in the charge of the lookout "${l.title}" when the graph's mandate was funded.` });
    // Short of room (a small first amount, a pace already used today), it is tried again the next time owls are put in.
    if (!set.ok) console.error(`[graph-upkeep] the lookout "${l.title}" has no budget yet: ${set.message}`);
  }
}

/**
 * Put owls from the owner's balance into the graph's upkeep mandate, making
 * the mandate the first time. `owlsPerDay` sets the pace; left out, a new
 * mandate starts at STARTING_OWLS_PER_DAY and one that exists keeps its own.
 * The money is the owner's: a person funds their own graph, and an admin of
 * an organization funds its graph from the organization's balance.
 */
export async function fundGraphUpkeep(input: { graphId: string; actorId: string; owls: number; owlsPerDay?: number }): Promise<GraphUpkeepView> {
  const standing = await requireGraph(input.graphId, input.actorId, "administer");
  if (!mayPay(standing, input.actorId)) throw new GraphUpkeepError("NOT_THE_OWNER", "The graph's owner funds its upkeep, from their own balance.", 403);
  const payer = standing.owner_id;
  const organizations = standing.owner_kind === "organization";
  if (!Number.isFinite(input.owls) || input.owls <= 0 || input.owls > FUNDING_CALL_MAX_OWLS) {
    throw new GraphUpkeepError("BAD_AMOUNT", `Give the amount in owls, above zero and at most ${FUNDING_CALL_MAX_OWLS} at a time.`);
  }
  const pace = input.owlsPerDay === undefined ? null : paceFor(input.owlsPerDay);
  await asOwner(async () => {
    const { getOwlBalanceMicroUsd } = await import("./owl-ledger-service.js");
    if (microUsdToOwls(await getOwlBalanceMicroUsd(payer)) < input.owls) {
      throw new GraphUpkeepError("INSUFFICIENT_OWLS", `${organizations ? "The organization's" : "Your"} balance does not cover that amount. Nothing was put in.`);
    }
    const [owner] = await rawQuery<{ display_name: string | null }>(`SELECT display_name FROM contributors WHERE id = $1`, [payer]);
    const terms = graphUpkeepMandate(owner?.display_name?.trim() || "its owner", pace?.owls ?? STARTING_OWLS_PER_DAY);
    await runAtLabel(standing.base_label, "funding a private graph's upkeep mandate", async () => {
      let row = await mandateOf(standing.base_label);
      const made = !row;
      if (!row) {
        await createStandingMandate({
          mandate: terms,
          funderId: payer,
          budgetReason: "admin_adjust",
          note: "This graph's own mandate, funded by its owner. Its Grantmaker writes its operating policy from these terms.",
          firstInTransaction: async (tx) => {
            // One at a time for a graph, and one mandate for it.
            await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`graph-upkeep:${input.graphId}`]);
            const [has] = await tx.query<{ id: string }>(
              `SELECT id FROM grants WHERE sensitivity_label = $1 AND is_platform AND policy = 'general' AND status = 'active' AND mandate->>'seed_key' = $2`,
              [standing.base_label, GRAPH_UPKEEP_KEY]
            );
            if (has) throw new GraphUpkeepError("NOT_FUNDABLE", "The graph's mandate was being set up by another request. Try again.", 409);
          },
        });
        row = (await mandateOf(standing.base_label))!;
        // "This label has no General mandate" is kept for a while by its readers; it has one now.
        (await import("./allocation-policy-service.js")).resetAllocationPolicyCache();
        await rawQuery(`UPDATE grants SET pace = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify(paceFor(terms.dailyBudgetOwls))]);
      } else if (pace) {
        await rawQuery(`UPDATE grants SET pace = $2::jsonb, updated_at = now() WHERE id = $1`, [row.id, JSON.stringify(pace)]);
      }
      const topped = await topUpBudgetJob({ jobId: row.budget_job_id, userId: payer, owls: input.owls });
      if (!topped.ok) {
        throw new GraphUpkeepError(topped.code === "INSUFFICIENT_OWLS" ? "INSUFFICIENT_OWLS" : "NOT_FUNDABLE", topped.message, topped.code === "INSUFFICIENT_OWLS" ? 422 : 409);
      }
      await standUpLookouts(terms, row.id);
      await logged(input.graphId, input.actorId, made ? "graph_upkeep_started" : "graph_upkeep_funded", {
        owls: String(input.owls),
        owls_per_day: pace ? String(pace.owls) : made ? String(terms.dailyBudgetOwls) : null,
      });
    });
  });
  return graphUpkeep(input.graphId, input.actorId);
}

/** Set the pace of a graph's upkeep mandate: how many owls it may commit in a rolling day. */
export async function setGraphUpkeepPace(input: { graphId: string; actorId: string; owlsPerDay: number }): Promise<GraphUpkeepView> {
  const standing = await requireGraph(input.graphId, input.actorId, "administer");
  if (!mayPay(standing, input.actorId)) {
    throw new GraphUpkeepError("NOT_THE_OWNER", "The graph's owner sets the pace of its upkeep.", 403);
  }
  const pace = paceFor(input.owlsPerDay);
  await asOwner(async () => {
    const row = await mandateOf(standing.base_label);
    if (!row) throw new GraphUpkeepError("NOT_STARTED", "This graph has no upkeep mandate yet. It is made the first time owls are put in.", 409);
    await rawQuery(`UPDATE grants SET pace = $2::jsonb, updated_at = now() WHERE id = $1`, [row.id, JSON.stringify(pace)]);
    await logged(input.graphId, input.actorId, "graph_upkeep_pace_set", { owls_per_day: String(pace.owls) });
  });
  return graphUpkeep(input.graphId, input.actorId);
}
