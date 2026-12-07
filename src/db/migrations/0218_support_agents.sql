-- Agents at the support desk (docs/support.md, "Agents at the desk").
--
-- support_acts and help_request_messages record how each was made: at the
-- desk ('page') or by an agent holding a supporter's credential ('api_key',
-- 'mcp_client', 'assistant'), so the person is told when an agent answered
-- them. help_requests gains a hand-over to a person on the support team.
-- Every act and message made before this was made at the desk.
--
-- What it locks: support_acts, help_requests and help_request_messages, all
-- small; one UPDATE of support_acts' supporter rows.
ALTER TABLE "help_request_messages" ADD COLUMN "made_through" text DEFAULT 'page' NOT NULL;--> statement-breakpoint
ALTER TABLE "help_requests" ADD COLUMN "handed_over_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "help_requests" ADD COLUMN "handed_over_by" uuid;--> statement-breakpoint
ALTER TABLE "help_requests" ADD COLUMN "handover_note" text;--> statement-breakpoint
ALTER TABLE "support_acts" ADD COLUMN "made_through" text;--> statement-breakpoint
UPDATE "support_acts" SET "made_through" = 'page' WHERE "via" = 'supporter';--> statement-breakpoint
ALTER TABLE "help_requests" ADD CONSTRAINT "help_requests_handed_over_by_contributors_id_fk" FOREIGN KEY ("handed_over_by") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "help_request_messages" ADD CONSTRAINT "ck_help_request_messages_made_through" CHECK ("help_request_messages"."made_through" IN ('page', 'api_key', 'mcp_client', 'assistant'));--> statement-breakpoint
ALTER TABLE "help_requests" ADD CONSTRAINT "ck_help_requests_handover" CHECK (("help_requests"."handed_over_at" IS NULL) = ("help_requests"."handover_note" IS NULL));--> statement-breakpoint
ALTER TABLE "support_acts" ADD CONSTRAINT "ck_support_acts_made_through" CHECK (("support_acts"."made_through" IS NOT NULL) = ("support_acts"."via" = 'supporter'));--> statement-breakpoint
ALTER TABLE "support_acts" ADD CONSTRAINT "ck_support_acts_made_through_kind" CHECK ("support_acts"."made_through" IS NULL OR "support_acts"."made_through" IN ('page', 'api_key', 'mcp_client', 'assistant'));