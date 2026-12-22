-- Views (constitution §II.6, #1807): an artifact another program reads. A view
-- has a specification (artifact_specs, subtype 'view') and carries a JSON
-- Schema its content matches. view_versions holds each schema it has
-- carried with the content that matched it, so that a reader of an earlier
-- form goes on being served that form.
CREATE TABLE "view_versions" (
	"claim_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"json_schema" jsonb NOT NULL,
	"reason" text,
	"content" jsonb,
	"revision" integer DEFAULT 0 NOT NULL,
	"content_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"superseded_nodes" jsonb,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	"origin" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "view_versions_claim_id_version_sensitivity_label_origin_pk" PRIMARY KEY("claim_id","version","sensitivity_label","origin"),
	CONSTRAINT "ck_view_versions_origin" CHECK ("view_versions"."origin" IN ('local', 'mirror')),
	CONSTRAINT "ck_view_versions_version" CHECK ("view_versions"."version" >= 1),
	CONSTRAINT "ck_view_versions_content" CHECK (("view_versions"."content" IS NULL) = ("view_versions"."revision" = 0)),
	CONSTRAINT "ck_view_versions_superseded" CHECK (("view_versions"."superseded_at" IS NULL) = ("view_versions"."superseded_nodes" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "artifact_specs" DROP CONSTRAINT "ck_artifact_specs_subtype";--> statement-breakpoint
ALTER TABLE "view_versions" ADD CONSTRAINT "view_versions_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "view_versions" ADD CONSTRAINT "view_versions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_subtype" CHECK ("artifact_specs"."subtype" IN ('list', 'timeline', 'safety_case', 'view', 'model', 'other'));
--> statement-breakpoint
-- Mirrored with the specification it belongs to (mirror-manifest.ts), and
-- guarded as 0225 guards the documents.
CREATE TRIGGER "mirror_row_guard_insert" BEFORE INSERT ON "view_versions" FOR EACH ROW WHEN (NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_update" BEFORE UPDATE ON "view_versions" FOR EACH ROW WHEN (OLD."origin" = 'mirror' OR NEW."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();--> statement-breakpoint
CREATE TRIGGER "mirror_row_guard_delete" BEFORE DELETE ON "view_versions" FOR EACH ROW WHEN (OLD."origin" = 'mirror') EXECUTE FUNCTION mirror_row_guard();
--> statement-breakpoint
-- Read-only SQL over a view's versions (sql-service.ts SQL_VIEWS).
CREATE VIEW public_read.view_versions AS
SELECT v.claim_id AS node_id, v.version, v.json_schema, v.reason, v.content, v.revision, v.content_at,
       v.superseded_at, v.superseded_nodes, v.created_at
  FROM view_versions v;
--> statement-breakpoint
GRANT SELECT ON public_read.view_versions TO minerval_sql;
--> statement-breakpoint
SELECT public.minerval_enforcement_sync();
