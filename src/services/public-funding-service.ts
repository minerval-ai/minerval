/**
 * A private graph paying for work on the graph its host serves
 * (constitution §VIII.5; docs/private-graphs.md, "Paying for work on the
 * public graph").
 *
 * A mandate in a private graph kept beside the public graph may commission a
 * pass on a public node, put money behind a public mandate, or start one,
 * once the graph's owner has said that its mandates may
 * (private_graphs.funds_public_work). The work is done there, by a run that
 * reads what that label reads and is told that somebody pays and not who.
 *
 * Two things can cross, and they cross differently:
 *
 *  - The payment. The owner allowed it for the graph, so none is decided one
 *    by one: a payment with no words of its own is placed at once. What the
 *    other side is told is a sentence in this file.
 *  - Words sent with it: a brief, or the title and objective of a new
 *    mandate. They were written at the graph's label, so they pass its gate
 *    as the kind `payment_words` (docs/the-gate.md), and the payment is
 *    placed when they are through as written. Nothing is held for a payment
 *    that waits, so its mandate may have spent the money by then.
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
import { currentLabel, runAtLabel, runWithUsageContext } from "../llm/usage-context.js";
import type { CommissionPayer, CommissionTier } from "./commission-service.js";
import { microUsdToOwls } from "./owl.js";

const REASON =
  "A private graph's payment for work on the graph its host serves reads the paying mandate at its own label and writes the commission or the regrant at the other, and no label reads both for writing. The graph's owner has allowed its mandates to pay there.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

/** What a mandate started on the public graph by a private one records as where it came from (grants.mandate.origin). */
export const PRIVATE_GRAPH_ORIGIN = "private_graph";

/** What the Steward there is told of a pass a private graph pays for, before any brief that came with it. */
export const FUNDED_BY_A_GRAPH =
  "A mandate at a label this one does not read pays for a fresh assessment of this node here. Assess the node as you would on any pass, from what this label reads.";
export const FUNDED_BY_A_GRAPH_NO_BRIEF = `${FUNDED_BY_A_GRAPH} It sends no brief.`;
const PUBLIC_REASON = "Paid for by a mandate in a private graph.";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A private graph's label: its key, then `0` or a random part (private-graph-service.ts). */
const GRAPH_LABEL = /^g[0-9a-f]{10}-[0-9a-f]+$/;
export const isPrivateGraphLabel = (label: string): boolean => GRAPH_LABEL.test(label);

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
  | { ok: false; code: "NOT_A_PRIVATE_GRAPH" | "NOT_ALLOWED" | "BAD_AMOUNT" | "BAD_WORDS" | "NOT_FOUND" | "PAYER" | "NOT_PLACED"; message: string };

interface FundingRow {
  id: string;
  graph_id: string;
  grant_id: string | null;
  kind: "node" | "mandate" | "new_mandate";
  node_id: string | null;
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
const COLUMNS = `id, graph_id, grant_id, kind, node_id, to_grant_id, amount_micro_usd AS amount, tier, brief, title, objective, agent, item_id, state, note, sensitivity_label AS label`;

interface FunderRow {
  id: string;
  funds_public_work: boolean;
  named: boolean;
  stake: string | null;
  owner_name: string | null;
}

/** The private graph of a label, as a funder. Called as the owner. */
async function funderAt(label: string): Promise<FunderRow | null> {
  const [row] = await rawQuery<FunderRow>(
    `SELECT g.id, g.funds_public_work, g.named_as_funder AS named, g.funder_stake AS stake, c.display_name AS owner_name
       FROM labels l JOIN private_graphs g ON g.id = l.graph_id JOIN contributors c ON c.id = g.owner_id WHERE l.name = $1`,
    [label]
  );
  return row ?? null;
}

/** Do `fn` on the other side, as work of that label and not of the run or mandate that pays. */
function onTheOtherSide<T>(why: string, fn: () => Promise<T>): Promise<T> {
  return runAtLabel(baseLabel(), why, () =>
    runWithUsageContext(
      { agent: undefined, runId: null, trace: undefined, session: undefined, passBudget: undefined, meter: undefined, claimId: null, requestId: null, jobId: null },
      () => asOwner(fn)
    )
  );
}

/** The mandate whose money pays for a run, where one does. */
async function mandateBehind(payer: CommissionPayer): Promise<string | null> {
  if (payer.kind === "grant") return payer.grantId;
  if (payer.kind !== "run") return null;
  const [row] = await rawQuery<{ grant_id: string | null }>(
    `SELECT al.grant_id FROM minerval_whole.allocation_money al JOIN actions a ON a.id = $1
      WHERE al.exclusion_group = a.exclusion_group AND (al.action_id IS NULL OR al.action_id = a.id)
        AND al.released_at IS NULL AND al.grant_id IS NOT NULL
      GROUP BY al.grant_id ORDER BY SUM(al.amount_micro_usd) DESC LIMIT 1`,
    [payer.actionId]
  );
  return row?.grant_id ?? null;
}

/**
 * Pay for work on the graph everyone reads, from the label of the work in
 * progress, which is a private graph's. With words of its own the payment
 * waits at the gate; without, it is placed now.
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
  const funder = await asOwner(() => funderAt(here));
  if (!funder) return { ok: false, code: "NOT_A_PRIVATE_GRAPH", message: "This label is not a private graph's." };
  if (!funder.funds_public_work) {
    return {
      ok: false,
      code: "NOT_ALLOWED",
      message: "This graph's owner has not allowed its mandates to pay for work on the public graph (constitution §VIII.5). Its administrators set that on the graph's gate.",
    };
  }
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
  // Words go through the gate after this run has ended, and its budget with it. The mandate that paid for the run pays then.
  if (words && !mandateId) {
    return { ok: false, code: "PAYER", message: "No mandate pays for this run, so there is nobody to pay once the brief has been through the gate. Without a brief the pass is placed now." };
  }

  // The thing to pay for must be the other side's own.
  const id = target.kind === "node" ? target.nodeId : target.kind === "mandate" ? target.mandateId : null;
  if (id !== null) {
    const [found] = UUID.test(id)
      ? await asOwner(() => rawQuery<{ id: string }>(target.kind === "node" ? `SELECT id FROM claims WHERE id = $1 AND sensitivity_label = $2` : `SELECT id FROM grants WHERE id = $1 AND sensitivity_label = $2`, [id, baseLabel()]))
      : [];
    if (!found) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: target.kind === "node" ? "The public graph holds no node with that id. A node of this graph is commissioned here." : "The public graph has no mandate with that id.",
      };
    }
  }

  const [row] = await rawQuery<FundingRow>(
    `INSERT INTO graph_fundings (graph_id, grant_id, kind, node_id, to_grant_id, amount_micro_usd, tier, brief, title, objective, reason, agent, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING ${COLUMNS}`,
    [
      funder.id,
      mandateId,
      target.kind,
      target.kind === "node" ? target.nodeId : null,
      target.kind === "mandate" ? target.mandateId : null,
      amount,
      target.kind === "node" ? target.tier ?? "standard" : null,
      brief,
      title,
      objective,
      input.reason?.trim() || null,
      input.agent,
      here,
    ]
  );
  const funding = row!;
  if (!words) {
    const placed = await place(funding, input.payer);
    return placed.ok
      ? { ok: true, fundingId: funding.id, state: "placed", owls: microUsdToOwls(amount), note: placed.note, ref: placed.ref }
      : { ok: false, code: "NOT_PLACED", message: placed.message };
  }

  const { offerToGate } = await import("./gate-service.js");
  const item = await offerToGate({
    kind: "payment_words",
    fromLabel: here,
    toLabel: baseLabel(),
    subject: { fundingId: funding.id },
    payer: { grantId: mandateId! },
  }).catch((err: unknown) => {
    console.error(`[public-funding] the words of payment ${funding.id} were not offered: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (!item) {
    await settle(funding.id, "not_placed", "Its words could not be offered at the gate.");
    return { ok: false, code: "NOT_PLACED", message: "The words could not be offered at this graph's gate, and nothing was paid." };
  }
  await rawQuery(`UPDATE graph_fundings SET item_id = $2 WHERE id = $1`, [funding.id, item.item_id]);
  return {
    ok: true,
    fundingId: funding.id,
    state: "waiting",
    owls: microUsdToOwls(amount),
    note:
      "Its words are at this graph's gate. When they are through as written the payment is placed; if a passage is removed or they are held it is not. " +
      "The mandate is told which in its inbox. Nothing is held for it meanwhile.",
  };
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
  const funder = await funderAt(funding.label);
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
export const PAYMENT_WORDS_ARRIVE: Record<"node" | "new_mandate", string> = {
  node:
    "This is the brief of a pass a private graph pays for on one node of the public graph. Through as written, it is read by the " +
    "Steward of that node there, and by anyone who reads the node's messages. With a passage removed, the pass is not paid for.",
  new_mandate:
    "These are the title and objective of a mandate a private graph starts and pays for on the public graph. Through as written, they are " +
    "that mandate's terms, which anyone reads. With a passage removed, the mandate is not started.",
};

/** The parts of a payment's words, for the gate (gate-service.ts, compose). Run at the graph's label. */
export async function composePaymentWords(fundingId: string): Promise<{ at: Date; header: Record<string, unknown>; parts: Array<{ kind: string; text: string }> } | null> {
  const [f] = await rawQuery<FundingRow & { made_at: Date }>(`SELECT ${COLUMNS}, made_at FROM graph_fundings WHERE id = $1`, [fundingId]);
  if (!f || (!f.brief && !f.objective)) return null;
  return {
    at: f.made_at,
    header: { arrives: PAYMENT_WORDS_ARRIVE[f.kind === "node" ? "node" : "new_mandate"] },
    parts: f.brief
      ? [{ kind: "payment_brief", text: f.brief }]
      : [
          { kind: "payment_title", text: f.title! },
          { kind: "payment_objective", text: f.objective! },
        ],
  };
}

/**
 * An item of payment words has something new released: where every part is
 * through as written the payment is placed, and where a passage was removed
 * it is not. Called when the item arrives, and on the scheduler's look.
 */
export async function paymentWordsCameThrough(itemId: string): Promise<boolean> {
  const funding = await asOwner(async () => {
    const [f] = await rawQuery<FundingRow>(`SELECT ${COLUMNS} FROM graph_fundings WHERE item_id = $1 AND state IN ('waiting', 'held')`, [itemId]);
    if (!f) return null;
    const parts = await rawQuery<{ released_at: Date | null; marks: unknown[] | null; text: string | null; original: string }>(
      `SELECT rc.released_at, rc.marks, rc.text, rp.original FROM release_parts rp LEFT JOIN received_parts rc ON rc.id = rp.id WHERE rp.page_id = $1`,
      [itemId]
    );
    if (parts.length === 0 || parts.some((p) => !p.released_at)) return null;
    return { ...f, whole: parts.every((p) => (p.marks ?? []).length === 0 && p.text === p.original) };
  });
  if (!funding) return false;
  // Two looks at once place it once.
  const [mine] = await asOwner(() => rawQuery<{ id: string }>(`UPDATE graph_fundings SET state = 'not_placed', note = 'Being placed.' WHERE id = $1 AND state IN ('waiting', 'held') RETURNING id`, [funding.id]));
  if (!mine) return false;
  if (!funding.whole) {
    await settle(funding.id, "not_placed", "A passage of its words was removed at the gate, so it was not placed and nothing was paid.");
  } else {
    await place(funding, { kind: "grant", grantId: funding.grant_id! });
  }
  await tellTheMandate(funding.id);
  return true;
}

const PAID_FOR = { node: "a pass on a node", mandate: "a mandate", new_mandate: "a new mandate" } as const;

/** Tell the mandate that pays what became of a payment that waited at the gate, at the mandate's own label. */
async function tellTheMandate(fundingId: string): Promise<void> {
  const [f] = await asOwner(() => rawQuery<FundingRow>(`SELECT ${COLUMNS} FROM graph_fundings WHERE id = $1`, [fundingId]));
  if (!f?.grant_id) return;
  await runAtLabel(f.label, `what became of payment ${fundingId}`, async () => {
    const { raiseToMandate } = await import("./mandate-inbox-service.js");
    await raiseToMandate({
      grantId: f.grant_id!,
      kind: "notice",
      targetNodeId: f.node_id,
      targetRef: f.to_grant_id,
      source: "this graph's gate",
      summary: `Your payment of ${microUsdToOwls(Number(f.amount))} owls for ${PAID_FOR[f.kind]} on the public graph${f.title ? `, "${f.title}",` : ""} ${f.state === "placed" ? "was placed" : f.state === "held" ? "is held at the gate" : "was not placed"}. ${f.note ?? ""}`.trim(),
      detail: { funding_id: f.id },
    });
  }).catch((err: unknown) => console.error(`[public-funding] could not tell the mandate of payment ${fundingId}: ${err instanceof Error ? err.message : String(err)}`));
}

/** The scheduler's look at the payments that wait at a gate: place what came through, and say once of each that is held. */
export async function followPublicFundings(): Promise<number> {
  const waiting = await asOwner(() => rawQuery<{ id: string; item_id: string; state: string }>(`SELECT id, item_id, state FROM graph_fundings WHERE state IN ('waiting', 'held') AND item_id IS NOT NULL`));
  if (waiting.length === 0) return 0;
  const { itemStanding, partStandings } = await import("./release-gate-service.js");
  let settled = 0;
  for (const f of waiting) {
    if (await paymentWordsCameThrough(f.item_id)) {
      settled++;
      continue;
    }
    if (f.state === "held") continue;
    const held = await asOwner(async () => (await itemStanding(f.item_id)).held !== null || (await partStandings([f.item_id])).some((p) => p.held !== null));
    if (!held) continue;
    await settle(f.id, "held", "Its words are held at the gate. It is placed if the hold is lifted.");
    await tellTheMandate(f.id);
  }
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
      `SELECT pg.named_as_funder AS named, pg.funder_stake AS stake, c.display_name AS owner_name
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
      `SELECT pg.named_as_funder AS named, pg.funder_stake AS stake, c.display_name AS owner_name, SUM(r.amount_micro_usd)::bigint AS amount
         FROM minerval_whole.regrant_money r JOIN grants g ON g.id = r.from_grant_id JOIN grants t ON t.id = r.to_grant_id
         JOIN labels l ON l.name = g.sensitivity_label JOIN private_graphs pg ON pg.id = l.graph_id JOIN contributors c ON c.id = pg.owner_id
        WHERE r.to_grant_id = $1 AND t.sensitivity_label = $2 AND g.id <> ALL($3::uuid[])
        GROUP BY pg.id, pg.named_as_funder, pg.funder_stake, c.display_name`,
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
    node_id: r.node_id,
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
