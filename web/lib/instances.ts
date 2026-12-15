import type { Instance } from "./types";
import { partialDate } from "./format";

/**
 * A claim's instances as the page shows them: the voices, the sources that
 * assert, deny or pose the claim, and apart from them the sources that only
 * mention it. A mention is provenance (who cites the claim, how it is used),
 * never a vote, so it is never listed among the voices or counted with them.
 * Order within each group is the order the API served.
 */
export function splitInstances<T extends Pick<Instance, "stance">>(instances: readonly T[]): {
  voices: T[];
  mentions: T[];
} {
  const voices: T[] = [];
  const mentions: T[] = [];
  for (const i of instances) (i.stance === "mentions" ? mentions : voices).push(i);
  return { voices, mentions };
}

/**
 * The tag an instance carries for its stance; null for one that simply
 * affirms. `noun` is what the node is called ("claim", "model", "list"...):
 * a source that denies an artifact states it to reject it (§II.6).
 */
export function stanceTag(stance: Instance["stance"], noun = "claim"): { word: string; title: string } | null {
  const artifact = !["claim", "quantity", "question"].includes(noun);
  switch (stance) {
    case "denies":
      return artifact
        ? { word: "rejects it", title: `This source states the ${noun} to reject it.` }
        : { word: "denies", title: "This source denies the claim as stated." };
    case "poses":
      return { word: "poses it as a question", title: `This source states the ${noun} as an open question, taking no side.` };
    case "mentions":
      return {
        word: "mentions",
        title: artifact
          ? `This source refers to the ${noun} without stating it.`
          : "This source refers to the claim without taking a side: it cites it or reports the debate. It is not counted as affirming or denying.",
      };
    // A view stated to the graph directly may stand in terms that take no
    // side on the claim as worded (§II.7).
    case "qualifies":
      return { word: "qualifies it", title: "This source holds the claim only with a condition or limit it states." };
    case "gives_probability":
      return { word: "gives it a probability", title: "This source gives the claim a probability and takes no side." };
    default:
      return null;
  }
}

/**
 * Whose words these are, where and when, as one line under the quotation:
 * "Shakked Noy, Whitney Zhang · Science · Jul 14, 2023". The instance's own
 * attribution comes first (who said it, where, when, as recorded with the
 * passage); the source's record fills what it leaves out. A source with
 * four or more authors is cited by the first and "et al.". Empty when
 * nothing is recorded.
 */
export function instanceByline(
  i: Pick<
    Instance,
    "speaker" | "publication" | "source_date" | "source_authors" | "source_publisher" | "source_published_date"
  >,
): string {
  const authors = (i.source_authors ?? []).filter((a) => a.trim());
  const byAuthors = authors.length > 3 ? `${authors[0]} et al.` : authors.join(", ");
  const who = i.speaker?.trim() || byAuthors;
  const where = i.publication?.trim() || i.source_publisher?.trim() || "";
  const when = partialDate(i.source_date?.trim() || i.source_published_date?.trim() || null) ?? "";
  return [who, where, when].filter(Boolean).join(" · ");
}

/** Who recorded an instance, in a reader's words (claim_instances.created_by). */
const RECORDERS: Record<string, string> = {
  claim_steward: "another node's Steward",
  question_steward: "another node's Steward",
  artifact_steward: "another node's Steward",
  steward: "another node's Steward",
  extractor: "ingestion of a submitted source",
  matcher: "ingestion of a submitted source",
  lookout: "a lookout",
  researcher: "the Researcher",
  curator: "the Curator",
  consistency_checker: "the Consistency Checker",
  contribution_reviewer: "the Contribution Reviewer",
  dispute_arbitrator: "the Dispute Arbitrator",
  audit: "the Audit agent",
  redactor: "the Redactor",
};

export function recorderWords(recordedBy: string | null | undefined): string | null {
  if (!recordedBy) return null;
  return RECORDERS[recordedBy] ?? recordedBy.replace(/_/g, " ");
}

/**
 * The caveat an instance carries while the node's Steward has not reviewed
 * it (§VII.4): it is live on the page, recorded by someone else, and not yet
 * the Steward's judgment. Only where the API marks it (marked_unreviewed):
 * a node not yet assessed marks none, since its page already says it is not
 * assessed and its first assessing pass reviews them. Null otherwise, and
 * for an API that predates the field.
 */
export function unreviewedCaveat(
  inst: { marked_unreviewed?: boolean; recorded_by?: string | null },
  noun = "claim",
  steward = `this ${noun}'s Steward`
): string | null {
  if (inst.marked_unreviewed !== true) return null;
  const who = recorderWords(inst.recorded_by);
  return `Not yet reviewed by ${steward}${who ? ` · recorded by ${who}` : ""}`;
}
