/**
 * Putting work in front of a mandate's program officers: the one way
 * anything that wants a mandate's money reaches it without a run waiting on
 * the answer. What a lookout found, a curation request, an audit, a
 * consistency flag, work on a request: each is an item in the mandate's
 * inbox (mandate_inbox), which its officers decide under its operating
 * policy (program-officer.ts). Nothing here spends; it only asks.
 *
 * A repeat of an item still waiting (same mandate, same ledger row) is
 * folded into the earlier one rather than queued twice.
 */
import { rawQuery } from "../db/client.js";
import { loadConfig } from "../config.js";
import { currentLabel } from "../llm/usage-context.js";
import { liveRowCommission } from "./commission-service.js";

export type InboxItemKind = "raised" | "outcome" | "funder_note" | "notice" | "subscription";

export async function raiseToMandate(input: {
  grantId: string;
  kind?: InboxItemKind;
  targetNodeId?: string | null;
  targetRef?: string | null;
  /** Who is asking, in words the officers read: a lookout's title, an agent role, 'the system'. */
  source: string;
  summary: string;
  /** Structured detail: action_id (the ledger row), a suggested budget, an expected gain… */
  detail?: Record<string, unknown>;
}): Promise<{ id: string; folded: boolean } | null> {
  const actionId = typeof input.detail?.action_id === "string" ? input.detail.action_id : null;
  if (actionId) {
    const [existing] = await rawQuery<{ id: string }>(
      // Folded only into an item at this work's own label: the summary is
      // this work's words, and an item at another label is read by that
      // label's readers (db/clearance.ts, sameLabelOnly). Where the item
      // waiting is at another label, this one is added beside it.
      `UPDATE mandate_inbox SET summary = summary || E'\\n' || $3
        WHERE id = (SELECT id FROM mandate_inbox
                     WHERE grant_id = $1 AND handled_at IS NULL AND detail->>'action_id' = $2
                       AND sensitivity_label = $4
                     ORDER BY created_at DESC LIMIT 1)
        RETURNING id`,
      [input.grantId, actionId, input.summary.slice(0, 2000), currentLabel()]
    );
    if (existing) return { id: existing.id, folded: true };
  }
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO mandate_inbox (grant_id, kind, target_node_id, target_ref, source, summary, detail, sensitivity_label)
     SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8::text
      WHERE EXISTS (SELECT 1 FROM grants WHERE id = $1)
     RETURNING id`,
    [
      input.grantId,
      input.kind ?? "raised",
      input.targetNodeId ?? null,
      input.targetRef ?? null,
      input.source,
      input.summary.slice(0, 4000),
      JSON.stringify(input.detail ?? {}),
      currentLabel(),
    ]
  );
  if (!row) return null;
  if (input.kind !== "subscription") {
    // An item a subscription delivered is already an event's echo.
    const { recordEvent } = await import("./event-service.js");
    await recordEvent({
      kind: "inbox_item",
      grantId: input.grantId,
      nodeId: input.targetNodeId ?? null,
      actionId: actionId,
      refs: { item: row.id, item_kind: input.kind ?? "raised" },
      summary: `${input.source} raised: ${input.summary.slice(0, 300)}`,
    });
  }
  if (loadConfig().officerSittingsEnabled) void sitSoon(input.grantId);
  return { id: row.id, folded: false };
}

/** Hold a sitting on the mandate's inbox in the background, when no one else holds one. */
async function sitSoon(grantId: string): Promise<void> {
  try {
    const { takeInboxLease, releaseInboxLease } = await import("./petition-service.js");
    if (!(await takeInboxLease(grantId))) return;
    try {
      const { workMandateInbox } = await import("../llm/agents/program-officer.js");
      await workMandateInbox(grantId);
    } finally {
      await releaseInboxLease(grantId);
    }
  } catch (err) {
    console.error(`[inbox] sitting for ${grantId} failed:`, err instanceof Error ? err.message : err);
  }
}

/** An inbox item as closeItemsAnsweredBy returns it. */
export interface AnsweredItem {
  id: string;
  source: string;
  summary: string;
  created_at: string;
}

/**
 * Close a mandate's open items that a commission on `actionId` answers: those
 * raised for the same work (a row of the same exclusion group, since one run
 * closes every variant in it) and, for a node's pass, the item saying an
 * earlier pass on that node ended without a conclusion, which asks whether to
 * commission it again. Held and escalated items are closed too: what they
 * waited to have decided has been. Left open, each was read as undecided by
 * the next sitting and the work bought again (#1813). Items at another label
 * are that label's to decide. Returns what it closed, oldest first, for the
 * decider to be told: an item may say something the commission's brief did not.
 */
export async function closeItemsAnsweredBy(input: {
  grantId: string;
  actionId: string;
  handledBy: string;
}): Promise<AnsweredItem[]> {
  const rows = await rawQuery<AnsweredItem>(
    `UPDATE mandate_inbox i SET handled_at = now(), handled_by = $3
       FROM actions a
      WHERE a.id = $2 AND i.grant_id = $1 AND i.handled_at IS NULL AND i.sensitivity_label = $4
        AND (EXISTS (SELECT 1 FROM actions r
                      WHERE r.id::text = i.detail->>'action_id' AND r.exclusion_group = a.exclusion_group)
             OR (a.kind IN ('assess', 'reassess') AND i.kind = 'outcome'
                 AND i.detail->>'outcome' = 'unconcluded' AND i.target_node_id = a.claim_id))
      RETURNING i.id, i.source, i.summary, i.created_at::text AS created_at`,
    [input.grantId, input.actionId, input.handledBy, currentLabel()]
  );
  return rows.sort((x, y) => new Date(x.created_at).getTime() - new Date(y.created_at).getTime());
}

/** When a node's judgment in force was made, whatever its kind, or null. */
export async function judgedAt(nodeId: string): Promise<Date | null> {
  const [row] = await rawQuery<{ at: string | null }>(
    `SELECT max(j.assessed_at)::text AS at FROM (
       SELECT assessed_at FROM assessments_in_force WHERE claim_id = $1
       UNION ALL SELECT assessed_at FROM quantity_estimates_in_force WHERE claim_id = $1
       UNION ALL SELECT assessed_at FROM question_assessments_in_force WHERE claim_id = $1
       UNION ALL SELECT assessed_at FROM artifact_assessments_in_force WHERE claim_id = $1) j`,
    [nodeId]
  );
  return row?.at ? new Date(row.at) : null;
}

/**
 * What has become of the work an item asks for since it was raised, whoever
 * paid for it, as sentences for the brief; "" when nothing has.
 */
export async function itemWorkState(item: { detail: Record<string, unknown>; created_at: string | Date }): Promise<string> {
  const past = Array.isArray(item.detail.action_ids) ? item.detail.action_ids : [];
  const ref = typeof item.detail.action_id === "string" ? item.detail.action_id : past.at(-1);
  if (typeof ref !== "string") return "";
  const [row] = await rawQuery<{ kind: string; claim_id: string | null; status: string; updated_at: string }>(
    `SELECT kind, claim_id, status, updated_at::text AS updated_at FROM actions WHERE id::text = $1`,
    [ref]
  );
  if (!row) return "";
  const raised = new Date(item.created_at);
  const when = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const out: string[] = [];
  const live = await liveRowCommission(ref);
  if (live) out.push(live.status === "running" ? "This work is running now." : "This work is already paid for and has not started.");
  if (row.kind === "assess" || row.kind === "reassess") {
    const judged = row.claim_id ? await judgedAt(row.claim_id) : null;
    if (judged && judged > raised) out.push(`The node was last assessed ${when(judged)}, after this item was first raised.`);
  } else if (!live && row.status === "done" && new Date(row.updated_at) > raised) {
    out.push(`This work has run since the item was first raised, finishing ${when(new Date(row.updated_at))}.`);
  }
  return out.join(" ");
}
