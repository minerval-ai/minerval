-- A private graph's gate to the graph its host serves (#1535).
--
--   graph_proposals      the wording of one node of a private graph, offered
--                        to the gate as a proposal, at the node's label; one
--                        row for a node, with where it stands.
--   parties.graph_id     the party that stands for a graph's own material at
--                        its gate. Its administrators consent for it.
--   private_graphs       proposes_new_nodes and proposes_since: whether the
--                        wording of each new node flows to the gate, and from
--                        when; contributor_id: the contributor the graph acts
--                        as on the other side.
--
-- What it locks: one new, empty table; four nullable or defaulted columns
-- added to two small tables.
CREATE TABLE "graph_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"graph_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"node_kind" text DEFAULT 'claim' NOT NULL,
	"text" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"item_id" uuid,
	"state" text DEFAULT 'offered' NOT NULL,
	"contribution_id" uuid,
	"public_node_id" uuid,
	"offered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"proposed_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_graph_proposals_state" CHECK ("graph_proposals"."state" IN ('offered', 'proposed', 'admitted', 'not_admitted', 'not_proposed'))
);
--> statement-breakpoint
ALTER TABLE "parties" ADD COLUMN "graph_id" uuid;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "proposes_new_nodes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "proposes_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD COLUMN "contributor_id" uuid;--> statement-breakpoint
ALTER TABLE "graph_proposals" ADD CONSTRAINT "graph_proposals_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_proposals" ADD CONSTRAINT "graph_proposals_node_id_claims_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_proposals" ADD CONSTRAINT "graph_proposals_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_graph_proposals_node" ON "graph_proposals" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "idx_graph_proposals_batch" ON "graph_proposals" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "idx_graph_proposals_contribution" ON "graph_proposals" USING btree ("contribution_id");--> statement-breakpoint
ALTER TABLE "parties" ADD CONSTRAINT "parties_graph_id_private_graphs_id_fk" FOREIGN KEY ("graph_id") REFERENCES "public"."private_graphs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_graphs" ADD CONSTRAINT "private_graphs_contributor_id_contributors_id_fk" FOREIGN KEY ("contributor_id") REFERENCES "public"."contributors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_parties_graph" ON "parties" USING btree ("graph_id") WHERE graph_id IS NOT NULL;