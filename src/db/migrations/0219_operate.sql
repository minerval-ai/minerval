-- The permission to operate (docs/operating.md): read and triage the reports
-- raised about the machinery, and grant and remove support. On the public
-- graph only the operator key grants it.
--
-- What it locks: permission_grants, while its check is replaced.
ALTER TABLE "permission_grants" DROP CONSTRAINT "ck_permission_grants_permission";--> statement-breakpoint
ALTER TABLE "permission_grants" ADD CONSTRAINT "ck_permission_grants_permission" CHECK ("permission_grants"."permission" IN ('direct', 'consent', 'fund', 'read', 'read_sources', 'administer', 'clear_providers', 'support', 'operate'));