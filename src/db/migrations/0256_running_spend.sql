ALTER TABLE "actions" ADD COLUMN "run_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "llm_usage" ADD COLUMN "action_id" uuid;--> statement-breakpoint
CREATE INDEX "idx_llm_usage_action" ON "llm_usage" USING btree ("action_id","created_at") WHERE action_id IS NOT NULL;