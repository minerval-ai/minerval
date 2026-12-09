-- A list's entries become rows of their own (#1359): a node of the graph,
-- or a thing the graph holds no node for, named, described and given the
-- list's fields. A list's specification says what an entry is in words
-- (entry_description) and names the fields its entries carry (entry_fields),
-- in place of the kinds of node it allowed (entry_kinds).
--
-- Each existing entry, a 'draws_on' edge from the list, becomes a row with
-- the edge's id, its node and its reasoning as the note; the edge stays, as
-- the service keeps one for each node an entry is or embeds. Keeping the
-- edge's id makes the backfill the same on the public graph and on a
-- deployment that mirrors it, so an assessment's entry_order, remapped here
-- from node ids to entry ids, means the same on both. A row mirrored from the
-- public graph is written by the applier alone, so the backfill runs as the
-- applier.
CREATE TABLE "list_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"list_id" uuid NOT NULL,
	"node_id" uuid,
	"name" text,
	"body" text,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	"origin" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "ck_list_entries_origin" CHECK ("list_entries"."origin" IN ('local', 'mirror')),
	CONSTRAINT "ck_list_entries_named" CHECK ("list_entries"."name" IS NOT NULL OR "list_entries"."node_id" IS NOT NULL),
	CONSTRAINT "ck_list_entries_not_self" CHECK ("list_entries"."node_id" IS NULL OR "list_entries"."node_id" <> "list_entries"."list_id")
);
--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "entry_description" text;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "entry_fields" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "list_entries" ADD CONSTRAINT "list_entries_list_id_claims_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "list_entries" ADD CONSTRAINT "list_entries_node_id_claims_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "list_entries" ADD CONSTRAINT "list_entries_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_list_entries_node" ON "list_entries" USING btree ("list_id","node_id","sensitivity_label","origin") WHERE "list_entries"."node_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_list_entries_list" ON "list_entries" USING btree ("list_id");--> statement-breakpoint
CREATE INDEX "idx_list_entries_node" ON "list_entries" USING btree ("node_id");--> statement-breakpoint
SELECT set_config('minerval.mirror_applier', 'on', true);--> statement-breakpoint
INSERT INTO "list_entries" ("id", "list_id", "node_id", "note", "created_by", "created_at", "updated_at", "sensitivity_label", "origin")
SELECT r."id", r."parent_claim_id", r."child_claim_id", r."reasoning", r."created_by", r."created_at", r."created_at", r."sensitivity_label", r."origin"
  FROM "claim_relationships" r
 WHERE r."relation_type" = 'draws_on'
   AND r."parent_claim_id" <> r."child_claim_id"
   AND EXISTS (SELECT 1 FROM "artifact_specs" s WHERE s."claim_id" = r."parent_claim_id" AND s."subtype" = 'list')
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "artifact_assessments" a
   SET "entry_order" = ARRAY(
     SELECT (SELECT e."id" FROM "list_entries" e
              WHERE e."list_id" = a."claim_id" AND e."node_id" = u.node_id
              ORDER BY (e."origin" = a."origin") DESC, (e."sensitivity_label" = a."sensitivity_label") DESC, e."id"
              LIMIT 1)
       FROM unnest(a."entry_order") WITH ORDINALITY AS u(node_id, ord)
      WHERE EXISTS (SELECT 1 FROM "list_entries" e WHERE e."list_id" = a."claim_id" AND e."node_id" = u.node_id)
      ORDER BY u.ord)
 WHERE cardinality(a."entry_order") > 0;--> statement-breakpoint
UPDATE "artifact_specs"
   SET "entry_description" = 'A node of the graph: ' || array_to_string("entry_kinds", ' or ') || '.'
 WHERE "subtype" = 'list' AND cardinality("entry_kinds") > 0;--> statement-breakpoint
SELECT set_config('minerval.mirror_applier', '', true);--> statement-breakpoint
DROP VIEW IF EXISTS public_read.artifacts;--> statement-breakpoint
ALTER TABLE "artifact_specs" DROP COLUMN "entry_kinds";--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_insert" BEFORE INSERT ON "list_entries" FOR EACH ROW WHEN (NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "list_entries" FOR EACH ROW WHEN (OLD."origin" = 'mirror' OR NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_delete" BEFORE DELETE ON "list_entries" FOR EACH ROW WHEN (OLD."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();
--> statement-breakpoint
-- Read-only SQL over what an artifact holds (sql-service.ts SQL_VIEWS).
CREATE VIEW public_read.artifacts AS
SELECT s.claim_id AS node_id, s.subtype, s.statement, s.purpose, s.inclusion, s.exclusion, s.ordering,
       s.entry_description, s.entry_fields,
       s.system, s.deployment, s.conclusion_claim_id AS conclusion_id, s.standard, s.standard_of, s.framework,
       s.not_covered, s.phenomenon, s.orientation, s.held_by, s.updated_at
  FROM artifact_specs s;
--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.list_entries AS
SELECT e.id, e.list_id, e.node_id, e.name, e.body, e.fields, e.note, e.created_at, e.updated_at
  FROM list_entries e;
--> statement-breakpoint
GRANT SELECT ON public_read.artifacts, public_read.list_entries TO minerval_sql;
--> statement-breakpoint
-- The new table and view, and the remade view, are held as every other is
-- where a deployment has more than one label.
SELECT public.minerval_enforcement_sync();
