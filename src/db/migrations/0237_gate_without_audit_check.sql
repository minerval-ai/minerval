-- The gate no longer has Audit's check of a redaction: an item goes to the
-- gate when the Redactor finishes. An item waiting for the check when this
-- runs goes to the gate as the Redactor left it, and the scheduler's next
-- look (settleWaiting) lets through what the gate's setting lets through.
UPDATE "release_pages" SET "stage" = 'at_gate', "checked_at" = now(), "funds_wanted_at" = NULL WHERE "stage" = 'to_check';--> statement-breakpoint
UPDATE "received_pages" SET "stage" = 'at_gate', "waiting_for_funds" = false WHERE "stage" = 'to_check';--> statement-breakpoint
-- A check not yet made is not made: its run is closed, and its ledger row
-- closes with its money returned when the engine next picks it up or the
-- reconcile sweep reaches it (action-service.ts).
UPDATE "audit_runs" SET "completed_at" = now() WHERE "audit_type" = 'redaction_fidelity' AND "completed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "release_pages" DROP CONSTRAINT "ck_release_pages_stage";--> statement-breakpoint
ALTER TABLE "release_pages" ADD CONSTRAINT "ck_release_pages_stage" CHECK ("release_pages"."stage" IN ('to_redact', 'at_gate', 'cannot_cross', 'overtaken'));
