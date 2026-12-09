CREATE TABLE "email_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" text NOT NULL,
	"kind" text NOT NULL,
	"subscription_id" uuid,
	"update_id" uuid,
	"provider_message_id" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_email_sends_kind" CHECK ("email_sends"."kind" IN ('confirm', 'output', 'weekly'))
);
--> statement-breakpoint
CREATE TABLE "email_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" text NOT NULL,
	"account_id" uuid,
	"correspondent_id" uuid NOT NULL,
	"cadence" text NOT NULL,
	"pending_cadence" text,
	"confirm_token_hash" text,
	"confirm_expires_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"unsubscribe_token" text NOT NULL,
	"unsubscribed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "email_subscriptions_confirm_token_hash_unique" UNIQUE("confirm_token_hash"),
	CONSTRAINT "email_subscriptions_unsubscribe_token_unique" UNIQUE("unsubscribe_token"),
	CONSTRAINT "ck_email_subscriptions_cadence" CHECK ("email_subscriptions"."cadence" IN ('each', 'weekly')),
	CONSTRAINT "ck_email_subscriptions_address" CHECK ("email_subscriptions"."address" = lower("email_subscriptions"."address"))
);
--> statement-breakpoint
CREATE TABLE "email_suppressions" (
	"address" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_sends" ADD CONSTRAINT "email_sends_subscription_id_email_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."email_subscriptions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_sends" ADD CONSTRAINT "email_sends_update_id_correspondent_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."correspondent_updates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_subscriptions" ADD CONSTRAINT "email_subscriptions_account_id_contributors_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."contributors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_subscriptions" ADD CONSTRAINT "email_subscriptions_correspondent_id_correspondents_id_fk" FOREIGN KEY ("correspondent_id") REFERENCES "public"."correspondents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_subscriptions" ADD CONSTRAINT "email_subscriptions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_email_sends_address" ON "email_sends" USING btree ("address","kind","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_email_sends_output" ON "email_sends" USING btree ("subscription_id","update_id") WHERE kind = 'output';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_email_subscriptions_address_correspondent" ON "email_subscriptions" USING btree ("address","correspondent_id");--> statement-breakpoint
CREATE INDEX "idx_email_subscriptions_correspondent" ON "email_subscriptions" USING btree ("correspondent_id");--> statement-breakpoint
CREATE INDEX "idx_email_subscriptions_account" ON "email_subscriptions" USING btree ("account_id");