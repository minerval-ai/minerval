-- Who a request is asked of (#1330). addressed_to keeps the party's name in
-- words; these columns say which party it is where that can be said: an
-- account or organization here, a party this deployment deals with, or an
-- outside identifier (orcid:, ror:, domain:, doi:) for a party that is not
-- here, read as the organization that verified the domain once one has.
-- Being asked of someone is no longer a state: a request put to a party was
-- `addressed`, which read as "dealt with" and hid how far its work had got.
-- Those requests are open, and who they are asked of is read from these
-- columns. request_work.sent_channel holds an account's statement that it
-- sent a request to a party that is not here, in fixed words.
ALTER TABLE "requests" DROP CONSTRAINT "ck_requests_state";--> statement-breakpoint
UPDATE requests SET state = 'open', updated_at = now() WHERE state = 'addressed';--> statement-breakpoint
ALTER TABLE "request_work" ADD COLUMN "sent_channel" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "addressee_account_id" uuid;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "addressee_party_id" uuid;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "addressee_identifier" text;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_addressee_account_id_contributors_id_fk" FOREIGN KEY ("addressee_account_id") REFERENCES "public"."contributors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_addressee_party_id_parties_id_fk" FOREIGN KEY ("addressee_party_id") REFERENCES "public"."parties"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_request_work_sent" ON "request_work" USING btree ("request_id","contributor_id","sensitivity_label") WHERE sent_channel IS NOT NULL;--> statement-breakpoint
ALTER TABLE "request_work" ADD CONSTRAINT "ck_request_work_sent_channel" CHECK ("request_work"."sent_channel" IS NULL OR ("request_work"."sent_channel" IN ('email', 'issue_tracker', 'contact_form', 'in_person', 'other') AND NOT "request_work"."taken_up"));--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "ck_requests_addressee_identifier" CHECK ("requests"."addressee_identifier" IS NULL OR "requests"."addressee_identifier" ~ '^(orcid|ror|domain|doi):[^[:space:]]+$');--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "ck_requests_addressee_named" CHECK ("requests"."addressed_to" IS NOT NULL OR ("requests"."addressee_account_id" IS NULL AND "requests"."addressee_party_id" IS NULL AND "requests"."addressee_identifier" IS NULL));--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "ck_requests_state" CHECK ("requests"."state" IN ('open', 'in_progress', 'met', 'declined', 'withdrawn', 'moot'));