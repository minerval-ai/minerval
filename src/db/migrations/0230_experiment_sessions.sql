-- Experiment sessions (docs/experiment-sessions.md, #1351): commissioned
-- Claude Code sessions that design and run experiments on models, run on the
-- ledger as an `experiment_session` row by the experiment session worker.
-- The row keeps the pre-registrations, the models under test it called, the
-- report, the workspace and the transcript.
CREATE TABLE "experiment_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action_id" uuid,
	"run_id" uuid,
	"job_id" uuid,
	"requested_by" text NOT NULL,
	"requested_by_user" uuid,
	"requester_run_id" uuid,
	"grant_id" uuid,
	"claim_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"brief" text NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"ceiling_micro_usd" bigint NOT NULL,
	"spent_micro_usd" bigint DEFAULT 0 NOT NULL,
	"hosting_micro_usd" bigint DEFAULT 0 NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"token_hash" text,
	"launcher" text,
	"task_ref" text,
	"preregistrations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"models_under_test" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"report" jsonb,
	"workspace_gz" "bytea",
	"workspace_bytes" integer,
	"transcript_gz" "bytea",
	"transcript_bytes" integer,
	"source_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"deliver_to_node" uuid,
	"heartbeat_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"error" text,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_experiment_sessions_ceiling" CHECK (ceiling_micro_usd > 0),
	CONSTRAINT "ck_experiment_sessions_spent" CHECK (spent_micro_usd >= 0 AND hosting_micro_usd >= 0)
);
--> statement-breakpoint
ALTER TABLE "experiment_sessions" ADD CONSTRAINT "experiment_sessions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_experiment_sessions_status" ON "experiment_sessions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_experiment_sessions_user" ON "experiment_sessions" USING btree ("requested_by_user");--> statement-breakpoint
CREATE INDEX "idx_experiment_sessions_grant" ON "experiment_sessions" USING btree ("grant_id");