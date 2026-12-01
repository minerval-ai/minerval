-- Eval sessions (docs/eval-sessions.md, #1183): commissioned Claude Code
-- sessions that design and run evals of Minerval, run on the ledger as an
-- `eval_session` row by the eval session worker. The row keeps what came
-- back: the report, the pushed branch and the transcript.
CREATE TABLE "eval_sessions" (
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
	"commit_ref" text NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"ceiling_micro_usd" bigint NOT NULL,
	"spent_micro_usd" bigint DEFAULT 0 NOT NULL,
	"hosting_micro_usd" bigint DEFAULT 0 NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"token_hash" text,
	"launcher" text,
	"task_ref" text,
	"report" jsonb,
	"branch" text,
	"head_sha" text,
	"diff_stat" text,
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
	CONSTRAINT "ck_eval_sessions_ceiling" CHECK (ceiling_micro_usd > 0),
	CONSTRAINT "ck_eval_sessions_spent" CHECK (spent_micro_usd >= 0 AND hosting_micro_usd >= 0)
);
--> statement-breakpoint
ALTER TABLE "eval_sessions" ADD CONSTRAINT "eval_sessions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_eval_sessions_status" ON "eval_sessions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_eval_sessions_user" ON "eval_sessions" USING btree ("requested_by_user");--> statement-breakpoint
CREATE INDEX "idx_eval_sessions_grant" ON "eval_sessions" USING btree ("grant_id");