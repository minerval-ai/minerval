-- A lookout's delegated budget (lookout-budget-service.ts) replaces its
-- per-item commission limit and its rolling window.
--
-- Whoever posts a lookout may now put a defined sum in its charge, moved out
-- of the mandate's escrow or the node's fund onto the group
-- 'lookout-budget:<lookout id>', with guidance in words on how to spend it
-- (lookouts.budget_guidance). That budget pays for the lookout's runs and
-- for whatever they buy, and it is the only bound on what the lookout
-- spends: the limit and the window it replaces are dropped. A lookout whose
-- budget cannot pay for a run pauses, and its poster is told.
--
-- Existing lookouts were chosen by their posters, who paid for their runs
-- one at a time. Each is marked budget_seed_pending, and on the executor's
-- tick (lookout-budget-seed.ts) is given a starting budget of about two
-- weeks of runs at its cadence at the run cap, moved from its node's fund or
-- its mandate's escrow and capped by what that holds; one the source cannot
-- cover a run for is paused. Every poster is told what was done. That step
-- is not SQL: the run cap is a setting (CAP_LOOKOUT_RUN_OWLS), and the move
-- keeps each share's funder and the mandate's pace, which the commission
-- path already enforces.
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
ALTER TABLE "lookouts" ADD COLUMN "budget_guidance" text;--> statement-breakpoint
ALTER TABLE "lookouts" ADD COLUMN "budget_seed_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "lookouts" SET "budget_seed_pending" = true WHERE "status" <> 'retired';
