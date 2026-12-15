-- Every account and mandate searchable by meaning (#1330). The vector in
-- capability_note_embedding is now made from everything search_candidates
-- reads of a candidate (request-matching-service.ts, "Candidate
-- embeddings"): a mandate's title, objective and note; an account's note and
-- the nodes of its recent accepted contributions. What changes that text
-- clears the vector, and the backfill (workers/candidate-embedding-backfill.ts)
-- makes it again. Existing vectors were made from the note alone, so all are
-- cleared here for the backfill to remake.
UPDATE "contributors" SET "capability_note_embedding" = NULL WHERE "capability_note_embedding" IS NOT NULL;--> statement-breakpoint
UPDATE "grants" SET "capability_note_embedding" = NULL WHERE "capability_note_embedding" IS NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION candidate_embedding_stale_on_accept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.contributor_id IS NOT NULL AND NEW.review_status = 'accepted'
     AND (TG_OP = 'INSERT' OR OLD.review_status IS DISTINCT FROM 'accepted') THEN
    UPDATE contributors SET capability_note_embedding = NULL
     WHERE id = NEW.contributor_id AND capability_note_embedding IS NOT NULL;
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "candidate_embedding_stale_on_accept" AFTER INSERT OR UPDATE OF "review_status" ON "contributions"
  FOR EACH ROW EXECUTE FUNCTION candidate_embedding_stale_on_accept();--> statement-breakpoint
CREATE OR REPLACE FUNCTION candidate_embedding_stale_on_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.mandate->>'title') IS DISTINCT FROM (OLD.mandate->>'title')
     OR (NEW.mandate->>'objective') IS DISTINCT FROM (OLD.mandate->>'objective') THEN
    NEW.capability_note_embedding := NULL;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "candidate_embedding_stale_on_terms" BEFORE UPDATE OF "mandate" ON "grants"
  FOR EACH ROW EXECUTE FUNCTION candidate_embedding_stale_on_terms();--> statement-breakpoint
-- Read-only SQL over who could supply something (sql-service.ts SQL_VIEWS):
-- the accounts a request may be matched with, and each mandate's note.
CREATE VIEW public_read.accounts AS
SELECT c.id AS account_id, c.display_name AS name, c.kind, c.capability_note, c.created_at
  FROM contributors c
 WHERE c.kind IN ('person', 'organization') AND NOT c.is_suspended
   AND (c.external_id IS NULL OR c.external_id NOT LIKE 'guest:%');--> statement-breakpoint
CREATE OR REPLACE VIEW public_read.mandates AS
SELECT g.id AS mandate_id, g.mandate->>'title' AS title, g.mandate->>'objective' AS objective, g.status,
       g.is_platform, g.pace, g.reserve_micro_usd / 1e6 AS reserve_owls, g.reserve_reason,
       j.budget_micro_usd / 1e6 AS escrow_owls,
       g.mandate->'operating_policy' AS operating_policy, g.created_at, g.capability_note
  FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id;--> statement-breakpoint
GRANT SELECT ON public_read.accounts, public_read.mandates TO minerval_sql;--> statement-breakpoint
-- The new view, and the remade one, are held as every other is where a
-- deployment has more than one label.
SELECT public.minerval_enforcement_sync();
