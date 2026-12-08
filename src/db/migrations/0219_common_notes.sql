-- Common Notes (docs/common-notes.md).
--
-- A lookout's feed gains a kind: 'rss', as every feed was until now, or
-- 'common_notes', the post list of Common Notes read through its
-- notewriter API. A correspondent gains an outlet: null, or
-- 'common_notes', where it proposes notes on posts. common_notes holds
-- each proposed note, held until the mandate's manager lets it through,
-- with what Common Notes answered and readers' votes.
--
-- What it locks: lookout_feeds and correspondents, both small, for an
-- added column with a constant default and a CHECK; common_notes is new.
CREATE TABLE "common_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"correspondent_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"post_id" text NOT NULL,
	"post_url" text NOT NULL,
	"post_title" text,
	"passage" text NOT NULL,
	"claim_id" uuid NOT NULL,
	"instance_id" uuid,
	"stance" text NOT NULL,
	"judgment" jsonb NOT NULL,
	"note" text NOT NULL,
	"sources" jsonb NOT NULL,
	"status" text DEFAULT 'held' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"external_note_id" text,
	"outcome" text,
	"posted_at" timestamp with time zone,
	"helpful" integer DEFAULT 0 NOT NULL,
	"somewhat_helpful" integer DEFAULT 0 NOT NULL,
	"not_helpful" integer DEFAULT 0 NOT NULL,
	"votes_read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_common_notes_status" CHECK ("common_notes"."status" IN ('held', 'posted', 'not_posted', 'declined'))
);
--> statement-breakpoint
ALTER TABLE "correspondents" ADD COLUMN "outlet" text;--> statement-breakpoint
ALTER TABLE "lookout_feeds" ADD COLUMN "kind" text DEFAULT 'rss' NOT NULL;--> statement-breakpoint
ALTER TABLE "common_notes" ADD CONSTRAINT "common_notes_correspondent_id_correspondents_id_fk" FOREIGN KEY ("correspondent_id") REFERENCES "public"."correspondents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_notes" ADD CONSTRAINT "common_notes_grant_id_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_notes" ADD CONSTRAINT "common_notes_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_notes" ADD CONSTRAINT "common_notes_instance_id_claim_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."claim_instances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_notes" ADD CONSTRAINT "common_notes_decided_by_contributors_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "common_notes" ADD CONSTRAINT "common_notes_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_common_notes_correspondent" ON "common_notes" USING btree ("correspondent_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_common_notes_held" ON "common_notes" USING btree ("created_at") WHERE status = 'held';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_common_notes_external" ON "common_notes" USING btree ("external_note_id");--> statement-breakpoint
ALTER TABLE "correspondents" ADD CONSTRAINT "ck_correspondents_outlet" CHECK ("correspondents"."outlet" IS NULL OR "correspondents"."outlet" IN ('common_notes'));--> statement-breakpoint
ALTER TABLE "lookout_feeds" ADD CONSTRAINT "ck_lookout_feeds_kind" CHECK ("lookout_feeds"."kind" IN ('rss', 'common_notes'));