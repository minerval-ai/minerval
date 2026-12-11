/**
 * Steward tools that correct structure the Steward already built (#741):
 * remove an edge, change its relation, take a subclaim out of an argument,
 * rename an argument or flip its stance, retire an argument, and rewrite the
 * note or kind of a lateral link (#1189).
 *
 * The add-only tools in steward-tools.ts let a Steward build its node's
 * decomposition (Part VII: it owns the node's structure), but a wrong edge
 * or a poor argument could never be undone, and re-adding an edge with
 * another relation made a second edge rather than retyping the first. Each
 * tool here acts only on the run's own node, and each writes an audit_log
 * row saying what it changed and why (§II.9: every operation is logged).
 *
 * executeStewardStructureTool returns null for a name it does not own, so
 * executeStewardTool can delegate to it.
 */
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import { getDb, rawQuery, withTransaction } from "../../db/client.js";
import { auditLog } from "../../db/schema.js";
import { CLAIM_LINK_GUIDANCE, CLAIM_LINK_KINDS, RELATION_TYPES, RELATION_GUIDANCE } from "../../schemas/common.js";
import { DRAWS_ON } from "../../schemas/kinds.js";
import { getLinksBetween, isClaimLinkKind, reviseLink, type HeldLink } from "../../services/claim-link-service.js";
import {
  getArgument,
  retireArgument,
  reviseArgument,
} from "../../services/argument-service.js";
import {
  deleteEdges,
  detachEdgeFromArgument,
  getEdgesBetween,
  insertRelationshipEdge,
  retypeEdge,
  setEdgeReasoning,
  type EdgeRecord,
} from "../../services/relationship-service.js";
import { notYourNode } from "./steward-ownership.js";
import { writeIdCandidates } from "./id-repair.js";
import { currentLabel } from "../usage-context.js";
import { mirroredRowMessage } from "../../services/mirrored-node-service.js";
import {
  overlaid,
  ownOverlay,
  placementOf,
  recordOverlay,
  setAsideFor,
  takeBackOverlay,
} from "../../services/overlay-service.js";

export const STEWARD_STRUCTURE_TOOL_NAMES = [
  "remove_subclaim_edge",
  "set_edge_relation",
  "ungroup_subclaim",
  "revise_argument",
  "retire_argument",
  "set_related_link",
] as const;

/** The structure tools that act on arguments, which a question does not have (§II.5). */
export const ARGUMENT_STRUCTURE_TOOL_NAMES = new Set(["ungroup_subclaim", "revise_argument", "retire_argument"]);

/**
 * The tool that takes back what a label holds over a row below it
 * (services/overlay-service.ts). Offered only where a deployment has more
 * than one label: elsewhere there is no layer below, and the Steward's
 * tools are the list they were.
 */
export const RESTORE_BELOW_TOOL = "restore_below";

const NAMES = new Set<string>([...STEWARD_STRUCTURE_TOOL_NAMES, RESTORE_BELOW_TOOL]);

const tick = (label: string) => `\`${label}\``;

/** Where the row below is, in the words a result uses: a label's name, or the public graph. */
const where = (below: string) => (below === "the public graph" ? below : tick(below));

/**
 * What a run is told when an edge or an argument it would remove is at a
 * layer below its own, and so was set aside at its own label instead.
 */
export function setAsideMessage(what: string, own: string, below: string): string {
  return (
    `Set aside at ${tick(own)}: ${what}. It is at ${where(below)}, which this run reads and does not change, and ` +
    `readers there see no difference. At ${tick(own)} it is shown as set aside with your reason, and the ` +
    `judgment at ${tick(own)} does not rest on it. restore_below takes this back.`
  );
}

export function getStewardStructureToolDefinitions(): Tool[] {
  return [
    {
      name: "remove_subclaim_edge",
      description:
        "Remove an edge from your node's decomposition: a subclaim that turned out not to bear " +
        "on it, or an edge made by mistake. The edge leaves every argument it was grouped under; " +
        "the child node stays in the graph with its own Steward. When the dependency is real but " +
        "typed wrongly, use set_edge_relation instead, which keeps its argument groupings. To take " +
        "a node out of a question's answer set, use remove_answer. Logged with your reasoning.",
      input_schema: {
        type: "object" as const,
        properties: {
          parent_id: { type: "string", description: "The UUID of the node you steward" },
          child_id: { type: "string", description: "The UUID of the subclaim to detach" },
          relation: {
            type: "string",
            description:
              "The relation of the edge to remove. Needed only when the child is joined to your " +
              "node by more than one edge.",
          },
          reasoning: { type: "string", description: "Why the edge does not belong" },
        },
        required: ["parent_id", "child_id", "reasoning"],
      },
    },
    {
      name: "set_edge_relation",
      description:
        "Change the relation of an edge in your node's decomposition, keeping the edge's argument " +
        "groupings. Calling add_relationship_edge with another relation would add a second edge " +
        "rather than correct the first. If an edge of the new relation already exists, the two " +
        "become one. Your reasoning becomes the edge's reasoning note, so pass the edge's current " +
        "relation to correct a note that misdescribes the subclaim while the relation stays right. " +
        "An artifact's draws_on edge, which records that it presents the node, has no relation to change and is " +
        "refused. Logged with your reasoning.",
      input_schema: {
        type: "object" as const,
        properties: {
          parent_id: { type: "string", description: "The UUID of the node you steward" },
          child_id: { type: "string", description: "The UUID of the subclaim" },
          relation: { type: "string", enum: [...RELATION_TYPES], description: RELATION_GUIDANCE },
          from_relation: {
            type: "string",
            description:
              "The edge's current relation. Needed only when the child is joined to your node by " +
              "more than one edge.",
          },
          reasoning: {
            type: "string",
            description:
              "Why the relation is the right one: how the subclaim bears on your node. It replaces " +
              "the edge's reasoning note.",
          },
        },
        required: ["parent_id", "child_id", "relation", "reasoning"],
      },
    },
    {
      name: "ungroup_subclaim",
      description:
        "Take a subclaim out of one of your node's arguments. The edge stays: the subclaim " +
        "remains in the claim's basis, or in any other argument it is grouped under. Rewrite the " +
        "argument's written form afterwards if it referenced the subclaim. To group a subclaim " +
        "under an argument, call add_relationship_edge with that argument_id. Logged with your " +
        "reasoning.",
      input_schema: {
        type: "object" as const,
        properties: {
          argument_id: { type: "string", description: "The UUID of the argument" },
          child_id: { type: "string", description: "The UUID of the subclaim to take out of it" },
          reasoning: { type: "string", description: "Why the subclaim is not part of this line of reasoning" },
        },
        required: ["argument_id", "child_id", "reasoning"],
      },
    },
    {
      name: "revise_argument",
      description:
        "Rename one of your node's arguments, or flip its stance when it was recorded on the wrong " +
        "side (an argument whose content is evidence against the claim, recorded as for). A flip " +
        "changes the argument's conclusion, so its current evaluation is retired: rewrite the " +
        "written form with write_argument if it reads the wrong way, and evaluate it again. An " +
        "argument about a quantity has no stance; revise what it shows with set_argument_shows. " +
        "Logged with your reasoning.",
      input_schema: {
        type: "object" as const,
        properties: {
          argument_id: { type: "string", description: "The UUID of the argument" },
          name: { type: "string", description: "A new name, by its reasoning, when the old one misdescribes it" },
          stance: {
            type: "string",
            enum: ["for", "against"],
            description: "The corrected stance: for when its conclusion is the claim, against when it is the denial",
          },
          reasoning: { type: "string", description: "Why the change is right" },
        },
        required: ["argument_id", "reasoning"],
      },
    },
    {
      name: "retire_argument",
      description:
        "Retire one of your node's arguments: one that no longer belongs, because a Steward mapping " +
        "the claim from scratch today would not put it there (§III.2), one that duplicates another, or " +
        "one created by mistake. Its name and record are no reason to keep it: retiring preserves " +
        "them, and it is kept in history with your reason, " +
        "and leaves the page and the arguments get_claim lists. Its subclaims keep their edges and " +
        "return to the claim's basis, or stay in any other argument they are grouped under; remove " +
        "with remove_subclaim_edge any that no longer belong. Logged with your reasoning.",
      input_schema: {
        type: "object" as const,
        properties: {
          argument_id: { type: "string", description: "The UUID of the argument" },
          reasoning: { type: "string", description: "Why the argument should be left out; kept as its retirement reason" },
        },
        required: ["argument_id", "reasoning"],
      },
    },
    {
      name: "set_related_link",
      description:
        "Correct a lateral link (add_related_claim) between your node and another: rewrite a " +
        "reasoning note that misdescribes how the two stand to each other, or change the link's " +
        "kind. Calling add_related_claim again leaves an existing link as it is. Your reasoning " +
        "becomes the link's note, which readers of both claims see beside the see-also, so write " +
        "it as the note and not as an account of the correction; pass the link's current kind to " +
        "correct the note alone. If a link of the new kind already exists, the two become one. " +
        "A link that should not be there at all is the Curator's to remove (escalate_to_curator). " +
        "Logged with the note it replaces.",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string", description: "The UUID of the node you steward" },
          other_claim_id: { type: "string", description: "The UUID of the claim it is linked to" },
          kind: { type: "string", enum: [...CLAIM_LINK_KINDS], description: CLAIM_LINK_GUIDANCE },
          from_kind: {
            type: "string",
            description:
              "The link's current kind. Needed only when the two claims are joined by more than one link.",
          },
          reasoning: {
            type: "string",
            description: "Why a reader of either claim would want the other. It replaces the link's reasoning note.",
          },
        },
        required: ["claim_id", "other_claim_id", "kind", "reasoning"],
      },
    },
    ...(overlaid() ? [RESTORE_BELOW_DEFINITION] : []),
  ];
}

const RESTORE_BELOW_DEFINITION: Tool = {
  name: RESTORE_BELOW_TOOL,
  description:
    "Take back what this run's label holds over a row at a label it reads, so that its readers and its " +
    "judgment go by the layer below again. With claim_id alone: the label's own importance and " +
    "contestation for the node. With child_id: an edge it set aside. With argument_id: an argument it " +
    "set aside. An edge or argument that a label this one reads set aside is counted at this label the " +
    "same way. Logged with your reasoning.",
  input_schema: {
    type: "object" as const,
    properties: {
      claim_id: { type: "string", description: "The UUID of the node you steward" },
      child_id: { type: "string", description: "The UUID of the subclaim whose edge was set aside" },
      relation: { type: "string", description: "The edge's relation. Needed only when the child is joined to your node by more than one edge." },
      argument_id: { type: "string", description: "The UUID of the argument that was set aside" },
      reasoning: { type: "string", description: "Why the layer below is right for this label after all" },
    },
    required: ["claim_id", "reasoning"],
  },
};

function refuse(message: string): string {
  return JSON.stringify({ success: false, message });
}

/** A write given an argument id that names nothing: refused, with the nearest argument ids the run has seen. */
async function refuseMissingArgument(argumentId: string): Promise<string> {
  return JSON.stringify({
    success: false,
    message: `Argument not found: ${argumentId}`,
    ...(await writeIdCandidates(argumentId, "argument")),
  });
}

async function logStructureChange(claimId: string, action: string, reasoning: string): Promise<void> {
  await getDb().insert(auditLog).values({ claimId, action, reasoning, createdBy: "claim_steward", sensitivityLabel: currentLabel() });
}

/** "requires edge, grouped under 'the argument from X'" for an audit line. */
async function describeEdge(edge: EdgeRecord): Promise<string> {
  if (edge.argument_ids.length === 0) return `${edge.relation_type} edge, in the basis`;
  const names = await rawQuery<{ id: string; name: string | null }>(
    `SELECT id, name FROM arguments WHERE id = ANY($1::uuid[])`,
    [edge.argument_ids]
  );
  const label = names.map((n) => (n.name ? `"${n.name}"` : n.id)).join(", ");
  return `${edge.relation_type} edge, grouped under ${label}`;
}

/** The one edge a call means: by relation when given, else the only edge. */
function pickEdge(
  edges: EdgeRecord[],
  relation: string | null,
  parentId: string,
  childId: string,
  field: string
): EdgeRecord | string {
  if (edges.length === 0) {
    return refuse(`Node ${childId} is not a subclaim of ${parentId}; nothing to change.`);
  }
  if (relation) {
    const edge = edges.find((e) => e.relation_type === relation);
    return (
      edge ??
      refuse(
        `There is no ${relation} edge from ${parentId} to ${childId}. Its edges: ` +
          `${edges.map((e) => e.relation_type).join(", ")}.`
      )
    );
  }
  if (edges.length > 1) {
    return refuse(
      `${childId} is joined to ${parentId} by ${edges.length} edges ` +
        `(${edges.map((e) => e.relation_type).join(", ")}); pass ${field} to say which.`
    );
  }
  return edges[0]!;
}

async function liveArgument(
  argumentId: string
): Promise<{ id: string; claimId: string; name: string | null; stance: string } | string> {
  const argument = await getArgument(argumentId);
  if (!argument) return refuseMissingArgument(argumentId);
  if (argument.retiredAt) {
    return refuse(`Argument ${argumentId} was retired (${argument.retiredReason ?? "no reason recorded"}).`);
  }
  const foreign = notYourNode(argument.claimId, `argument ${argumentId}`);
  if (foreign) return foreign;
  return argument;
}

export async function executeStewardStructureTool(
  name: string,
  input: Record<string, unknown>
): Promise<string | null> {
  if (!NAMES.has(name)) return null;
  const reasoning = String(input.reasoning ?? "").trim();
  if (!reasoning) return refuse("reasoning is required: say why, for the audit log.");

  switch (name) {
    case "remove_subclaim_edge": {
      const parentId = String(input.parent_id ?? "");
      const childId = String(input.child_id ?? "");
      const relation = input.relation ? String(input.relation).toLowerCase() : null;
      const foreign = notYourNode(parentId, "that edge");
      if (foreign) return foreign;
      if (relation === "answers") {
        return refuse("An answer leaves a question's answer set through remove_answer, which keeps the set's bookkeeping.");
      }
      const edges = await getEdgesBetween(parentId, childId);
      const edge = pickEdge(edges, relation, parentId, childId, "relation");
      if (typeof edge === "string") return edge;
      if (edge.relation_type === "answers") {
        return refuse("That edge makes the node a candidate answer; remove it with remove_answer.");
      }
      const described = await describeEdge(edge);
      // An edge at a layer below this run's label is not this run's to
      // remove. What its label says of it is its own row: the edge is set
      // aside at the label, with the reason (services/overlay-service.ts).
      const edgeAt = await placementOf("claim_relationships", edge.id);
      if (edgeAt?.below) {
        const recorded = await recordOverlay({
          table: "claim_relationships",
          id: edge.id,
          kind: "set_aside",
          value: 1,
          reason: reasoning,
          createdBy: "claim_steward",
        });
        await logStructureChange(
          parentId,
          "remove_subclaim_edge",
          `Set aside at ${recorded.label} the ${described}, to ${childId}, which is at ${recorded.below}: ${reasoning}`
        );
        return JSON.stringify({
          success: true,
          message: setAsideMessage(`the ${described}, from ${parentId} to ${childId}`, recorded.label, recorded.below),
          set_aside_relationship_id: edge.id,
        });
      }
      await deleteEdges([edge.id]);
      await logStructureChange(
        parentId,
        "remove_subclaim_edge",
        `Removed the ${described}, to ${childId} (edge reasoning: "${edge.reasoning}"): ${reasoning}`
      );
      const [{ n } = { n: 0 }] = await rawQuery<{ n: number }>(
        `SELECT count(*)::int AS n FROM claim_relationships WHERE child_claim_id = $1`,
        [childId]
      );
      return JSON.stringify({
        success: true,
        message:
          `Removed the ${described}, from ${parentId} to ${childId}.` +
          (edge.argument_ids.length > 0
            ? ` Rewrite the written form of any argument that referenced it (write_argument).`
            : "") +
          (n === 0 ? ` ${childId} now has no parent; it stays in the graph as a node of its own.` : ""),
        removed_relationship_id: edge.id,
      });
    }

    case "set_edge_relation": {
      const parentId = String(input.parent_id ?? "");
      const childId = String(input.child_id ?? "");
      const relation = String(input.relation ?? "").toLowerCase();
      const fromRelation = input.from_relation ? String(input.from_relation).toLowerCase() : null;
      const foreign = notYourNode(parentId, "that edge");
      if (foreign) return foreign;
      if (!(RELATION_TYPES as readonly string[]).includes(relation)) {
        return refuse(`Unknown relation "${relation}". Use one of: ${RELATION_TYPES.join(", ")}.`);
      }
      const edges = await getEdgesBetween(parentId, childId);
      const edge = pickEdge(edges, fromRelation, parentId, childId, "from_relation");
      if (typeof edge === "string") return edge;
      if (edge.relation_type === "answers" || edge.relation_type === "part_of") {
        return refuse(
          `A ${edge.relation_type} edge is part of a question's structure (§II.5); it changes through ` +
            `the question tools, not by retyping.`
        );
      }
      // An artifact's edge says only that it presents the node, and is kept
      // beside its document, entries or case structure (DRAWS_ON). Retyped,
      // it would be a decomposition edge an artifact does not hold (§III.1),
      // and the next write would add the presenting edge again (#1402).
      if (edge.relation_type === DRAWS_ON) {
        return refuse(
          "That edge says only that your artifact presents the node; it follows what the artifact presents and has " +
            "no relation to change. Say how the node bears on the artifact in its own words: where it presents the " +
            "node, and, for a model, in its judgment."
        );
      }
      // An edge at a layer below this run's label keeps its relation and
      // its note there. Where this label reads the dependency differently,
      // it records its own edge with the relation it means and sets the
      // one below aside: two rows of its own, and no change below.
      const retypedAt = await placementOf("claim_relationships", edge.id);
      if (retypedAt?.below) {
        if (edge.relation_type === relation) {
          return refuse(
            `Not changed: this ${relation} edge is at ${where(retypedAt.origin === "mirror" ? "the public graph" : retypedAt.label)}, ` +
              `which this run reads and does not change, and its note is that label's words. Say how you ` +
              `read the dependency in your own judgment.`
          );
        }
        const own = await insertRelationshipEdge({ parentId, childId, relationType: relation, reasoning, createdBy: "claim_steward" });
        const recorded = await recordOverlay({
          table: "claim_relationships",
          id: edge.id,
          kind: "set_aside",
          value: 1,
          reason: `Read at ${currentLabel()} as ${relation}: ${reasoning}`,
          createdBy: "claim_steward",
        });
        await logStructureChange(
          parentId,
          "set_edge_relation",
          `At ${recorded.label}, the edge to ${childId} is ${relation}; the ${edge.relation_type} edge at ${recorded.below} is set aside: ${reasoning}`
        );
        return JSON.stringify({
          success: true,
          message:
            `At ${tick(recorded.label)} the edge from ${parentId} to ${childId} is now ${relation}, a row of its own. ` +
            setAsideMessage(`the ${edge.relation_type} edge`, recorded.label, recorded.below),
          relationship_id: own.id,
          set_aside_relationship_id: edge.id,
        });
      }
      if (edge.relation_type === relation) {
        // Same relation: the call corrects the edge's reasoning note (#833).
        if ((edge.reasoning ?? "").trim() === reasoning) {
          return JSON.stringify({
            success: true,
            message: `The edge is already ${relation} with that reasoning; nothing changed.`,
          });
        }
        await setEdgeReasoning(edge.id, reasoning);
        await logStructureChange(
          parentId,
          "set_edge_relation",
          `Rewrote the reasoning of the ${relation} edge to ${childId} (old edge reasoning: ` +
            `"${edge.reasoning}"): ${reasoning}`
        );
        return JSON.stringify({
          success: true,
          message:
            `The edge from ${parentId} to ${childId} stays ${relation}; its reasoning now reads your ` +
            `new note, with its argument groupings kept.`,
          relationship_id: edge.id,
        });
      }
      const result = await withTransaction((tx) => retypeEdge(edge.id, relation, reasoning, tx));
      await logStructureChange(
        parentId,
        "set_edge_relation",
        `Changed the edge to ${childId} from ${edge.relation_type} to ${relation}` +
          (result.merged ? ` (merged into the existing ${relation} edge)` : "") +
          ` (old edge reasoning: "${edge.reasoning}"): ${reasoning}`
      );
      return JSON.stringify({
        success: true,
        message:
          `The edge from ${parentId} to ${childId} is now ${relation}` +
          (result.merged
            ? `; it was merged into the ${relation} edge that already existed, with the argument groupings of both.`
            : `, with its argument groupings kept.`),
        relationship_id: result.id,
      });
    }

    case "ungroup_subclaim": {
      const argument = await liveArgument(String(input.argument_id ?? ""));
      if (typeof argument === "string") return argument;
      const childId = String(input.child_id ?? "");
      const edges = (await getEdgesBetween(argument.claimId, childId)).filter((e) =>
        e.argument_ids.includes(argument.id)
      );
      if (edges.length === 0) {
        return refuse(`${childId} is not grouped under argument "${argument.name ?? argument.id}".`);
      }
      await withTransaction(async (tx) => {
        for (const e of edges) await detachEdgeFromArgument(argument.id, e.id, tx);
      });
      await logStructureChange(
        argument.claimId,
        "ungroup_subclaim",
        `Took ${childId} out of argument "${argument.name ?? argument.id}": ${reasoning}`
      );
      return JSON.stringify({
        success: true,
        message:
          `Took ${childId} out of argument "${argument.name ?? argument.id}"; its edge stays. ` +
          `Rewrite the argument's written form if it referenced it (write_argument).`,
      });
    }

    case "revise_argument": {
      const argument = await liveArgument(String(input.argument_id ?? ""));
      if (typeof argument === "string") return argument;
      const newName = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
      const rawStance = input.stance === undefined ? undefined : String(input.stance).toLowerCase();
      if (rawStance !== undefined && rawStance !== "for" && rawStance !== "against") {
        return refuse(`stance must be "for" or "against".`);
      }
      if (rawStance !== undefined && argument.stance === "neutral") {
        return refuse("An argument about a quantity has no stance; record what it shows with set_argument_shows.");
      }
      const stance = rawStance === argument.stance ? undefined : (rawStance as "for" | "against" | undefined);
      if (newName === undefined && stance === undefined) {
        return refuse("Nothing to change: pass a new name, or a stance different from the current one.");
      }
      const { evaluationRetired } = await reviseArgument({ argumentId: argument.id, name: newName, stance });
      const changes = [
        ...(newName !== undefined ? [`renamed from "${argument.name ?? ""}" to "${newName}"`] : []),
        ...(stance !== undefined ? [`stance flipped from ${argument.stance} to ${stance}`] : []),
      ].join(" and ");
      await logStructureChange(argument.claimId, "revise_argument", `Argument ${argument.id} ${changes}: ${reasoning}`);
      return JSON.stringify({
        success: true,
        message:
          `Argument ${argument.id} ${changes}.` +
          (stance !== undefined
            ? ` Its conclusion is now the claim${stance === "against" ? "'s denial" : ""}: rewrite the ` +
              `written form with write_argument if it reads the other way, and evaluate it again` +
              (evaluationRetired ? " (its previous evaluation was retired)." : ".")
            : ""),
      });
    }

    case "retire_argument": {
      const argument = await liveArgument(String(input.argument_id ?? ""));
      if (typeof argument === "string") return argument;
      // An argument at a layer below this run's label is set aside at the
      // label, as an edge is: it stays where it is for the readers below.
      const argumentAt = await placementOf("arguments", argument.id);
      if (argumentAt?.below) {
        const recorded = await recordOverlay({
          table: "arguments",
          id: argument.id,
          kind: "set_aside",
          value: 1,
          reason: reasoning,
          createdBy: "claim_steward",
        });
        await logStructureChange(
          argument.claimId,
          "retire_argument",
          `Set aside at ${recorded.label} argument "${argument.name ?? argument.id}" (${argument.id}), which is at ${recorded.below}: ${reasoning}`
        );
        return JSON.stringify({
          success: true,
          message: setAsideMessage(`argument "${argument.name ?? argument.id}"`, recorded.label, recorded.below),
          set_aside_argument_id: argument.id,
        });
      }
      const { released } = await retireArgument({ argumentId: argument.id, reason: reasoning });
      await logStructureChange(
        argument.claimId,
        "retire_argument",
        `Retired argument "${argument.name ?? argument.id}" (${argument.id})` +
          (released.length > 0 ? `, releasing ${released.map((r) => r.id).join(", ")}` : "") +
          `: ${reasoning}`
      );
      return JSON.stringify({
        success: true,
        message:
          `Retired argument "${argument.name ?? argument.id}"; it is kept in history with your reason.` +
          (released.length > 0
            ? ` Its ${released.length} subclaim(s) keep their edges and are back in the basis or ` +
              `their other arguments: ${released.map((r) => `${r.id} ("${r.text.slice(0, 60)}")`).join("; ")}. ` +
              `Remove any that no longer belong with remove_subclaim_edge.`
            : ""),
      });
    }

    case "set_related_link": {
      const claimId = String(input.claim_id ?? "");
      const otherClaimId = String(input.other_claim_id ?? "");
      const kind = String(input.kind ?? "").toLowerCase();
      const fromKind = input.from_kind ? String(input.from_kind).toLowerCase() : null;
      const foreign = notYourNode(claimId, "that link");
      if (foreign) return foreign;
      if (!isClaimLinkKind(kind)) {
        return refuse(`Unknown link kind "${kind}". Use one of: ${CLAIM_LINK_KINDS.join(", ")}.`);
      }
      const links = await getLinksBetween(claimId, otherClaimId);
      if (links.length === 0) {
        return JSON.stringify({
          success: false,
          message: `There is no lateral link between ${claimId} and ${otherClaimId}; record one with add_related_claim.`,
          ...(await writeIdCandidates(otherClaimId)),
        });
      }
      const kinds = [...new Set(links.map((l) => l.kind))];
      if (fromKind && !kinds.includes(fromKind)) {
        return refuse(`There is no ${fromKind} link between ${claimId} and ${otherClaimId}. Their links: ${kinds.join(", ")}.`);
      }
      if (!fromKind && kinds.length > 1) {
        return refuse(
          `${claimId} and ${otherClaimId} are joined by ${kinds.length} links (${kinds.join(", ")}); pass from_kind to say which.`
        );
      }
      const current = fromKind ?? kinds[0]!;
      // A link is read from the lowest layer that holds it (claim-link-service.ts), and a row
      // at a layer below this run's label is that layer's words: there is no setting a link
      // aside, so it is refused, as an edge's note at a layer below is.
      const belowMessage = (l: HeldLink) =>
        l.origin === "mirror"
          ? mirroredRowMessage("the link's kind and note")
          : `Not changed: the ${l.kind} link is at ${tick(l.sensitivity_label)}, which this run reads and does not ` +
            `change, and its note is that label's words. Say how you read the relation in your own judgment.`;
      const below = links.find((l) => l.kind === current && !l.own);
      if (below) return refuse(belowMessage(below));
      const link = links.find((l) => l.kind === current)!;
      if (kind === current) {
        if ((link.reasoning ?? "").trim() === reasoning) {
          return JSON.stringify({ success: true, message: `The link is already ${kind} with that reasoning; nothing changed.`, link_id: link.id });
        }
      } else {
        const taken = links.find((l) => l.kind === kind && !l.own);
        if (taken) return refuse(belowMessage(taken));
      }
      const result = await withTransaction((tx) => reviseLink(link.id, kind, reasoning, tx));
      await logStructureChange(
        claimId,
        "set_related_link",
        (kind === current
          ? `Rewrote the reasoning of the ${kind} link to ${otherClaimId}`
          : `Changed the link to ${otherClaimId} from ${current} to ${kind}` +
            (result.merged ? ` (merged into the existing ${kind} link)` : "")) +
          ` (old link reasoning: "${link.reasoning}"): ${reasoning}`
      );
      return JSON.stringify({
        success: true,
        message:
          (kind === current
            ? `The link between ${claimId} and ${otherClaimId} stays ${kind}; its reasoning now reads your new note`
            : `The link between ${claimId} and ${otherClaimId} is now ${kind}` +
              (result.merged ? `; it was merged into the ${kind} link that already existed, which carries your note` : `, with your note`)) +
          `, on both claims' pages.`,
        link_id: result.id,
      });
    }

    case RESTORE_BELOW_TOOL: {
      const nodeId = String(input.claim_id ?? "");
      const foreign = notYourNode(nodeId, "that");
      if (foreign) return foreign;
      const own = currentLabel();
      const argumentId = input.argument_id ? String(input.argument_id) : null;
      const childId = input.child_id ? String(input.child_id) : null;
      if (!argumentId && !childId) {
        const took = [
          (await takeBackOverlay("claims", nodeId, "importance")) ? "importance" : null,
          (await takeBackOverlay("claims", nodeId, "contestation")) ? "contestation" : null,
        ].filter(Boolean);
        if (took.length === 0) {
          return refuse(`${tick(own)} holds no importance or contestation of its own for ${nodeId}; nothing to take back.`);
        }
        await logStructureChange(nodeId, RESTORE_BELOW_TOOL, `Took back the ${took.join(" and ")} held at ${own}: ${reasoning}`);
        return JSON.stringify({
          success: true,
          message: `${tick(own)} no longer holds its own ${took.join(" and ")} for ${nodeId}; its readers and work go by the layer below.`,
        });
      }
      let table: "claim_relationships" | "arguments";
      let id: string;
      let what: string;
      if (argumentId) {
        const argument = await getArgument(argumentId);
        if (!argument || argument.claimId !== nodeId) return refuseMissingArgument(argumentId);
        table = "arguments";
        id = argument.id;
        what = `argument "${argument.name ?? argument.id}"`;
      } else {
        const relation = input.relation ? String(input.relation).toLowerCase() : null;
        const edge = pickEdge(await getEdgesBetween(nodeId, childId!), relation, nodeId, childId!, "relation");
        if (typeof edge === "string") return edge;
        table = "claim_relationships";
        id = edge.id;
        what = `the ${edge.relation_type} edge to ${childId}`;
      }
      const standing = await setAsideFor(table, id);
      if (!standing?.set_aside) return refuse(`Nothing to take back: ${what} is not set aside at a label this run reads.`);
      if (await ownOverlay(table, id, "set_aside")) {
        await takeBackOverlay(table, id, "set_aside");
      } else {
        // A label this one reads set it aside: this label counts it, as a row of its own over that one.
        await recordOverlay({ table, id, kind: "set_aside", value: 0, reason: reasoning, createdBy: "claim_steward" });
      }
      await logStructureChange(nodeId, RESTORE_BELOW_TOOL, `Counted again at ${own}: ${what}: ${reasoning}`);
      return JSON.stringify({
        success: true,
        message:
          `${what[0]!.toUpperCase()}${what.slice(1)} counts again at ${tick(own)}` +
          (standing.label === own ? "." : `; it stays set aside at ${tick(standing.label)}, whose readers see no difference.`),
      });
    }
  }
  return null;
}
