# Private graphs

A private graph is a set of labels inside a deployment's database that belongs to one account: a person, or an organization. Its administrators define its labels, say which reads which, and grant reading at them. The deployment's administrators do none of that, and are shown none of it.

This page describes what is built. The design it is the first part of is #1535.

## What is built

**Where.** In a members-only deployment (`READS=members`). The routes are mounted beside the deployment's own label routes and nowhere else, so the public graph has none of them yet.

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

## What the deployment's administrators are shown and may do

Nothing of a private graph. To every route they work through, a graph's label is a label the deployment does not define:

- `GET /labels`, `GET /labels/providers`, `GET /labels/faces`, `GET /permissions/grants`, `GET /permissions/accounts`, `GET /permissions/log` and `GET /setup/checklist` list the deployment's own labels and grants.
- Granting at a graph's label, pairing it with a label, showing a face for it and choosing its providers are refused with `UNKNOWN_LABEL`.
- The first administrator is granted reading at the deployment's own labels.

`tests/db/private-graphs.test.ts` asks every GET route the app serves, as the owner of a second graph and as the deployment's administrator, and fails if any answers with text held in the first graph, the name of one of its labels, or what its people call a label.

## What the host can read

The people who run the deployment's database and its machines can read every row in it, a private graph's included. A support agent (docs/support.md) is shown an account's orders, jobs and mandates with their ids, labels and budgets, at any label, and not the text they are about. Row-level security keeps one account's requests from reading another's graph; it does not keep the operator out.

## Releasing

Nothing is released from or to a private graph's label. `POST /releases` and `PUT /redaction-policies` refuse one with `PRIVATE_GRAPH_LABEL`, and the gates page makes no boundary with one.

## What the database holds to

Migration `0244_private_graphs.sql`. Three triggers hold, for the owner's connection as for every other:

- `labels_graph_guard`: a graph's label is named by its graph's key, and a label stays in the graph it was defined in (`MVL20`).
- `label_reads_graph_guard`: a label reads labels of its own graph. A graph's label may also read what every account in the deployment reads; a graph's base label reads no other label of the graph (`MVL21`).
- `redaction_policies_graph_guard`: a boundary runs between two labels of one graph, or from a graph's label to the deployment's base label, and never from a graph's label to outside (`MVL22`).

`private_graphs` is a wall table, as `labels` is: a connection held to a clearance reads it and does not write it.

## Routes

Every write takes a signed-in session of one of the graph's administrators, as the deployment's own label and grant writes do (docs/accounts.md), so none is an MCP tool. The reads are tools.

| Route | Tool | Who |
|---|---|---|
| `GET /private-graphs` | `list_private_graphs` | signed in: the graphs you belong to, with the labels of each you read |
| `POST /private-graphs` | | signed in, from a session: your own graph, or with `owner_id` an organization's you are an admin of |
| `GET /private-graphs/:graph_id` | `get_private_graph` | an account that belongs to the graph |
| `POST /private-graphs/:graph_id/labels` | | its administrators, from a session |
| `POST /private-graphs/:graph_id/labels/:label/reads` | | its administrators, from a session |
| `DELETE /private-graphs/:graph_id/labels/:label/reads/:reads` | | its administrators, from a session |
| `GET /private-graphs/:graph_id/grants` | `list_private_graph_grants` | its administrators |
| `POST /private-graphs/:graph_id/grants` | | its administrators, from a session |
| `DELETE /private-graphs/:graph_id/grants/:grant_id` | | its administrators, from a session |
| `GET /private-graphs/:graph_id/log` | `get_private_graph_log` | its administrators |

A label is named in these routes by either of its names. A graph an account does not belong to answers 404, whoever asks.
