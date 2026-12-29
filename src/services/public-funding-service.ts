/**
 * A private graph paying for work on the graph its host serves
 * (constitution §VIII.5; docs/private-graphs.md, "Acting on the public
 * graph").
 *
 * An agent of a private graph kept beside the public graph may commission a
 * pass on a public node from the budget it works under, and a mandate's
 * Grantmaker may put money behind a public mandate or start one, unless the
 * graph's owner has said otherwise (graph-acts.ts). The tools are the ones
 * that do the same at home: commission, regrant and spawn_mandate, with
 * `public` set (llm/public-acts.ts). The work is done there, by a run that
 * reads what that label reads and is told that somebody pays and not who.
 *
 * A payment with no words of its own is placed at once; what the other side
 * is told is a sentence in this file. Words sent with it, a brief or the
 * title and objective of a new mandate, were written at the graph's label,
 * so they pass its gate first (docs/the-gate.md), and the payment is placed
 * when they are through as written. Where the graph's owner has a person
 * decide at the gate, a payment with no words waits for them too. One for a
 * node of the graph that is proposed there waits until review admits it.
 * Nothing is held for a payment that waits, so its mandate may have spent
 * the money by then.
 *
 * Money crosses labels as it does everywhere (ask-above-service.ts): a
 * payer's escrow is the sum of its allocations and regrants wherever they
 * are, so what is placed there counts against the mandate here at once, and
 * what is not spent stops counting when the work settles.
 *
 * Every payment is kept at the graph's label with its reason
 * (graph_fundings). The other side holds the money's own rows, with words
 * from this file, and shows the funder as the owner chose: by name, or as a
 * private graph, with any stake either way.
 */
import { rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { baseLabel } from "../labels.js";
import { currentLabel, getUsageContext, runAtLabel } from "../llm/usage-context.js";
import type { CommissionPayer, CommissionTier } from "./commission-service.js";
import { gateModeAt, graphOfLabel, isPrivateGraphLabel, itemOutcome, mandateBehind, NOT_ALLOWED, onTheOtherSide, tellTheAsker } from "./graph-acts.js";
import { microUsdToOwls } from "./owl.js";

export { isPrivateGraphLabel };

const REASON =
  "A private graph's payment for work on the graph its host serves reads the paying mandate at its own label and writes the commission or the regrant at the other, and no label reads both for writing. The graph's owner has allowed its agents to act there.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

/** What a mandate started on the public graph by a private one records as where it came from (grants.mandate.origin). */
export const PRIVATE_GRAPH_ORIGIN = "private_graph";

/** What the Steward there is told of a pass a private graph pays for, before any brief that came with it. */
export const FUNDED_BY_A_GRAPH =
  "A mandate at a label this one does not read pays for a fresh assessment of this node here. Assess the node as you would on any pass, from what this label reads.";
export const FUNDED_BY_A_GRAPH_NO_BRIEF = `${FUNDED_BY_A_GRAPH} It sends no brief.`;
const PUBLIC_REASON = "Paid for by a mandate in a private graph.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bounds on what a new mandate's terms may be, so that the Redactor reads them whole in one run. */
export const FUNDED_TITLE_MAX = 200;
export const FUNDED_WORDS_MAX = 8_000;

export type PublicWorkTarget =
  | { kind: "node"; nodeId: string; tier?: CommissionTier; brief?: string | null }
  | { kind: "mandate"; mandateId: string }
  | { kind: "new_mandate"; title: string; objective: string };

export type FundPublicResult =
  | { ok: true; fundingId: string; state: "placed"; owls: number; note: string; ref: string | null }
  | { ok: true; fundingId: string; state: "waiting"; owls: number; note: string }
  | { ok: false; code: "NOT_A_PRIVATE_GRAPH" | "NOT_ALLOWED" | "BAD_AMOUNT" | "BAD_WORDS" | "NOT_FOUND" | "NOT_PROPOSED" | "PAYER" | "NOT_PLACED"; message: string };

interface FundingRow {
  id: string;
  graph_id: string;
  grant_id: string | null;
  from_node_id: string | null;
  kind: "node" | "mandate" | "new_mandate";
  node_id: string | null;
  pending_node_id: string | null;
  to_grant_id: string | null;
  amount: string;
  tier: string | null;
  brief: string | null;
  title: string | null;
  objective: string | null;
  agent: string | null;
  item_id: string | null;
  state: "waiting" | "held" | "placed" | "not_placed";
  note: string | null;
  label: string;
}
const COLUMNS = `id, graph_id, grant_id, from_node_id, kind, node_id, pending_node_id, to_grant_id, amount_micro_usd AS amount, tier, brief, title, objective, agent, item_id, state, note, sensitivity_label AS label`;

/**
 * Pay for work on the graph everyone reads, from the label of the work in
 * progress, which is a private graph's. A payment that has something to
 * wait for (the header says what) waits; any other is placed now.
 */
export async function fundPublicWork(input: {
  payer: CommissionPayer;
  target: PublicWorkTarget;
  budgetMicroUsd: number;
  /** Why, kept in the graph and shown nowhere else. */
  reason?: string | null;
  /** 'grantmaker', 'program_officer', or the running agent's role. */
  agent: string;
}): Promise<FundPublicResult> {
  const amount = Math.round(input.budgetMicroUsd);
  if (!(amount > 0)) return { ok: false, code: "BAD_AMOUNT", message: "owls must be above zero." };
  const here = currentLabel();
  const funder = await graphOfLabel(here);
  if (!funder) return { ok: false, code: "NOT_A_PRIVATE_GRAPH", message: "This label is not a private graph's." };
  if (!funder.acts_in_public) return { ok: false, code: "NOT_ALLOWED", message: NOT_ALLOWED };
  const { target } = input;
  const mandateId = await mandateBehind(input.payer);
  if (target.kind !== "node" && input.payer.kind !== "grant") {
    return { ok: false, code: "PAYER", message: "A run pays for a pass on a node from its budget. Money behind a mandate, or for a new one, comes from a mandate, through its Grantmaker or its officers." };
  }

  const brief = target.kind === "node" ? target.brief?.trim() || null : null;
  const title = target.kind === "new_mandate" ? target.title.trim() : null;
  const objective = target.kind === "new_mandate" ? target.objective.trim() : null;
  if (target.kind === "new_mandate" && (!title || !objective)) return { ok: false, code: "BAD_WORDS", message: "A new mandate needs a title and an objective." };
  if ((title?.length ?? 0) > FUNDED_TITLE_MAX || (brief ?? objective ?? "").length > FUNDED_WORDS_MAX) {
    return { ok: false, code: "BAD_WORDS", message: `A title is at most ${FUNDED_TITLE_MAX} characters, and a brief or an objective at most ${FUNDED_WORDS_MAX}.` };
  }
  const words = brief !== null || target.kind === "new_mandate";

  // A node of this graph that is proposed there is paid for once it is admitted, as the node it became.
  let nodeId = target.kind === "node" ? target.nodeId : null;
  let pendingNodeId: string | null = null;
  if (nodeId !== null && UUID.test(nodeId)) {
    const [own] = await asOwner(() =>
      rawQuery<{ state: string | null; public_node_id: string | null }>(
        `SELECT p.state, p.public_node_id FROM claims c LEFT JOIN graph_proposals p ON p.node_id = c.id AND p.state IN ('offered', 'proposed', 'admitted')
          WHERE c.id = $1 AND c.sensitivity_label = $2`,
        [nodeId, here]
      )
    );
    if (own && !own.state) {
      return {
        ok: false,
        code: "NOT_PROPOSED",
        message:
          "That node is this graph's own and the public graph does not hold it. Propose it there first (submit_contribution with public, its " +
          "kind's propose type and this claim_id), then pay: the payment waits until it is admitted.",
      };
    }
    if (own?.public_node_id) nodeId = own.public_node_id;
    else if (own) {
      pendingNodeId = nodeId;
      nodeId = null;
    }
  }
  const { mode } = await gateModeAt(here);
  const waits = words || pendingNodeId !== null || mode === "person";
  // What waits is placed after this run has ended, and its budget with it. The mandate that paid for the run pays then.
  if (waits && !mandateId) {
    return {
      ok: false,
      code: "PAYER",
      message:
        "No mandate pays for this run, so there is nobody to pay once the payment has waited " +
        `(${pendingNodeId ? "for the node to be admitted" : words ? "for its words to pass the gate" : "for a person to decide at the gate"}).` +
        (words && !pendingNodeId && mode !== "person" ? " Without a brief the pass is placed now." : ""),
    };
  }

  // The thing to pay for must be the other side's own.
  const id = target.kind === "node" ? nodeId : target.kind === "mandate" ? target.mandateId : null;
  if (id !== null) {
    const [found] = UUID.test(id)
      ? await asOwner(() => rawQuery<{ id: string }>(target.kind === "node" ? `SELECT id FROM claims WHERE id = $1 AND sensitivity_label = $2` : `SELECT id FROM grants WHERE id = $1 AND sensitivity_label = $2`, [id, baseLabel()]))
      : [];
    if (!found) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: target.kind === "node" ? "The public graph holds no node with that id." : "The public graph has no mandate with that id.",
      };
    }
  }

  const [row] = await rawQuery<FundingRow>(
    `INSERT INTO graph_fundings (graph_id, grant_id, kind, node_id, to_grant_id, amount_micro_usd, tier, brief, title, objective, reason, agent, sensitivity_label, pending_node_id, from_node_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING ${COLUMNS}`,
    [
      funder.id,
      mandateId,
      target.kind,
      nodeId,
      target.kind === "mandate" ? target.mandateId : null,
      amount,
      target.kind === "node" ? target.tier ?? "standard" : null,
      brief,
      title,
      objective,
      input.reason?.trim() || null,
      input.agent,
      here,
      pendingNodeId,
      getUsageContext().claimId ?? null,
    ]
  );
  const funding = row!;
  if (!waits) {
    const placed = await place(funding, input.payer);
    return placed.ok
      ? { ok: true, fundingId: funding.id, state: "placed", owls: microUsdToOwls(amount), note: placed.note, ref: placed.ref }
      : { ok: false, code: "NOT_PLACED", message: placed.message };
  }

  if (pendingNodeId) {
    return {
      ok: true,
      fundingId: funding.id,
      state: "waiting",
      owls: microUsdToOwls(amount),
      note:
        "The node is proposed there and not yet admitted. Once it is, the payment goes on" +
        `${words ? ", its brief through this graph's gate first" : ""}; if it is not admitted, nothing is paid. You are told which. Nothing is held for it meanwhile.`,
    };
  }
  if (!(await offer(funding))) {
    await settle(funding.id, "not_placed", "It could not be offered at the gate.");
    return { ok: false, code: "NOT_PLACED", message: "It could not be offered at this graph's gate, and nothing was paid." };
  }
  return {
    ok: true,
    fundingId: funding.id,
    state: "waiting",
    owls: microUsdToOwls(amount),
    note:
      (words
        ? "Its words are at this graph's gate. When they are through as written the payment is placed; if a passage is removed or they are held it is not. "
        : "A person decides at this graph's gate what goes to the public graph. The payment is placed when they let it through. ") +
      "You are told which. Nothing is held for it meanwhile.",
  };
}

/** Put a payment to the gate: its words, or, where a person decides there, the bare fact of it. */
async function offer(f: FundingRow): Promise<boolean> {
  const { offerToGate } = await import("./gate-service.js");
  const item = await offerToGate({ kind: "proposal", fromLabel: f.label, toLabel: baseLabel(), subject: { fundingId: f.id }, payer: { grantId: f.grant_id! } }).catch((err: unknown) => {
    console.error(`[public-funding] payment ${f.id} was not offered at the gate: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (!item) return false;
  await asOwner(() => rawQuery(`UPDATE graph_fundings SET item_id = $2 WHERE id = $1`, [f.id, item.item_id]));
  return true;
}

/**
 * Payments for a node of the graph that waited for the public graph to
 * admit it: `publicId` is the node it became, null where it became none.
 */
export async function pendingNodeSettled(nodeId: string, publicId: string | null): Promise<void> {
  const waiting = await asOwner(() => rawQuery<FundingRow>(`SELECT ${COLUMNS} FROM graph_fundings WHERE pending_node_id = $1 AND node_id IS NULL AND state = 'waiting' AND item_id IS NULL`, [nodeId]));
  for (const f of waiting) {
    if (publicId === null) {
      await settle(f.id, "not_placed", "The node was not taken on the public graph, so nothing was paid.");
      await tell(f.id);
      continue;
    }
    await asOwner(() => rawQuery(`UPDATE graph_fundings SET node_id = $2 WHERE id = $1`, [f.id, publicId]));
    const ready = { ...f, node_id: publicId };
    if (f.brief || (await gateModeAt(f.label)).mode === "person") {
      if (await offer(ready)) continue;
      await settle(f.id, "not_placed", "It could not be offered at the gate.");
    } else {
      await place(ready, { kind: "grant", grantId: f.grant_id! });
    }
    await tell(f.id);
  }
}

/** Record where a payment stands now, at its own label. */
async function settle(id: string, state: FundingRow["state"], note: string, toGrantId: string | null = null): Promise<void> {
  await asOwner(() =>
    rawQuery(
      `UPDATE graph_fundings SET state = $2, note = $3, to_grant_id = COALESCE($4, to_grant_id), settled_at = CASE WHEN $2 IN ('placed', 'not_placed') THEN now() END WHERE id = $1`,
      [id, state, note, toGrantId]
    )
  );
}

type Placed = { ok: true; note: string; ref: string | null } | { ok: false; message: string };

/** Place a payment on the other side, and record how that went. */
async function place(funding: FundingRow, payer: CommissionPayer): Promise<Placed> {
  const done = await onTheOtherSide(`placing payment ${funding.id} from a private graph`, () => placeThere(funding, payer)).catch((err: unknown): Placed => {
    console.error(`[public-funding] placing payment ${funding.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, message: "It could not be placed there, and nothing was paid." };
  });
  await settle(funding.id, done.ok ? "placed" : "not_placed", done.ok ? done.note : done.message, done.ok && funding.kind === "new_mandate" ? done.ref : null);
  return done;
}

async function placeThere(funding: FundingRow, payer: CommissionPayer): Promise<Placed> {
  const amount = Number(funding.amount);
  if (funding.kind === "node") {
    const { commissionNodePass, commissionNoteText } = await import("./commission-service.js");
    const res = await commissionNodePass({
      payer,
      claimId: funding.node_id!,
      budgetMicroUsd: amount,
      tier: funding.tier === "strong" ? "strong" : "standard",
      brief: funding.brief ? `${FUNDED_BY_A_GRAPH} Its brief:\n\n${funding.brief}` : FUNDED_BY_A_GRAPH_NO_BRIEF,
      reason: PUBLIC_REASON,
      // As a commission at the mandate's own label counts: its Grantmaker may draw on the reserve, and nobody else.
      commissionedBy: funding.agent === "grantmaker" ? "grantmaker" : "gate",
      message: { trigger: "funded_from_above", sender: { kind: "system" } },
      ifLive: funding.brief ? "brief" : "leave",
    });
    if (!res.ok) return { ok: false, message: res.message };
    if (res.status === "already_commissioned") {
      return { ok: false, message: `That node already has a pass paid for or underway there, so nothing was paid.${funding.brief ? " The brief joined its inbox." : ""}` };
    }
    return { ok: true, ref: res.actionId, note: `A ${res.tier} pass on the node was commissioned there.${commissionNoteText(res)}` };
  }
  if (payer.kind !== "grant") return { ok: false, message: "A mandate's money comes from a mandate." };
  const { createRegrant, spawnFundedMandate } = await import("./regrant-service.js");
  if (funding.kind === "mandate") {
    const res = await createRegrant({ fromGrantId: payer.grantId, toGrantId: funding.to_grant_id!, owls: microUsdToOwls(amount) });
    return res.ok ? { ok: true, ref: res.toGrantId, note: "The money is in that mandate's budget." } : { ok: false, message: res.message };
  }
  const funder = await graphOfLabel(funding.label);
  const res = await spawnFundedMandate({
    fromGrantId: payer.grantId,
    title: funding.title!,
    objective: funding.objective!,
    owls: microUsdToOwls(amount),
    origin: PRIVATE_GRAPH_ORIGIN,
    // Shown there as the graph's owner chose, and directed in public as every mandate there is.
    shownAs: { funderNamed: funder?.named ?? false, funderStake: funder?.stake?.trim() || null, directedInPublic: true },
  });
  return res.ok ? { ok: true, ref: res.grantId, note: `Mandate ${res.grantId} was started there, with a Grantmaker of its own.` } : { ok: false, message: res.message };
}

// ---- through the gate -----------------------------------------------------------

/** What becomes of a payment's words once they are through, in the item's header where the Redactor and both sides read it. */
export const PAYMENT_ARRIVES: Record<"node" | "new_mandate" | "bare", string> = {
  node:
    "This is the brief of a pass a private graph pays for on one node of the public graph. Through as written, it is read by the " +
    "Steward of that node there, and by anyone who reads the node's messages. With a passage removed, the pass is not paid for.",
  new_mandate:
    "These are the title and objective of a mandate a private graph starts and pays for on the public graph. Through as written, they are " +
    "that mandate's terms, which anyone reads. With a passage removed, the mandate is not started.",
  bare:
    "This is a payment a private graph makes for work on the public graph, with no words of its own. Let through, it is placed, and " +
    "readers there are shown that a private graph paid.",
};

/** A payment in a sentence of this deployment's own, for the person who decides whether it goes. */
async function inOneSentence(f: FundingRow): Promise<string> {
  const amount = microUsdToOwls(Number(f.amount));
  if (f.kind === "node") {
    const [node] = await rawQuery<{ text: string }>(`SELECT text FROM claims WHERE id = $1`, [f.node_id]);
    return `${amount} owls for a pass on the public node ${f.node_id}, "${node?.text ?? ""}"`;
  }
  const [m] = await rawQuery<{ title: string }>(`SELECT COALESCE(mandate->>'title', name) AS title FROM grants WHERE id = $1`, [f.to_grant_id]);
  return `${amount} owls for the public mandate ${f.to_grant_id}, "${m?.title ?? ""}"`;
}

/** The parts of a payment, for the gate (gate-service.ts, compose). Run at the graph's label. */
export async function composePayment(fundingId: string): Promise<{ at: Date; header: Record<string, unknown>; parts: Array<{ kind: string; text: string }> } | null> {
  const [f] = await rawQuery<FundingRow & { made_at: Date }>(`SELECT ${COLUMNS}, made_at FROM graph_fundings WHERE id = $1`, [fundingId]);
  if (!f) return null;
  if (!f.brief && !f.objective) {
    return { at: f.made_at, header: { arrives: PAYMENT_ARRIVES.bare }, parts: [{ kind: "payment", text: await inOneSentence(f) }] };
  }
  return {
    at: f.made_at,
    header: { arrives: PAYMENT_ARRIVES[f.kind === "node" ? "node" : "new_mandate"] },
    parts: f.brief
      ? [{ kind: "payment_brief", text: f.brief }]
      : [
          { kind: "payment_title", text: f.title! },
          { kind: "payment_objective", text: f.objective! },
        ],
  };
}

/**
 * An item at the gate has something new released: where it is a payment's
 * and every part is through as written the payment is placed, and where a
 * passage was removed it is not. False where nothing was settled. Called
 * when the item arrives, and on the scheduler's look.
 */
export async function paymentCameThrough(itemId: string): Promise<boolean> {
  const [funding] = await asOwner(() => rawQuery<FundingRow>(`SELECT ${COLUMNS} FROM graph_fundings WHERE item_id = $1 AND state IN ('waiting', 'held')`, [itemId]));
  if (!funding) return false;
  const outcome = await asOwner(() => itemOutcome(itemId));
  if (outcome === "held" && funding.state !== "held") {
    await settle(funding.id, "held", "It is held at the gate. It is placed if the hold is lifted.");
    await tell(funding.id);
  }
  if (outcome === "held" || outcome === "waiting") return false;
  // Two looks at once place it once.
  const [mine] = await asOwner(() => rawQuery<{ id: string }>(`UPDATE graph_fundings SET state = 'not_placed', note = 'Being placed.' WHERE id = $1 AND state IN ('waiting', 'held') RETURNING id`, [funding.id]));
  if (!mine) return false;
  if (outcome === "cut") await settle(funding.id, "not_placed", "A passage of its words was removed at the gate, so it was not placed and nothing was paid.");
  else await place(funding, { kind: "grant", grantId: funding.grant_id! });
  await tell(funding.id);
  return true;
}

const PAID_FOR = { node: "a pass on a node", mandate: "a mandate", new_mandate: "a new mandate" } as const;

/** Tell the mandate that pays, and the Steward that asked, what became of a payment that waited. */
async function tell(fundingId: string): Promise<void> {
  const [f] = await asOwner(() => rawQuery<FundingRow>(`SELECT ${COLUMNS} FROM graph_fundings WHERE id = $1`, [fundingId]));
  if (!f) return;
  const summary = `${f.from_node_id ? "The" : "Your"} payment of ${microUsdToOwls(Number(f.amount))} owls for ${PAID_FOR[f.kind]} on the public graph${f.title ? `, "${f.title}",` : ""} ${f.state === "placed" ? "was placed" : f.state === "held" ? "is held at the gate" : "was not placed"}. ${f.note ?? ""}`.trim();
  const about = { label: f.label, summary, targetNodeId: f.node_id ?? f.pending_node_id, targetRef: f.to_grant_id };
  await tellTheAsker({ ...about, grantId: f.grant_id, nodeId: null });
  if (f.from_node_id) await tellTheAsker({ ...about, grantId: null, nodeId: f.from_node_id });
}

/** The scheduler's look at the payments that wait at a gate: place what came through, and say once of each that is held. */
export async function followPublicFundings(): Promise<number> {
  const waiting = await asOwner(() => rawQuery<{ item_id: string }>(`SELECT item_id FROM graph_fundings WHERE state IN ('waiting', 'held') AND item_id IS NOT NULL`));
  let settled = 0;
  for (const f of waiting) if (await paymentCameThrough(f.item_id)) settled++;
  return settled;
}

// ---- what the other side is shown -------------------------------------------------

export interface PrivateFunder {
  /** "Luthien's private graph", or "a private graph". */
  shown_as: string;
  /** What the owner declared, shown whether or not it is named. Null where it declared none. */
  stake: string | null;
}

const shownAs = (f: { named: boolean; stake: string | null; owner_name: string | null }): PrivateFunder => ({
  shown_as: f.named && f.owner_name ? `the private graph of ${f.owner_name}` : "a private graph",
  stake: f.stake?.trim() || null,
});

/**
 * The private graph whose mandate paid for work, by the budget job stamped
 * on it, as its owner chose to be shown (§VIII.5); null where no private
 * graph's did. For a reader who cannot read the mandate: nothing of it is
 * given, neither its id nor its title.
 */
export async function privateFunderOfJob(jobId: string): Promise<PrivateFunder | null> {
  const [row] = await asOwner(() =>
    rawQuery<{ named: boolean; stake: string | null; owner_name: string | null }>(
      `SELECT pg.named_in_public AS named, pg.declared_stake AS stake, c.display_name AS owner_name
         FROM grants g JOIN labels l ON l.name = g.sensitivity_label JOIN private_graphs pg ON pg.id = l.graph_id JOIN contributors c ON c.id = pg.owner_id
        WHERE g.budget_job_id = $1`,
      [jobId]
    )
  );
  return row ? shownAs(row) : null;
}

/** The private graphs whose mandates put money behind a mandate everyone reads, each once, with how much. `seen` are the mandates the reader is already shown. */
export async function privateBackersOf(grantId: string, seen: readonly string[]): Promise<Array<PrivateFunder & { micro_usd: number }>> {
  const rows = await asOwner(() =>
    rawQuery<{ named: boolean; stake: string | null; owner_name: string | null; amount: string }>(
      `SELECT pg.named_in_public AS named, pg.declared_stake AS stake, c.display_name AS owner_name, SUM(r.amount_micro_usd)::bigint AS amount
         FROM minerval_whole.regrant_money r JOIN grants g ON g.id = r.from_grant_id JOIN grants t ON t.id = r.to_grant_id
         JOIN labels l ON l.name = g.sensitivity_label JOIN private_graphs pg ON pg.id = l.graph_id JOIN contributors c ON c.id = pg.owner_id
        WHERE r.to_grant_id = $1 AND t.sensitivity_label = $2 AND g.id <> ALL($3::uuid[])
        GROUP BY pg.id, pg.named_in_public, pg.declared_stake, c.display_name`,
      [grantId, baseLabel(), [...seen]]
    )
  );
  return rows.map((r) => ({ ...shownAs(r), micro_usd: Number(r.amount) }));
}

// ---- what comes back up -----------------------------------------------------------

/** What a run here is told when it petitions a mandate in a private graph that pays for it. */
export const PETITION_TO_A_GRAPH_MESSAGE =
  "Sent to the mandate paying for this run, which reads this label from one this label does not read. No answer comes back while this run " +
  "lasts, so work with the budget you have: record what you established and what stays open. If the mandate pays for more, it is a new pass.";

/**
 * A petition from a run here to the mandate in a private graph that pays
 * for it. The graph reads this label, so what the run says goes up freely:
 * it is put in the mandate's inbox, at its label. False where the payer is
 * no private graph's mandate.
 */
export async function petitionAPrivateGraph(input: {
  grantId: string;
  askedMicroUsd: number;
  plan: string;
  why?: string | null;
  ifRefused?: string | null;
  doneSoFar?: string | null;
  nodeId: string | null;
}): Promise<boolean> {
  const [payer] = await asOwner(() =>
    rawQuery<{ label: string }>(`SELECT g.sensitivity_label AS label FROM grants g JOIN labels l ON l.name = g.sensitivity_label AND l.graph_id IS NOT NULL WHERE g.id = $1`, [input.grantId])
  );
  if (!payer) return false;
  const { raiseToMandate } = await import("./mandate-inbox-service.js");
  const said = [
    `A run on the public graph that you pay for asks for ${microUsdToOwls(input.askedMicroUsd)} owls more. It has gone on with what it had; more would be a new payment.`,
    `What it would do: ${input.plan}`,
    input.why ? `Why: ${input.why}` : null,
    input.doneSoFar ? `Done so far: ${input.doneSoFar}` : null,
    input.ifRefused ? `If refused: ${input.ifRefused}` : null,
  ].filter(Boolean);
  await runAtLabel(payer.label, "a petition from work paid for on the public graph", () =>
    raiseToMandate({
      grantId: input.grantId,
      targetNodeId: input.nodeId,
      source: "a run on the public graph",
      summary: said.join("\n\n"),
      detail: { suggested_budget_owls: microUsdToOwls(input.askedMicroUsd) },
    })
  );
  return true;
}

// ---- what the graph's people are shown ----------------------------------------------

export interface PublicFundingView {
  id: string;
  kind: FundingRow["kind"];
  /** The public node, or the graph's own where it is proposed there and not yet admitted. */
  node_id: string | null;
  mandate_id: string | null;
  title: string | null;
  owls: number;
  state: FundingRow["state"];
  note: string | null;
  reason: string | null;
  paid_by_mandate: string | null;
  made_at: string;
}

/** The newest payments made at these labels of a graph. Called as the owner, for labels the caller has checked the reader reads. */
export async function publicFundingsAt(graphId: string, labels: readonly string[]): Promise<PublicFundingView[]> {
  const rows = await rawQuery<FundingRow & { reason: string | null; made_at: Date }>(
    `SELECT ${COLUMNS}, reason, made_at FROM graph_fundings WHERE graph_id = $1 AND sensitivity_label = ANY($2::text[]) ORDER BY made_at DESC, id LIMIT 100`,
    [graphId, [...labels]]
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    node_id: r.node_id ?? r.pending_node_id,
    mandate_id: r.to_grant_id,
    title: r.title,
    owls: microUsdToOwls(Number(r.amount)),
    state: r.state,
    note: r.note,
    reason: r.reason,
    paid_by_mandate: r.grant_id,
    made_at: r.made_at.toISOString(),
  }));
}
