ALTER TABLE "eval_sessions" ADD COLUMN "data" text DEFAULT 'graph' NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_sessions" ADD COLUMN "run_logs" boolean DEFAULT false NOT NULL;