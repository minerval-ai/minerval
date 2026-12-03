-- A published page is its publisher's own record, public whether or not
-- the public graph holds its node or admits it (docs/published-pages.md,
-- constitution §VIII.6 and §VIII.7).
--
-- On the public graph, published_pages.node_id becomes nullable: a page of a
-- node held only in the publisher's graph is kept under its publisher and
-- submitted to no node. node_ref is the publisher's own reference for the
-- node, which every package carries from format /3; a publication is one
-- per key, release and reference, or, for one whose packages were all
-- signed before that format, per key, release and public node as before.
--
-- In a deployment, outbound_packages.public_node_id becomes nullable: a
-- package is built for a node the public graph does not hold, and names it
-- by its reference alone.
--
-- feed_contributions.claim_id becomes nullable on both: a challenge made
-- through a page of a node the public graph does not hold is made on the
-- page alone, and travels back to its publisher like any other.
--
-- Nothing existing changes: every row already names a node.
DROP INDEX "uq_published_pages_release_node";--> statement-breakpoint
ALTER TABLE "feed_contributions" ALTER COLUMN "claim_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "outbound_packages" ALTER COLUMN "public_node_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "published_pages" ALTER COLUMN "node_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "published_pages" ADD COLUMN "node_ref" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_published_pages_release_ref" ON "published_pages" USING btree ("key_id","release_id","node_ref") WHERE node_ref IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_published_pages_release_node" ON "published_pages" USING btree ("key_id","release_id","node_id") WHERE node_ref IS NULL;--> statement-breakpoint
ALTER TABLE "published_pages" ADD CONSTRAINT "ck_published_pages_names_a_node" CHECK (node_id IS NOT NULL OR node_ref IS NOT NULL);