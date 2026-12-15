-- Whether a node's Steward has reviewed an instance (§VII.4). An instance
-- that anyone but the node's own Steward records through the record tools
-- is live on the node's page at once, marked as not yet reviewed, until
-- the Steward reviews it (instance-review-service.ts). reviewed_at is null
-- while it has not; every other path that writes an instance records it
-- reviewed, by the column's default.
--
-- Every instance already recorded predates the review and is backfilled as
-- reviewed, at the time it was recorded, with reviewed_by left null. The
-- instances a mirror brought in from the public graph are backfilled too,
-- so the guard on mirrored rows stands aside for the backfill, as in 0227.
ALTER TABLE "argument_instances" ADD COLUMN "reviewed_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "argument_instances" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
ALTER TABLE "claim_instances" ADD COLUMN "reviewed_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "claim_instances" ADD COLUMN "reviewed_by" text;--> statement-breakpoint
SELECT set_config('minerval.mirror_applier', 'on', true);--> statement-breakpoint
UPDATE "argument_instances" SET "reviewed_at" = "created_at";--> statement-breakpoint
UPDATE "claim_instances" SET "reviewed_at" = "created_at";--> statement-breakpoint
SELECT set_config('minerval.mirror_applier', '', true);
