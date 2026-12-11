/**
 * The commission tool's kinds that pay for open work on the ledger rather
 * than an agent's run on a brief (spend-tools.ts): reading a source into the
 * graph (ingest), the work on a request (request), a formal statement of a
 * claim (formalize), and an attempt to prove one (proof_attempt). A
 * mandate's Grantmaker buys these through its plan; any agent with a budget
 * buys them here from its own, the money keeping its payer as every
 * commission from a run does. A node's Steward pays for them from its node's
 * money (node-fund-service.ts), deciding as a Grantmaker would what serves
 * the node.
 *
 * Each opens the row if it is not already open, then commissions it whole.
 * Work already paid for or running is not paid for twice.
 */
import { getUsageContext } from "../usage-context.js";
import { debitRunBudget, runBudgetLeft, runPayer } from "../run-funding.js";
import { commissionAction } from "../../services/commission-service.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import { rawQuery } from "../../db/client.js";
import { actionUnavailable } from "./feature-tools.js";

export const LEDGER_COMMISSION_KINDS = ["ingest", "request", "formalize", "proof_attempt"] as const;
export type LedgerCommissionKind = (typeof LEDGER_COMMISSION_KINDS)[number];

const owls = (micro: number) => microUsdToOwls(micro);

/** The kinds offered: the mathematics ones only where the deployment runs them. */
export function ledgerCommissionKinds(): LedgerCommissionKind[] {
  return LEDGER_COMMISSION_KINDS.filter(
    (k) => !((k === "formalize" || k === "proof_attempt") && actionUnavailable(k === "formalize" ? "formalize" : "attempt_proof"))
  );
}

/** What the commission description says of these kinds. */
export function ledgerKindsSentence(): string {
  const kinds = ledgerCommissionKinds();
  const math = kinds.includes("proof_attempt");
  return (
    "kind ingest: read a source into the graph (url, optionally focus to read it for one question): the " +
    "Extractor reads it and what it states is matched to the graph's nodes. kind request: the work on an open " +
    "request (request_id), carried out by the Researcher, which scopes it first while it has no quote. " +
    (math
      ? "kind formalize: a formal statement in Lean of a mathematical claim (target), which a proof attempt " +
        "needs. kind proof_attempt: the solver's attempt to prove or disprove the claim's published formal " +
        "statement (target); tier strong runs its strongest variant. Its result goes to the claim's Steward. "
      : "") +
    "These pay for a run whole from your budget, as a pass or research does; brief is optional and goes on the record. "
  );
}

/** Properties the kinds add to the commission tool's schema. */
export function ledgerKindProperties(): Record<string, unknown> {
  return {
    url: { type: "string", description: "For ingest: the source's address." },
    focus: { type: "string", description: "For ingest: optional; a question to read the source for, rather than the whole of it." },
    request_id: { type: "string", description: "For request: the request's id." },
  };
}

async function openRow(kind: LedgerCommissionKind, input: Record<string, unknown>): Promise<{ ok: true; actionId: string; what: string } | { ok: false; message: string }> {
  if (kind === "ingest") {
    const { checkIngestAddress, insertIngestRow } = await import("../../services/lookout-service.js");
    const checked = await checkIngestAddress(input.url, input.focus);
    if (!checked.ok) return { ok: false, message: checked.problem };
    const opened = await insertIngestRow(checked.url, checked.focus, checked.coverage);
    if (!opened.ok) return { ok: false, message: opened.problem };
    return { ok: true, actionId: opened.actionId, what: `an ingest of ${checked.url}${checked.focus ? ` (for "${checked.focus}")` : ""}` };
  }
  const target = String(input.target ?? "").trim();
  if (kind === "formalize" || kind === "proof_attempt") {
    const off = actionUnavailable(kind === "formalize" ? "formalize" : "attempt_proof");
    if (off) return { ok: false, message: off };
    const [claim] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [target]);
    if (!claim) return { ok: false, message: "target must be an active claim's id." };
    const svc = await import("../../services/action-service.js");
    const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
    if (kind === "formalize") {
      const gap = await svc.formalizeToolGap(claim.id);
      if (gap) return { ok: false, message: gap };
      await svc.ensureFormalizeAction(claim.id, budget);
      const [row] = await rawQuery<{ id: string; status: string }>(
        `SELECT id, status FROM actions WHERE exclusion_group = $1 ORDER BY status = 'open' DESC LIMIT 1`,
        [svc.FORMALIZE_GROUP(claim.id)]
      );
      if (!row || row.status !== "open") {
        return {
          ok: false,
          message: row
            ? `The formal statement's work is ${row.status === "running" ? "underway" : row.status}; nothing is open to commission. A claim that already has a published statement needs none.`
            : "No formalize work could be opened for this claim (it may already carry a published statement).",
        };
      }
      return { ok: true, actionId: row.id, what: "a formal statement of the claim" };
    }
    const [state] = await rawQuery<{ groups: number }>(
      `SELECT COUNT(DISTINCT a.exclusion_group)::int AS groups
         FROM actions a JOIN claim_formalizations f ON a.exclusion_group LIKE 'attempt:' || f.id::text || ':%'
        WHERE f.claim_id = $1 AND f.status = 'published' AND a.kind = 'attempt_proof'`,
      [claim.id]
    );
    const opened = await svc.ensureAttemptActions(claim.id, Number(state?.groups ?? 0) + 1, { standard: budget, max: budget });
    if (!opened.formalizationId) return { ok: false, message: `No attempt can open: ${opened.reason}.` };
    const variant = input.tier === "strong" ? "max" : "standard";
    const [row] = await rawQuery<{ id: string }>(
      `SELECT id FROM actions
        WHERE kind = 'attempt_proof' AND exclusion_group LIKE $1 AND status = 'open' AND variant = $2
        ORDER BY created_at DESC LIMIT 1`,
      [`attempt:${opened.formalizationId}:%`, variant]
    );
    if (!row) return { ok: false, message: `No attempt is open to commission${opened.reason ? `: ${opened.reason}` : ""}.` };
    return { ok: true, actionId: row.id, what: `a ${variant} proof attempt on the claim's published statement` };
  }
  // request
  const requestId = String(input.request_id ?? "").trim();
  if (!requestId) return { ok: false, message: "request_id is required for kind request." };
  return { ok: true, actionId: "", what: `the work on request ${requestId}` };
}

/** Execute commission for one of the ledger kinds. */
export async function commissionLedgerKind(kind: LedgerCommissionKind, input: Record<string, unknown>): Promise<string> {
  const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
  if (!(budget > 0)) return JSON.stringify({ success: false, message: "budget_owls must be above zero." });
  const payer = runPayer();
  if (!payer) {
    return JSON.stringify({ success: false, message: "This run isn't paid in a way that can pay for other work." });
  }
  const left = runBudgetLeft();
  if (left !== null && budget > left) {
    return JSON.stringify({
      success: false,
      message:
        `A budget of ${owls(budget)} owls is more than this run has left (${owls(left)}). Nothing was commissioned.` +
        (getUsageContext().claimId ? " Draw on the node's fund (node_fund) or petition for more, then commission." : ""),
    });
  }
  const ctx = getUsageContext();
  const brief = typeof input.brief === "string" && input.brief.trim() ? input.brief.trim() : null;
  const reason = `Commissioned by ${ctx.agent ?? "an agent"} from its budget.`;
  const commissionedBy = ctx.agent ?? "agent";

  if (kind === "request") {
    const opened = await openRow(kind, input);
    if (!opened.ok) return JSON.stringify({ success: false, message: opened.message });
    const { commissionRequestWork } = await import("../../services/allocation-service.js");
    const res = await commissionRequestWork({
      payer,
      requestId: String(input.request_id).trim(),
      microUsd: budget,
      reason,
      commissionedBy,
    });
    if (!res.ok) return JSON.stringify({ success: false, message: res.message });
    if (res.status === "already_commissioned") {
      return JSON.stringify({ success: true, message: "Work on that request is already paid for or underway; nothing was charged." });
    }
    debitRunBudget(budget);
    return JSON.stringify({
      success: true,
      message:
        `Commissioned ${res.variant === "scope" ? "the scoping of" : "the work on"} request ${String(input.request_id)} ` +
        `with ${owls(budget)} owls from your budget` +
        (runBudgetLeft() !== null ? `; you have ${owls(runBudgetLeft()!)} left` : "") +
        `. What it finds comes back on the request.` +
        (res.quote ? ` ${res.quote.note}` : "") +
        (res.waitingNote ? ` ${res.waitingNote}` : ""),
    });
  }

  const opened = await openRow(kind, input);
  if (!opened.ok) return JSON.stringify({ success: false, message: opened.message });
  const res = await commissionAction({
    payer,
    actionId: opened.actionId,
    budgetMicroUsd: budget,
    brief,
    reason,
    commissionedBy,
  });
  if (!res.ok) return JSON.stringify({ success: false, message: res.message });
  if (res.status === "already_commissioned") {
    return JSON.stringify({ success: true, message: `That work (${opened.what}) is already paid for or underway; nothing was charged.` });
  }
  debitRunBudget(budget);
  return JSON.stringify({
    success: true,
    action_id: opened.actionId,
    message:
      `Commissioned ${opened.what} with ${owls(budget)} owls from your budget` +
      (runBudgetLeft() !== null ? `; you have ${owls(runBudgetLeft()!)} left` : "") +
      `. It runs on its own; what it leaves unspent goes back to whoever paid, or to the node's fund the money came from.` +
      (res.waiting ? ` ${res.waiting.note}` : ""),
  });
}
