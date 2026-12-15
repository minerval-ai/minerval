CREATE TABLE "arrived_judgments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"claim_id" uuid NOT NULL,
	"argument_id" uuid,
	"release_id" uuid NOT NULL,
	"received_page_id" uuid NOT NULL,
	"judgment_kind" text NOT NULL,
	"verdict" jsonb NOT NULL,
	"summary" text,
	"reasoning" text,
	"held_parts" integer DEFAULT 0 NOT NULL,
	"from_face" text,
	"judged_at" timestamp with time zone NOT NULL,
	"arrived_at" timestamp with time zone DEFAULT now() NOT NULL,
	"replaced_at" timestamp with time zone,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_arrived_judgments_kind" CHECK ("arrived_judgments"."judgment_kind" IN ('assessment', 'quantity_estimate', 'question_assessment', 'artifact_assessment', 'argument_evaluation')
          AND ("arrived_judgments"."argument_id" IS NOT NULL) = ("arrived_judgments"."judgment_kind" = 'argument_evaluation'))
);
--> statement-breakpoint
CREATE TABLE "gate_arrivals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"release_id" uuid NOT NULL,
	"received_page_id" uuid NOT NULL,
	"origin_key" text NOT NULL,
	"row_table" text NOT NULL,
	"row_id" uuid NOT NULL,
	"held" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"from_face" text,
	"first_arrived_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_arrived_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_gate_arrivals_table" CHECK ("gate_arrivals"."row_table" IN ('claims', 'arguments', 'claim_relationships'))
);
--> statement-breakpoint
CREATE TABLE "gate_selections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_ids" uuid[] NOT NULL,
	"made_by" uuid,
	"made_holding" text[] DEFAULT '{}' NOT NULL,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "releases" DROP CONSTRAINT "ck_releases_kind";--> statement-breakpoint
ALTER TABLE "arrived_judgments" ADD CONSTRAINT "arrived_judgments_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "arrived_judgments" ADD CONSTRAINT "arrived_judgments_argument_id_arguments_id_fk" FOREIGN KEY ("argument_id") REFERENCES "public"."arguments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "arrived_judgments" ADD CONSTRAINT "arrived_judgments_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gate_arrivals" ADD CONSTRAINT "gate_arrivals_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gate_selections" ADD CONSTRAINT "gate_selections_made_by_contributors_id_fk" FOREIGN KEY ("made_by") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gate_selections" ADD CONSTRAINT "gate_selections_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_arrived_judgments_current" ON "arrived_judgments" USING btree ("claim_id",COALESCE(argument_id, '00000000-0000-0000-0000-000000000000'::uuid),"release_id","sensitivity_label") WHERE replaced_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gate_arrivals_origin" ON "gate_arrivals" USING btree ("release_id","origin_key","sensitivity_label");--> statement-breakpoint
CREATE INDEX "idx_gate_arrivals_row" ON "gate_arrivals" USING btree ("row_table","row_id");--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "ck_releases_kind" CHECK ("releases"."kind" IN ('page', 'answer', 'taken_up', 'funding', 'mandate', 'message', 'petition', 'statement', 'report', 'proposal', 'selection'));