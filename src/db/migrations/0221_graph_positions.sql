-- Where each node sits on the whole-graph map (/graph, docs/graph-view.md).
--
-- graph_positions is derived from the embeddings and rebuildable from them;
-- the layout worker fills it. Each row is at its node's label.
--
-- What it locks: nothing that exists; the table is new.
CREATE TABLE "graph_positions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"node_id" uuid NOT NULL,
	"layout_version" integer NOT NULL,
	"x" real NOT NULL,
	"y" real NOT NULL,
	"placed_by" text NOT NULL,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sensitivity_label" text DEFAULT minerval_default_label() NOT NULL,
	CONSTRAINT "ck_graph_positions_placed_by" CHECK ("graph_positions"."placed_by" IN ('layout', 'neighbours'))
);
--> statement-breakpoint
ALTER TABLE "graph_positions" ADD CONSTRAINT "graph_positions_node_id_claims_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graph_positions" ADD CONSTRAINT "graph_positions_sensitivity_label_labels_name_fk" FOREIGN KEY ("sensitivity_label") REFERENCES "public"."labels"("name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_graph_positions_node" ON "graph_positions" USING btree ("node_id","sensitivity_label");