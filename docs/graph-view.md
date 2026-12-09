# The graph, drawn whole

`/graph` draws the whole graph on one page: every node the reader may read,
placed so that nodes close in meaning sit close together, with the tags as the
places a reader opens. A tag opens to a view of its own nodes, laid out by how
they are joined. A node opens to the map it already has (`/claims/:id/map`).

This page describes what is built. The design is in issue #1354, which also
holds what is not built yet (see the end of this page).

## What is drawn

- **A node** is a dot. Its colour is its status, the way a claim's status is
  coloured everywhere else. A claim shows its assessment in force; a quantity,
  question or artifact with a judgment in force shows as judged; a node with
  neither is drawn hollow. Its size is its importance.
- **Work under way** is a ring around the dot: the node's Steward is running,
  or an action on it is open or running.
- **An edge** is a faint line between two nodes the reader may both read; a
  contradiction is drawn in red. Edges set aside are not drawn.
- **A tag** is a label placed where its nodes sit. A tag whose nodes are spread
  over much of the map labels no place and is not drawn as one; it is still in
  the list beside the map, and choosing it there lights its nodes and greys the
  rest. Between tags, a bundle shows how many edges join them.

The list beside the map gives each tag's count of nodes, how many of its edges
stay inside it and how many leave, and the work under way. On a phone only the
list is shown, and a tag opens to a list of its nodes.

The map is drawn on a canvas, with zoom and pan. From the keyboard, the arrows
move along edges (or to the nearest node in that direction), Enter opens a node
and Escape clears the selection.

## A tag's own view

`/graph?tag=slug` draws one tag. Its nodes are split into the pieces that its
own edges join, largest first; within a piece the nodes stand in rows by depth
from the piece's tops. Nodes it joins to nothing inside the tag stand apart,
under their own heading, with a tick for each edge they have outside it. The
nodes outside the tag that it is joined to most stand in a column to the right,
each with its own biggest tag. Up to 150 nodes are drawn by importance, and
"Show more" doubles that. A tag of a dozen nodes or fewer is drawn as cards.

`?focus=<id>` rings one node: the claim map's toolbar links to each of the
node's tags this way, and the Claims page links a tag's list to its view.

## Where a node sits

A node's place is kept in `graph_positions`, written once and then left alone,
so the map a reader comes back to is the map they left.

**The layout.** The first time, and when an operator asks, every node is laid
out together: each node's 15 nearest by meaning (cosine over its embedding),
projected to the plane as UMAP does it, from a fixed seed. A relayout replaces
every position and raises `layout_version`.

**A node placed later** is put among the placed nodes nearest it in meaning,
weighted towards the nearest, a little off from them so that two nodes never
share a place. Nothing already placed moves. A node with no placed neighbour
goes on a ring outside the map. Only active nodes, not merged, with an
embedding, are placed; the page's summary line counts the rest as "not on the
map yet".

**Labels.** A position is written at the label of its node, and the map's
neighbours respect clearance:

- The joint layout uses only the nodes at labels that every label holding
  nodes reads (on most deployments, `public`), so that no position depends on
  a node some reader of it cannot read.
- Every other node is placed later, from neighbours at labels its own label
  reads.

So where a node sits tells a reader nothing about nodes they cannot read, and
the reads (below) go through row-level security like any other: a reader sees
the nodes, edges and positions at labels they read and no others. Tag areas,
counts and bundles are worked out when they are read, from what the reader
reads, and are not stored.

The layout and placement run under system clearance, with the reason given in
`src/services/graph-layout-service.ts`, and one at a time (an advisory lock).

## Keeping it current

The API runs a worker (`src/workers/graph-layout.ts`) every ten minutes. It
lays the graph out if there is no layout yet, then places the nodes still
waiting, the most important first, 200 at a time until none wait.

An operator can run it by hand:

```bash
npm run graph:layout -- status
npm run graph:layout -- relayout --seed=2
npm run graph:layout -- place
```

`status` counts positions and the nodes waiting. `relayout` lays out every node
afresh; readers' maps will look different after it, so do it when the map has
drifted far from the graph's meaning (most of it placed late), not routinely.

**Scale.** The neighbours come from pgvector with no index, so a full layout
reads every pair: about 30 seconds for 2,400 nodes. Placing a few nodes is
quick. A graph of tens of thousands of nodes wants an HNSW index on the
embeddings before a relayout.

## The API

All four are reads, free, under the reader's clearance, and each has an MCP
tool.

| Route | MCP | |
|---|---|---|
| `GET /graph/layout` | `get_graph_layout` | Every placed node: id, x, y, kind, status, importance, work under way. Columnar. |
| `GET /graph/edges` | `get_graph_edges` | Every edge drawn on the map. |
| `GET /graph/tags` | `get_graph_tags` | Each tag's count, area, edges inside and out, work under way; the bundles between tags. |
| `GET /graph/tags/:slug` | `get_graph_tag` | One tag: its nodes (`limit`, default 150, at most 1000), pieces, nodes alone, the outside nodes it is joined to, the tags it shares nodes with and is joined to most. |

## Not built yet

From issue #1354:

- **Reading at a label** (`?at=`): on a deployment with labels, a member
  choosing a label and seeing the nodes it reads drawn on the whole map, the
  rest greyed.
- **Publishers' overlays**: drawing the pages a publisher has released on the
  public graph's map, after #1334.
