-- A node's own fund (node-fund-service.ts): money given to a node, which its
-- Steward spends, keeps for later passes, or refunds. The fund is
-- allocations on the group node-fund:<id> with no ledger row. Money drawn
-- from it onto a run records the fund it came from, so what the run leaves
-- unspent goes back to the fund rather than to its funders.
ALTER TABLE "action_allocations" ADD COLUMN "fund_group" text;--> statement-breakpoint
-- Settlement reads money across labels: the whole-money view carries the
-- fund too. A column added at the end keeps the view's grants (0148).
CREATE OR REPLACE VIEW minerval_whole.allocation_money AS
SELECT al.id, al.exclusion_group, al.action_id, al.claim_id, al.grant_id, al.user_id,
       al.amount_micro_usd, al.spent_micro_usd, al.released_at, al.created_at,
       al.commissioned_by, al.parent_action_id, al.lookout_id, al.fund_group
  FROM public.action_allocations al;
--> statement-breakpoint
-- A mandate's money drawn from a node's fund onto a row is a placement of
-- its own, beside any the mandate made on the row directly, so that what is
-- left unspent can go back to the fund.
DROP INDEX IF EXISTS "uq_action_allocations_live_placement";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_action_allocations_live_placement" ON "action_allocations" USING btree ("grant_id","exclusion_group",(COALESCE("action_id"::text, '')),(COALESCE("fund_group", ''))) WHERE released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd;
