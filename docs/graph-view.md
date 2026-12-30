# The graph, drawn whole

`/graph` draws the whole graph on one page: every node the reader may read,
placed so that nodes close in meaning sit close together, with the tags as the
places a reader opens. A tag opens to a view of its own nodes, laid out by how
they are joined. A node opens to the map it already has (`/claims/:id/map`).
The page is also where the graph is searched (below, "Searching the graph"). The home page's first tab sets the same map into
the page, without the topic list or panel; it fetches its data once the page
is up (`/api/graph/whole`), and on a phone links to `/graph` instead.

This page describes what is built. The design is in issue #1354, which also
holds what is not built yet (see the end of this page).

## What is drawn

- **A node** is a dot. Its colour is its status, the way a claim's status is
  coloured everywhere else. A claim shows its assessment in force; a quantity,
  question or artifact with a judgment in force shows as judged; a node with
  neither is drawn hollow. Its size is its importance.
- **Work under way** is a ring around the dot: the node's Steward is running,
  an action on it is running, an open action on it has a live commission (so
  an executor will pick it), or an order for it is queued or running. An open
  row on the ledger that nobody has paid for is not work under way.
- **An edge** is a faint line between two nodes the reader may both read; a
  contradiction is drawn in red. Edges set aside are not drawn.
- **A tag** is a label placed where its nodes sit. A tag whose nodes are spread
  over much of the map labels no place and is not drawn as one; it is still in
  the list beside the map, and choosing it there lights its nodes and greys the
  rest. Between tags, a bundle shows how many edges join them.

The list beside the map gives each tag's count of nodes, how many of its edges
stay inside it and how many leave, and the work under way. On a phone the
search box and the list are shown, without the map, and a tag opens to a list
of its nodes.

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
node's tags this way. "As a list" lists the tag's nodes as a search narrowed
to it (`?tag=slug&assessed=all`).

## Searching the graph

Above the map is a search box. A search (`?q=`) finds nodes by meaning, by
the same read as `search_claims`; with no words but a filter, it lists the
newest nodes that pass the filter. Before a search only the box is shown,
with a link that opens the filters; once there is one, the filters are shown:

- **Kind**: claims, questions, quantities, or lists and cases (`kind`).
- **Showing**: assessed, unassessed, or all (`assessed`; assessed when not
  given, since the unassessed are mostly nodes waiting their first pass).
- **Importance**: a floor (`imp`).
- **Prizes**: only nodes with a live prize (`prizes=1`), where prizes are on.
- **Label**: only what is filed at one label (`label`), in a deployment
  whose reader reads more than one. This is not `?at=`: `at` says how the
  map is read, `label` narrows the list.
- **Type** and **topic** (`type`, `tag`), set by a link rather than a control,
  each shown with a × that removes it. A topic with no search and no filter is
  the topic's own view (above); with one, it narrows the search.

A search replaces the map with its list: one line per node, best match first,
with its verdict, the text cut to the line (the whole of it on pointing), and
its kind where it is not a claim, its label, prize and importance. "On the map"
(`?view=map`) shows the map instead, with what the search finds lit and ringed
and the rest greyed; the map opens fitted to its five best matches, and ⤢ fits
the whole map again. "List" goes back. A search in list view does not load the
map. On a phone the search is its list alone. Under the list, or under the map
where nothing is searched, a reader may propose a node, with the search's words
filled in.

`/claims`, the list this page replaced, redirects here with its query: a
claim keeps its own page at `/claims/:id`.

## Reading at a label

On the public site, `?at=` a label of a private graph opens that graph's own
page, a list first (docs/private-graphs.md, "Seeing a graph"); its map is as
below.

Inside a deployment with more than one label, a bar over the map, "Reading
at", lists the labels holding nodes the reader reads, each with its count,
and "everything you read". Choosing a label adds `?at=<label>` to the page,
and the map shows the graph as that label's readers have it:

- Only what the label reads is drawn: its nodes, edges, tags and places, and
  those of the labels below it. Labels that do not read each other are never
  drawn together.
- A node's status is the judgment standing at the label, by the rule every
  read uses, among the versions at the labels it reads only: a version gives
  way to one made at a label that reads its label and is not read by it, and
  of those left the most recent stands. Importance and set-aside edges are read at
  the label too.
- **The label's own nodes** are squares, in their status's colour.
- **A node below that the label also judges** (a judgment made at the label
  on a node at a label it reads) is ringed. Where the label's verdict on a
  claim differs from the verdict standing below it, the ring is the colour of
  the verdict below, so the node is two colours: the centre the label's, the
  rim the one beneath. A quantity, question or artifact is only marked as
  judged at both, not compared.
- **Everything else the label reads** is grey.

The list beside the map says how many of each tag's nodes are the label's
own, and greys a tag with none. A tag's view (`/graph?tag=slug&at=label`)
draws the same marks, and its panel says how many of the nodes shown are the
label's own and how many below it also judges. Pointing at a node puts the
two judgments side by side: "at members: … · beneath: …". Links on the page
keep `?at=`, and "As a list" lists the topic's nodes filed at the same label
(`?label=`).

Nothing here writes: a judgment below is shown beside the label's, never
replaced (§VIII.4). On the public graph there is one label, and no bar; there
`?at=<account id>` reads a publisher's layer instead
([published-pages.md](published-pages.md), "A publisher's layer").

`at` must name a label holding nodes the reader reads. Any other name gets
404, whether the label does not exist or the reader reads nothing at it, the
same answer either way.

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

Each takes `at`, a label, and then reads as above. With it, each node carries
`layer` (`own`, `judged` or null) and `below` (the verdict standing beneath,
for a node the label judges), a tag carries `own`, and the layout carries
`at`. The layout always carries `labels`: the labels holding nodes the
reader reads, with their counts.

## Not built yet

From issue #1354:

- **Publishers' overlays**: drawing the pages a publisher has released on the
  public graph's map, after #1334.
