# Artifacts: how one enters the graph

An artifact (constitution §II.6) is a node for knowledge not best held as a
single claim, quantity or question. Five kinds recur and have a
structure of their own: a list of entries that meet stated criteria; a timeline, a list
whose entries are dated; a safety case arguing one
conclusion about one system in one deployment; a view, whose content takes
a form a JSON Schema states, for another program to read; and a model, an explicit
account of how something works. An artifact of another kind (subtype
`other`) is a document its Steward keeps. Each has its own Steward, and is
judged for how far it can be relied on. What a safety case holds is in
[safety-cases.md](safety-cases.md), and what a model holds in
[models.md](models.md). This document is about how an artifact comes to
exist, what a view and an artifact of no kind hold, and who pays for keeping it.

## It enters as every node does

An artifact proposed from outside the graph's own agents is a suggestion,
not a write, as a proposed claim is. It is stored as a pending contribution
(`propose_artifact`), the Contribution Reviewer decides whether to admit
it, and on acceptance the Matcher decides whether the graph already holds
the same artifact: for a list, a timeline, a safety case or a view, one with the
same specification; for a model or an artifact of no kind, one with the
same title (constitution §II.6). Only then is one minted
(`src/services/intake-service.ts`, `src/services/artifact-mint.ts`).

| Step | What happens |
| --- | --- |
| Proposal | `POST /claims/propose-artifact` (MCP `propose_artifact`, the Assistant's, held for the user under "propose"), or a mandate's plan item or contribution (below). The proposal carries the specification's words, or a model's or an artifact of no kind's title, in `proposed_canonical_form`, and its subtype and any parts it gave in `contributions.proposed_artifact`. A model or an artifact of no kind takes no parts: a proposal that sends them is refused |
| Review | The Contribution Reviewer judges the specification, or the title, against §II.6: does it say what the artifact is for and what it covers, clearly enough that a reader could tell what belongs in it; is it an artifact and not a claim, quantity or question in another form; is its scope about the world and not a private person; and can a fair specification be recovered from it. Missing parts of the suggested structure are never a ground to reject. A rejected good-faith proposal is refunded |
| Identity | The Matcher, given the specification or title and its kind, searches only artifacts of that kind (`searchArtifacts`) and decides whether one is the same. It names a new artifact's title; a model's or an artifact of no kind's is the one it was proposed with unless that fails §II.3. A "new" it reaches on balance opens a curation request on each near-miss it names, as at ingestion |
| Mint or land | A match lands the proposal on that artifact and tells its Steward what was proposed. Otherwise the artifact is minted with the specification's words (a model's or an artifact of no kind's title) and the parts given, and handed to its Steward |

Two consequences follow from the Matcher being the identity gate. An
artifact is never matched against a claim, quantity or question, nor they
against it: the Matcher's search for a text node excludes artifacts
(`excludeArtifacts`), and its search for an artifact returns only artifacts
of the proposal's kind. And the identity of an artifact is a judgment about
its specification or its title, never a similarity threshold.

### Proposed by the graph's own agents

Every Steward and the Curator can propose an artifact with
`propose_artifact` (`src/llm/tools/artifact-proposal-tools.ts`) when the
graph needs one that no node it holds can be: a list a question's answer
rests on, a model several claims are parts of. It proposes one as it
mints any node, by asking the Matcher first (constitution, "Working
Together"): a match names the artifact the graph holds and nothing is
made; otherwise the artifact is minted with the specification and any
parts given, and handed to a Steward of its own. It does not pass the
Contribution Reviewer, which is the gate for what comes from outside the
graph's agents. Its first pass is commissioned like any node's.

A point in an artifact that is properly a claim, quantity or question
(§II.6) is stated as one with `propose_node`
(`src/llm/tools/node-proposal-tools.ts`), which every agent carries but
those its header names, each with the reason. It runs the Matcher itself: a
match names the node the graph holds (as itself or its negation) and
nothing is made; a node found new is minted under the Matcher's wording,
with the importance, domains and optional seed the caller gives, and
handed to its own Steward, whose first pass waits until someone
commissions it (below the decomposition threshold it is a deferred stub);
an undecided Matcher makes nothing. The returned id is what the artifact
embeds or enters (#1387).

### Material for the Steward, and a page proposed as an artifact

Before its first pass an artifact's page holds only its specification or
its title: as
the Contribution Reviewer admitted it, or as an agent of the graph proposed
it. Everything else it says, a model's description or an
artifact of no kind's document, is written by its Steward when it assesses
it.

A proposal of a model or an artifact of no kind may carry material for the
Steward: the proposer's own account (`material`, at most 60,000
characters), or the text of a page they saved (`page_id`; on the page,
`/ask/pages/:id`, "Propose as an artifact"). The Contribution Reviewer
reads it with the proposal, and it is part of the proposal's record. Once
the artifact exists the material waits in its inbox as a message
(`sendProposalMaterial` in `src/services/artifact-mint.ts`), read on its
next pass as a source; it is never written to the artifact's document or
shown on its page. The Steward weighs it as a suggestion: what the artifact
says, how it is arranged and how far it goes are the Steward's to judge.
A saved page stays the person's and private; what goes
with the proposal is a copy of its text as it was then. An agent of the
graph proposing an artifact may send material the same way.

## The specification and its parts

A model and an artifact of no kind have no specification: each is the one
its title names (§II.6). Its `artifact_specs` row holds the title as its
`statement`, so that its subtype is known and the Matcher can search it;
the specification columns some were first proposed with are kept as
history and shown nowhere.

A list's, a timeline's, a safety case's or a view's specification is held in words
(`artifact_specs.statement`): what it is for and what it covers; for a list,
for example, "Every randomized trial of rent control that reports effects on
housing supply". The parts of a kind's suggested structure (a
list's purpose, criteria, exclusions, ordering, what an entry is and the
fields entries carry; a case's
system, deployment, standard and whose it is, the claim it argues for, the
framework, what it leaves out) are optional on a proposal. The proposer may
give them; otherwise the artifact's Steward writes them out from the words
on its first pass, saying what the words commit to and no more
(`restate_list_spec`, `restate_case_spec`). A structure once written is
whole: a list's purpose comes with its criteria, and a case's system with
its deployment and standard, which the database's checks hold.

A safety case's conclusion and framework are set once, by whoever first
names them, the proposer or the Steward. The Steward names the conclusion
by finding or proposing the claim through the Matcher. Until the
conclusion, the system, the deployment and the standard are written, a
case cannot be recorded as establishing its conclusion, and it has no CAE
export.

The page shows the specification's words, then the parts as they are
written, and says where they are not written yet.

## A mandate proposes one in its plan

A Grantmaker plans an artifact as it plans a claim the graph does not
hold: a `propose` item of kind `artifact`, with `artifact_subtype` and the
specification (a model's or an artifact of no kind's title) in `text`, and
`artifact_parts` where a list, a timeline, a case or a view has them
(`src/services/grant-service.ts`). Once the mandate is live the item is
filed as a `propose_artifact` contribution, its review paid from the
escrow, and items that name its `ref` bind to the artifact it becomes. A
live mandate's Grantmaker can also file one directly with
`submit_contribution`.

## Paying for an artifact's upkeep

Nothing about funding is particular to artifacts. A pass on an artifact is
a Steward's pass on a node like any other, on the same ledger
(docs/allocation.md):

- A proposal made to be assessed pays its first pass from the proposal's
  `claim_proposal` charge, as an express-lane order on the node it became,
  and what the pass does not spend settles back. Made without assessing,
  it is charged nothing and waits for the graph's own allocation or an
  order.
- A mandate's proposal is assessed from its escrow through an `assess`
  item, as any proposed node's is.
- After that, an artifact is kept current the way every node is. Its
  `draws_on` edges carry a change in anything it presents to it as a
  propagation, and the pass that follows is commissioned by whoever
  commissions passes: an order, a mandate's plan or lookout, or the General
  mandate's officers where a published verdict rests on what changed.

## A node proposed to an artifact

An artifact holds no decomposition edge: its edges are `draws_on`, kept
beside what it presents, and `set_edge_relation` refuses to retype one.
When a Steward proposes its node beneath an artifact (`propose_parent_edge`)
or the Curator suggests one (`suggest_edge_to_steward`), the artifact's
Steward is told to present it in the way its kind does (a list's or
timeline's entry, a case element, an embed in a model's or other
artifact's document) and to say how the node bears, the proposed relation
included, in the artifact's own words: the entry's note, the element's
statement, the document, and for a model its judgment
(`src/llm/tools/edge-proposal.ts`, #1402).

## A list's entries

A list's entries are rows of `list_entries` (#1359), written by its Steward
with `write_list_entry` and `remove_list_entry`
(`src/services/artifact-service.ts`). An entry is a node of the graph
(`node_id`), shown with the node's own judgment, or a thing the graph holds
no node for, named (`name`). Either may have a body, markdown with a saved
page's embeds, and values for the fields the specification names
(`artifact_specs.entry_fields`), which the list's page shows as columns;
`entry_description` says in words what an entry is. Every entry has a note,
why it meets the criteria. What in an entry is contested or relied on
elsewhere is a node, embedded or linked (§II.6).

Each node an entry is or embeds is a `draws_on` edge from the list, kept
beside the entries, so a change in one reaches the Steward and
`judgment_inputs` records what the judgment was made against. The judgment's
`entry_order` names entry ids; `left_out` names a node or a thing, each with
a reason. A list is stale when a node it presents has moved, or an entry
was added, changed or taken off, since it was judged. Migration 0227 made
each list's former `draws_on` edges into entries with the edges' ids.

## A timeline

A timeline (subtype `timeline`, #1357) is a list whose entries are dated and
read in the order of their dates. Its specification's parts are what it is
the timeline of (`purpose`), the period it covers (`span`), what counts as
an event (`inclusion`), what is excluded and what an entry is; it has no
ordering or fields of its own. Its entries are rows of `list_entries` like a
list's, each with `starts_on`, `ends_on` for a period, and `date_note` for
what qualifies the date ("about", "disputed"). A date is written to the
precision known, `1918`, `1918-03` or `1918-03-04`, a year before the common
era negative; the database checks the form (`ck_list_entries_starts_on`).
The read serves the entries by date, a date given to the year before the
months of that year, and entries with the same date in the judgment's
`entry_order`. A read of the node serves it under `timeline`, shaped as a
list's. Its Steward is the Artifact Steward in the timeline's role, with
`restate_timeline_spec`, `write_timeline_entry`, `remove_timeline_entry`
and `update_timeline_assessment` (`src/llm/tools/list-tools.ts`), the
list's tools under their own names; its judgment is a list's fidelity.

An artifact of another kind that is a timeline becomes one by the path any
artifact takes into a kind: its Steward, or the Curator, proposes a timeline
with `propose_artifact`, and the Curator merges the old artifact into it.

## A view

A view (subtype `view`, #1807) is an artifact another program reads: a site
that shows part of the graph in a layout of its own. It has a
specification, which is its identity, and a JSON Schema its content always
matches. Whoever proposes one normally gives the schema (`parts:
{"json_schema": …}` on `POST /claims/propose-artifact`), which becomes
version 1. The Contribution Reviewer reads it with the specification and may
refuse the view for it. From then on it is the Steward's, who may replace
it with a reason (constitution §II.6, "Views").

**The schema** is JSON Schema 2020-12 in the keywords
`src/schemas/view-schema.ts` names, at most 60,000 characters, because the
Reviewer reads it whole. A keyword outside them is refused by name:
`pattern` because a regular expression can hold the server for as long as
its author likes, the others because nothing would check them. One keyword is
the graph's own: `"x-minerval-node": true`, or a list of node kinds, marks a
place that holds a node.

**The content** is written with `write_view` (`src/llm/tools/view-tools.ts`),
whole or by edits at JSON Pointers. What does not match the schema is not
stored, and the refusal names each path. A node is written
`{"$node": "<uuid>"}` and stored so; a read fills it in with the node's
words, address, kind, state and judgment as the graph holds them then
(`src/services/view-service.ts`). A node merged since is the node it was
merged into, with `resolved_from`; one retired says so in `state`. Each is a
`draws_on` edge, so a change in one reaches the Steward and marks the
view's judgment stale. The Steward judges the view with
`update_artifact_assessment`, in the fidelity every artifact has.

**A schema that changes makes a new version**, whose content must match it
in the same write, so a view that has content never stops having it. The
version it replaces keeps its last content, with its nodes' judgments as
they stood then.

| Read | Returns |
| --- | --- |
| `GET /claims/:claim_id/view?version=n` (MCP `get_view`) | `data`, the content with its nodes filled in, null while `revision` is 0; `schema_version`; `revision` and `written_at`; `fidelity`, `assessed_at` and `stale`; `superseded`, null or when, by which version and why. The current version when none is named |
| `GET /claims/:claim_id/view/schema?version=n` (MCP `get_view_schema`) | The schema `data` matches, as standard JSON Schema any validator takes: a node's place is described by what fills it |
| `GET /claims/:claim_id` | Under `view`: the specification, the schema as written, the content, every version, and the judgment |

A program names the version it was built for, and goes on being answered in
that form. Both reads take the credentials any read does: none on the
public graph, and in a private graph a key whose holder reads the view's
label. A key can be made that reads one view and nothing else
([accounts.md](accounts.md), "Read-only keys"); whoever holds it reads the
view, so a site keeps it on its server and never in a page. The event type
`view.changed` ([events.md](events.md)) says when a view's content, schema or
judgment changed, or a node in it did: by poll with that same key, and for a
view anyone may read by webhook too.

A view held in a private graph can be released to everyone through the
graph's gate, and is then read with no key at an address of its own, as that
graph's assessment ([private-graphs.md](private-graphs.md), "A view released
to everyone").

## An artifact of another kind

An artifact of subtype `other` is its title and a document: markdown with a page's
embeds, kept in `artifact_documents` by its Steward
(`src/services/artifact-document-service.ts`). Whoever reads it sees each
embedded node as the graph holds it then. Every embedded node is a
`draws_on` edge, so a change in one reaches the Steward. Its Steward is the
Artifact Steward in the role for artifacts of no kind, with
`update_canonical_form` for its title, `write_artifact_document` and
`update_artifact_assessment`; its judgment is the fidelity every artifact
has, whether the document is a faithful account of what its title names. A model keeps its description in the same table
([models.md](models.md)).

## Its sources

An artifact's sources are recorded as any node's are (§II.6, §II.7). A
source that states it, states it to reject it, or refers to it is an
instance of it in `claim_instances`, recorded with `record_claim_instance`
(stance `affirms`, `denies` or `mentions`) by its Steward or by any agent
that reads such a source, and kept by its Steward with `update_claim_instance`, `detach_claim_instance`,
`reattach_claim_instance` and `set_instance_order`. What those sources
rest on is recorded with the provenance tools, as on a claim. The page
shows them under Provenance (`web/components/artifact/ArtifactProvenance.tsx`):
the sources that state the artifact, then those that mention it, with the
provenance map and record.

Where an artifact's text states something a source says that is not a
node, its Steward cites the source in the sentence as
`[[source:<uuid>|words]]`, which reads as a link to the source's page. A
document (a model's description, or an artifact of another kind) may cite
sources this way, and so may any artifact's judgment. A document that
cites a source the graph does not hold is refused
(`writeArtifactDocument`).

## Read with SQL

`query_sql` reads `artifacts` (each artifact's specification),
`artifact_assessments` (the judgments in force), `list_entries` (a list's
or a timeline's),
`case_elements`, `case_successions`, `model_relations` and
`artifact_documents` and `view_versions` (skills/sql/SKILL.md).
