/**
 * fund_public_work: a private graph's mandate, or a run it pays for, paying
 * for work on the public graph (constitution §VIII.5;
 * services/public-funding-service.ts). One tool for every agent, and the
 * same act whoever calls it. It is offered at a private graph's labels and
 * nowhere else: at any other label there is no graph it could pay from, and
 * `commission` pays for work at the label itself.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { currentLabel, getUsageContext } from "../usage-context.js";
import { afterSpend, runPayer, spendFrom } from "../run-funding.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import {
  FUNDED_TITLE_MAX,
  FUNDED_WORDS_MAX,
  fundPublicWork,
  isPrivateGraphLabel,
  type FundPublicResult,
  type PublicWorkTarget,
} from "../../services/public-funding-service.js";

export const FUND_PUBLIC_WORK = "fund_public_work";

/** The tool, at a private graph's label; nothing elsewhere. */
export function getFundPublicWorkToolDefinitions(): Anthropic.Tool[] {
  return isPrivateGraphLabel(currentLabel()) ? [DEFINITION] : [];
}

const DEFINITION: Anthropic.Tool = {
  name: FUND_PUBLIC_WORK,
  description:
    "Pay for work on the public graph from this private graph's money (constitution §VIII.5), where its owner allows it. Name one thing: " +
    "node_id, a Steward pass on a public node; mandate_id, money added to a public mandate's budget; or new_mandate, a mandate started there " +
    "with a Grantmaker of its own. The work is done on the public graph, on what the public graph reads, and its result is public. Whoever " +
    "does it is told that a payer they cannot see is paying. Public readers are shown this graph as the funder as its owner chose, and which " +
    "node or mandate it paid for.\n\n" +
    "A mandate's Grantmaker or officer pays from the mandate's escrow. Any other run pays from its own budget, for a pass on a node only. " +
    "What a pass does not spend comes back.\n\n" +
    "A payment with no brief is placed at once. A brief, or a new mandate's title and objective, is text from this graph that becomes " +
    "public: it goes through this graph's gate first, the payment is placed when it comes through as written, and a passage removed there " +
    "means it is not placed. The mandate that pays is told which in its inbox. Nothing is held for a payment that waits.",
  input_schema: {
    type: "object" as const,
    properties: {
      node_id: { type: "string", description: "A public node to pay for a Steward pass on." },
      mandate_id: { type: "string", description: "A public mandate to put money behind." },
      new_mandate: {
        type: "object",
        description: "A mandate to start on the public graph. Both fields are public once through the gate.",
        properties: {
          title: { type: "string", description: `At most ${FUNDED_TITLE_MAX} characters.` },
          objective: { type: "string", description: `What it is for, as its Grantmaker will read it. At most ${FUNDED_WORDS_MAX} characters.` },
        },
        required: ["title", "objective"],
      },
      owls: { type: "number", description: "How much, in owls. For a pass, the budget it works under." },
      tier: { type: "string", enum: ["standard", "strong"], description: "For a pass; standard by default." },
      brief: {
        type: "string",
        description: `For a pass, optional: what you want looked at, as a question. It goes through the gate and is public after. At most ${FUNDED_WORDS_MAX} characters.`,
      },
      reason: { type: "string", description: "Why it is worth the money. Kept in this graph and not sent." },
    },
    required: ["owls", "reason"],
  },
};

/** What the call names to pay for, or why it names no one thing. */
export function publicWorkTarget(input: Record<string, unknown>): PublicWorkTarget | { problem: string } {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const node = text(input.node_id);
  const mandate = text(input.mandate_id);
  const fresh = input.new_mandate && typeof input.new_mandate === "object" ? (input.new_mandate as Record<string, unknown>) : null;
  if ([node, mandate, fresh].filter(Boolean).length !== 1) return { problem: "Name one thing to pay for: node_id, mandate_id or new_mandate." };
  if (node) return { kind: "node", nodeId: node, tier: input.tier === "strong" ? "strong" : "standard", brief: text(input.brief) || null };
  if (text(input.brief)) return { problem: "brief goes with a pass on a node. A mandate's Grantmaker works from its objective." };
  return mandate ? { kind: "mandate", mandateId: mandate } : { kind: "new_mandate", title: text(fresh!.title), objective: text(fresh!.objective) };
}

const answer = (res: FundPublicResult, more = "") =>
  JSON.stringify(
    res.ok
      ? { success: true, payment_id: res.fundingId, state: res.state, ...(res.state === "placed" && res.ref ? { ref: res.ref } : {}), message: [res.note, more].filter(Boolean).join(" ") }
      : { success: false, code: res.code, message: res.message }
  );

/** The call from a mandate's Grantmaker or officer: its escrow pays. */
export async function fundPublicWorkForMandate(
  grantId: string,
  agent: "grantmaker" | "program_officer",
  input: Record<string, unknown>
): Promise<{ result: FundPublicResult | null; text: string }> {
  const target = publicWorkTarget(input);
  if ("problem" in target) return { result: null, text: JSON.stringify({ success: false, message: target.problem }) };
  const result = await fundPublicWork({
    payer: { kind: "grant", grantId },
    target,
    budgetMicroUsd: owlsToMicroUsd(Number(input.owls ?? 0)),
    reason: String(input.reason ?? ""),
    agent,
  });
  return { result, text: answer(result) };
}

/** The call from any other run: its own budget pays, and comes down by what it paid. */
export async function fundPublicWorkFromRun(input: Record<string, unknown>): Promise<string> {
  const target = publicWorkTarget(input);
  if ("problem" in target) return JSON.stringify({ success: false, message: target.problem });
  // Whether a run's money is its mandate's escrow or a sum set aside for it, what a mandate backs is its Grantmaker's to decide.
  if (target.kind !== "node") return JSON.stringify({ success: false, message: "A run pays for a pass on a node from its budget. Money behind a mandate, or for a new one, comes from a mandate, through its Grantmaker or its officers." });
  const budget = owlsToMicroUsd(Number(input.owls ?? 0));
  if (!(budget > 0)) return JSON.stringify({ success: false, message: "owls must be above zero." });
  const spend = spendFrom(budget);
  if (!spend.ok || !runPayer()) return JSON.stringify({ success: false, message: spend.ok ? "This run has no payer." : spend.message });
  const result = await fundPublicWork({ payer: spend.payer, target, budgetMicroUsd: budget, reason: String(input.reason ?? ""), agent: getUsageContext().agent ?? "agent" });
  if (!result.ok) return answer(result);
  // A payment that waits is made later by the mandate that pays for this run, so it comes out of what this run may use now.
  const left = afterSpend(budget);
  return answer(result, result.state === "waiting" ? `${microUsdToOwls(budget)} owls came off this run's budget for it, and go back to its mandate if it is not placed. ${left}` : left);
}
