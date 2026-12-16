import type { SearchResultItem, TagSummary } from "./types";

// The front of a members-only deployment's home page (#1092): what this
// deployment holds, read from its own graph under the reader's clearance,
// and nothing it does not.
//
// What it holds is named by its topics: the graph's own vocabulary (GET
// /tags, src/services/tag-service.ts), the most-used first, each counted over
// the claims the reader may read. A tag is how the graph itself says what a
// claim is about.

// How many topics the hero names.
export const FRONT_TOPICS = 8;

export interface DeploymentFront {
  topics: TagSummary[];
}

export const EMPTY_FRONT: DeploymentFront = { topics: [] };

// Whether a node carries a current verdict of its kind: a claim's status, a
// question's standing, a list's fidelity, a quantity's estimate (the
// backend's ASSESSED_SQL).
export function hasVerdict(c: SearchResultItem): boolean {
  if (c.kind === "question") return !!c.standing;
  if (c.kind === "artifact") return !!c.fidelity;
  if (c.kind === "quantity") return !!c.estimate;
  return !!c.assessment_status;
}
