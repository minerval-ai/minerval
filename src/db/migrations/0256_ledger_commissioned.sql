-- The public ledger says whether an open row is paid for (#1819). A node's
-- standing assess and reassess rows are open whether or not anyone has
-- commissioned a pass, and read-only SQL could not tell the two apart where
-- an agent's reads of a node could (open_actions, open-actions-service.ts).
-- commissioned is true or false on an open row by the same test (COMMISSIONED_SQL,
-- action-service.ts): a commission on the row, or on its group as a whole,
-- not settled and with money left. It is null on any other row.
--
-- It reads the allocations its reader may read, as public_read.commissions
-- does, and not minerval_whole: that someone at a label the reader does not
-- read has paid for a row is not the reader's to learn here.
--
-- The two sets are uncorrelated on purpose. Each is read once and hashed,
-- so the column adds one small figure to the planner's estimate; written as
-- an EXISTS per row it is priced per row of the ledger, and a query over the
-- open ledger comes near the limit above which a query is refused.
--
-- One column is added at the end, as replacing a view requires; the rest is 0203's.
CREATE OR REPLACE VIEW public_read.ledger AS
SELECT a.id AS action_id, a.kind, a.variant, a.claim_id AS target_node_id, a.target_ref, a.label,
       CASE a.status WHEN 'done' THEN 'finished' WHEN 'superseded' THEN 'finished' ELSE a.status END AS status,
       a.metered_cost_micro_usd / 1e6 AS spent_owls, a.created_at AS opened_at, a.updated_at,
       CASE WHEN a.status = 'open' AND a.fault_reason IS NOT NULL AND a.retry_after > now() THEN a.fault_reason END AS waiting_on,
       CASE WHEN a.status = 'open' AND a.fault_reason IS NOT NULL AND a.retry_after > now() THEN a.fault_since END AS waiting_since,
       CASE WHEN a.status = 'open' AND a.fault_reason IS NOT NULL AND a.retry_after > now() THEN a.retry_after END AS next_attempt_at,
       CASE WHEN a.kind = 'ingest' AND a.status = 'running' THEN
         CASE WHEN x.status = 'processing' THEN 'extracting'
              WHEN x.status IS NULL OR x.status = 'pending' THEN 'queued' END
       END AS extraction,
       CASE WHEN x.status = 'processing' THEN x.started_at END AS extraction_started_at,
       CASE WHEN x.status = 'pending' THEN
         (SELECT count(*) FROM jobs q
           WHERE q.type = 'url_extraction' AND q.status = 'pending'
             AND q.created_at < x.created_at
             AND q.created_at > now() - interval '4 days')
       END AS queued_ahead,
       CASE WHEN a.kind <> 'consistency_sweep' THEN NULL
            WHEN a.target_ref IN ('residual', 'graph') THEN a.target_ref
            WHEN a.target_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
              (SELECT t.slug FROM tags t WHERE t.id = a.target_ref::uuid)
       END AS partition,
       CASE WHEN a.status = 'cancelled' THEN a.closed_reason END AS closed_reason,
       CASE WHEN a.status = 'open' THEN
         a.exclusion_group IN (
           SELECT al.exclusion_group FROM action_allocations al
            WHERE al.action_id IS NULL AND al.released_at IS NULL
              AND al.commissioned_by IS NOT NULL AND al.spent_micro_usd < al.amount_micro_usd)
         OR (a.exclusion_group, a.id) IN (
           SELECT al.exclusion_group, al.action_id FROM action_allocations al
            WHERE al.action_id IS NOT NULL AND al.released_at IS NULL
              AND al.commissioned_by IS NOT NULL AND al.spent_micro_usd < al.amount_micro_usd)
       END AS commissioned
  FROM actions a
  LEFT JOIN LATERAL (
    SELECT j.status, j.started_at, j.created_at
      FROM jobs j
     WHERE a.kind = 'ingest' AND a.status = 'running' AND j.action_id = a.id
     ORDER BY j.created_at DESC
     LIMIT 1
  ) x ON true;
--> statement-breakpoint
-- The view was replaced; where a deployment has more than one label it is
-- held again as every view in public_read is.
SELECT public.minerval_enforcement_sync();
