ALTER TABLE "api_keys" ADD COLUMN "read_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "view_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "ck_api_keys_view_reads_only" CHECK ("api_keys"."view_id" IS NULL OR "api_keys"."read_only");