-- Artifacts are proposed like every other node (§II.6, Part VII): through
-- the Contribution Reviewer, with the Matcher deciding identity, from a
-- specification that may be a single sentence.
--
-- artifact_specs gains `statement`, the specification in words. Every
-- artifact has one. The parts of a subtype's suggested structure (a list's
-- purpose and criteria, a case's system, deployment, standard, conclusion
-- and framework) become optional: the proposer may give them, and otherwise
-- the artifact's Steward writes them out from the words. A structure once
-- written is whole, which the two checks keep.
--
-- Existing artifacts were proposed with their parts written out, and a
-- title saying in a line what is listed or what the case argues of what;
-- the title is taken as their words, beside the parts that carry the rest.
-- A row mirrored from the public graph is written by the applier alone, so
-- the backfill runs as the applier; the public graph's own row, which this
-- same release writes the same way, replaces it on the next feed.
--
-- contributions gains `proposed_artifact`: a propose_artifact proposal's
-- subtype and any parts it gave, while it waits for review.
ALTER TABLE "artifact_specs" DROP CONSTRAINT "ck_artifact_specs_list";--> statement-breakpoint
ALTER TABLE "artifact_specs" DROP CONSTRAINT "ck_artifact_specs_safety_case";--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD COLUMN "statement" text;--> statement-breakpoint
SELECT set_config('minerval.mirror_applier', 'on', true);--> statement-breakpoint
UPDATE "artifact_specs" s SET "statement" = c."text" FROM "claims" c WHERE c."id" = s."claim_id";--> statement-breakpoint
SELECT set_config('minerval.mirror_applier', '', true);--> statement-breakpoint
ALTER TABLE "artifact_specs" ALTER COLUMN "statement" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "contributions" ADD COLUMN "proposed_artifact" jsonb;--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_list" CHECK ("artifact_specs"."subtype" <> 'list' OR (("artifact_specs"."purpose" IS NULL) = ("artifact_specs"."inclusion" IS NULL)));--> statement-breakpoint
ALTER TABLE "artifact_specs" ADD CONSTRAINT "ck_artifact_specs_safety_case" CHECK ("artifact_specs"."subtype" <> 'safety_case' OR (
          ("artifact_specs"."system" IS NULL) = ("artifact_specs"."deployment" IS NULL)
          AND ("artifact_specs"."system" IS NULL) = ("artifact_specs"."standard" IS NULL)
          AND ("artifact_specs"."system" IS NULL) = ("artifact_specs"."standard_of" IS NULL)
          AND ("artifact_specs"."framework" IS NULL OR "artifact_specs"."framework" IN ('assurance_2_cae', 'none'))));
