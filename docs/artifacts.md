# Artifacts: how one enters the graph

An artifact (constitution §II.6) is a node for knowledge not best held as a
single claim, quantity or question: a list made from nodes the graph holds,
or a safety case arguing one conclusion about one system in one deployment.
Each has its own Steward, and is judged for how far it can be relied on.
What a safety case holds is in [safety-cases.md](safety-cases.md). This
document is about how an artifact comes to exist, and who pays for keeping
it.

## It enters as every node does

An artifact proposed from outside the graph's own agents is a suggestion,
not a write, as a proposed claim is. It is stored as a pending contribution
(`propose_artifact`), the Contribution Reviewer decides whether to admit
it, and on acceptance the Matcher decides whether the graph already holds
an artifact with the same specification. Only then is one minted
(`src/services/intake-service.ts`, `src/services/artifact-mint.ts`).

| Step | What happens |
| --- | --- |
| Proposal | `POST /claims/propose-artifact` (MCP `propose_artifact`, the Assistant's, held for the user under "propose"), or a mandate's plan item or contribution (below). The proposal carries the specification's words in `proposed_canonical_form`, and its subtype and any parts it gave in `contributions.proposed_artifact` |
| Review | The Contribution Reviewer judges the specification against §II.6: does it say what the artifact is for and what it covers, clearly enough that a reader could tell what belongs in it; is it an artifact and not a claim, quantity or question in another form; is its scope about the world and not a private person; and can a fair specification be recovered from it. Missing parts of the suggested structure are never a ground to reject. A rejected good-faith proposal is refunded |
| Identity | The Matcher, given the specification and its kind, searches only artifacts of that kind (`searchArtifacts`) and decides whether one has the same specification. It names a new artifact's title. A "new" it reaches on balance opens a curation request on each near-miss it names, as at ingestion |
| Mint or land | A match lands the proposal on that artifact and tells its Steward what was proposed. Otherwise the artifact is minted with the specification's words and the parts given, and handed to its Steward |

Two consequences follow from the Matcher being the identity gate. An
artifact is never matched against a claim, quantity or question, nor they
against it: the Matcher's search for a text node excludes artifacts
(`excludeArtifacts`), and its search for an artifact returns only artifacts
of the proposal's kind. And the identity of an artifact is a judgment about
its specification, never a similarity threshold.

The graph's own agents do not create artifacts today. A Steward's or the
Curator's minting is for claims, quantities and questions.

## The specification and its parts

Every artifact's specification is held in words
(`artifact_specs.statement`): what it is for and what it covers; for a list,
for example, "Every randomized trial of rent control that reports effects on
housing supply". The parts of a kind's suggested structure (a
list's purpose, criteria, exclusions, ordering and entry kinds; a case's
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
specification in `text`, and `artifact_parts` where it has them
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
## Not built

These are designed in #1324.

- **An artifact of no recurring kind.** §II.6 allows one, but every artifact
  the code holds is a list or a safety case: each kind has the content its
  Steward keeps and the tools to keep it, and an artifact of no kind needs
  both before one can be proposed.
- **An artifact proposed by a Steward or a Curator.** Neither has a tool
  that proposes one. A mandate's Grantmaker does: it proposes an artifact
  as a contribution, reviewed like any other.
- **A page made into an artifact.** A page a person keeps (`save_page`) is
  their own and is not a node; nothing turns one into a proposal.
