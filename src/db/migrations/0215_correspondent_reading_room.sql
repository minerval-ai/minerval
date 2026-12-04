CREATE TABLE "correspondent_feed_keys" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"key_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "correspondent_feed_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "correspondent_follows" (
	"account_id" uuid NOT NULL,
	"correspondent_id" uuid NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "correspondent_follows_account_id_correspondent_id_pk" PRIMARY KEY("account_id","correspondent_id")
);
--> statement-breakpoint
CREATE TABLE "correspondent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"correspondent_id" uuid NOT NULL,
	"update_id" uuid,
	"failed" boolean DEFAULT false NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "correspondent_saved_updates" (
	"account_id" uuid NOT NULL,
	"update_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "correspondent_saved_updates_account_id_update_id_pk" PRIMARY KEY("account_id","update_id")
);
--> statement-breakpoint
ALTER TABLE "correspondent_updates" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "correspondents" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "correspondents" ADD COLUMN "last_update_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "correspondent_feed_keys" ADD CONSTRAINT "correspondent_feed_keys_account_id_contributors_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_follows" ADD CONSTRAINT "correspondent_follows_account_id_contributors_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_follows" ADD CONSTRAINT "correspondent_follows_correspondent_id_correspondents_id_fk" FOREIGN KEY ("correspondent_id") REFERENCES "public"."correspondents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_follows" ADD CONSTRAINT "correspondent_follows_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_runs" ADD CONSTRAINT "correspondent_runs_correspondent_id_correspondents_id_fk" FOREIGN KEY ("correspondent_id") REFERENCES "public"."correspondents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_runs" ADD CONSTRAINT "correspondent_runs_update_id_correspondent_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."correspondent_updates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_runs" ADD CONSTRAINT "correspondent_runs_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_saved_updates" ADD CONSTRAINT "correspondent_saved_updates_account_id_contributors_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_saved_updates" ADD CONSTRAINT "correspondent_saved_updates_update_id_correspondent_updates_id_fk" FOREIGN KEY ("update_id") REFERENCES "public"."correspondent_updates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correspondent_saved_updates" ADD CONSTRAINT "correspondent_saved_updates_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_correspondent_follows_correspondent" ON "correspondent_follows" USING btree ("correspondent_id");--> statement-breakpoint
CREATE INDEX "idx_correspondent_runs" ON "correspondent_runs" USING btree ("correspondent_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_correspondent_updates_latest" ON "correspondent_updates" USING btree ("created_at");