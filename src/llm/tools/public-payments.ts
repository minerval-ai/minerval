/**
 * `public` on the tools that pay (llm/public-acts.ts): a run paying for a
 * pass on the public graph from its own budget, and a mandate putting money
 * behind a mandate there or starting one (constitution §VIII.5;
 * services/public-funding-service.ts).
 */
import { getUsageContext } from "../usage-context.js";
import { afterSpend, spendFrom } from "../run-funding.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import { fundPublicWork, type PublicWorkTarget } from "../../services/public-funding-service.js";

export const NOT_A_PUBLIC_PASS =
  "On the public graph a commission pays for a pass on a node, so nothing was paid. Research and other work is commissioned here, where its " +
  "report comes back to you; to have it done there, file a request with public, or start a mandate there.";

/** commission with `public`, from a run: its own budget pays, and comes down by what it paid. */
export async function payForPublicPass(input: Record<string, unknown>): Promise<string> {
  const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
  if (!(budget > 0)) return JSON.stringify({ success: false, message: "budget_owls must be above zero." });
  const spend = spendFrom(budget);
  if (!spend.ok) return JSON.stringify({ success: false, message: spend.message });
  const res = await fundPublicWork({
    payer: spend.payer,
    target: { kind: "node", nodeId: String(input.target ?? "").trim(), tier: input.tier === "strong" ? "strong" : "standard", brief: String(input.brief ?? "") },
    budgetMicroUsd: budget,
    agent: getUsageContext().agent ?? "agent",
  });
  if (!res.ok) return JSON.stringify({ success: false, code: res.code, message: res.message });
  // A payment that waits is made later by the mandate that pays for this run, so it comes out of what this run may use now.
  const left = afterSpend(budget);
  const held = res.state === "waiting" ? ` ${microUsdToOwls(budget)} owls came off this run's budget for it, and go back to its mandate if it is not placed.` : "";
  return JSON.stringify({ success: true, payment_id: res.fundingId, state: res.state, message: `${res.note}${held} ${left}`.trim() });
}

/** regrant and spawn_mandate with `public`: the mandate's escrow pays. */
export async function payAPublicMandate(grantId: string, tool: "regrant" | "spawn_mandate", input: Record<string, unknown>): Promise<string> {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const target: PublicWorkTarget =
    tool === "regrant" ? { kind: "mandate", mandateId: text(input.to_mandate_id) } : { kind: "new_mandate", title: text(input.title), objective: text(input.objective) };
  const res = await fundPublicWork({
    payer: { kind: "grant", grantId },
    target,
    budgetMicroUsd: owlsToMicroUsd(Number(input.owls ?? 0)),
    reason: text(input.note),
    agent: "grantmaker",
  });
  return JSON.stringify(
    res.ok
      ? { ok: true, payment_id: res.fundingId, state: res.state, ...(res.state === "placed" && res.ref ? { mandate_id: res.ref } : {}), message: res.note }
      : { ok: false, code: res.code, message: res.message }
  );
}
