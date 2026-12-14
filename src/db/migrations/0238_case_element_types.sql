-- Element and relation types for safety cases (#1441, docs/safety-cases.md).
--
-- case_elements admits three more kinds of element: an assumption the case
-- takes as given, accepted as a residual doubt is (who accepted it, and why,
-- in the same two columns); another case whose conclusion this one relies
-- on; and a model it relies on in a regime, named in the new column regime.
--
-- case_successions records that one case succeeds another, for a later model
-- or deployment, with what changed.
--
CREATE TABLE "case_successions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"earlier_case_id" uuid NOT NULL,
	"note" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	"origin" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "ck_case_successions_origin" CHECK ("case_successions"."origin" IN ('local', 'mirror')),
	CONSTRAINT "ck_case_successions_not_self" CHECK ("case_successions"."case_id" <> "case_successions"."earlier_case_id")
);
--> statement-breakpoint
ALTER TABLE "case_elements" DROP CONSTRAINT "ck_case_elements_type";--> statement-breakpoint
ALTER TABLE "case_elements" DROP CONSTRAINT "ck_case_elements_defeater";--> statement-breakpoint
ALTER TABLE "case_elements" ADD COLUMN "regime" text;--> statement-breakpoint
ALTER TABLE "case_successions" ADD CONSTRAINT "case_successions_case_id_claims_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_successions" ADD CONSTRAINT "case_successions_earlier_case_id_claims_id_fk" FOREIGN KEY ("earlier_case_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_successions" ADD CONSTRAINT "case_successions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_case_successions_pair" ON "case_successions" USING btree ("case_id","earlier_case_id","sensitivity_label","origin");--> statement-breakpoint
CREATE INDEX "idx_case_successions_earlier" ON "case_successions" USING btree ("earlier_case_id");--> statement-breakpoint
ALTER TABLE "case_elements" ADD CONSTRAINT "ck_case_elements_regime" CHECK (CASE WHEN "case_elements"."element_type" = 'model' THEN "case_elements"."regime" IS NOT NULL ELSE "case_elements"."regime" IS NULL END);--> statement-breakpoint
ALTER TABLE "case_elements" ADD CONSTRAINT "ck_case_elements_type" CHECK ("case_elements"."element_type" IN ('claim', 'step', 'side_claim', 'evidence', 'defeater', 'assumption', 'case', 'model'));--> statement-breakpoint
ALTER TABLE "case_elements" ADD CONSTRAINT "ck_case_elements_defeater" CHECK (CASE WHEN "case_elements"."element_type" = 'defeater'
               THEN "case_elements"."standing" IN ('open', 'answered', 'sustained')
                    AND ("case_elements"."accepted_by" IS NULL OR ("case_elements"."standing" = 'sustained' AND "case_elements"."acceptance" IS NOT NULL))
               WHEN "case_elements"."element_type" = 'assumption'
               THEN "case_elements"."standing" IS NULL AND ("case_elements"."accepted_by" IS NULL) = ("case_elements"."acceptance" IS NULL)
               ELSE "case_elements"."standing" IS NULL AND "case_elements"."accepted_by" IS NULL AND "case_elements"."acceptance" IS NULL END);
--> statement-breakpoint
-- case_successions is mirrored with the specifications it joins
-- (mirror-manifest.ts): a mirrored row is the public graph's, written by the
-- applier alone, as 0206 guards case_elements.
CREATE TRIGGER "mirror_row_guard_insert" BEFORE INSERT ON "case_successions" FOR EACH ROW WHEN (NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "case_successions" FOR EACH ROW WHEN (OLD."origin" = 'mirror' OR NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_delete" BEFORE DELETE ON "case_successions" FOR EACH ROW WHEN (OLD."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();
--> statement-breakpoint
-- Read-only SQL (sql-service.ts SQL_VIEWS): an element's regime, and the
-- successions.
CREATE OR REPLACE VIEW public_read.case_elements AS
SELECT e.id, e.case_id, e.element_type, e.parent_id, e.node_id, e.argument_id, e.block, e.statement,
       e.standing, e.standing_reason, e.accepted_by, e.acceptance, e.departure, e.raised_in_published, e.position,
       e.regime
  FROM case_elements e;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.case_successions AS
SELECT s.id, s.case_id, s.earlier_case_id, s.note, s.created_at
  FROM case_successions s;
--> statement-breakpoint
GRANT SELECT ON public_read.case_elements, public_read.case_successions TO minerval_sql;
--> statement-breakpoint
-- The new table and view are held as every other is where a deployment has
-- more than one label.
SELECT public.minerval_enforcement_sync();
