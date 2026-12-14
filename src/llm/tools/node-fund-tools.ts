/**
 * node_fund: the node's Steward's hand on its node's money
 * (node-fund-service.ts; docs/allocation.md, "A node's fund").
 *
 * Offered to every kind of Steward, and only to Stewards: the fund is the
 * node's, and the node's Steward is the one agent that holds the node, as a
 * lookout posted for a node is its Steward's to amend (steward-lookout-
 * tools.ts). The tool acts on the node of the pass in hand and on no other,
 * so there is nothing for another role to call it on. Everything else the
 * money buys goes through the tools every agent with a budget has
 * (commission), once it is drawn onto the pass; the node's lookouts
 * (post_lookout) hold budgets moved from the fund, which pay for their runs
 * and whatever they commission.
 *
 * Nothing here names who put money in: the Steward is told how much the
 * fund holds and how many funders it has, never who (invariant 6d).
 */
import type Anthropic from "@anthropic-ai/sdk";
import { getUsageContext } from "../usage-context.js";
import { creditRunBudget, debitRunBudget, runBudgetLeft, runPayer } from "../run-funding.js";
import {
  addToNodeFund,
  drawOntoRun,
  nodeFundState,
  refundNodeFund,
} from "../../services/node-fund-service.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";

type Tool = Anthropic.Tool;

export const NODE_FUND_TOOL = "node_fund";

const owls = (micro: number) => microUsdToOwls(Math.max(0, micro));

export function getNodeFundToolDefinition(): Tool {
  return {
    name: NODE_FUND_TOOL,
    description:
      "Move money between this pass and this node's fund, or return the fund's money to its funders. The fund is " +
      "money given to this node, held for it across passes, for whatever would best improve what the graph knows " +
      "about it; you decide what it buys, what is kept and what is returned. The task message gives what it holds.\n\n" +
      "draw: move owls from the fund onto this pass's budget, which rises by that much; from there you spend them " +
      "with any tool (commission, paid tools). What this pass, and the runs it pays for with the " +
      "drawn money, leave unspent goes back to the fund. A budget for one of the node's lookouts (post_lookout, " +
      "update_lookout budget_owls) is moved from the fund itself, without a draw.\n" +
      "keep: move owls of this pass's budget into the fund, for later passes on this node. Without it, what this " +
      "pass leaves unspent of the money it was paid goes back to whoever paid for it when the pass ends.\n" +
      "refund: return owls of the fund (all of it, without owls) to everyone with money in it, pro rata.\n\n" +
      "The fund keeps its funders: a mandate's share counts against its escrow while it is in the fund, and a " +
      "funder may take back their own share at any time. Every movement is recorded with your reason on the " +
      "node's public record.",
    input_schema: {
      type: "object" as const,
      properties: {
        action: { type: "string", enum: ["draw", "keep", "refund"] },
        owls: { type: "number", description: "How much. For refund, leave it out to return all of the fund." },
        reason: { type: "string", description: "Why, for the record: what the money is for, or why it is not needed." },
      },
      required: ["action", "reason"],
    },
  };
}

export async function executeNodeFundTool(name: string, input: Record<string, unknown>): Promise<string | null> {
  if (name !== NODE_FUND_TOOL) return null;
  const ctx = getUsageContext();
  const nodeId = ctx.claimId;
  if (!nodeId) return JSON.stringify({ success: false, message: "This run is not a pass on a node, so it has no node's fund." });
  const reason = String(input.reason ?? "").trim();
  if (!reason) return JSON.stringify({ success: false, message: "reason is required: it is recorded with the money." });
  const action = String(input.action ?? "");
  const asked = input.owls === undefined || input.owls === null ? null : owlsToMicroUsd(Number(input.owls));
  if (asked !== null && !(asked > 0)) return JSON.stringify({ success: false, message: "owls must be above zero." });

  if (action === "draw") {
    if (asked === null) return JSON.stringify({ success: false, message: "owls is required for draw." });
    const actionId = ctx.passBudget?.funding?.actionId;
    if (!actionId) return JSON.stringify({ success: false, message: "This pass is not running on a ledger row, so there is nothing to draw onto." });
    const res = await drawOntoRun({ nodeId, actionId, amountMicroUsd: asked, reason });
    if (!res.ok) return JSON.stringify({ success: false, message: res.message });
    creditRunBudget(asked);
    return JSON.stringify({
      success: true,
      message:
        `Drew ${owls(asked)} owls onto this pass; it has ${owls(runBudgetLeft() ?? 0)} owls left, and the fund holds ` +
        `${owls(res.leftMicroUsd)}. What goes unspent of the drawn money comes back to the fund.`,
    });
  }

  if (action === "keep") {
    if (asked === null) return JSON.stringify({ success: false, message: "owls is required for keep." });
    const payer = runPayer();
    if (!payer) return JSON.stringify({ success: false, message: "This run isn't paid in a way that can move money." });
    const left = runBudgetLeft();
    if (left !== null && asked > left) {
      return JSON.stringify({ success: false, message: `This pass has ${owls(left)} owls left; keep at most that.` });
    }
    const res = await addToNodeFund({ nodeId, payer, amountMicroUsd: asked, reason });
    if (!res.ok) return JSON.stringify({ success: false, message: res.message });
    debitRunBudget(asked);
    return JSON.stringify({
      success: true,
      message: `Kept ${owls(asked)} owls for this node; the fund holds ${owls(res.leftMicroUsd)}, and this pass has ${owls(runBudgetLeft() ?? 0)} left.`,
    });
  }

  if (action === "refund") {
    const res = await refundNodeFund({ nodeId, amountMicroUsd: asked, reason });
    if (!res.ok) return JSON.stringify({ success: false, message: res.message });
    return JSON.stringify({
      success: true,
      message: `Returned ${owls(res.returnedMicroUsd)} owls to the fund's funders; it holds ${owls(res.leftMicroUsd)}.`,
    });
  }
  return JSON.stringify({ success: false, message: "action must be draw, keep or refund." });
}

/**
 * The fund as the task message states it, every pass: what it holds, how
 * many funders, and what is out in runs. Always said, an empty fund too, so
 * the Steward knows it can keep money for the node.
 */
export async function nodeFundNote(nodeId: string): Promise<string> {
  const f = await nodeFundState(nodeId);
  if (f.leftMicroUsd <= 0 && f.outInRunsMicroUsd <= 0) {
    return `This node's fund is empty. You may keep part of this pass's budget in it for later passes (node_fund).`;
  }
  return (
    `This node's fund holds ${owls(f.leftMicroUsd)} owls, from ${f.funders} funder${f.funders === 1 ? "" : "s"}` +
    (f.outInRunsMicroUsd > 0 ? `; ${owls(f.outInRunsMicroUsd)} owls drawn from it are held by runs and come back as far as they go unspent` : "") +
    `. It is this node's money, for whatever would best improve what the graph knows about it: draw on it, keep more ` +
    `in it, or refund it (node_fund).`
  );
}
