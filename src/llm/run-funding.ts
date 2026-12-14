/**
 * Spending from the run in hand: who pays for work this run commissions,
 * and keeping the run's own ceiling honest as it pays.
 *
 * The lane that funds a run says who pays (usage-context.ts, RunFunding).
 * A run on the ledger pays from the allocations covering it, so the money
 * keeps its payer and the chain of runs is recorded; a run funded straight
 * from a mandate's escrow pays from that mandate. A run with neither can't
 * pay for other work, and its tools say so.
 */
import { getUsageContext, passBudgetLeftMicroUsd } from "./usage-context.js";
import type { CommissionPayer } from "../services/commission-service.js";

export function runPayer(): CommissionPayer | null {
  const funding = getUsageContext().passBudget?.funding;
  if (funding?.ownWorkOnly) return null;
  if (funding?.actionId) return { kind: "run", actionId: funding.actionId };
  if (funding?.grantId) return { kind: "grant", grantId: funding.grantId };
  return null;
}

/** What this run may still spend, in micro-USD, or null when it has no budget. */
export function runBudgetLeft(): number | null {
  return passBudgetLeftMicroUsd();
}

/** Lower this run's ceiling by what it just paid for other work with. */
export function debitRunBudget(microUsd: number): void {
  const budget = getUsageContext().passBudget;
  if (budget) budget.microUsd = Math.max(budget.meter.billedMicroUsd, budget.microUsd - Math.round(microUsd));
}

/** Raise this run's ceiling by a granted petition. */
export function creditRunBudget(microUsd: number): void {
  const budget = getUsageContext().passBudget;
  if (budget) budget.microUsd += Math.round(microUsd);
}

const owlsOf = (micro: number) => Math.round(micro / 10_000) / 100;

/**
 * Why this run cannot pay for other work, when runPayer is null: the reason
 * its money pays for its own work alone, or `fallback`.
 */
export function noPayerMessage(fallback = "This run isn't paid in a way that can pay for other work."): string {
  const ownWorkOnly = getUsageContext().passBudget?.funding?.ownWorkOnly;
  return ownWorkOnly ? `Nothing was commissioned: ${ownWorkOnly}` : fallback;
}

/** Who pays for one commission from this run, or why nothing can be commissioned. */
export type Spend = { ok: true; payer: CommissionPayer } | { ok: false; message: string };

/**
 * Who pays for a commission of `budgetMicroUsd` from this run: the run's own
 * budget, when it can pay for other work and has that much left. The refusal
 * says why nothing was commissioned.
 */
export function spendFrom(budgetMicroUsd: number, opts: { noPayer?: string; overBudget?: string } = {}): Spend {
  const payer = runPayer();
  if (!payer) return { ok: false, message: noPayerMessage(opts.noPayer) };
  const left = runBudgetLeft();
  if (left !== null && budgetMicroUsd > left) {
    return {
      ok: false,
      message:
        `A budget of ${owlsOf(budgetMicroUsd)} owls is more than this run has left (${owlsOf(left)}). Nothing was ` +
        `commissioned. ` +
        (opts.overBudget ?? "Commission with less, or petition for more and commission once it is granted."),
    };
  }
  return { ok: true, payer };
}

/** After a commission is placed: the run's ceiling comes down by what it paid; returns the running state as a sentence. */
export function afterSpend(budgetMicroUsd: number): string {
  debitRunBudget(budgetMicroUsd);
  const left = runBudgetLeft();
  return left !== null ? `You have ${owlsOf(left)} owls left.` : "";
}
