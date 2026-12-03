-- Support for the people who use the graph (docs/support.md, #1272).
--
-- A `support` permission, granted with the operator key (or, on a
-- members-only deployment, by its administrators). support_acts records each
-- act a supporter or the operator key performed on an account, with its
-- reason; the account reads every one. contributors gains a spending hold,
-- apart from the reputation process's is_suspended. checkout_sessions keeps
-- the Stripe sessions this deployment started, so a paid purchase that was
-- never credited can be found. help_requests and their messages are how a
-- person asks for help from /account.
--
-- What it locks: four new, empty tables, two columns added to contributors
-- (null on every row), and permission_grants' check replaced.
CREATE TABLE "checkout_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"owls" integer NOT NULL,
	"price_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "help_request_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"help_request_id" uuid NOT NULL,
	"author_id" uuid,
	"from_support" boolean DEFAULT false NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "help_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"subject_kind" text,
	"subject_id" text,
	"shares_content" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	CONSTRAINT "ck_help_requests_status" CHECK ("help_requests"."status" IN ('open', 'closed')),
	CONSTRAINT "ck_help_requests_closed" CHECK (("help_requests"."status" = 'closed') = ("help_requests"."closed_at" IS NOT NULL)),
	CONSTRAINT "ck_help_requests_subject" CHECK (("help_requests"."subject_kind" IS NULL) = ("help_requests"."subject_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "support_acts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"actor_id" uuid,
	"via" text DEFAULT 'supporter' NOT NULL,
	"act" text NOT NULL,
	"reason" text NOT NULL,
	"owls_micro_usd" bigint DEFAULT 0 NOT NULL,
	"ledger_entry_id" uuid,
	"corrects_entry_id" uuid,
	"subject_kind" text,
	"subject_id" text,
	"help_request_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_support_acts_via" CHECK ("support_acts"."via" IN ('supporter', 'operator')),
	CONSTRAINT "ck_support_acts_actor" CHECK (("support_acts"."actor_id" IS NOT NULL) = ("support_acts"."via" = 'supporter')),
	CONSTRAINT "ck_support_acts_reason" CHECK (length(btrim("support_acts"."reason")) > 0),
	CONSTRAINT "ck_support_acts_owls" CHECK ("support_acts"."owls_micro_usd" >= 0)
);
--> statement-breakpoint
ALTER TABLE "permission_grants" DROP CONSTRAINT "ck_permission_grants_permission";--> statement-breakpoint
ALTER TABLE "contributors" ADD COLUMN "spending_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "contributors" ADD COLUMN "spending_hold_reason" text;--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_user_id_contributors_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "help_request_messages" ADD CONSTRAINT "help_request_messages_help_request_id_help_requests_id_fk" FOREIGN KEY ("help_request_id") REFERENCES "public"."help_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "help_request_messages" ADD CONSTRAINT "help_request_messages_author_id_contributors_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."contributors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "help_requests" ADD CONSTRAINT "help_requests_account_id_contributors_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "help_requests" ADD CONSTRAINT "help_requests_closed_by_contributors_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_acts" ADD CONSTRAINT "support_acts_account_id_contributors_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_acts" ADD CONSTRAINT "support_acts_actor_id_contributors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_checkout_sessions_user" ON "checkout_sessions" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_help_request_messages_request" ON "help_request_messages" USING btree ("help_request_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_help_requests_account" ON "help_requests" USING btree ("account_id","opened_at");--> statement-breakpoint
CREATE INDEX "idx_help_requests_open" ON "help_requests" USING btree ("opened_at") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "idx_support_acts_account" ON "support_acts" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_support_acts_actor" ON "support_acts" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_support_acts_corrects" ON "support_acts" USING btree ("corrects_entry_id") WHERE corrects_entry_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "permission_grants" ADD CONSTRAINT "ck_permission_grants_permission" CHECK ("permission_grants"."permission" IN ('direct', 'consent', 'fund', 'read', 'read_sources', 'administer', 'clear_providers', 'support'));