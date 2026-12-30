ALTER TABLE "organization_domains" ADD COLUMN "judged_name" text;--> statement-breakpoint
ALTER TABLE "organization_domains" ADD COLUMN "judged_theirs" boolean;--> statement-breakpoint
ALTER TABLE "organization_domains" ADD COLUMN "judged_reason" text;--> statement-breakpoint
ALTER TABLE "organization_domains" ADD COLUMN "judged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_domains" ADD COLUMN "judging_since" timestamp with time zone;