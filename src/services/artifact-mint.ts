/**
 * Minting an artifact (constitution §II.6): the node, its specification,
 * and for a safety case that names its conclusion its top claim. That is the
 * preliminary form a node has before its first assessment. Nothing else is
 * written: a model's description, a view's content, and an artifact of no
 * kind's document, are made by its Steward in its pass. Material a proposer gave
 * goes to the Steward as a message (sendProposalMaterial), a source it
 * reads.
 *
 * Two paths call this, each after the Matcher has found that the graph does
 * not already hold the artifact. Materialization (intake-service.ts), once
 * the Contribution Reviewer has admitted a propose_artifact proposal from
 * outside; and an agent of the graph, a Steward or the Curator, proposing one
 * itself (artifact-proposal-tools.ts), as it mints a claim after asking the
 * Matcher (Part VII, "Working Together"). The parts of its subtype's
 * suggested structure that the proposer did not give are written by its
 * Steward on its first pass.
 */
import { withTransaction } from "../db/client.js";
import { claims } from "../db/schema.js";
import { currentLabel } from "../llm/usage-context.js";
import { ARTIFACT_NOUNS, proposedArtifactSchema, type ProposedArtifact } from "../schemas/kinds.js";
import { writeListSpec } from "./artifact-service.js";
import { conclusionOf, writeCaseSpec } from "./safety-case-service.js";
import { writeOtherSpec } from "./artifact-document-service.js";
import { postMessage, type MessageSender } from "./inbox-service.js";
import { writeModelSpec } from "./model-service.js";
import { KindError } from "./node-kind.js";
import { writeViewSpec } from "./view-service.js";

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
    } else if (p.subtype === "timeline") {
      await writeListSpec(tx, id, statement, p.parts ?? null, input.createdBy, "timeline");
    } else if (p.subtype === "safety_case") {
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
    } else if (p.subtype === "view") {
      await writeViewSpec(tx, id, statement, p.parts?.json_schema ?? null, input.createdBy);
    } else if (p.subtype === "model") {
      // Identified by its title (§II.6): its record's words are the title.
      await writeModelSpec(tx, id, title, input.createdBy);
    } else {
      await writeOtherSpec(tx, id, title, input.createdBy);
    }
    return { id };
  });
}

/**
 * Give the Steward of a newly minted or matched artifact the material its
 * proposer gave: their own account, or the text of a page they saved. It is
 * a message in the node's inbox, read on the artifact's next pass like any
 * other (§IV.6), and it opens no pass of its own. It is a source the
 * Steward weighs (§II.7, §IV.1), never the artifact's content.
 */
export async function sendProposalMaterial(input: {
  artifactId: string;
  proposed: ProposedArtifact;
  specification: string;
  trigger: string;
  sender: MessageSender;
  /** Whether the artifact was made by this proposal, or matched one the graph held. */
  minted: boolean;
}): Promise<void> {
  const p = input.proposed;
  if ((p.subtype !== "model" && p.subtype !== "other") || !p.material) return;
  const noun = ARTIFACT_NOUNS[p.subtype];
  await postMessage({
    nodeId: input.artifactId,
    trigger: input.trigger,
    sender: input.sender,
    body:
      (input.minted
        ? `The proposal that made this ${noun} came with material from its proposer`
        : `A proposal that matched this ${noun} came with material from its proposer`) +
      (p.material.page_id ? `, the text of a page they saved` : "") +
      `. It is a source, not a draft.\n` +
      `Proposed as: "${input.specification}"\n\n---\n\n${p.material.body}`,
  });
}
