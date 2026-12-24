-- What the agents of a private graph do on the graph its host serves
-- (constitution §VIII.6, docs/private-graphs.md, "Acting on the public graph").
--
--   private_graphs       acts_in_public: whether they act there by their own
--                        judgment. A new graph's do; every graph made before
--                        this one starts without, until its owner says so.
--                        named_in_public and declared_stake: how the graph is
--                        shown there.
--   graph_proposals      who offered a node and who pays for its review. A
--                        node whose proposal was not taken can be offered again.
--   graph_fundings       one payment for work there, with where it stands.
--   graph_contributions  one contribution there, with where it stands.
--   contributions        admitted_stance: which side of its node an admitted
--                        proposal's words fall on.
--
-- A private graph's gate now starts with the Redactor deciding what its agents
-- send. A graph that had the wording of its new nodes flowing there, and had
-- never set how it is decided, was started with a person: that is kept as its
-- own setting, so nothing its administrators expect to read leaves without them.
--
-- What it locks: two new, empty tables; nullable or defaulted columns on two
-- small tables and on contributions, none of which rewrites a row; one index
-- built again on a small table.
CREATE TABLE "graph_contributions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"graph_id" uuid NOT NULL,
	"contribution_type" text NOT NULL,
	"node_id" uuid,
	"input" jsonb NOT NULL,
	"grant_id" uuid,
	"from_node_id" uuid,
	"agent" text,
	"item_id" uuid,
	"state" text DEFAULT 'offered' NOT NULL,
	"contribution_id" uuid,
	"public_node_id" uuid,
	"note" text,
	"made_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_graph_contributions_state" CHECK ("graph_contributions"."state" IN ('offered', 'filed', 'accepted', 'rejected', 'not_filed'))
);
--> statement-breakpoint
CREATE TABLE "graph_fundings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"graph_id" uuid NOT NULL,
	"grant_id" uuid,
	"from_node_id" uuid,
	"kind" text NOT NULL,
	"node_id" uuid,
	"pending_node_id" uuid,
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
DROP INDEX "uq_graph_proposals_node";--> statement-breakpoint
ALTER TABLE "contributions" ADD COLUMN "admitted_stance" text;--> statement-breakpoint
ALTER TABLE "graph_proposals" ADD COLUMN "grant_id" uuid;--> statement-breakpoint
ALTER TABLE "graph_proposals" ADD COLUMN "from_node_id" uuid;--> statement-breakpoint
ALTER TABLE "graph_proposals" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "acts_in_public" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "named_in_public" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "declared_stake" text;--> statement-breakpoint
ALTER TABLE "graph_contributions" ADD CONSTRAINT "graph_contributions_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_contributions" ADD CONSTRAINT "graph_contributions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_fundings" ADD CONSTRAINT "graph_fundings_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_fundings" ADD CONSTRAINT "graph_fundings_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_graph_contributions_graph" ON "graph_contributions" USING btree ("graph_id","made_at");--> statement-breakpoint
CREATE INDEX "idx_graph_contributions_item" ON "graph_contributions" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "idx_graph_fundings_graph" ON "graph_fundings" USING btree ("graph_id","made_at");--> statement-breakpoint
CREATE INDEX "idx_graph_fundings_grant" ON "graph_fundings" USING btree ("grant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_graph_proposals_node" ON "graph_proposals" USING btree ("node_id") WHERE "graph_proposals"."state" IN ('offered', 'proposed', 'admitted');--> statement-breakpoint
INSERT INTO "gate_settings" ("boundary_id", "kind", "mode", "sensitivity_label")
SELECT DISTINCT p.boundary_id, 'proposal', 'person', p.from_label
  FROM "redaction_policies" p
  JOIN "labels" l ON l.name = p.from_label
  JOIN "private_graphs" g ON g.id = l.graph_id
 WHERE p.side = 'page' AND p.to_label IS NOT NULL AND g.proposes_new_nodes
   AND NOT EXISTS (SELECT 1 FROM "gate_settings" s
                    WHERE s.boundary_id = p.boundary_id AND s.ended_at IS NULL
                      AND s.kind IN ('proposal', '*') AND s.scope = 'boundary' AND s.party_id IS NULL);