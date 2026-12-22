/**
 * What a Steward that receives a proposed edge is told to do with it, in
 * the tools its role has (#1402). A Steward's propose_parent_edge and the
 * Curator's suggest_edge_to_steward both hand the proposal to the parent's
 * Steward, which decides; this says how it would adopt it.
 *
 * A claim or a quantity takes the node as a subclaim with
 * add_relationship_edge, and a question through its own tools for its
 * answers, subquestions and presuppositions. An artifact holds no
 * decomposition edge (§III.1; claim-steward.ts withholds the edge tools from
 * its Steward): it presents a node, through its document, its entries or its
 * case structure, and the edge that follows is a 'draws_on' edge that says
 * only that it presents it. So for an artifact the proposed relation has no
 * edge to be recorded on, and its Steward is told where its words say how
 * the node bears instead.
 */
import { rawQuery } from "../../db/client.js";
import { ARTIFACT_NOUNS, type ArtifactSubtype, type NodeKind } from "../../schemas/kinds.js";
import { artifactSubtypeOf } from "../../services/safety-case-service.js";

export interface AdoptionInstruction {
  /** The sentence that ends the message to the parent's Steward. */
  instruction: string;
  /** What the parent is called: its kind, or its kind of artifact. */
  noun: string;
  /** Whether the parent is an artifact, which presents the node and takes no edge of the proposed relation. */
  presents: boolean;
}

/** How the Steward of `parentId` would adopt `childId` beneath it with `relation`. */
export async function adoptionInstruction(
  parentId: string,
  childId: string,
  relation: string,
  known?: { kind: NodeKind }
): Promise<AdoptionInstruction> {
  const kind =
    known?.kind ??
    ((await rawQuery<{ kind: NodeKind }>(`SELECT kind FROM claims WHERE id::text = $1`, [parentId]))[0]?.kind ?? "claim");
  if (kind === "question") {
    const tool =
      relation === "answers"
        ? `add_answer (answer_id ${childId}, with the basis you judge)`
        : relation === "part_of"
          ? `add_subquestion (subquestion_id ${childId})`
          : relation === "assumes"
            ? `add_presupposition (claim_id ${childId})`
            : "add_relationship_edge";
    return { instruction: `If apt, attach it with ${tool}.`, noun: kind, presents: false };
  }
  if (kind !== "artifact") {
    return { instruction: "If apt, attach it with add_relationship_edge.", noun: kind, presents: false };
  }
  const subtype = await artifactSubtypeOf(parentId);
  const noun = ARTIFACT_NOUNS[subtype ?? "other"];
  return { instruction: artifactInstruction(subtype, noun, childId, relation), noun, presents: true };
}

function artifactInstruction(subtype: ArtifactSubtype | null, noun: string, childId: string, relation: string): string {
  const how =
    subtype === "list" || subtype === "timeline"
      ? `If it meets the ${noun}'s criteria, put it on the ${noun} with write_${subtype}_entry (node ${childId}), ` +
        `with a note that says why it qualifies.`
      : subtype === "safety_case"
        ? `If the case needs it, present it with write_case_element (node ${childId}), under the element it bears on, ` +
          `with a statement of what the case needs of it.`
        : subtype === "view"
          ? `If it belongs in the view, put it in the content with write_view ({"$node": "${childId}"}, at a place the schema marks for a node).`
        : `If it belongs in the ${noun}, embed it in the document with write_artifact_document ([claim:${childId}] ` +
          `inline, or {{node ${childId}}} on a line of its own).`;
  const where =
    subtype === "model"
      ? "in the description where it presents the node, and in the judgment (update_model_assessment) where it bears on a regime or on whether the model's parts fit together"
      : subtype === "list" || subtype === "timeline"
        ? "in the entry's note"
        : subtype === "safety_case"
          ? "in the element's statement, or by presenting it as a defeater where it doubts what the case argues"
          : subtype === "view"
          ? "where the view's form has a place for it, and in the judgment (update_artifact_assessment) otherwise"
          : "in the document where it presents the node";
  return (
    `${how} A ${noun} presents a node rather than taking it as a subclaim: the edge that follows says only that it ` +
    `presents it, and no edge records "${relation}". Where the proposed relation is right, say how the node bears ` +
    `on the ${noun} ${where}.`
  );
}
