/**
 * A selection of nodes going down through a gate as themselves (#1363;
 * docs/the-gate.md, "A selection").
 *
 * Every other kind of item arrives on the other side as a source, or as
 * what its kind does there. A selection arrives as rows of the same kinds
 * it was made of: each node at the label things come from arrives as a
 * node at the destination, with its arguments and the edges among the
 * selected nodes and to nodes the destination already reads; its judgment
 * arrives beside it as that label's judgment, never in force there
 * (arrived_judgments; constitution §VIII.4, §VIII.6).
 *
 * The gate works on a selection as on any item: its parts are the rows'
 * text fields as written, divided as a page's are, each resting on the
 * parties whose material it draws on; the Redactor, a person and the
 * fingerprint act on them. What is always shown is the structure, in the
 * item's header, under keys that name nothing on the other side: which
 * kind each node is, its verdict, which node each edge joins and how it
 * bears, which argument each premise belongs to, and which part is which
 * field of which row. A node whose wording is held does not arrive, and
 * whatever pointed at it says that something was held back.
 *
 * This file composes the item at the label it comes from, and writes what
 * arrived at the label it goes to. The gate itself is the same as for any
 * item (gate-service.ts, release-gate-service.ts).
 */
import { createHash } from "node:crypto";
import { rawQuery, withTransaction } from "../db/client.js";
import { publishedLabel } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import { descriptorOf, paragraphsOf } from "./page-parts.js";

/** A part of a selection as composed: which field of which row it is, and its text as written. */
export interface SelectionPart {
  kind: string;
  descriptor: string;
  text: string;
  needs: string[];
}

/** Which row of the item a part belongs to, and which of its fields. */
interface PartOf {
  of: string;
  field: "wording" | "summary" | "reasoning" | "edge_reasoning" | "name" | "content" | "evaluation";
}

/** One end of an edge: a node of the selection by its key, or a node the destination already reads, by its id. */
type End = { node: string } | { reads: string };

interface HeaderNode {
  key: string;
  kind: string;
  judgment: { kind: string; verdict: Record<string, unknown>; judged_at: string } | null;
}
interface HeaderEdge {
  key: string;
  parent: End;
  child: End;
  relation: string;
  answer_basis: string | null;
}
interface HeaderArgument {
  key: string;
  node: string;
  stance: string;
  premises: string[];
  evaluation: { verdict: string; decisive: boolean; judged_at: string } | null;
}

/** What is always shown of a selection: its structure, under keys that name nothing on the other side. */
export interface SelectionHeader {
  nodes: HeaderNode[];
  edges: HeaderEdge[];
  arguments: HeaderArgument[];
  parts_of: PartOf[];
  /** What the selection names that does not go, counted: nodes not at its label, edges and premises to what does not go. */
  not_shown: { nodes: number; edges: number; premises: number };
}

export class SelectionError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

const JUDGMENT_VIEWS: Record<string, { view: string; kind: string }> = {
  claim: { view: "assessments_versions", kind: "assessment" },
  quantity: { view: "quantity_estimates_versions", kind: "quantity_estimate" },
  question: { view: "question_assessments_versions", kind: "question_assessment" },
  artifact: { view: "artifact_assessments_versions", kind: "artifact_assessment" },
};

/**
 * Record a selection of nodes at `label`, to be offered to a gate. Each
 * node must be one the person reads (`visible`, looked up under their own
 * clearance by the caller). Returns the selection's id.
 */
export async function makeSelection(input: { nodeIds: readonly string[]; label: string; madeBy: string | null; holding: readonly string[] }): Promise<string> {
  const nodeIds = [...new Set(input.nodeIds)];
  if (nodeIds.length === 0) throw new SelectionError("NO_NODES", "Name at least one node.");
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO gate_selections (node_ids, made_by, made_holding, sensitivity_label) VALUES ($1::uuid[], $2, $3::text[], $4) RETURNING id`,
    [nodeIds, input.madeBy, [...input.holding], input.label]
  );
  return row!.id;
}

/** The key a row is known by on the other side: it names nothing there, and is the same for every version of the selection. */
const keyOf = (selectionId: string, rowId: string): string =>
  createHash("sha256").update(`minerval-gate-selection/1\n${selectionId}\n${rowId}`, "utf8").digest("hex").slice(0, 32);

/**
 * The item for a selection, composed from its rows as they stand at
 * `fromLabel`. Run at `fromLabel`. Null where none of its nodes is at that
 * label any more.
 */
export async function composeSelection(input: {
  selectionId: string;
  fromLabel: string;
  toLabel: string | null;
  ownOrganization: string;
}): Promise<{ at: Date; header: SelectionHeader; parts: SelectionPart[] } | null> {
  const { partiesUnderNodes } = await import("./release-service.js");
  const to = { to_label: input.toLabel, to_outside: input.toLabel === null };
  const needsOf = (nodeIds: readonly string[], extra: readonly string[] = []) => partiesUnderNodes(nodeIds, to, input.ownOrganization, extra);
  const [selection] = await rawQuery<{ node_ids: string[]; made_at: Date }>(
    `SELECT node_ids, made_at FROM gate_selections WHERE id = $1 AND sensitivity_label = $2`,
    [input.selectionId, input.fromLabel]
  );
  if (!selection) return null;
  const [reach] = await rawQuery<{ reads: string[] }>(`SELECT minerval_labels_readable_from(ARRAY[$1::text]) AS reads`, [input.toLabel ?? publishedLabel()]);
  const destinationReads = new Set(reach!.reads);
  const nodes = await rawQuery<{ id: string; kind: string; text: string; label: string }>(
    `SELECT id, kind, text, sensitivity_label AS label FROM claims WHERE id = ANY($1::uuid[]) AND state = 'active' ORDER BY array_position($1::uuid[], id)`,
    [selection.node_ids]
  );
  const carried = nodes.filter((n) => n.label === input.fromLabel);
  if (carried.length === 0) return null;
  const carriedIds = new Set(carried.map((n) => n.id));
  const key = (rowId: string) => keyOf(input.selectionId, rowId);

  // A node the destination already reads is pointed at by its id; a node of the selection by its key. Anything
  // else (a node at a third label, or one the selection does not carry) is not shown, and is counted.
  const endsAt = new Map<string, End | null>();
  const endOf = async (nodeId: string): Promise<End | null> => {
    if (carriedIds.has(nodeId)) return { node: key(nodeId) };
    if (!endsAt.has(nodeId)) {
      const [n] = await rawQuery<{ label: string }>(`SELECT sensitivity_label AS label FROM claims WHERE id = $1`, [nodeId]);
      endsAt.set(nodeId, n && destinationReads.has(n.label) ? { reads: nodeId } : null);
    }
    return endsAt.get(nodeId)!;
  };

  const header: SelectionHeader = { nodes: [], edges: [], arguments: [], parts_of: [], not_shown: { nodes: selection.node_ids.length - carried.length, edges: 0, premises: 0 } };
  const parts: SelectionPart[] = [];
  const push = (of: string, field: PartOf["field"], kind: string, descriptor: string, text: string, needs: string[]) => {
    header.parts_of.push({ of, field });
    parts.push({ kind, descriptor, text, needs });
  };
  let at = selection.made_at;

  for (const n of carried) {
    const k = key(n.id);
    const needs = await needsOf([n.id]);
    push(k, "wording", "wording", "wording", n.text, needs);
    const spec = JUDGMENT_VIEWS[n.kind] ?? JUDGMENT_VIEWS.claim!;
    // This label's own version: a version another label made is that label's to send.
    const [v] = await rawQuery<Record<string, unknown>>(`SELECT * FROM ${spec.view} WHERE claim_id = $1 AND sensitivity_label = $2`, [n.id, input.fromLabel]);
    let judgment: HeaderNode["judgment"] = null;
    if (v) {
      const judgedAt = new Date(v.assessed_at as string | Date);
      if (judgedAt > at) at = judgedAt;
      judgment = { kind: spec.kind, verdict: await verdictOf(spec.kind, v, endOf), judged_at: judgedAt.toISOString() };
      for (const p of paragraphsOf(v.summary as string | null)) push(k, "summary", "summary", "summary", p, needs);
      for (const p of paragraphsOf((v.reasoning_trace ?? v.work) as string | null)) push(k, "reasoning", "reasoning", "reasoning", p, needs);
    }
    header.nodes.push({ key: k, kind: n.kind, judgment });
  }

  const edges = await rawQuery<{ id: string; parent: string; child: string; relation: string; answer_basis: string | null; reasoning: string }>(
    `SELECT id, parent_claim_id AS parent, child_claim_id AS child, relation_type AS relation, answer_basis, reasoning
       FROM claim_relationships
      WHERE sensitivity_label = $2 AND (parent_claim_id = ANY($1::uuid[]) OR child_claim_id = ANY($1::uuid[]))
      ORDER BY created_at, id`,
    [[...carriedIds], input.fromLabel]
  );
  const carriedEdges = new Set<string>();
  for (const e of edges) {
    const parent = await endOf(e.parent);
    const child = await endOf(e.child);
    if (!parent || !child) {
      header.not_shown.edges++;
      continue;
    }
    carriedEdges.add(e.id);
    const k = key(e.id);
    header.edges.push({ key: k, parent, child, relation: e.relation, answer_basis: e.answer_basis });
    push(k, "edge_reasoning", "subclaim", "subclaim", e.reasoning, await needsOf([e.child]));
  }

  const args = await rawQuery<{ id: string; claim_id: string; name: string | null; stance: string; content: string }>(
    `SELECT id, claim_id, name, stance, content FROM arguments
      WHERE claim_id = ANY($1::uuid[]) AND sensitivity_label = $2 AND retired_at IS NULL AND merged_into IS NULL
      ORDER BY created_at, id`,
    [[...carriedIds], input.fromLabel]
  );
  for (const a of args) {
    const premises = await rawQuery<{ relationship_id: string; child: string }>(
      `SELECT s.relationship_id, r.child_claim_id AS child FROM argument_subclaims s JOIN claim_relationships r ON r.id = s.relationship_id
        WHERE s.argument_id = $1 ORDER BY s.created_at, r.id`,
      [a.id]
    );
    const passages = await rawQuery<{ source_id: string }>(`SELECT DISTINCT source_id FROM argument_instances WHERE argument_id = $1 AND dismissed_at IS NULL`, [a.id]);
    const needs = await needsOf(premises.map((p) => p.child), passages.map((p) => p.source_id));
    const shown = premises.filter((p) => carriedEdges.has(p.relationship_id));
    header.not_shown.premises += premises.length - shown.length;
    const [ev] = await rawQuery<{ verdict: string; decisive: boolean; content: string; assessed_at: Date }>(
      `SELECT verdict, decisive, content, created_at AS assessed_at FROM argument_evaluations_versions WHERE argument_id = $1 AND sensitivity_label = $2`,
      [a.id, input.fromLabel]
    );
    const k = key(a.id);
    header.arguments.push({
      key: k,
      node: key(a.claim_id),
      stance: a.stance,
      premises: shown.map((p) => key(p.relationship_id)),
      evaluation: ev ? { verdict: ev.verdict, decisive: ev.decisive === true, judged_at: new Date(ev.assessed_at).toISOString() } : null,
    });
    if (a.name) push(k, "name", "argument_name", "argument_name", a.name, needs);
    push(k, "content", "argument", descriptorOf("argument", a.stance), a.content, needs);
    for (const p of paragraphsOf(ev?.content)) push(k, "evaluation", "evaluation", "evaluation", p, needs);
  }
  return { at, header, parts };
}

/**
 * A judgment's verdict as always shown: its status or estimate, in the
 * fields a page's header gives them (release-service.ts, readPage). A
 * question's favored answers are named as the selection names nodes, and
 * one that does not go is left out.
 */
async function verdictOf(kind: string, v: Record<string, unknown>, endOf: (id: string) => Promise<End | null>): Promise<Record<string, unknown>> {
  if (kind === "assessment") return { status: v.status, confidence: v.confidence, credence: v.claim_credence ?? null };
  if (kind === "quantity_estimate") return { estimate: v.estimate };
  if (kind === "artifact_assessment") return { fidelity: v.fidelity, case_verdict: v.verdict ?? null, confidence: v.confidence ?? null };
  const favored: End[] = [];
  for (const id of (v.favored_claim_ids as string[] | null) ?? []) {
    const end = await endOf(id);
    if (end) favored.push(end);
  }
  return { standing: v.standing, confidence: v.confidence ?? null, favored_answers: favored };
}

// ---- arrival ------------------------------------------------------------------

/** A part of the item as it came through: its text where it was released, and what stands in its place where it is held. */
export interface ArrivedPart {
  descriptor: string;
  released: boolean;
  /** The text as released, or the words that name it as held. */
  shown: string;
}

const toVector = (v: number[]): string => `[${v.join(",")}]`;

/**
 * Write what came through at the destination label: each node whose
 * wording was released as a node there, with its edges, arguments and
 * premises, and its judgment and its arguments' evaluations beside it as
 * the other label's. A later version of the same selection updates what
 * the earlier one wrote. Called inside bothSides. Returns the nodes that
 * arrived for the first time.
 */
export async function arriveSelection(input: {
  pageId: string;
  releaseId: string;
  destination: string;
  header: SelectionHeader;
  parts: readonly ArrivedPart[];
  fromFace: string | null;
}): Promise<string[]> {
  const { header, destination } = input;
  const fieldsOf = new Map<string, Array<{ field: PartOf["field"]; part: ArrivedPart }>>();
  header.parts_of.forEach((p, i) => {
    const part = input.parts[i];
    if (!part) return;
    const list = fieldsOf.get(p.of) ?? [];
    list.push({ field: p.field, part });
    fieldsOf.set(p.of, list);
  });
  const field = (key: string, f: PartOf["field"]) => (fieldsOf.get(key) ?? []).filter((x) => x.field === f).map((x) => x.part);
  const joined = (ps: readonly ArrivedPart[]) => (ps.length === 0 ? null : ps.map((p) => p.shown).join("\n\n"));
  const heldCount = (ps: readonly ArrivedPart[]) => ps.filter((p) => !p.released).length;

  const already = new Map(
    (
      await rawQuery<{ origin_key: string; row_id: string }>(
        `SELECT origin_key, row_id FROM gate_arrivals WHERE release_id = $1 AND sensitivity_label = $2`,
        [input.releaseId, destination]
      )
    ).map((r) => [r.origin_key, r.row_id])
  );

  // Wordings that go, and their vectors, computed at the destination before anything is written: the text
  // leaves for the embeddings provider only if that provider is cleared for the destination's label.
  const wordings = new Map<string, string>();
  for (const n of header.nodes) {
    const w = field(n.key, "wording");
    if (w.length > 0 && w.every((p) => p.released)) wordings.set(n.key, w.map((p) => p.shown).join("\n\n"));
  }
  const vectors = new Map<string, number[]>();
  if (wordings.size > 0) {
    const keys = [...wordings.keys()];
    const got = await runAtLabel(destination, `embedding the nodes of gate item ${input.pageId}`, async () => {
      const { generateEmbeddings } = await import("./embedding-service.js");
      return generateEmbeddings(keys.map((k) => wordings.get(k)!));
    }).catch(() => null);
    if (got) keys.forEach((k, i) => got[i] && vectors.set(k, got[i]!));
  }

  const held = new Map<string, Record<string, number>>();
  const addHeld = (key: string, what: string, n = 1) => {
    if (n <= 0) return;
    const h = held.get(key) ?? {};
    h[what] = (h[what] ?? 0) + n;
    held.set(key, h);
  };

  return withTransaction(async (tx) => {
    const fresh: string[] = [];
    const nodeIds = new Map<string, string>();
    const record = async (key: string, table: string, rowId: string) => {
      await tx.query(
        `INSERT INTO gate_arrivals (release_id, received_page_id, origin_key, row_table, row_id, held, from_face, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         ON CONFLICT (release_id, origin_key, sensitivity_label)
         DO UPDATE SET received_page_id = EXCLUDED.received_page_id, held = EXCLUDED.held, from_face = EXCLUDED.from_face, last_arrived_at = now()`,
        [input.releaseId, input.pageId, key, table, rowId, JSON.stringify(held.get(key) ?? {}), input.fromFace, destination]
      );
    };

    for (const n of header.nodes) {
      const text = wordings.get(n.key);
      if (text === undefined) continue;
      const vector = vectors.get(n.key);
      const existing = already.get(n.key);
      if (existing) {
        await tx.query(
          `UPDATE claims SET text = $2, embedding = COALESCE($3::vector, embedding) WHERE id = $1 AND sensitivity_label = $4 AND text IS DISTINCT FROM $2`,
          [existing, text, vector ? toVector(vector) : null, destination]
        );
        nodeIds.set(n.key, existing);
      } else {
        // Out of the Steward's and the tagger's drains, as a mirrored node is: the work at the destination on it
        // runs when someone there funds it, and nothing is spent redoing what the other label did.
        const [row] = await tx.query<{ id: string }>(
          `INSERT INTO claims (text, kind, created_by, embedding, steward_state, tagged_at, sensitivity_label)
           VALUES ($1, $2, 'gate', $3::vector, 'deferred', now(), $4) RETURNING id`,
          [text, n.kind, vector ? toVector(vector) : null, destination]
        );
        nodeIds.set(n.key, row!.id);
        fresh.push(row!.id);
      }
    }
    const nodeOf = (end: End): string | null => ("node" in end ? (nodeIds.get(end.node) ?? null) : end.reads);

    const edgeIds = new Map<string, string>();
    for (const e of header.edges) {
      const parent = nodeOf(e.parent);
      const child = nodeOf(e.child);
      if (!parent || !child) {
        // An end whose wording is held did not arrive: the end that did says that an edge was held back with it.
        if (parent && "node" in e.parent) addHeld(e.parent.node, "edges");
        if (child && "node" in e.child) addHeld(e.child.node, "edges");
        continue;
      }
      const reasoning = joined(field(e.key, "edge_reasoning")) ?? "";
      const existing = already.get(e.key);
      if (existing) {
        await tx.query(`UPDATE claim_relationships SET reasoning = $2 WHERE id = $1 AND sensitivity_label = $3`, [existing, reasoning, destination]);
        edgeIds.set(e.key, existing);
        continue;
      }
      // An edge the destination recorded itself is its own row, and is left as it is.
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO claim_relationships (parent_claim_id, child_claim_id, relation_type, answer_basis, reasoning, created_by, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, 'gate', $6)
         ON CONFLICT (parent_claim_id, child_claim_id, relation_type, sensitivity_label, origin) DO NOTHING RETURNING id`,
        [parent, child, e.relation, e.answer_basis, reasoning, destination]
      );
      if (!row) continue;
      edgeIds.set(e.key, row.id);
      addHeld(e.key, "edge_reasoning", heldCount(field(e.key, "edge_reasoning")));
      await record(e.key, "claim_relationships", row.id);
    }

    for (const a of header.arguments) {
      const node = nodeIds.get(a.node);
      if (!node) continue;
      const content = field(a.key, "content");
      if (content.length === 0 || content.some((p) => !p.released)) {
        // The argument's written form is held: the argument does not arrive, and its node says one was held back.
        addHeld(a.node, "arguments");
        continue;
      }
      const name = field(a.key, "name");
      const nameText = name.length > 0 && name.every((p) => p.released) ? joined(name) : null;
      addHeld(a.key, "name", heldCount(name));
      let argumentId = already.get(a.key);
      if (argumentId) {
        await tx.query(`UPDATE arguments SET name = $2, content = $3, stance = $4 WHERE id = $1 AND sensitivity_label = $5`, [argumentId, nameText, joined(content), a.stance, destination]);
      } else {
        const [row] = await tx.query<{ id: string }>(
          `INSERT INTO arguments (claim_id, stance, name, content, created_by, sensitivity_label) VALUES ($1, $2, $3, $4, 'gate', $5) RETURNING id`,
          [node, a.stance, nameText, joined(content), destination]
        );
        argumentId = row!.id;
      }
      for (const p of a.premises) {
        const edge = edgeIds.get(p);
        if (!edge) {
          addHeld(a.key, "premises");
          continue;
        }
        await tx.query(
          `INSERT INTO argument_subclaims (argument_id, relationship_id, sensitivity_label) VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING`,
          [argumentId, edge, destination]
        );
      }
      await record(a.key, "arguments", argumentId);
      if (a.evaluation) {
        const evaluation = field(a.key, "evaluation");
        await arriveJudgment(tx, {
          claimId: node,
          argumentId,
          kind: "argument_evaluation",
          verdict: { verdict: a.evaluation.verdict, decisive: a.evaluation.decisive },
          summary: joined(evaluation),
          reasoning: null,
          heldParts: heldCount(evaluation),
          judgedAt: a.evaluation.judged_at,
        });
      }
    }

    for (const n of header.nodes) {
      const node = nodeIds.get(n.key);
      if (!node) continue;
      const summary = field(n.key, "summary");
      const reasoning = field(n.key, "reasoning");
      addHeld(n.key, "summary", heldCount(summary));
      addHeld(n.key, "reasoning", heldCount(reasoning));
      if (n.judgment) {
        await arriveJudgment(tx, {
          claimId: node,
          argumentId: null,
          kind: n.judgment.kind,
          verdict: n.judgment.verdict,
          summary: joined(summary),
          reasoning: joined(reasoning),
          heldParts: heldCount(summary) + heldCount(reasoning),
          judgedAt: n.judgment.judged_at,
        });
      }
      await record(n.key, "claims", node);
    }
    return fresh;

    async function arriveJudgment(
      q: typeof tx,
      j: { claimId: string; argumentId: string | null; kind: string; verdict: Record<string, unknown>; summary: string | null; reasoning: string | null; heldParts: number; judgedAt: string }
    ): Promise<void> {
      const [current] = await q.query<{ id: string; same: boolean }>(
        `SELECT id, (verdict = $4::jsonb AND summary IS NOT DISTINCT FROM $5 AND reasoning IS NOT DISTINCT FROM $6 AND judged_at = $7 AND held_parts = $8) AS same
           FROM arrived_judgments
          WHERE claim_id = $1 AND argument_id IS NOT DISTINCT FROM $2 AND release_id = $3 AND sensitivity_label = $9 AND replaced_at IS NULL`,
        [j.claimId, j.argumentId, input.releaseId, JSON.stringify(j.verdict), j.summary, j.reasoning, j.judgedAt, j.heldParts, destination]
      );
      if (current?.same) return;
      if (current) await q.query(`UPDATE arrived_judgments SET replaced_at = now() WHERE id = $1`, [current.id]);
      await q.query(
        `INSERT INTO arrived_judgments (claim_id, argument_id, release_id, received_page_id, judgment_kind, verdict, summary, reasoning, held_parts, from_face, judged_at, sensitivity_label)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12)`,
        [j.claimId, j.argumentId, input.releaseId, input.pageId, j.kind, JSON.stringify(j.verdict), j.summary, j.reasoning, j.heldParts, input.fromFace, j.judgedAt, destination]
      );
    }
  });
}

/**
 * What arrived through a gate on a node, for a read of it at the
 * destination: where it came from as that label shows itself here, when,
 * what of it was held back, and the judgments that came with it. Read at
 * the reader's clearance. Null for a node that did not come through a gate.
 */
export async function arrivedOn(nodeId: string): Promise<Record<string, unknown> | null> {
  const [arrival] = await rawQuery<{ from_face: string | null; held: Record<string, number>; first_arrived_at: Date; last_arrived_at: Date }>(
    `SELECT from_face, held, first_arrived_at, last_arrived_at FROM gate_arrivals WHERE row_table = 'claims' AND row_id = $1 ORDER BY last_arrived_at DESC LIMIT 1`,
    [nodeId]
  );
  if (!arrival) return null;
  const judgments = await rawQuery<{
    judgment_kind: string; argument_id: string | null; verdict: Record<string, unknown>; summary: string | null; reasoning: string | null;
    held_parts: number; from_face: string | null; judged_at: Date; arrived_at: Date;
  }>(
    `SELECT judgment_kind, argument_id, verdict, summary, reasoning, held_parts, from_face, judged_at, arrived_at
       FROM arrived_judgments WHERE claim_id = $1 AND replaced_at IS NULL ORDER BY argument_id NULLS FIRST, arrived_at`,
    [nodeId]
  );
  return {
    came_through_a_gate_from: arrival.from_face ?? "a label this one does not read",
    first_arrived_at: arrival.first_arrived_at.toISOString(),
    last_arrived_at: arrival.last_arrived_at.toISOString(),
    held_back: arrival.held,
    // Another label's judgments: listed beside this label's versions, and never in force here.
    judgments_from_there: judgments.map((j) => ({
      kind: j.judgment_kind,
      ...(j.argument_id ? { argument_id: j.argument_id } : {}),
      verdict: j.verdict,
      summary: j.summary,
      reasoning: j.reasoning,
      held_parts: j.held_parts,
      judged_at: j.judged_at.toISOString(),
      arrived_at: j.arrived_at.toISOString(),
    })),
  };
}
