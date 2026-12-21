/**
 * The standing mandate a deployment sets up for itself: General
 * (constitution §VI.3; docs/allocation.md, "Platform mandates").
 *
 * General pays for the upkeep whose value is spread across the whole graph,
 * the audits of the graph's decisions among it, and never for an audit
 * whose subject is itself. Every deployment needs one, because no agent
 * work runs except by allocation, and the allocation engine finds it by
 * what it is (`is_platform` and policy 'general'). A separate Governance
 * mandate once paid for the audits; it was folded into General (#976), and
 * nothing is routed to a row that still carries policy 'governance'.
 *
 * Two paths create it, from the one definition here:
 *
 *  - On the public graph, scripts/seed-platform-mandates.ts, run with the
 *    database's credentials, with Minerval's money bought at cost.
 *  - In a members-only deployment, an administrator, through
 *    POST /standing-mandates/:key (routes/owls.ts), with no script and no
 *    operator key. Where the deployment creates its own owls the budget is
 *    created with the mandate, and the act is logged; where owls are sold
 *    the mandate starts with none and is funded from a balance like any
 *    mandate.
 *
 * The text is the same in both, except for the sentences that say whose
 * mandate it is and whose money is behind it. On the public graph that is
 * Minerval. Anywhere else it is the organization that runs the deployment,
 * and saying "Minerval" there would be false.
 *
 * What label these mandates work at is not decided here. The rows are
 * written with the columns' defaults; when mandates carry a label, it is
 * given where createStandingMandate inserts the budget job and the grant.
 */
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { currentLabel } from "../llm/usage-context.js";
import { owlsToMicroUsd } from "./owl.js";

/** Whose standing mandate the text speaks of: Minerval's on the public graph, the deployment's own elsewhere. */
export type StandingMandateOwner = "minerval" | "deployment";

const WHOSE: Record<StandingMandateOwner, { general: string }> = {
  minerval: {
    general:
      "This is Minerval's own standing mandate: its " +
      "budget is the money the platform puts into the graph's upkeep,",
  },
  deployment: {
    general:
      "This is the deployment's own standing mandate: its " +
      "budget is what the organization that runs it puts into the graph's upkeep,",
  },
};

export interface StandingMandate {
  key: string;
  title: string;
  /** Titles the row may still carry from before a rename, for finding it. */
  previousTitles?: string[];
  objective: string;
  scopeQuery: string | null;
  strategy: string;
  budgetOwls: number;
  policy: "general" | "cover";
  /** A steady pace of this many owls per rolling 24 hours; 0 is as needed. */
  dailyBudgetOwls: number;
  /** The mandate's domain skills (grants.skills); none for the General mandate. */
  skills: string[];
  /** Policy keys the mandate overlays on the shared defaults, if any. */
  allocationPolicy: Record<string, number> | null;
  /**
   * The operating policy its program officers start from, in prose
   * (operating-policy-service.ts). The Grantmaker revises it from then on;
   * the seed never overwrites one it has written.
   */
  operatingPolicy?: {
    mission?: string;
    priorities?: string;
    budgets?: string;
    petitions?: string;
    delegation?: string;
    /** The Grantmaker's direction for now; seeds leave it to the Grantmaker. */
    current?: string;
    officer_limit_owls?: number;
    officer_limit_reason?: string;
    review_pass_owls?: number;
    review_pass_reason?: string;
  };
  /** Lookouts it stands up at creation (lookout-service.ts, createLookout). */
  lookouts?: Array<{
    title: string;
    brief: string;
    heartbeatHours: number;
    triggers: string[];
    /**
     * The budget put in its charge from the mandate's escrow when it is
     * stood up (lookout-budget-service.ts), which pays for its runs and what
     * they commission. A lookout with none does not run.
     */
    budgetOwls: number;
    budgetGuidance: string;
  }>;
  /** The longer sections a mandate page carries beyond objective and strategy. */
  sections?: {
    scope?: string;
    prize_policy?: string;
    attempt_policy?: string;
    refusals?: string;
    disclosure?: string;
  };
}

/** The key the General mandate is stored under (mandate.seed_key). */
export const GENERAL_MANDATE_KEY = "general-assessment";

/** The pace a seeded figure stands for: steady per rolling day, or as needed at 0. */
export function steadyPerDay(
  owlsPerDay: number
): { kind: "steady"; owls: number; period_hours: number; reason: string } | { kind: "as_needed" } {
  return owlsPerDay > 0
    ? { kind: "steady", owls: owlsPerDay, period_hours: 24, reason: "the platform's upkeep, spread evenly" }
    : { kind: "as_needed" };
}

/**
 * The standing mandates, worded for whose they are: the General mandate,
 * and no other since Governance was folded into it. The "minerval" wording
 * is the public graph's, character for character as the seed writes it.
 */
export function standingMandates(owner: StandingMandateOwner): StandingMandate[] {
  const whose = WHOSE[owner];
  return [
    {
      key: "general-assessment",
      title: "General maintenance",
      previousTitles: ["General assessment"],
      objective:
        `Keep the graph sound. ${whose.general} and ` +
        "it buys the work whose value is spread across the whole graph and " +
        "which no topical funder would buy for its own region: consistency " +
        "sweeps, curation, audits, work someone is waiting on, and fresh " +
        "passes where something a published verdict rests on has changed. " +
        "It does not pay to extend coverage. First assessments are for the " +
        "mandates and readers who care about those claims, with one " +
        "exception: an unassessed premise that a published verdict already " +
        "rests on, which is a defect in what the graph already says.",
      scopeQuery: null,
      strategy:
        "Fund the upkeep first, every day: the consistency sweeps that are " +
        "due, every curation with a concrete concern, the audits that come " +
        "here, and the requests and messages someone is waiting on. Then " +
        "reassess where something changed under a verdict, and assess the " +
        "unassessed premises of published verdicts. Leave new coverage to " +
        "the mandates whose scope it is. Commission each piece of work " +
        "whole, at what the costing skill shows it needs to be done properly, " +
        "and let the agents doing it petition when it needs more.",
      operatingPolicy: {
        mission:
          "Keep the graph sound: coherent, free of duplicates and conflations, " +
          "honestly governed, and current where something under a verdict " +
          "has changed. This mandate pays for upkeep whose value is spread " +
          "across the whole graph, which no topical funder buys. It does not " +
          "pay to extend coverage: a first assessment of a new claim, however " +
          "important, is for a mandate whose scope it is or a reader who " +
          "wants it, unless a published verdict already rests on that claim.",
        priorities:
          "These are standing orders: fund each one whenever it appears and " +
          "the day has room, in this order.\n" +
          "1. Curation. Commission every curation whose concern names " +
          "something concrete: a duplicate or counterpart, a conflation of " +
          "two claims, a wrong kind, a broken or missing link, a split. A " +
          "Steward's escalation and a consistency sweep's request are concrete " +
          "by default. A reconcile candidate is worth it at similarity 0.95 " +
          "or more, or where either claim has dependents. Decline only a " +
          "curation whose concern names nothing, and say so in the reason.\n" +
          "2. Audits. Every audit the system raises comes here. Fund them " +
          "all; decline only one that duplicates an audit open or finished in " +
          "the last week, and name it. If the day cannot cover them all, take " +
          "prize acceptances and bad-faith flags first (real money or a " +
          "contributor's standing turns on them), then arbitration overturns " +
          "and suspensions, then anomalies the monitors raised, then periodic " +
          "sweeps; an audit that has waited more than a week moves up a rank. " +
          "Audit buys scrutiny, never a conclusion.\n" +
          "3. Consistency flags. The pass a flag asks for, when its expected " +
          "gain is 0.3 or more, or the primary has dependents or importance " +
          "0.5 or more.\n" +
          "4. Waiting work: a request the graph's own agents can meet, and a " +
          "message on a node that no pass has read in more than a day.\n" +
          "5. Reassessment driven by change: a premise changed status, a " +
          "source was retracted, a contribution was accepted. Age alone is " +
          "not a reason this mandate pays for.\n" +
          "6. An unassessed premise that a published verdict rests on, where " +
          "the parent's importance is 0.35 or more.\n" +
          "Decline, with the reason, a first assessment of a node no " +
          "published verdict rests on: say it is for a topical mandate or a " +
          "reader. Do not back a row someone already commissioned, and never " +
          "both variants of one row. Consistency sweeps are not yours to " +
          "decide: the mandate funds the due ones itself from the day, as it " +
          "funds its own review passes.",
        budgets:
          "Set each budget at what the work needs to be done properly, worked " +
          "out as the costing skill says; what a run does not spend comes back.\n" +
          "- Curate: 4 owls. Audit: 0.75. A request: its quote, or the " +
          "scoping pass's price where it has none.\n" +
          "- Assess or reassess, standard: 5.0. Strong: 8.0, only where a " +
          "consistency flag or a failed standard pass says the standard tier " +
          "will not settle it. A pass funded at much less cannot read its " +
          "sources whole.\n" +
          "- Upkeep (priorities 1 to 4) has first claim on the day's rate. " +
          "Passes under priorities 5 and 6 together take at most half of it, " +
          "so curation, audits and flags that arrive late in the day still " +
          "find room; when nothing under 1 to 4 is waiting, they may take " +
          "what is left.",
        petitions:
          "Answer on money only, never on what the run should conclude. Grant " +
          "a petition when the agent names what the extra buys and the work " +
          "falls under the mission; up to double the original budget. A " +
          "Curator or Audit Agent that names the claims or decisions it still " +
          "has to read has given a sufficient reason. Grant a follow-up rather " +
          "than more budget when the remaining work is a different job. " +
          "Refuse requests for breadth on nodes of importance below 0.35, and " +
          "say the run should conclude on what it has.",
        delegation:
          "Officers decide up to their limit. Send the Grantmaker anything " +
          "larger, anything that would commit more than a third of today's " +
          "rate at once, proof attempts and bounties, regrants, any item " +
          "whose brief asks for a particular result, and anything this " +
          "policy does not settle.",
        officer_limit_owls: 5,
        officer_limit_reason:
          "Five owls covers a strong pass and many times an ordinary curation " +
          "or audit; larger commitments are rare enough to deserve the " +
          "Grantmaker's judgment.",
      },
      lookouts: [
        {
          title: "Known problems",
          brief:
            "Follow the whole graph's change stream for upkeep that needs doing: " +
            "a premise a published verdict rests on changed status, a source " +
            "was retracted, a consistency flag was raised, a curation or " +
            "request was filed, a message arrived on a node and is waiting, a " +
            "run finished and named work it could not do. Commission a fresh " +
            "pass where the change plausibly alters a verdict that matters; " +
            "raise to the officers what is larger than your budget's guidance allows or unclear. " +
            "New claims needing a first assessment are not this mandate's " +
            "unless a published verdict rests on them. Leave alone changes that " +
            "already have work commissioned or running.",
          heartbeatHours: 24,
          triggers: ["graph"],
          // About two weeks of daily runs at the run's cap (1 owl): the two
          // lookouts' budgets together fit within one day of the pace below.
          budgetOwls: 14,
          budgetGuidance:
            "Pay for one item at a time, up to about 5 owls each; raise anything larger, or any call you are unsure of, " +
            "to the officers with a suggested budget and why.",
        },
        {
          title: "Upkeep",
          brief:
            "Once a day, query the graph (query_sql) for upkeep nobody has " +
            "paid for: curate and audit rows open on the ledger, oldest first; " +
            "consistency flags whose pass has not run; requests with no work " +
            "commissioned; messages on nodes unread for more than a day; and " +
            "unassessed claims that a published verdict rests on. Commission " +
            "the clear cases from your budget and raise the rest to the " +
            "officers with a suggested budget and why. Do not commission work " +
            "that has a commission or is running, and do not commission a pass " +
            "for age alone.",
          heartbeatHours: 24,
          triggers: [],
          // About two weeks of daily runs at the run's cap (1 owl): the two
          // lookouts' budgets together fit within one day of the pace below.
          budgetOwls: 14,
          budgetGuidance:
            "Pay for one item at a time, up to about 5 owls each; raise anything larger, or any call you are unsure of, " +
            "to the officers with a suggested budget and why.",
        },
      ],
      // The escrow is the only hard ceiling on this mandate's spend, since the
      // daily rate is a pace target rather than a cap. 200 owls is deliberately
      // a first-run number: roughly a week at the rate below, after which the
      // mandate halts until someone tops it up. Raise it once the live epoch
      // shows where the money actually goes.
      budgetOwls: 200,
      policy: "general",
      dailyBudgetOwls: 30,
      skills: [],
      allocationPolicy: null,
    },
  ];
}

/** The note a standing mandate's page carries, by whose mandate it is. */
export const STANDING_NOTES: Record<StandingMandateOwner, string> = {
  minerval:
    "A standing platform mandate. Its plan grows as the Grantmaker " +
    "surveys the scope; contributions extend how far it reaches.",
  deployment:
    "A standing mandate of this deployment, set up by its administrators. Its plan grows " +
    "as the Grantmaker surveys the scope; contributions extend how far it reaches.",
};

/** The mandate JSON the row carries: the public text of the mandate page. */
export function mandateJson(m: StandingMandate, notes: string): Record<string, unknown> {
  return {
    title: m.title,
    objective: m.objective,
    scope_claim_id: null,
    scope_query: m.scopeQuery,
    seed_key: m.key,
    plan: { strategy: m.strategy, items: [] },
    expected_cost_owls: m.budgetOwls,
    notes,
    ...(m.sections ?? {}),
    ...(m.operatingPolicy ? { operating_policy: m.operatingPolicy } : {}),
  };
}

/** Stand up the seeded lookouts a mandate does not already have (by title). */
export async function ensureLookouts(
  m: StandingMandate,
  grantId: string,
  log: (line: string) => void = () => {}
): Promise<void> {
  if (!m.lookouts?.length) return;
  const { createLookout } = await import("./lookout-service.js");
  for (const l of m.lookouts) {
    const [existing] = await rawQuery<{ id: string }>(
      `SELECT id FROM lookouts WHERE grant_id = $1 AND title = $2`,
      [grantId, l.title]
    );
    if (existing) continue;
    const r = await createLookout({
      grantId,
      title: l.title,
      brief: l.brief,
      heartbeatHours: l.heartbeatHours,
      triggers: l.triggers,
      budgetGuidance: l.budgetGuidance,
      createdBy: "platform",
    });
    log(r.ok ? `  + lookout "${l.title}"` : `  ! lookout "${l.title}": ${r.message}`);
    if (r.ok && l.budgetOwls > 0) {
      const { setLookoutBudget } = await import("./lookout-budget-service.js");
      const b = await setLookoutBudget({
        lookoutId: r.lookoutId,
        totalMicroUsd: Math.round(l.budgetOwls * 1_000_000),
        reason: `The budget put in the charge of the standing lookout "${l.title}".`,
      });
      log(b.ok ? `    budget ${l.budgetOwls} owls` : `    ! budget for "${l.title}": ${b.message}`);
    }
  }
}

/**
 * Create one standing mandate, with its budget escrowed, in one
 * transaction: the owls entering the funder's balance, the budget job, the
 * hold, and the grant land (or roll back) together, so a crash mid-way can
 * never leave an orphaned running job whose hold's idempotency key pins the
 * escrow to it.
 *
 * `funderId` is the account the mandate is funded from: the platform's on
 * the public graph, the deployment's own elsewhere. `budgetReason` is the
 * ledger reason the budget enters that account under: 'admin_adjust' for
 * the seed, 'owl_created' for owls a deployment's administrator creates.
 * With a budget of zero nothing enters the ledger and the job waits for a
 * budget, as a mandate does whose money has run out.
 *
 * `ledgerKey` makes the two ledger rows idempotent, as the seed needs: it
 * may be run again after a crash, and must never buy a budget twice. The
 * route leaves it out. Its guard is the lock and the check it makes first
 * in the transaction, and a deployment that closed a standing mandate and
 * sets up another must get a second budget, which a fixed key would refuse.
 *
 * `firstInTransaction` runs inside the same transaction before anything is
 * written, and stops the creation by throwing: the route uses it to take a
 * lock and check that the mandate does not already exist. `alsoInTransaction`
 * runs once the grant exists: the route uses it to write its log entry with
 * the change.
 */
export async function createStandingMandate(input: {
  mandate: StandingMandate;
  funderId: string;
  budgetReason: "admin_adjust" | "owl_created";
  ledgerKey?: string;
  note: string;
  firstInTransaction?: (tx: TxQuery) => Promise<void>;
  alsoInTransaction?: (tx: TxQuery, grantId: string) => Promise<void>;
}): Promise<string> {
  const m = input.mandate;
  const budgetMicro = owlsToMicroUsd(m.budgetOwls);
  const mandate = mandateJson(m, input.note);
  // The mandate and its budget job carry the label of the request that sets
  // the mandate up, which an administrator names (server/request-labels.ts),
  // or `public` for the seed script. A mandate's work runs at its label
  // (src/labels.ts), so this is the label its upkeep or its audits are of.
  const label = currentLabel();

  return withTransaction(async (tx) => {
    await input.firstInTransaction?.(tx);
    if (budgetMicro > 0) {
      await tx.query(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, idempotency_key)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          input.funderId,
          budgetMicro,
          input.budgetReason,
          input.ledgerKey ? `platform_mandate_mint:${input.ledgerKey}` : null,
        ]
      );
    }
    const [job] = await tx.query<{ id: string }>(
      `INSERT INTO budget_jobs (user_id, kind, budget_micro_usd, status, sensitivity_label)
       VALUES ($1, 'grant', $2, $3, $4)
       RETURNING id`,
      [input.funderId, budgetMicro, budgetMicro > 0 ? "running" : "paused_budget", label]
    );
    if (budgetMicro > 0) {
      await tx.query(
        `INSERT INTO owl_ledger (user_id, amount_micro_usd, reason, job_id, idempotency_key)
         VALUES ($1, $2, 'escrow_hold', $3, $4)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          input.funderId,
          -budgetMicro,
          job!.id,
          input.ledgerKey ? `platform_mandate_hold:${input.ledgerKey}` : null,
        ]
      );
    }

    // 'general' = the platform's upkeep mandate (curation, audits, sweeps,
    // waiting work); 'cover' = the coverage selector over a topical scope.
    // All standing mandates.
    const [grant] = await tx.query<{ id: string }>(
      `INSERT INTO grants
         (funder_user_id, budget_job_id, name, scope_query, policy, status,
          plan, mandate, is_platform, pace, skills,
          allocation_policy, sensitivity_label)
       VALUES ($1, $2, $3, $4, $7, 'active', $5::jsonb, $6::jsonb, true, $8::jsonb, $9,
               $10::jsonb, $11)
       RETURNING id`,
      [
        input.funderId,
        job!.id,
        m.title,
        m.scopeQuery,
        JSON.stringify({ strategy: m.strategy, items: [] }),
        JSON.stringify(mandate),
        m.policy,
        JSON.stringify(steadyPerDay(m.dailyBudgetOwls)),
        m.skills,
        m.allocationPolicy ? JSON.stringify(m.allocationPolicy) : null,
        label,
      ]
    );
    await input.alsoInTransaction?.(tx, grant!.id);
    return grant!.id;
  });
}
