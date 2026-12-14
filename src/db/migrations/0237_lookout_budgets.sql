-- A lookout's delegated budget (lookout-budget-service.ts) replaces its
-- per-item commission limit and its rolling window.
--
-- Whoever posts a lookout may now put a defined sum in its charge, moved out
-- of the mandate's escrow or the node's fund onto the group
-- 'lookout-budget:<lookout id>', with guidance in words on how to spend it
-- (lookouts.budget_guidance). Each run draws that budget and works to it, and
-- the budget is the only bound on what the lookout spends: the limit and the
-- window it replaces are dropped.
--
-- Existing lookouts start with a budget of 0. A commission limit was
-- authority to spend the poster's money item by item, not money held for
-- the lookout, and turning it into money moved out of an escrow or a fund
-- would spend on the poster's behalf what it never set aside. A lookout with
-- no budget keeps watching, paid by its poster run by run as before, and
-- passes on what it finds; its poster may give it a budget with
-- update_lookout.
--
-- The curation request source 'commission' is a curation an agent paid for
-- with the commission tool's curate kind.
ALTER TABLE "curation_requests" DROP CONSTRAINT "ck_curation_requests_source";--> statement-breakpoint
ALTER TABLE "lookouts" DROP CONSTRAINT "ck_lookouts_commission_window";--> statement-breakpoint
CREATE INDEX "idx_action_allocations_fund_group" ON "action_allocations" USING btree ("fund_group") WHERE fund_group IS NOT NULL AND released_at IS NULL;--> statement-breakpoint
ALTER TABLE "lookouts" DROP COLUMN "commission_limit_micro_usd";--> statement-breakpoint
ALTER TABLE "lookouts" DROP COLUMN "commission_window_micro_usd";--> statement-breakpoint
ALTER TABLE "lookouts" DROP COLUMN "commission_window_hours";--> statement-breakpoint
ALTER TABLE "curation_requests" ADD CONSTRAINT "ck_curation_requests_source" CHECK (source IN ('steward_escalation', 'consistency_sweep', 'audit', 'matcher', 'reconcile_candidate', 'operator', 'commission'));--> statement-breakpoint
ALTER TABLE "lookouts" ADD COLUMN "budget_guidance" text;