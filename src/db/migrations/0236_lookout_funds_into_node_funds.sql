-- A node's lookout is paid from its node's fund, run by run, as a mandate's
-- lookout is paid from the mandate's escrow (lookout-service.ts,
-- fundNodeLookoutRuns). Until now each node's lookout ran on a fund of its
-- own, put up from the pass that posted it: allocations on the group
-- 'lookout-fund:<lookout id>' with no ledger row. Those funds are gone, and
-- what is left in them moves into the node's fund.
--
-- 1. Every live share of a node's lookout's fund (unreleased, not all spent)
--    is released, and what is left of it goes into the node's fund at the
--    lookout's label ('node-fund:<node id>', with ' @<label>' unless the
--    label is the deployment's base label; the public graph's label counts
--    as the base label once the deployment is split, as workLabelFor reads
--    it). Each share keeps its funder and when it was put in, as a node's
--    fund keeps them (node-fund-service.ts): a person's share stays theirs
--    to take back, and a mandate's still counts against its escrow, merged
--    into any share the mandate already holds there, since a mandate holds
--    one live placement per group (uq_action_allocations_live_placement).
--    A closed mandate's share is released and not moved: the lookout's fund
--    had stopped counting it, and so would the node's.
--
-- 2. A run of a node's lookout already paid from its old fund and not yet
--    settled records the node's fund, so that what it leaves unspent goes
--    back there (returnUnspentToNodeFund) rather than to its funders.
--
-- A lookout paused because its old fund ran dry stays paused until its
-- node's fund can pay for a run; the executor's tick resumes it then.
--
-- Safe to run twice: a share it moved is released, and a run it marked
-- records a fund.
WITH src AS (
  SELECT al.id, al.grant_id, al.user_id, al.created_at,
         (al.amount_micro_usd - al.spent_micro_usd)::bigint AS unspent,
         l.node_id,
         lab.label,
         'node-fund:' || l.node_id::text
           || CASE WHEN lab.label = public.minerval_base_label() THEN '' ELSE ' @' || lab.label END AS fund,
         (al.grant_id IS NULL OR EXISTS (SELECT 1 FROM grants g WHERE g.id = al.grant_id AND g.status = 'active')) AS moves
    FROM action_allocations al
    JOIN lookouts l ON al.exclusion_group = 'lookout-fund:' || l.id::text
    CROSS JOIN LATERAL (
      SELECT CASE WHEN l.sensitivity_label = 'public' THEN public.minerval_base_label()
                  ELSE l.sensitivity_label END AS label
    ) lab
   WHERE l.node_id IS NOT NULL
     AND al.action_id IS NULL
     AND al.released_at IS NULL
     AND al.spent_micro_usd < al.amount_micro_usd
),
released AS (
  UPDATE action_allocations al
     SET released_at = now()
    FROM src
   WHERE al.id = src.id
  RETURNING src.*
),
moved AS (
  -- A person's shares, one row each.
  SELECT fund, node_id, label, NULL::uuid AS grant_id, user_id, unspent AS amount, created_at
    FROM released
   WHERE moves AND grant_id IS NULL
  UNION ALL
  -- A mandate's shares, one row per fund.
  SELECT fund, node_id, label, grant_id, NULL::uuid, SUM(unspent)::bigint, MIN(created_at)
    FROM released
   WHERE moves AND grant_id IS NOT NULL
   GROUP BY fund, node_id, label, grant_id
)
INSERT INTO action_allocations
  (exclusion_group, action_id, claim_id, grant_id, user_id, amount_micro_usd,
   commissioned_by, reason, sensitivity_label, created_at)
SELECT fund, NULL, node_id, grant_id, user_id, amount,
       'node_fund',
       'From the fund of one of this node''s lookouts: a node''s lookouts are now paid from the node''s fund.',
       label, created_at
  FROM moved
 WHERE amount > 0
ON CONFLICT (grant_id, exclusion_group, (COALESCE(action_id::text, '')), (COALESCE(fund_group, '')))
  WHERE released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd
DO UPDATE SET amount_micro_usd = action_allocations.amount_micro_usd + EXCLUDED.amount_micro_usd;
--> statement-breakpoint
UPDATE action_allocations al
   SET fund_group = 'node-fund:' || l.node_id::text
         || CASE WHEN lab.label = public.minerval_base_label() THEN '' ELSE ' @' || lab.label END
  FROM lookouts l
  CROSS JOIN LATERAL (
    SELECT CASE WHEN l.sensitivity_label = 'public' THEN public.minerval_base_label()
                ELSE l.sensitivity_label END AS label
  ) lab
 WHERE al.exclusion_group = 'lookout:' || l.id::text
   AND l.node_id IS NOT NULL
   AND al.commissioned_by = 'lookout_fund'
   AND al.released_at IS NULL
   AND al.fund_group IS NULL;
