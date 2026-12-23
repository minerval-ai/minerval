-- A private graph's payments for work on the graph its host serves
-- (constitution §VIII.5, docs/private-graphs.md, "Paying for work on the
-- public graph").
--
--   graph_fundings       one payment, at the label of the mandate or run that
--                        made it, with where it stands.
--   private_graphs       funds_public_work: whether the graph's mandates may
--                        make them; named_as_funder and funder_stake: how the
--                        graph is shown as the funder there.
--   releases, gate_settings   the kind payment_words, the words that go with
--                        a payment, at the graph's gate.
--
-- A private graph's gate now starts with the Redactor deciding a new node's
-- wording. A graph that already had that flow on, and had never set how it is
-- decided, was started with a person: that is kept as its own setting, so
-- nothing its administrators expect to read leaves without them.
--
-- What it locks: one new, empty table; three nullable or defaulted columns on
-- a small table; two check constraints on small tables.
CREATE TABLE "graph_fundings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"graph_id" uuid NOT NULL,
	"grant_id" uuid,
	"kind" text NOT NULL,
	"node_id" uuid,
	"to_grant_id" uuid,
	"amount_micro_usd" bigint NOT NULL,
	"tier" text,
	"brief" text,
	"title" text,
	"objective" text,
	"reason" text,
	"agent" text,
	"item_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"note" text,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_graph_fundings_kind" CHECK ("graph_fundings"."kind" IN ('node', 'mandate', 'new_mandate')),
	CONSTRAINT "ck_graph_fundings_state" CHECK ("graph_fundings"."state" IN ('waiting', 'held', 'placed', 'not_placed'))
);
--> statement-breakpoint
ALTER TABLE "gate_settings" DROP CONSTRAINT "ck_gate_settings_kind";--> statement-breakpoint
ALTER TABLE "releases" DROP CONSTRAINT "ck_releases_kind";--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "funds_public_work" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "named_as_funder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "funder_stake" text;--> statement-breakpoint
ALTER TABLE "graph_fundings" ADD CONSTRAINT "graph_fundings_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_fundings" ADD CONSTRAINT "graph_fundings_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_graph_fundings_graph" ON "graph_fundings" USING btree ("graph_id","made_at");--> statement-breakpoint
CREATE INDEX "idx_graph_fundings_grant" ON "graph_fundings" USING btree ("grant_id");--> statement-breakpoint
ALTER TABLE "gate_settings" ADD CONSTRAINT "ck_gate_settings_kind" CHECK ("gate_settings"."kind" IN ('*', 'page', 'answer', 'taken_up', 'funding', 'mandate', 'message', 'petition', 'statement', 'report', 'proposal', 'selection', 'view', 'payment_words'));--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "ck_releases_kind" CHECK ("releases"."kind" IN ('page', 'answer', 'taken_up', 'funding', 'mandate', 'message', 'petition', 'statement', 'report', 'proposal', 'selection', 'view', 'payment_words'));--> statement-breakpoint
INSERT INTO "gate_settings" ("boundary_id", "kind", "mode", "sensitivity_label")
SELECT DISTINCT p.boundary_id, 'proposal', 'person', p.from_label
  FROM "redaction_policies" p
  JOIN "labels" l ON l.name = p.from_label
  JOIN "private_graphs" g ON g.id = l.graph_id
 WHERE p.side = 'page' AND p.to_label IS NOT NULL AND g.proposes_new_nodes
   AND NOT EXISTS (SELECT 1 FROM "gate_settings" s
                    WHERE s.boundary_id = p.boundary_id AND s.ended_at IS NULL
                      AND s.kind IN ('proposal', '*') AND s.scope = 'boundary' AND s.party_id IS NULL);