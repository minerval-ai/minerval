-- Timelines (#1357): a list whose entries are dated. A timeline's
-- specification names the period it covers (span); each entry carries when it
-- happened or began, when it ended where it is a period, both to the
-- precision known, and what qualifies its date.
ALTER TABLE "artifact_specs" DROP CONSTRAINT "ck_artifact_specs_subtype";--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "span" text;--> statement-breakpoint
ALTER TABLE "list_entries" ADD COLUMN "starts_on" text;--> statement-breakpoint
ALTER TABLE "list_entries" ADD COLUMN "ends_on" text;--> statement-breakpoint
ALTER TABLE "list_entries" ADD COLUMN "date_note" text;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_timeline" CHECK ("artifact_specs"."subtype" <> 'timeline' OR (
          ("artifact_specs"."purpose" IS NULL) = ("artifact_specs"."inclusion" IS NULL)
          AND ("artifact_specs"."purpose" IS NULL) = ("artifact_specs"."span" IS NULL)));--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_subtype" CHECK ("artifact_specs"."subtype" IN ('list', 'timeline', 'safety_case', 'model', 'other'));--> statement-breakpoint
ALTER TABLE "list_entries" ADD CONSTRAINT "ck_list_entries_starts_on" CHECK ("list_entries"."starts_on" IS NULL OR "list_entries"."starts_on" ~ '^-?[0-9]{1,6}(-[0-9]{2}(-[0-9]{2})?)?$');--> statement-breakpoint
ALTER TABLE "list_entries" ADD CONSTRAINT "ck_list_entries_ends_on" CHECK ("list_entries"."ends_on" IS NULL OR ("list_entries"."starts_on" IS NOT NULL AND "list_entries"."ends_on" ~ '^-?[0-9]{1,6}(-[0-9]{2}(-[0-9]{2})?)?$'));
--> statement-breakpoint
-- Read-only SQL over what an artifact holds (sql-service.ts SQL_VIEWS), with
-- the new columns.
DROP VIEW IF EXISTS public_read.artifacts;
--> statement-breakpoint
CREATE VIEW public_read.artifacts AS
SELECT s.claim_id AS node_id, s.subtype, s.statement, s.purpose, s.span, s.inclusion, s.exclusion, s.ordering,
       s.entry_description, s.entry_fields,
       s.system, s.deployment, s.conclusion_claim_id AS conclusion_id, s.standard, s.standard_of, s.framework,
       s.not_covered, s.phenomenon, s.orientation, s.held_by, s.updated_at
  FROM artifact_specs s;
--> statement-breakpoint
DROP VIEW IF EXISTS public_read.list_entries;
--> statement-breakpoint
CREATE VIEW public_read.list_entries AS
SELECT e.id, e.list_id, e.node_id, e.name, e.starts_on, e.ends_on, e.date_note, e.body, e.fields, e.note,
       e.created_at, e.updated_at
  FROM list_entries e;
--> statement-breakpoint
GRANT SELECT ON public_read.artifacts, public_read.list_entries TO minerval_sql;
--> statement-breakpoint
SELECT public.minerval_enforcement_sync();
