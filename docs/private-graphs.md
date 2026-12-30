# Private graphs

Minerval is a mechanism for building and managing common knowledge, for the public and for individuals and organizations. The public graph holds what everyone can know in common. A private graph does the same work for one person or one organization (constitution Part VIII): it states the questions they care about, assesses them by the same standards, and may rest on material only they have.

The two are worked as one. A page in a private graph looks like any other page: it links to the nodes its answer turns on, most of them public, some of them private, and some proposed to the public graph by the agent that wrote the page. The mandates that pay for the page pay as readily for work on the public nodes it rests on as for work at home, because the answer needs both. What is found out about the world goes to the public graph, where others can check it and build on it; what is the owner's own stays. Agents judge which is which, as a person at a firm judges what to say to people outside it, and a gate with a Redactor, or a person where the owner wants one, checks the words before they go ("Acting on the public graph", below).

In the database, a private graph is a set of labels that belongs to one account: a person, or an organization. Its administrators define its labels, say which reads which, and grant reading at them. The deployment's administrators do none of that, and are shown none of it.

This page describes what is built. The design it is the first part of is #1535.

## What is built

**Where.** In a members-only deployment (`READS=members`), and on an open graph once whoever runs it sets `PRIVATE_GRAPHS=on` ("On an open graph", below). The routes are mounted in both. `PRIVATE_GRAPHS` says whether a graph may be made: `auto`, its starting value, is on in a members-only deployment and off on an open graph. Graphs that exist are read and administered whatever it says.

**The graph.** `private_graphs` holds one row for a graph: its owner (`contributors.id`, a person or an organization), a key, and its base label. An account has one graph. A person makes their own; an admin of an organization (`organization_members`, docs/organizations.md) makes the organization's.

**Its labels.** A label of a graph is a row in `labels` that names the graph (`labels.graph_id`). It has two names:

- `name` is what rows carry in `sensitivity_label` and what a tool's `label` takes: the graph's key and a number, such as `g3fa91c22d0-0` for the base label. It says nothing to anyone who is shown it.
- `local_name` is what the graph's people call it, such as `base` or `board`. Two graphs may each have a `board`.

A graph is made with its base label: the label its work is done at when none is named. A new label of a graph starts cleared for the providers and outside services the deployment's base label is cleared for (docs/architecture.md, "Providers cleared by label").

**Who administers.** The person whose graph it is, or the admins of the organization. An organization's member who is not an admin reads and does not administer.

**Who reads, with no grant.**

- A person reads every label of their own graph, and opens its sources.
- Each member of an organization reads its graph's base label, and opens its sources. A member who is removed stops reading.

Anything further is a grant a graph's administrator made: `read` or `read_sources`, at one label of the graph, to one account. A grant is a row in `permission_grants` like any other, marked `granted_via = 'graph_administrator'`. An organization's admin who defines a label does not read it until an admin grants them reading at it, and the grant is in the graph's log.

A grant in a private graph makes nobody a member of the deployment.

**What reads what.** A label of a graph may read other labels of the same graph. The base label reads none of them: whatever it read, everyone who reads the base label would read. Where the deployment's bottom layers are labels of their own (docs/accounts.md), a graph's label also reads the deployment's base label, so that work at it reads what every member reads.

**Its log.** Making the graph, each label, each pair and each grant is logged, in `administrative_events` with the graph's id and in `permission_grants`. A graph's administrators read its log (`GET /private-graphs/:graph_id/log`). The deployment's log (`GET /permissions/log`) holds none of it.

## On an open graph

An open graph (`READS=open`: the public graph) has one label of its own, `public`, and serves anyone. An account's private graph there is the same thing as in a members-only deployment, and the rest of this section is what differs.

**When the database starts holding reads.** The first graph made is the first label besides `public`, so making it turns on row-level security for the whole database (docs/architecture.md, "Labels"; `src/db/enforcement.ts`). `POST /private-graphs` waits about eleven seconds that one time, until every process has noticed. Before it makes the graph it checks that the database is holding reads as it should (every labelled table has its policy, no view reads as the owner, the cleared role logs in and is bound); where it is not, no graph is made, the answer is `DATABASE_NOT_READY`, and the reasons are in the API's log. From then on every query runs on a connection held to a clearance, and a request with nothing else to say reads `public` alone.

**Who reads a graph.** A signed-in session: the web tier saying who is signed in. `src/server/plugins/graph-reach.ts` runs the route's authentication early for such a request, and where the person reads a private graph's label, enters their clearance for the rest of the request, as the members-only hook enters a member's. It does this for reads (GET and HEAD). A request that writes has no label to write at on an open graph, so it reads `public` alone and writes at `public`, as it always has. A person acting as an organization reads what they read as themselves.

An API key or an access token reads `public` on an open graph, whoever it belongs to: neither is made at a label there.

**What a graph does not change.** An open graph that holds accounts' private graphs is still an open graph. Each of these asks whether the deployment defines a label *of its own* besides `public`, or whether the work in progress is at a private graph's label, and not whether any label exists:

| | Where no graph's label is involved | For work at a graph's label |
| --- | --- | --- |
| What a reader is served and a run is told and offered (`labelsBearOnThisWork`, `src/db/clearance.ts`) | As on a graph with one label: no label fields, no label note, the same tools and descriptions | As in a deployment with labels |
| The fetch list under `FETCH_ALLOWLIST=auto` (docs/egress.md) | Off | Off for agents' fetches; on for the containers of eval and experiment sessions |
| The mirror feed (docs/mirror.md) | Published. A cut carries rows at `public` whose every parent is published, so a graph's rows are in none | |
| `RUN_LOG_MODE` (docs/run-log.md) | The administrators' to set, as on any open graph | The deployment's value; nothing more is kept for the graph |
| The preflight and the gate on agents' work (docs/deployment.md) | Not a private deployment: the gate is open and the checks are information | |
| The sweeps that work label by label (`everyLabel`) | | A graph's label is swept once it holds a node |

**What is not built yet.** An organization's published material read as a layer of its graph, and loading a deployment's rows into a graph here, are what remains of #1535. The Assistant on the site works on the public graph only.

**What it costs.** The database client keeps one pool of connections for each distinct clearance (`src/db/client.ts`): at most eight pools and twenty connections in use for a process, a pool closed once it has been quiet for ten seconds. That was sized for a deployment with a handful of labels and readers. On an open graph every reader with no graph shares one pool, and each person who reads a graph is a clearance of their own. What was measured is in the pull request that added this section.

### Filing into a graph

Everything filed on an open graph is public unless the request says otherwise. A route that starts something new (`POST /claims/propose`, `POST /sources`, `POST /contributions` with no node, and the others `src/server/request-labels.ts` marks `chosen`) takes an optional `label`. Left out, or `public`, the request is what it always was. A person signed in on the site may name a label of a private graph they read: what they file is then at that label, read by those who read it, and the work on it (extraction, matching, assessment) is done there, reading the public graph beside it. A request about a row already at a graph's label works at that row's label with nothing named, and work on a public node (an order, money for its assessment) can name a graph's label that reads `public`, as in a deployment with labels.

A label is named only by a session whose person reads it. A request with no credential, an API key or an access token made for the public graph, or a person naming a label that is not theirs is refused with `LABEL_NOT_READABLE`, in the same words whether or not a label of that name exists. A request given no label reads `public` alone, so nothing read from a private graph is written where everyone reads it.

This is wired when the API starts (`registerOpenRequestLabel`, `src/server/plugins/request-label.ts`), where `PRIVATE_GRAPHS` allows graphs; with it off the routes take no `label`. `GET /claims/:claim_id` then says a node's `label` and the `versions` of its judgment to a reader at a graph's label, and to nobody else.

### Artifacts in a graph

An artifact (constitution §II.6) is proposed at a graph's label as any node is: `POST /claims/propose-artifact` takes the `label`, the proposal is reviewed there, and an artifact admitted is minted at the label with its specification, the material its proposer sent and everything its Steward writes (`artifact_specs`, `node_messages`, `artifact_documents`, each row at the label). What a private graph admits is §VIII.2's to say; the Contribution Reviewer's prompt cites it and adds nothing.

On the site, "Artifacts" on `/home` (`web/app/home/AskForArtifact.tsx`) proposes a document (the kind `other`), a model, a list or a timeline by its title or specification, with optional material for a document or a model, on the public graph or in a graph the person reads; "Only you" makes the person's graph as it does for a source. A saved page's "Propose as an artifact" (`/ask/pages/:id`) offers the same choice of who reads the artifact where the person reads a graph. A safety case is proposed through the API or a connected agent.

Saved pages (`save_page`, docs/accounts.md, "The Assistant") are as they were. The Assistant on the site works on the public graph, so a page is still the one place it keeps something private for its user.

### A key or a connection at a label

A person's own agent reaches their graph with an API key or an MCP connection made at one of its labels. `POST /api-keys` and `POST /oauth/requests/:request_id/approve` take an optional `label`, from a signed-in session, among the labels of private graphs the person reads. Left out, the key or connection is for the public graph, as every one made before is.

A credential made at a graph's label works there for the whole of every request (`src/server/plugins/graph-reach.ts`): it reads what the label reads, the public graph included, within what its person reads now, and what it files or starts is at the label. It may start work on a public node at its label, where the route allows that. Anything else it would add to a row at another label is refused with `LABEL_MISMATCH`, and a `label` named that is not its own with `LABEL_FIXED`: nothing it read in the graph is written where everyone reads it. One whose person no longer reads its label is refused with `CREDENTIAL_LABEL_NOT_READABLE`. An MCP client is told all of this when it connects (`graphConnectionNote`, `src/mcp/server.ts`).

An MCP connection made for the public graph can also be let act as the person's organizations (docs/organizations.md, "Naming an organization on a call"). A call that names one in `acting_as` reads that organization's private graph beside the public one, with the labels of it the person reads and no other graph. It files at a label of that graph where it names one (`label`) or is about a row at one, and at `public` otherwise, as a member's session on the site does. Such a client both reads the graph and writes in public, and no gate reads the words of its public calls; it is told so when it connects (`actingAsNote`). A connection made at a graph's label is the one that cannot write outside it.

This differs from a members-only deployment, where a key adds to a row at a label its own reads, at that row's label. There the readers of the lower label are the organization's own members. Here they are everyone, and what leaves a graph for the public graph is the gate's to pass.

### Providers at a graph's label

A run at a label is served only by a model provider or outside service cleared for it (docs/architecture.md, "Providers cleared by label"). A graph's label starts cleared for what the deployment's base label is cleared for. On an open graph the base label is `public`, which everything is cleared for, so a graph's label starts cleared for the providers and services the host has set up: the ones its own agents are served by. `GET /private-graphs/:graph_id` lists them on each label (`providers`), and the graph's administrators set the list with `PUT /private-graphs/:graph_id/labels/:label/providers`; an empty list stops work at the label. Where `PROVIDER_LABELS` fixes the clearance nothing is stored for a graph's label and the route refuses with `FIXED_BY_SETTINGS`.

### Duplicates across a graph and the public graph

The reconcile scan (`scanReconcileCandidates`, `src/services/curation-service.ts`) looks up each recent node's nearest neighbour. Where labels are held it also looks up the nearest among the nodes the anchor's own label reads, so a node of somebody's graph that sits closest to a public node does not stand in for the public node's nearest public neighbour. A pair across a graph and `public` is put to the Curator at the graph's label, on the graph's node, and nothing is written at `public`.

### Your graph

A signed-in person's home on the public site is `/home`, "Your graph" (`web/app/home`). A signed-in visitor to `/` is sent there (`web/proxy.open.ts`, the public build's only proxy, which matches the front page alone); `/?front=1` is the public front page for someone signed in, and signing in with nowhere named lands on `/home`. The page asks for no private material: a person who has only used the public graph sees the same page with no graph on it.

It is drawn from one read, `GET /users/me/graph` (`src/services/your-graph-service.ts`, the tool `get_my_graph`):

- `added` counts the nodes the account proposed, the sources it filed and its other contributions, and how many await review; `recent` and `material` are the newest of each, every row with its label.
- `changes` is the change stream (`listGraphChanges`, docs/mcp.md) asked about the nodes the account's additions touch: the node a contribution is on or became, and the nodes read out of a source it filed. It follows the hundred most recently touched, which is the stream's own cap on `under`, and returns the newest thirty changes since `since` (thirty days back when absent).
- `graphs` is the private graphs the account belongs to, each label with how many nodes and sources it holds; `may_make_graph` says whether the account could make its own now.
- `connections` counts the account's API keys and connected applications by the label each was made at.

Every query runs as the request does, so a row at a graph's label is counted or returned only to a caller who reads it: a key made for the public graph gets the same read without the graph's rows.

Asked as an organization (a session acting as it, or a call that names it), this read and those of `/private-graphs` are about that organization's graph alone, listed by the membership of the person acting; the additions counted are the organization's.

**Seeing a graph.** Each private graph a person belongs to has an entry in the sidebar under its owner's name ("Only you" for their own), and its page is the graph read at its base label, `/graph?at=<label>` (`web/app/graph/page.tsx`). It is headed by whose graph it is and lists what is filed there, assessed or not, newest first; a search there looks among those nodes, "On the map" (`?view=map`) lays them over the public graph's map, and a node proposed there is filed there. A graph with nothing in it says so and how to add to it. `/home`, the organization's own page and the "Reading at" bar lead to the same page. A label's stored name says nothing, so the site shows the graph's name for it in every place (`web/lib/graph-names.ts`); in a search of the whole graph a result that is in a private graph is marked with that name.

**Filing from the page.** The page's form files a source (`POST /sources`) on the public graph or at a label of a graph the person reads. "Only you" is offered to a person with no graph where graphs may be made, and makes their graph (`POST /private-graphs`) before filing at its base label, so nobody sets a graph up before keeping something private.

**Who is sent a graph's text.** `/home/graph` lists each label of the person's graphs with who reads it and the model providers and outside services set up where the graph is hosted (`providers_here` on `GET /private-graphs/:graph_id`, each with what it is sent text for), ticked where the label is cleared. An administrator of the graph changes the ticks there; `providers_fixed` says the host's settings fix them. The graph's log is on `/home/log`.

**Who reads, and an organization's graph.** For a graph the person administers, `/home/graph` lists the grants made in it (`GET /private-graphs/:graph_id/grants`), each with a control that removes it, and has two forms: one grants an account reading, or opening sources, at a label (a member chosen from the organization's for its graph; an account named by its profile's address for a person's), and one defines a narrower label, by default one whose readers also read the base label. An admin of an organization that has no graph is offered the button that makes it (`POST /private-graphs` with `owner_id`). Each is the administrator's own request from their session; none is an act as the organization.

**The frame.** Where private graphs are offered, a signed-in person's pages are framed by the sidebar a member of a private deployment works in (`web/components/work/Sidebar.tsx`, placed by `GraphShell.tsx` from the root layout) in place of the masthead and footer; a visitor who is not signed in sees the site as before. Its entries are `graphSections` in `web/lib/graph-sections.ts`: Your graph and Review; each private graph by its owner's name; Ask, Graph, Mandates, Findings, Requests and Docs; Boundaries; under Admin, Labels and people, Upkeep and Activity log; and the public front page, published graphs and About. Review, Boundaries and the Admin pages are listed once the person belongs to a graph. The count beside Review is read from `/api/graph/counts`: the wordings that wait on a decision or are in their waiting time, in the graphs the person administers. The entries carry the names a deployment's sidebar gives the same things (`web/lib/work-sections.ts`). The pages behind them are not the deployment's pages: a deployment's are served by routes that ask for a permission in the deployment, and a graph's by the `/private-graphs` routes, which ask who administers the graph.

**Starting.** Someone with nothing on `/home` yet (nothing proposed or filed, no graph, no key or application connected) is shown three ways to start in place of its sections: the form that files a source, set to "Only you" where they may make a graph; the address their own agent connects to over MCP; and a box that sends what they wish someone would look into to the Assistant (`/ask`). Once any is done the page is the one described above, and names under its heading the ones not tried.

**Review, boundaries, upkeep, the log.** A graph's gate is on the gate's own pages, the ones a members-only deployment has (docs/the-gate.md), in both builds of the site: Review (`/gate`) and Boundaries (`/gates`, `/gates/:id`). On the public site they are for a signed-in person who administers a graph; anyone else has no such page. A graph's gate is named there in words ("your graph", "the public graph"; `from_in_words` and `to_in_words` on the gate and on a queue item), and its party is named to its administrators as the graph is. Review lists each item its agents sent, with its parts as the Redactor left them, and the decisions any gate has. A boundary's page shows, for a graph's gate, who decides (the newest rule for the whole boundary) with a form that sets the Redactor or a person and the waiting time; "Sent", the name the graph contributes as, what the Redactor's run costs, and each node proposed, contribution made and payment, with where it stands (`GET /private-graphs/:graph_id/gate`); the policy with every version and its editor; Try the Redactor; "Views", each view the graph releases with where its last version stands and what an administrator may do with it, and who decides whether a version goes; and Settings, whether the graph's agents act on the public graph and how the graph is shown there. The sidebar's count beside Review is the items in the person's queue. `/home` still lists what is in its waiting time, with the button that keeps a wording. `/home/upkeep` holds the graph's mandate and the forms that fund and pace it, and `/home/log` its log and its export.

**Keys and connections.** `/account` (API keys) and the consent page a connecting application opens (`/oauth/consent`) ask a person who belongs to a graph where the key or the application works: the public graph, which is what is chosen when nothing is, or a label of a graph. The consent page also asks which of the person's organizations the application may act as.

**Reading private rows on the site.** The public site's pages read the graph for anybody and share the answer for thirty seconds. Where private graphs are made (the web app started and built with `PRIVATE_GRAPHS=on`, as the API is), a signed-in person's reads name them and are kept for no one (`web/lib/viewer.ts`, `web/lib/api.ts`), so a node, source or contribution only they read opens on its usual page. A visitor who is not signed in is served as before.

## What the deployment's administrators are shown and may do

Nothing of a private graph. To every route they work through, a graph's label is a label the deployment does not define:

- `GET /labels`, `GET /labels/providers`, `GET /labels/faces`, `GET /permissions/grants`, `GET /permissions/accounts`, `GET /permissions/log` and `GET /setup/checklist` list the deployment's own labels and grants.
- Granting at a graph's label, pairing it with a label, showing a face for it and choosing its providers are refused with `UNKNOWN_LABEL`.
- The first administrator is granted reading at the deployment's own labels.
- A graph's gate is its administrators' (`administersGate` in `src/services/gate-settings-service.ts`). `GET /gates` and `GET /gate/backlog` list it to those who read its label or administer the graph and to nobody else; `PUT /gates/:gate_id`, `PUT /gates/:gate_id/settings` and `DELETE /gates/settings/:setting_id` refuse the deployment's administrators (`NOT_YOURS_TO_SET`, `SETTING_NOT_FOUND`); and the setup checklist counts none of it.
- The party that stands for a graph at its gate is not among the deployment's parties (`GET /parties`), and the permission to consent for it cannot be granted (`UNKNOWN_PARTY`): who consents for a graph is who administers it.

`tests/db/private-graphs.test.ts` asks every GET route the app serves, as the owner of a second graph and as the deployment's administrator, and fails if any answers with text held in the first graph, the name of one of its labels, or what its people call a label.

## What the host can read

The people who run the deployment's database and its machines can read every row in it, a private graph's included. A support agent (docs/support.md) is shown an account's orders, jobs and mandates with their ids, labels and budgets, at any label, and not the text they are about. Row-level security keeps one account's requests from reading another's graph; it does not keep the operator out.

## Acting on the public graph

An agent of a private graph acts on the public graph by its own judgment (constitution §VIII.6), with the tools it has at home. On an open graph the public graph is the `public` label; in a members-only deployment, the label every account reads. How far it may go:

| Extent | Acts |
| --- | --- |
| Its own judgment | Read everything public; pay for work on public nodes and mandates from its mandate's budget |
| Its own judgment, with the Redactor checking the words | Propose nodes, bring evidence and sources, raise challenges, file requests, start public mandates |
| Where the owner says so | Publish the graph's own work (a view, a page); name the owner |
| Not at all | Edit public nodes or judge them directly: what it contributes is reviewed there like anyone's |

A mandate's terms may narrow this for the work it pays for.

**One case, from end to end.** A Steward writing a private page on whether a vendor's safety claim holds finds that the answer turns on a public claim the graph holds and has not assessed in a year, and on one nobody has stated. It links the first and commissions a pass on it with `public`, from its own budget. It adds the second as a subclaim with `public`: the node is made here, its wording goes through the gate, and review admits it on the public graph, where it is a public node from then on and the private page's link leads to it. It commissions a pass on that one too, which waits until the node is admitted. The vendor's unpublished test report stays a private source of the private page. The Steward's inbox tells it when each settles, and the public claims are assessed for everyone.

**The tools** (`src/llm/public-acts.ts`). At a private graph's label, tools that pay, contribute or make a node take one more input, `public`. It is added where a run's toolset is fixed, in the two tool loops, so every agent has it on the same terms.

- `commission` (a pass on a node), `regrant` and `spawn_mandate` pay for work there.
- `submit_contribution` and `file_request` contribute there. An agent that has `commission` and no `submit_contribution` of its own is given it for this.
- `propose_node`, `add_decomposition_edge`, `add_parent_claim`, `add_answer`, `add_subquestion` and `add_presupposition` make the node here and propose it there. `submit_contribution` proposes a node the graph already holds, by its id.

The Matcher, the Extractor and the Redactor, which return one result to a caller and pay for nothing, are given no tool for it, and the Assistant acts for the person it speaks with. The label note tells each run whether it may, who decides at the gate, and how the graph is shown there (`graphGateNote`).

**The owner's settings**, on `PUT /private-graphs/:graph_id/gate`, on `POST /private-graphs` when the graph is made, and on the boundary's page (`/gates/:id`, "Settings"):

- `acts_in_public`: whether the graph's agents do any of this. A graph is made with it on unless the request says otherwise. A graph made before migration 0255 has it off until its owner turns it on.
- `named_in_public`: whether readers there are shown whose graph paid. Off, they are shown "a private graph".
- `declared_stake`: the owner's stake in the answers, shown beside what the graph pays for whether or not it is named.

What readers are shown is as the settings stand now, for payments already made too. Each change is in the graph's log.

**What this makes public.** The Redactor reads words. It cannot hide what the graph attends to: that a private graph paid for a pass on this node, or proposed that one, is on the public record. Payments by one mandate carry its id, and contributions by one graph carry one contributor's name, so they can be seen to come from one place. An owner for whom that is too much turns `acts_in_public` off, for the whole graph, or says so in a mandate's terms.

**The gate** is the one docs/the-gate.md describes, at the boundary from each label of the graph. What its agents send is an item of the kind `proposal`. Its mode is `redactor` (what the Redactor lets through goes, and what it is unsure of it refers to the graph's administrators) or `person` (an administrator decides each as well, bare payments included). Where none is set, the Redactor decides (`STARTING_MODE_GRAPH` in `src/services/gate-kinds.ts`). A graph's boundary starts from a policy of its own (`GRAPH_GATE_CATEGORIES`, `GRAPH_GATE_REFER_WHEN` in `src/services/redaction-policy.ts`): the owner's own affairs, what only the graph's material shows, private persons, and when to ask the owner. Its administrators save a new version with `PUT /private-graphs/:graph_id/gate/policy`. The mandate behind what was sent pays for the Redactor's run; where there is none, the owner's balance does, and with too little there the item waits for funds. Something a passage was removed from is not filed or placed, since what is left is not what the agent wrote.

**The waiting time.** Where the gate is set to `redactor`, `wait_hours` (`gate_wait_hours` when the graph is made) is how long what the Redactor lets through waits before it goes; it starts at 0. It is the standing delay of the gate's setting (docs/the-gate.md, "Delay and batches"), counted from when the item was offered, and applies to items that reach the gate after it is set. While it stands, an administrator may keep the item in the graph; `/home` lists the wordings in their waiting time under "About to be proposed", each with the button that keeps it.

**A node proposed** (`graph_proposals`, `src/services/graph-gate-service.ts`). Its wording is offered and nothing else of it: not the document it was drawn from, the passage, a judgment made in the graph, or who added it. Wordings offered at one label for one payer between two looks of the allocation scheduler are one item, so that one run reads them together. Through as written, it is filed as a proposed node by the contributor made for the graph, whose name gives a handle and nothing of the graph (`A private graph (1a2b3c4d)`). When review admits it, the graph's node is merged into the public node at the graph's label, whatever words the public node has: the Matcher found that they say the same thing (`contributions.admitted_stance`). Where it found that the proposal denies the node, or the two are of different kinds, both stay and the graph is shown which node it was matched to. One not admitted stays in the graph. An artifact is proposed by its specification, with `submit_contribution`.

**A contribution** (`graph_contributions`, `src/services/public-contribution-service.ts`) is checked against what public readers read when it is made, and again before it is filed. Each text in it is a part at the gate. It is reviewed like anyone's.

**Who pays for review.** The mandate behind the run pays, as it pays for contributions of its own, and a paid contribution is under no hourly count. Where no mandate can pay, it is a free contribution, under the count free contributions are held to; one kept back by the count is filed on a later look.

**A payment** (`graph_fundings`, `src/services/public-funding-service.ts`; constitution §VIII.5) is for a pass on a node there, for money behind a mandate there, or for a new mandate there. The work is done there, on what that label reads, and its result is everyone's. With no words it is placed at once, and the Steward there reads a sentence of this deployment's own. A brief, or a new mandate's title and objective, passes the gate first. A payment for a node of the graph waits until that node is admitted. Nothing is held for a payment that waits, so a mandate that has spent the money by then finds it not placed; a run that no mandate pays for makes only payments that wait for nothing. A mandate's Grantmaker or officer pays from its escrow, and money behind another mandate counts against the cap on what one review pass may move. Any other run pays from its own budget, for a pass.

The pass's allocation and the regrant are rows at the public label naming a payer above, as "Across labels, downward" in docs/allocation.md describes. They count against the mandate's escrow and pace at once, and what is not spent stops counting when the work ends.

**What is shown where.** The three tables hold what was sent at the graph's label, with its reason, and `GET /private-graphs/:graph_id/gate` (`get_private_graph_gate`) lists them to the graph's people at the labels they read, with where each stands. On the public side a node's page says "a mandate in a private graph" paid (or "in the private graph of" its owner), with the stake; a mandate's page lists the graph among its backers the same way; and a mandate a graph started has it as its funder. The paying mandate's title and the reason are shown to nobody there. For each item the public side of the gate is shown its kind, how many parts, and the acts on it. A graph's policy is listed (`GET /redaction-policies`) to the people who read the label it is written at and to the graph's administrators, and to nobody else who reads the label it leads to.

**What comes back.** The mandate, and the Steward of the node the act was for, are told in their inboxes what became of each. A run a graph's mandate pays for there may petition it. The graph reads the public label, so the petition goes up at once, to the mandate's inbox. No answer comes down while the run lasts, and it is told so; the mandate may pay for another pass.

What has gone is not taken back: a consent is not withdrawn (constitution §VIII.6), and a node the public graph admitted is the public graph's.

**What else leaves a graph** is a view its administrators release ("A view released to everyone", below). A page of another kind is not released from a graph's label, and the deployment's own routes make no boundary with one: `POST /releases` and `PUT /redaction-policies` refuse it with `PRIVATE_GRAPH_LABEL`.

A members-only deployment run as its own acts on the public graph through its account there (docs/outward-acts.md), and none of this applies to its own labels.

**Through the gate's own routes.** A graph's gate is also served by the routes every gate has (docs/the-gate.md), in a members-only deployment and on an open graph, where they are mounted for graphs' gates alone (`releaseRoutes` with `graphGatesOnly`). An administrator of the graph is the authority there with no grant: they act for the graph's party and read its labels at the gate.

- `GET /gates` lists the gate with `graph_id`, `from_in_words` and `to_in_words`, the kinds it carries under `starting_positions` (`proposal` and `view`), how many views the graph releases through it (`views_released`), and no party under `you_may_set.for_parties`, since it is set as a whole; `acts_in_public` is the graph's setting.
- `PUT /gates/:gate_id` refuses a graph's gate (`BAD_FLOW`): `acts_in_public` is set on the graph's own route. `PUT /gates/:gate_id/settings` sets the mode and the waiting time (`delay_hours`), for the whole boundary: for the kind `proposal`, to `redactor` or `person`, and for the kind `view`, to `open` as well; anything else is refused (`BAD_SCOPE`, `BAD_MODE`).
- `PUT /redaction-policies` with a label of the graph as `from_label` saves the boundary's next version. Left out, `refer_when` stays as the version in force has it.
- `GET /gate/queue` and `POST /gate/decisions` show and decide what waits on the graph's administrators, with the Redactor's proposal for each part.

Setting the gate, saving its policy and deciding at it take a signed-in session of one of the graph's administrators, here as through the graph's own routes; from a key or an access token they are refused (`SESSION_REQUIRED`), and on an open graph the tools for them are not offered. The reads are open to a key. The graph's own gate routes below do the same things and remain while the site's pages still call them.

## A view released to everyone

An administrator of a graph can release a view held in it (docs/artifacts.md, "A view"), so that a site can read it with no key and anyone can read whose assessment it is (constitution §VIII.6, §VIII.7; `src/services/view-release-service.ts`).

**Starting and stopping.** `PUT /private-graphs/:graph_id/gate/views/:view_id` with `releasing`, or the button on the view's page. While a view is released, each version is offered at the gate of its label's boundary once its Steward has judged it since writing it, the one that stands now first. A version differs from the last when the view's title, specification, schema, content or judgment does, or the graph's judgment of a node in it. A change in a node everyone reads, where the graph has no judgment of its own, makes none: it is read live. One not yet decided is replaced by a later one. Stopped, no later version is released, and what was released goes on being served: a release is not recalled.

**What goes.** The title, the specification, the schema, the content, each node that is only the graph's or carries the graph's own judgment, and the summary and gaps of the view's judgment. The judgment's reasoning does not go. A node everyone already reads, with no judgment of the graph's, goes as its id. The id of a node only the graph holds is replaced by one derived from it, which names it across versions and opens nothing. The version is named as the contributor the graph acts as, which says nothing of whose it is.

**Whole or not at all.** A program relies on the content matching its schema, and a passage taken out could break that or change what the content says unseen. So a version from which the Redactor removed a passage, or of which a part is held, is not released, and no text of it reaches the other side. An administrator may release it as its Steward wrote it, which puts back each passage and lifts each hold, or hold it (`POST /private-graphs/:graph_id/gate/views/:view_id/decisions`). The Redactor is told this with the item.

**Who decides.** `view_mode` on `PUT /private-graphs/:graph_id/gate`: `person` (the Redactor, then an administrator), where every graph starts; `redactor`; or `open`, where each version goes as written and no Redactor runs. The Redactor's run on each version is paid from the owner's balance, and a version waits where that does not cover it. `view_mode` sets every boundary of the graph, and each boundary's page (`/gates/:id`, "Views") its own, which `boundaries` gives. Review (`/gate`) lists the versions that wait, part by part, with the view's whole decision a link away. A run at the view's label is told that it is being released.

**What readers are served.** `GET /released-views/:id` (`get_released_view`) and `GET /released-views/:id/schema` (`get_released_view_schema`), and the page `/released-views/:id`, none of which takes a credential. The id is the release's, not the view's. `data` matches the schema; each node in it has `judged_by`, `publisher` for the private graph's judgment as it stood at the release and `here` for this graph's as it is now. `?version=n` goes on serving the last content released under schema version `n`. `history` has every version offered, those not released included, each with its fingerprint, the policy's version, who let it go (`let_go_by`) and what else was done to it at the gate (`acts`), so that a version a person released against the Redactor says so; `release.began` says whether the release began before or after the view was first assessed. The records are the gate's own (`releases`, `received_pages`, `received_parts`), so there is no table for it.

A view in a members-only deployment's own labels is not released outside this way.

## Keeping a graph assessed

A label's upkeep is paid by the General mandate at that label and no other (docs/allocation.md; `getGeneralMandate`): reassessment when something under a node changes, curation, the consistency sweeps, the passes contributions wait on, and the Redactor's run at a gate. A deployment's label gets one from its administrators, out of owls the deployment creates. A private graph's base label gets one from its owner, out of their balance (`src/services/graph-upkeep-service.ts`).

**Until it is funded.** A graph has no mandate. A source its owner files is read out of the owls its submission holds, and the upkeep that follows waits. `/home` and `/home/upkeep` say so, with the form that starts it.

**Funding it.** `POST /private-graphs/:graph_id/upkeep/fund` (`fund_private_graph_upkeep`) escrows owls from the owner's balance. The first time, it makes the mandate at the graph's base label: `is_platform` and `policy = 'general'`, which is what makes it the label's General mandate, with `mandate.seed_key = 'graph-upkeep'`, the owner as funder, and terms written for a graph (`graphUpkeepMandate`). Its Grantmaker writes its operating policy from those terms at its first sitting, as any standing mandate's does. Funding again adds to the same mandate and resumes one that had run out. Nothing is drawn from the balance on a schedule: the owner funds again when they choose to.

**Its pace.** The mandate commits at most so many owls in a rolling day (`grants.pace`, docs/allocation.md), `owls_per_day` when it is funded or `PUT /private-graphs/:graph_id/upkeep/pace` (`set_private_graph_upkeep_pace`) afterwards; a new mandate starts at 5 where none is given.

**Its lookout.** The first funding stands up one lookout of the mandate's, at the graph's label, woken by changes to the graph (docs/lookouts.md): it watches the graph everyone reads where this graph's nodes rest on it or sit beside it, and has reassessed here what a change there bears on. Two owls of the mandate's budget are put in its charge. Where the mandate had too little room for that, it is given its budget the next time owls are put in.

**Who is shown and who may.** `GET /private-graphs/:graph_id/upkeep` (`get_private_graph_upkeep`) gives an account that belongs to the graph the mandate's terms, what was put in and what is left, the pace and the lookouts; whoever may fund it is also given the owner's balance. The mandate is a mandate like any other at the graph's label, so those who read the label open it at `/mandates/:id` with its conversations, allocation and work, and its funder is shown as the graph's owner. The owner pays, and `paid_by` names them. The person whose graph it is funds and paces theirs. An organization's graph is funded and paced by one of its admins, signed in as themselves, from the organization's balance, all of which an admin may spend (docs/organizations.md); its other members are shown the mandate and not the balance. Each act is in the graph's log, with the admin who made it.

## Taking a graph elsewhere

An administrator of a graph downloads it as a file: `GET /private-graphs/:graph_id/export`, or "Taking it elsewhere" on `/home/log`. Exporting changes nothing in the graph.

**What the file holds.** The graph's own rows in the mirror feed's row format ([mirror.md](mirror.md), "What travels"): the same tables, the same columns, the same ids. Nodes with their vectors, edges and links, arguments, sources with their text and segments, passages and readings, artifacts, and every judgment, current and past. It holds the labels of the graph that the person exporting reads; a label they do not read is named in the header (`labels_not_included`) and its rows are not in the file. No row of the public graph is in it. A row of the graph that points to a public node, edge or source keeps the id the public graph gave that row, and a deployment that mirrors the public graph holds it under the same id.

**What it does not hold.** What the mirror leaves out, for the reasons it gives (`NOT_MIRRORED` in `src/services/mirror-manifest.ts`): run transcripts, tags, the provenance tables, requests and the work on them, proposals and contributions. And what is the graph's standing here and not its content: its upkeep mandate and the owls in it, grants, keys and connections, the gate's record, the log. A judgment's `run_id` names a run on the graph it was exported from and resolves to nothing elsewhere. A judgment made beside a version at another label loses the name of that label (`judgment_inputs.input_label`).

**The file.** Lines of JSON, written from one snapshot and read a chunk at a time, so that neither side holds a graph in memory (`src/services/graph-export-service.ts`).

| Line | |
| --- | --- |
| first | The header: `format` (`minerval-graph-export/1`), `exported_at`, the graph and its owner, `labels` (each by the name the graph's people use, with what it reads), `labels_not_included`, `migration`, `shape` and `embedding` as a mirror batch states them, `exported_from`, and the signing key (`key_id`, `public_key`) |
| then | `{ table, rows }`, tables parents first. Each row is its replicated columns and `sensitivity_label`, which holds the label's local name |
| last | `{ end, rows, hash, signature }`: the count of rows by table, sha256 over `"minerval-graph-export/1\n"` and every line before this one, and an Ed25519 signature over the hash under the mirror feed's signing key (`MIRROR_SIGNING_KEY`), or `null` where the deployment has none |

**Loading it into a deployment** is the operator's act:

```sh
npx tsx scripts/graph-export.ts show <file>                         # the header
npx tsx scripts/graph-export.ts load <file> --label=base=<label>    # one --label for each label of the file
                                           [--dry-run] [--unsigned]
```

Every row is written as the deployment's own (`origin = 'local'`) at the label named for its label in the file, under the id it has, in one transaction. A node arrives out of the Steward's and the tagger's queues, as a mirrored node does, and is taken up when work on it is funded. Nothing is written unless all of this holds:

- The file's lines match its hash, and its signature verifies under a key this deployment trusts for the mirror feed (`MIRROR_FEED_PUBLIC_KEYS`, or a key accepted on the Mirror page). `--unsigned` loads a file with no signature, or one under another key, on the operator's word.
- The rows were written in this deployment's table shape and embedding model, as for a batch ([mirror.md](mirror.md), "Schema compatibility").
- Each label named exists here and is not one anyone may read.
- No row of the file has an id this deployment already holds. A file is loaded once.
- Every row the file points to is here. The public rows are, where the mirror is current as of the file's `exported_at`; the refusal says so where one is missing.

The labels' pairs (`reads`) and descriptions in the header are for the operator to read; the loader defines no label and grants nothing. The graph where it was exported from is unchanged by the move; removing a graph is not built.

The other direction, a deployment's rows at a label loaded into a private graph here, is not built. It would be a way out of a deployment past its gate to outside, and a load into a database many accounts share has to prove that no row of the file points to another account's rows.

## What the database holds to

Migration `0244_private_graphs.sql`. Three triggers hold, for the owner's connection as for every other:

- `labels_graph_guard`: a graph's label is named by its graph's key, and a label stays in the graph it was defined in (`MVL20`).
- `label_reads_graph_guard`: a label reads labels of its own graph. A graph's label may also read what every account in the deployment reads; a graph's base label reads no other label of the graph (`MVL21`).
- `redaction_policies_graph_guard`: a boundary runs between two labels of one graph, or from a graph's label to the deployment's base label, and never from a graph's label to outside (`MVL22`).

`private_graphs` is a wall table, as `labels` is: a connection held to a clearance reads it and does not write it.

Migration `0248_graph_gate.sql` adds `graph_proposals` (one row for each wording a graph offered, at the graph's label), the graph's setting and contributor on `private_graphs`, and the graph a party stands for on `parties`.

Migration `0255_acts_in_public.sql` adds `graph_contributions` and `graph_fundings` (one row for each contribution and payment, at the label it was made at), who offered each node on `graph_proposals`, `contributions.admitted_stance`, and the three settings on `private_graphs`. It writes down `person` as the setting of a graph that was offering wordings with nothing set.

Migration `0245_claims_label_index.sql` adds a partial index on the label of nodes that are not at `public`, for the sweeps that ask whether a label holds any node.

## Routes

Every write takes a signed-in session of one of the graph's administrators, as the deployment's own label and grant writes do (docs/accounts.md), so none of those is an MCP tool. The two that fund and pace a graph's upkeep change nobody's reading and move only the caller's own owls, so they are tools, as funding any mandate is. The reads are tools.

| Route | Tool | Who |
|---|---|---|
| `GET /users/me/graph` | `get_my_graph` | signed in: what the account added, its graphs, what changed under its nodes, and what it connected ("Your graph") |
| `GET /private-graphs` | `list_private_graphs` | signed in: the graphs you belong to, with the labels of each you read |
| `POST /private-graphs` | | signed in, from a session: your own graph, or with `owner_id` an organization's you are an admin of |
| `GET /private-graphs/:graph_id` | `get_private_graph` | an account that belongs to the graph |
| `POST /private-graphs/:graph_id/labels` | | its administrators, from a session |
| `POST /private-graphs/:graph_id/labels/:label/reads` | | its administrators, from a session |
| `DELETE /private-graphs/:graph_id/labels/:label/reads/:reads` | | its administrators, from a session |
| `PUT /private-graphs/:graph_id/labels/:label/providers` | | its administrators, from a session |
| `GET /private-graphs/:graph_id/grants` | `list_private_graph_grants` | its administrators |
| `POST /private-graphs/:graph_id/grants` | | its administrators, from a session |
| `DELETE /private-graphs/:graph_id/grants/:grant_id` | | its administrators, from a session |
| `GET /private-graphs/:graph_id/log` | `get_private_graph_log` | its administrators |
| `GET /private-graphs/:graph_id/gate` | `get_private_graph_gate` | an account that belongs to the graph |
| `GET /private-graphs/:graph_id/upkeep` | `get_private_graph_upkeep` | an account that belongs to the graph |
| `POST /private-graphs/:graph_id/upkeep/fund` | `fund_private_graph_upkeep` | the person whose graph it is, or an admin of the organization whose it is |
| `PUT /private-graphs/:graph_id/upkeep/pace` | `set_private_graph_upkeep_pace` | the person whose graph it is, or an admin of the organization whose it is |
| `GET /private-graphs/:graph_id/export` | | its administrators: the graph as a file ("Taking a graph elsewhere"). A file, so not a tool |
| `PUT /private-graphs/:graph_id/gate` | | its administrators, from a session |
| `PUT /private-graphs/:graph_id/gate/policy` | | its administrators, from a session |
| `POST /private-graphs/:graph_id/gate/decisions` | | its administrators, from a session |
| `PUT /private-graphs/:graph_id/gate/views/:view_id` | | its administrators, from a session |
| `POST /private-graphs/:graph_id/gate/views/:view_id/decisions` | | its administrators, from a session |
| `GET /released-views/:id` | `get_released_view` | anyone |
| `GET /released-views/:id/schema` | `get_released_view_schema` | anyone |

A label is named in these routes by either of its names. A graph an account does not belong to answers 404, whoever asks.
