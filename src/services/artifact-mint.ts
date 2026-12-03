/**
 * Minting an artifact (constitution §II.6): the node, its specification, and,
 * for a safety case that names its conclusion, its top claim.
 *
 * Nothing calls this but materialization (intake-service.ts), once the
 * Contribution Reviewer has admitted a propose_artifact proposal and the
 * Matcher has found that the graph does not already hold the artifact. An
 * artifact enters the graph the way every node from outside does: reviewed
 * as a contribution, matched by the Matcher, then made (Part VII). The
 * parts of its subtype's suggested structure that the proposer did not give
 * are written by its Steward on its first pass.
 */
import { withTransaction } from "../db/client.js";
import { claims } from "../db/schema.js";
import { currentLabel } from "../llm/usage-context.js";
import { proposedArtifactSchema, type ProposedArtifact } from "../schemas/kinds.js";
import { writeListSpec } from "./artifact-service.js";
import { conclusionOf, writeCaseSpec } from "./safety-case-service.js";
import { KindError } from "./node-kind.js";

export interface MintArtifactInput {
  /** The node's title: what is listed, or what the case argues of what, in a line. */
  title: string;
  /** The specification in words: what the artifact is for and what it covers. */
  statement: string;
  proposed: ProposedArtifact;
  createdBy: string;
  embedding?: number[];
  importance?: number;
  pipelineEpoch: string;
}

export async function mintArtifact(input: MintArtifactInput): Promise<{ id: string }> {
  const title = input.title.trim();
  const statement = input.statement.trim();
  if (!title) throw new KindError("An artifact needs a title.");
  if (!statement) throw new KindError("An artifact needs its specification in words.");
  // Checked again here, whoever called: the parts of a structure come whole.
  const parsed = proposedArtifactSchema.safeParse(input.proposed);
  if (!parsed.success) {
    throw new KindError(
      `The artifact's parts are not in its kind's shape: ` +
        parsed.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")
    );
  }
  const p = parsed.data;
  // A named conclusion is checked before anything is written: a case argues
  // for a claim the graph holds.
  const conclusion =
    p.subtype === "safety_case" && p.parts?.conclusion_claim_id ? await conclusionOf(p.parts.conclusion_claim_id) : null;
  return withTransaction(async (tx) => {
    const [created] = await tx.db
      .insert(claims)
      .values({
        text: title,
        kind: "artifact",
        embedding: input.embedding,
        ...(input.importance !== undefined ? { importance: input.importance } : {}),
        pipelineEpoch: input.pipelineEpoch,
        createdBy: input.createdBy,
        sensitivityLabel: currentLabel(),
      })
      .returning({ id: claims.id });
    const id = created!.id;
    if (p.subtype === "list") {
      await writeListSpec(tx, id, statement, p.parts ?? null, input.createdBy);
    } else {
      const parts = p.parts ?? {};
      await writeCaseSpec(
        tx,
        id,
        {
          statement,
          system: parts.system ?? null,
          deployment: parts.deployment ?? null,
          standard: parts.standard ?? null,
          standard_of: parts.standard_of ?? null,
          not_covered: parts.not_covered ?? null,
          conclusion_claim_id: conclusion?.id ?? null,
          framework: parts.framework ?? null,
        },
        input.createdBy
      );
    }
    return { id };
  });
}
