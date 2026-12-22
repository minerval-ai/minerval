-- What a Steward pass is funded at when nobody names its budget is the
-- deployment's setting (allocation.est_steward_run_cost_owls and
-- allocation.est_steward_run_cost_strong_owls; docs/allocation.md). A
-- General mandate may still store the two figures in its allocation policy,
-- from when its Grantmaker had a tool that set them (removed in #855), and
-- a stored figure wins over the setting. The public graph's read 0.8 and
-- 1.5 owls, far under the settings' 5 and 8, and nothing revises them any
-- more, so both keys are taken out here. Every other stored key stays.
UPDATE "grants"
   SET "allocation_policy" = "allocation_policy" - 'est_steward_run_cost_owls' - 'est_steward_run_cost_strong_owls'
 WHERE "is_platform" = true AND "policy" = 'general'
   AND "allocation_policy" ?| ARRAY['est_steward_run_cost_owls', 'est_steward_run_cost_strong_owls'];
