ALTER TABLE "grant_conversations" ADD COLUMN "title" text;--> statement-breakpoint
-- The conversations already held are titled by their opening words, cut at a word.
UPDATE "grant_conversations" SET "title" = CASE WHEN length(o.line) <= 80 THEN o.line ELSE regexp_replace(left(o.line, 80), '\s+\S*$', '') || '…' END FROM (SELECT "id", trim(regexp_replace("messages"->0->>'content', '\s+', ' ', 'g')) AS line FROM "grant_conversations") o WHERE o."id" = "grant_conversations"."id" AND o.line <> '';
