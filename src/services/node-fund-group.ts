/**
 * The exclusion group a node's own fund is kept on (node-fund-service.ts).
 * No ledger row is ever opened in it, so nothing runs on it and nothing
 * counts it as cover for a run: money leaves it only when the node's Steward
 * draws on it, refunds it, or a funder takes back their share. Its own module
 * so that commission-service.ts can name it without importing the fund's
 * logic.
 */
import { groupAtLabel } from "./ingest-focus-service.js";

export const NODE_FUND_PREFIX = "node-fund:";

/** A node's fund at a label (the current one by default): one fund per node per label. */
export const NODE_FUND_GROUP = (nodeId: string, label?: string) => groupAtLabel(`${NODE_FUND_PREFIX}${nodeId}`, label);

/** The node a fund group belongs to, or null when the group is not a node's fund. */
export function nodeOfFundGroup(group: string): string | null {
  if (!group.startsWith(NODE_FUND_PREFIX)) return null;
  const rest = group.slice(NODE_FUND_PREFIX.length);
  const at = rest.indexOf(" @");
  return at === -1 ? rest : rest.slice(0, at);
}

/**
 * The group a lookout's delegated budget is kept on (lookout-budget-service.ts):
 * money its poster put in its charge, from the mandate's escrow or the node's
 * fund. Like a node's fund, no ledger row is opened in it.
 */
export const LOOKOUT_BUDGET_PREFIX = "lookout-budget:";

export const LOOKOUT_BUDGET_GROUP = (lookoutId: string) => `${LOOKOUT_BUDGET_PREFIX}${lookoutId}`;

/** The lookout a budget group belongs to, or null when the group is not a lookout's budget. */
export function lookoutOfBudgetGroup(group: string): string | null {
  return group.startsWith(LOOKOUT_BUDGET_PREFIX) ? group.slice(LOOKOUT_BUDGET_PREFIX.length) : null;
}

/** A group money is kept on with no ledger row in it: a node's fund or a lookout's budget. */
export function isHoldingGroup(group: string): boolean {
  return group.startsWith(NODE_FUND_PREFIX) || group.startsWith(LOOKOUT_BUDGET_PREFIX);
}
