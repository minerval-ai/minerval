-- Matching a request to who is well placed to supply it (#1330). An account
-- (a person or an organization) and a mandate each may say in a public note
-- what they hold or can do; the request matcher reads a filed request,
-- retrieves candidates near it, and records whom it judged well placed, with
-- the reason, on the request itself, so the matches keep its label.
ALTER TABLE "contributors" ADD COLUMN "capability_note" text;--> statement-breakpoint
ALTER TABLE "contributors" ADD COLUMN "capability_note_embedding" vector(1536);--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "capability_note" text;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "capability_note_embedding" vector(1536);--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "matches" jsonb;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "matched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "matched_run_id" uuid;--> statement-breakpoint
CREATE INDEX "idx_requests_matches" ON "requests" USING gin ("matches" jsonb_path_ops);