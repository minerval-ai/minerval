-- Models, and artifacts of no recurring kind (constitution §II.6, #488,
-- #1324).
--
-- artifact_specs admits two more subtypes. 'model' is an explicit account of
-- how something works: its specification names the phenomenon it accounts
-- for and whether it describes or prescribes (which come together), who
-- holds it, and what it does not claim to account for. 'other' is an
-- artifact of no recurring kind, whose specification is its words alone.
--
-- artifact_documents holds the document the Steward of either keeps: for a
-- model its neutral description, for an artifact of no kind the artifact
-- itself, markdown with the embeds a saved page uses. A proposal may carry a
-- draft (a saved page made into a proposal carries the page's text), which
-- starts the document at revision 0 until the Steward revises it.
-- model_components holds the nodes a model's gears are, each with its role;
-- model_relations, how one model stands to another of the same phenomenon.
-- artifact_assessments gains a model's judgment: coherence, adequacy by
-- regime, standing among its rivals, and a headline where one is honest.
--
-- The two views over artifact_assessments are made again with the new
-- columns, as 0206 made them.
--
-- The read-only SQL views gain what an artifact holds (#1324): its
-- specification, its judgments, a case's elements, a model's components and
-- relations, and the documents. A list's entries were already there, as
-- edges whose relation is 'draws_on'.
CREATE TABLE "artifact_documents" (
	"claim_id" uuid NOT NULL,
	"body" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"written_by" text NOT NULL,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"from_page_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	"origin" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "artifact_documents_claim_id_sensitivity_label_origin_pk" PRIMARY KEY("claim_id","sensitivity_label","origin"),
	CONSTRAINT "ck_artifact_documents_origin" CHECK ("artifact_documents"."origin" IN ('local', 'mirror')),
	CONSTRAINT "ck_artifact_documents_revision" CHECK ("artifact_documents"."revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "model_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"model_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"role" text NOT NULL,
	"statement" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	"origin" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "ck_model_components_origin" CHECK ("model_components"."origin" IN ('local', 'mirror')),
	CONSTRAINT "ck_model_components_role" CHECK ("model_components"."role" IN ('mechanism', 'assumption', 'prediction', 'scope_condition')),
	CONSTRAINT "ck_model_components_not_self" CHECK ("model_components"."model_id" <> "model_components"."node_id")
);
--> statement-breakpoint
CREATE TABLE "model_relations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"model_id" uuid NOT NULL,
	"other_model_id" uuid NOT NULL,
	"relation" text NOT NULL,
	"note" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	"origin" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "ck_model_relations_origin" CHECK ("model_relations"."origin" IN ('local', 'mirror')),
	CONSTRAINT "ck_model_relations_relation" CHECK ("model_relations"."relation" IN ('rival', 'refines', 'special_case_of', 'variant_of')),
	CONSTRAINT "ck_model_relations_not_self" CHECK ("model_relations"."model_id" <> "model_relations"."other_model_id")
);
--> statement-breakpoint
DROP VIEW "public"."artifact_assessments_versions";--> statement-breakpoint
DROP VIEW "public"."artifact_assessments_in_force";--> statement-breakpoint
ALTER TABLE "artifact_specs" DROP CONSTRAINT "ck_artifact_specs_subtype";--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD COLUMN "coherence" text;--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD COLUMN "coherence_basis" text;--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD COLUMN "regimes" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD COLUMN "comparison" text;--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD COLUMN "headline" text;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "phenomenon" text;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "orientation" text;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "held_by" text;--> statement-breakpoint
ALTER TABLE "artifact_documents" ADD CONSTRAINT "artifact_documents_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_documents" ADD CONSTRAINT "artifact_documents_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_components" ADD CONSTRAINT "model_components_model_id_claims_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_components" ADD CONSTRAINT "model_components_node_id_claims_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_components" ADD CONSTRAINT "model_components_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_relations" ADD CONSTRAINT "model_relations_model_id_claims_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_relations" ADD CONSTRAINT "model_relations_other_model_id_claims_id_fk" FOREIGN KEY ("other_model_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_relations" ADD CONSTRAINT "model_relations_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_model_components_node" ON "model_components" USING btree ("model_id","node_id","sensitivity_label","origin");--> statement-breakpoint
CREATE INDEX "idx_model_components_node" ON "model_components" USING btree ("node_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_model_relations_pair" ON "model_relations" USING btree ("model_id","other_model_id","sensitivity_label","origin");--> statement-breakpoint
CREATE INDEX "idx_model_relations_other" ON "model_relations" USING btree ("other_model_id");--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD CONSTRAINT "ck_artifact_assessments_coherence" CHECK ("artifact_assessments"."coherence" IS NULL OR ("artifact_assessments"."coherence" IN ('coherent', 'strained', 'incoherent_as_held') AND "artifact_assessments"."coherence_basis" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "artifact_assessments" ADD CONSTRAINT "ck_artifact_assessments_headline" CHECK ("artifact_assessments"."headline" IS NULL OR "artifact_assessments"."headline" IN ('reliable', 'useful_approximation', 'contested', 'poor', 'untested', 'superseded'));--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_model" CHECK ("artifact_specs"."subtype" <> 'model' OR (
          ("artifact_specs"."phenomenon" IS NULL) = ("artifact_specs"."orientation" IS NULL)
          AND ("artifact_specs"."orientation" IS NULL OR "artifact_specs"."orientation" IN ('descriptive', 'prescriptive'))));--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_subtype" CHECK ("artifact_specs"."subtype" IN ('list', 'safety_case', 'model', 'other'));--> statement-breakpoint
CREATE VIEW "public"."artifact_assessments_versions" WITH (security_invoker = true) AS (select "id", "claim_id", "fidelity", "summary", "reasoning_trace", "gaps", "entry_order", "left_out", "verdict", "verdict_basis", "would_change", "coherence", "coherence_basis", "regimes", "comparison", "headline", "confidence", "marginal_yield", "model", "funded_by_job_id", "run_id", "inputs_recorded", "is_current", "trigger", "trigger_context", "assessed_at", "sensitivity_label", "origin", minerval_version_in_force('artifact_assessments', "claim_id", "sensitivity_label") as "in_force" from "artifact_assessments" where "artifact_assessments"."is_current" = true);--> statement-breakpoint
CREATE VIEW "public"."artifact_assessments_in_force" WITH (security_invoker = true) AS (select "id", "claim_id", "fidelity", "summary", "reasoning_trace", "gaps", "entry_order", "left_out", "verdict", "verdict_basis", "would_change", "coherence", "coherence_basis", "regimes", "comparison", "headline", "confidence", "marginal_yield", "model", "funded_by_job_id", "run_id", "inputs_recorded", "is_current", "trigger", "trigger_context", "assessed_at", "sensitivity_label", "origin" from "artifact_assessments" where ("artifact_assessments"."is_current" = true and minerval_version_gone_by('artifact_assessments', "artifact_assessments"."claim_id", "artifact_assessments"."sensitivity_label")));
--> statement-breakpoint
-- The new tables are mirrored with the specification they belong to
-- (mirror-manifest.ts): a mirrored row is the public graph's, written by the
-- applier alone, as 0173 guards the other artifact tables.
CREATE TRIGGER "mirror_row_guard_insert" BEFORE INSERT ON "artifact_documents" FOR EACH ROW WHEN (NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "artifact_documents" FOR EACH ROW WHEN (OLD."origin" = 'mirror' OR NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_delete" BEFORE DELETE ON "artifact_documents" FOR EACH ROW WHEN (OLD."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_insert" BEFORE INSERT ON "model_components" FOR EACH ROW WHEN (NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "model_components" FOR EACH ROW WHEN (OLD."origin" = 'mirror' OR NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_delete" BEFORE DELETE ON "model_components" FOR EACH ROW WHEN (OLD."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_insert" BEFORE INSERT ON "model_relations" FOR EACH ROW WHEN (NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "model_relations" FOR EACH ROW WHEN (OLD."origin" = 'mirror' OR NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_delete" BEFORE DELETE ON "model_relations" FOR EACH ROW WHEN (OLD."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();
--> statement-breakpoint
-- Read-only SQL over what an artifact holds (sql-service.ts SQL_VIEWS).
-- Each column is one the API already serves on the artifact's page
-- (tests/db/sql-views.test.ts holds them to a reviewed list). A document's
-- from_page_id is left out: the page is its user's own.
CREATE OR REPLACE VIEW public_read.artifacts AS
SELECT s.claim_id AS node_id, s.subtype, s.statement, s.purpose, s.inclusion, s.exclusion, s.ordering, s.entry_kinds,
       s.system, s.deployment, s.conclusion_claim_id AS conclusion_id, s.standard, s.standard_of, s.framework,
       s.not_covered, s.phenomenon, s.orientation, s.held_by, s.updated_at
  FROM artifact_specs s;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.artifact_assessments AS
SELECT a.id, a.claim_id AS node_id, a.fidelity,
       (a.is_current AND public.minerval_version_in_force('artifact_assessments', a.claim_id, a.sensitivity_label)) AS is_current,
       a.assessed_at, a.trigger, a.summary, left(a.reasoning_trace, 500) AS reasoning_head, a.gaps,
       a.entry_order, a.left_out, a.verdict, a.verdict_basis, a.would_change,
       a.coherence, a.coherence_basis, a.regimes, a.comparison, a.headline, a.confidence
  FROM artifact_assessments a;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.case_elements AS
SELECT e.id, e.case_id, e.element_type, e.parent_id, e.node_id, e.argument_id, e.block, e.statement,
       e.standing, e.standing_reason, e.accepted_by, e.acceptance, e.departure, e.raised_in_published, e.position
  FROM case_elements e;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.model_components AS
SELECT m.id, m.model_id, m.node_id, m.role, m.statement, m.position
  FROM model_components m;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.model_relations AS
SELECT r.id, r.model_id, r.other_model_id, r.relation, r.note, r.created_at
  FROM model_relations r;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.artifact_documents AS
SELECT d.claim_id AS node_id, d.body, d.revision, d.written_by, d.updated_at
  FROM artifact_documents d;
--> statement-breakpoint
GRANT SELECT ON public_read.artifacts, public_read.artifact_assessments, public_read.case_elements,
  public_read.model_components, public_read.model_relations, public_read.artifact_documents TO minerval_sql;
--> statement-breakpoint
-- The new tables and views, and the two remade views, are held as every
-- other is where a deployment has more than one label.
SELECT public.minerval_enforcement_sync();
