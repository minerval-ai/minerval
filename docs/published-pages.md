# A released page leaves the deployment and is published beside the public graph

Often the best evidence for something is more sensitive than the thing
itself. [releasing-a-page.md](releasing-a-page.md) describes how a deployment
releases what an agent concluded from evidence and holds the evidence back:
redaction under a policy, a fingerprint recorded before
any party consents, and a gate where each party consents. For a release outside
the deployment those steps end with what was released recorded inside, at
the published label: `published` on a members-only deployment, where it is a
label of its own that anyone may read and only the gate to outside and the
outbound work write ([architecture.md](architecture.md), "The three layers at
the bottom"). It is the organization's own and not the public graph's: once
the public graph has admitted a page, the page comes back with the mirror at
`public`, as the public graph's row, beside the record at `published` of what
was sent. This document is the rest of the way: out of the deployment in a
form anyone can check, published at minerval.ai as its publisher's own
page, beside the public graph and not part of it, and, where the public graph holds the node, in front of a reader of the
public node's page as a source its publisher submits (constitution §VIII.7).

Publishing and submitting are two acts. A page that checks out is public
at minerval.ai as its publisher's own, on its publisher's record,
whether or not the public graph holds its node and whatever the review
there makes of it. A published page is an organization's assessment laid
beside the public graph, not part of it: it does not speak for the public
graph or weigh all the evidence the public graph weighs, and it is never
presented as the public graph's judgment.
Where the public graph holds the node, the page is also submitted to it,
and there it gets no special trust and no special standing: it is a
source. It can be strong evidence, and how strong is the judgment of the
node's Steward there, from what the page's record shows.

One codebase serves both sides. A deployment uses the side it is on.

## The package

A package is one JSON document: one node under one release outside, as the
outside is to read it, at the moment it was built
(`src/published-page/verify.ts` has the whole form).

| Field | |
| --- | --- |
| `format` | `minerval-published-page/4` (a package signed in `/3` has a `node.ref` made from its key, below, "The node's ref", and its parts cite public ids alone; a package signed in `/2` has no `node.ref` and names a public node in `node.public_id`, which it must; a package signed in `/1` names the release `showing`, `node.release_began` `node.showing_began`, `page.always_released` `always_shown` and `released_at` `shown_at`, and has no `page.fingerprint_format`; it is checked and read as it was signed, its page under the old construction of the fingerprint) |
| `publisher` | The signing key: its id and its 32 bytes |
| `deployment` | Where the deployment runs, as one of three fixed words (the organization's own machines; Minerval's; a third party's), and what outside the publisher's control attests to the run. Today nothing can, and the field says so |
| `release` | The release: its id, form (once or standing), scope (the node alone, the node with what sits under it, one mandate's work, or every node assessed at the label), when it was asked for, how its packages are sent, and its ending with date and reason |
| `node` | `public_id`, the node's id on the public graph, or null where the public graph does not hold it; `ref`, the publisher's own reference for the node, the same in every package of it under every key and nothing from which the deployment's own id can be read (below, "The node's ref"); when the release came to cover it, when it was first assessed at the page's label, which came first, and its leaving |
| `sequence`, `previous_hash` | 1, 2, 3, ... for this node under this release, each naming the one before |
| `state` | The node's state now: not yet assessed, released whole, released in part, or held |
| `page` | The latest version that is released: what is always released with it (`always_released`), as hashed, with its salt; each released part with its text, marks and salt, and the nodes it cites (`refs`), which its hash covers: under `minerval-released-page/4` the public ids of those the public graph held when the page was recorded, then the publisher's refs for the others; under `/3` the public ids alone; each held part with its hash, its kind, who holds it, any reason given and since when; the fingerprint, and the construction it is made under (`fingerprint_format`: `minerval-released-page/4`; `minerval-released-page/3` for a page recorded while parts cited public ids alone; `minerval-released-page/2` for a page recorded before parts carried refs; or `minerval-shown-page/1` for one recorded before that name). Where no version has been shown, the latest version as held, by kind and hash alone |
| `policy` | The version the page was redacted under, in full |
| `record.made` | The prompt-set hash, the model that assessed and the model that redacted, any addition to a role's prompt, the seal of the assessing run's log with whether its chain checked out, and how the assessment was paid for |
| `record.acts` | Everything a person, a rule or the process did on the release, each with the permissions the person held. People are numbered; no name crosses |
| `record.versions` | Every version made while the release stood, held ones as held; for each version released, `released_under`: for each party it rests on, how the publisher's gate was set when it went (open, the Redactor's decision, or a person's as well), how wide the setting was and the day it was set |
| `hash`, `signature` | sha256 over the format, a line feed and the canonical JSON of everything above; Ed25519 over the hash |

The record is facts the system stamps. Nobody writes a word of it.

A package is built whenever what the outside would read has changed: a page
released, more of it released, a hold placed or lifted, a later version opened
or held, a node come under the release or left it, the release ended. It
is built by comparing, so nothing has to remember to build one. A later
version that is held does not take the last released page away: the package
says the node is held, lists the held version in its history, and still
carries the page last released.

### Nothing else crosses

The package is built by work at the published label (`runAtLabel`), on a
connection the database holds to what anyone may read, from the rows the
gate wrote there
(`outsideRecord` in `release-gate-service.ts`,
`buildOutboundPackages` in `outbound-service.ts`). A row at any other label
cannot be read by that work, whatever the code asks for. So what a package
can hold is what the destination side of a release outside holds: fixed
words, ids of the release and its pages, dates, hashes, counts, party
names, and the text of a part once every party it rests on has consented to
it. `tests/db/published-pages.test.ts` tries to make other content cross
(a held part's text, a removed passage, a removal's note, a row written at
another label under the same page, a label's name, a person's name, the
deployment's own id for a node that exists only inside) and finds none of
it in any package.

Two things are added to what is always shown with a page, because the
record needs them and they are known only at the page's label: the seal of
the assessing run's log with whether its chain checked out, and how the
assessment was paid for. Both are in fixed words. A funder's declared
stake is said to exist or not; its words stay inside.

### The key

Packages are signed with an Ed25519 key, which comes from one of two
places (`storedSigningKey` in `src/services/publish-signing-key.ts`):

- **The machine's**, where it sets `PUBLISH_SIGNING_KEY`, an Ed25519
  private key in PEM form made the way the mirror's is
  ([mirror.md](mirror.md)): `npx tsx scripts/published-page.ts keygen`.
  Where it is set, it is the key.
- **The deployment's own**, where the machine sets none. The deployment
  makes it the first time an administrator registers it as a publisher
  (Register key on the Public graph page, `POST /outbound/registration/send`,
  or `POST /outbound/registration` to carry by hand) and keeps it in
  `publish_signing_key`, a table of one row that is the owner's alone, as
  the key of its connection to minerval.ai is
  ([organizations.md](organizations.md), "The deployment's own key"). No
  route, view or tool returns it, and nothing in the app replaces or
  removes it. It is in the database's backups. Where the machine later sets
  `PUBLISH_SIGNING_KEY`, this key is kept, and signs that the new one
  continues it (below, "A new key").

Until there is a key, the Public graph page says there is none and its
button makes one and registers it, and the preflight's `publishing` check
lists it as a thing to do on Health where the deployment is connected with
`publish`. Every package says where the
deployment runs (`own_machines`, `minerval`, `third_party`): the answer an
administrator gave when connecting it to minerval.ai, or the operator's
`DEPLOYMENT_HOSTING`, which fixes it (`statedHosting` in
`src/services/outbound-service.ts`). It has no default, and no package is
built until one of them says.

## The check

`verifyPublishedPage` (`src/published-page/verify.ts`) checks a package
against itself. It imports nothing and uses only Web Crypto, so the same
file is the command-line verifier, what the public graph runs at
admission, and what a reader's browser runs from the claim's page (the web
app carries a copy, and a test fails when the two differ).

```sh
npx tsx scripts/published-page.ts verify <file> [--key=<publisher's public key>]
```

No database and no network. It confirms: that nothing in the package
changed after it was signed; that the signature is good, and, given the
publisher's key from somewhere else, that it is that key; that each
released part is word for word what was fingerprinted when the redaction
finished, with each removal marked where it was made; that each held part
is in the recorded place and of the recorded kind; that the policy is the
text its hash names; and that the record is well formed and agrees with
the page.

It also says, every time, what a check of this kind cannot show:

- that the assessment in the log was the only one made, where the publisher
  controls the machine;
- that the run's log is whole, since the log stays in the deployment;
- what the held parts say, and what was removed inside the released ones;
- that the dates and permissions in the record are true: the signature
  shows who states them;
- that the prompt set is one the reader knows.

## Inside the deployment

Mounted where `READS=members`, beside the release routes
(`src/routes/outbound.ts`).

### The node's ref

Every package of a node's page carries the publisher's own reference for the
node, `node.ref`, and a page that cites a node the public graph does not hold
cites it by the same ref. It is made from the node's id and a secret the
deployment makes once and keeps (`src/services/outside-ref.ts`):

    ref = hex SHA-256 of "minerval-outside-node/2\n" + salt + "\n" + node id

The salt is 32 random bytes, made the first time a page is recorded for a
release or a node is named outside, and kept in `outside_ref_salt`, a table
of one row that is the owner's alone, as the signing key's is. No route,
view or tool returns it, and nothing replaces it: a new salt would give every
node a new ref. It is not the signing key and does not change with it, so a
node keeps its ref under a new key; it exists before any key does, because a
page's parts are fingerprinted with the refs they cite when the page is
recorded. Without it, anyone who guessed a node's id here could test it
against a ref.

A part cites a node by its ref where the public graph did not hold the node
when the page was recorded: a subclaim's child, an argument's premise, a
safety case's element. It cites it so whether or not the node's own page is
released, since the ref says nothing of the node; on the public graph it is a
node of the publisher's graph whose page is not published, until one is.
Its public ids come first in the part's `refs`, then its refs, each in the
order the page gives them, and the part's hash covers both.

A package signed in format `/3` carried a ref made from the key
(`"minerval-outside-node/1\n" + key id + "\n" + node id`), which changed with
the key. Once a deployment runs the release that brought `/4`, each of its
pages is built again with its new ref, and the public graph carries the
publication on (below, "Admission").

### A new key

A deployment's key changes when the machine sets `PUBLISH_SIGNING_KEY` where
the deployment had made its own, or sets a new one in place of the one it
set before. The new key is registered as the first was, and where the
deployment still holds the old key, the old key signs that the new one
continues it:

    "minerval-publisher-key-continues/1\n" + account + "\n" + old public key + "\n" + new public key

The registration carries that signature (`continues` on `POST /publishers`,
which `signedRegistration` in `src/services/outbound-service.ts` fills). The
keys the deployment still holds are the one it made, where the machine now
sets another, and the machine's `PUBLISH_SIGNING_KEY_PREVIOUS`
([settings.md](settings.md)). The public graph checks the signature and that
the old key was registered to the same account, and records the old key as
the one the new continues (`publishers.continues_key_id`). A key registered
again without a statement keeps the one it was registered as continuing.

A node's packages are one chain whatever key signs them. Under a key that
continues the old one, a package that names the old key's last package as
the one before it carries the same publication on, and the publication takes
the new key. Under a key that does not, the same package starts a
publication of its own, after the old one's last package: the new key's pages
are the publisher's, on its record and its published graph, and are not
joined to the earlier key's. Where the old key is lost, there is no
statement, and that is what happens.

### Which node on the public graph

A page of a mirrored node names that node: the mirror gives its id. A node
that exists only inside is named by the publisher's reference alone
(`node.public_id` null), and its page is published as the organization's
own as soon as it is built and sent, on its publisher's record on the
public graph and submitted to no node.

It may also be proposed there, as any contributor would propose a node, so
that its page can be submitted to the public graph's own node and weighed
in its assessment:

1. A person who holds `direct` writes or approves the words
   (`POST /outbound/proposals`). Left unsaid, they are the node's own
   wording.
2. Each party the node's wording rests on consents to them at the gate
   to outside, where they wait as an item of the kind `proposal`, unless
   they are word for word a wording those parties already consented to
   with the node's page.
3. The proposal is sent with the next send. On the public graph it is an
   ordinary proposal under the organization's account: reviewed, and placed
   by the Matcher, which may find that the public graph already holds the
   node.
4. Once the public graph holds the node, the next package names it, which
   submits the same publication to it (below, "Admission").

`GET /outbound` tells a member, in fixed sentences, that a node the public
graph does not hold is published as the organization's own, and where a
proposal of it stands: nothing proposed; words written and waiting on named
parties; ready to send; proposed on a date and under review there; or not
admitted, with the date. Once a package of a node's page has been admitted
at minerval.ai, `public_page` gives the page's id there and its
address on minerval.ai, read from the mirror's feed.

### Sending

The deployment is a client of the public graph's ordinary API, as the
organization, over its connection to minerval.ai, signed with its own key
and holding `publish` ([organizations.md](organizations.md)). It holds no
other standing.

- **The gate's setting sends.** The gate to outside is the same gate as
  any other ([the-gate.md](the-gate.md)), and whether what it releases is
  sent as each package is built is one of its settings
  (`send_as_released` on `PUT /gates/:gate_id`, an administrator's). It
  starts on: what is released outside is sent with nobody sending each
  package. It is stated in every package. What it shows outside is in
  `SEND_CHOICES` (`outbound-service.ts`).
- **Or a person sends**, where the gate is set for that
  (`POST /outbound/send`, the tool `send_pages_outside`): someone who
  holds `direct`, from a signed-in session or by pressing the card the
  Assistant shows for an outward act. A key or a token alone is refused
  for this one route: it speaks in the organization's name on the public
  graph, and the setting above is how sending is automated.
- **Or a person carries a file**
  (`POST /outbound/packages/:package_id/file`, or
  `scripts/published-page.ts export <dir>`), where the network does not
  join the two. The public graph checks it the same way however it arrives.

Every send and every handing over is a row with who did it, what the
public graph answered, and whether it went under the gate's setting
(`outbound_sends`).

### Limits

- A package larger than `PUBLISHED_PAGE_MAX_BYTES` (4,000,000 by default) is
  not built and not admitted. It is a backstop: a page is one node's
  assessment with its arguments and readings, and the route that receives
  one parses it whole before it can check the signature.
- A statement of interest at registration is at most 1,000 characters: it
  is shown whole beside every page.
- Nothing else is counted. Submissions are bounded by what they cost.

## On the public graph

`src/routes/published-pages.ts`, `src/services/published-page-service.ts`.

### Who a publisher is

An account that has registered a deployment's signing key
(`POST /publishers`). The request carries the key's signature over a
statement that names the account and where the deployment runs, so nobody
registers a key they do not hold; the deployment produces it
(`POST /outbound/registration`, or
`scripts/published-page.ts registration <account>`). A deployment connected
to the public graph sends it itself, through the organization's account
(`POST /outbound/registration/send`, the "Register key" button on the
public graph's Overview, `/admin/outside`; logged as
an act on the public graph), and reads back whether, when, which key and
to which account it is registered (`registration` on
`GET /outside/account`). The registration, the
key, the hosting words and anything the publisher says of its own interest
are a public record (`GET /publishers/:account_id`, and the account's
contributor page). Registering a key again retires the earlier
registration, which stays on record.

Anyone can run a deployment and register a key. A registration says who
submits pages under the key and nothing about how far they are to be
believed.

### Admission

`POST /published-pages` takes a package from the account that registered
its key.

1. The package is checked with `verifyPublishedPage` against the
   registered key. One that does not check out is refused with what failed,
   and nothing of it is kept. So is one whose key is registered to no
   account or to another, whose hosting differs from the registration, that
   names a node this graph does not hold or one that is not live, or that is
   not the next in its sequence.
2. It is kept as signed (`published_page_packages`), under its publication
   (`published_pages`): one for a node under a release, found by the
   publisher's reference (`node_ref`), or, for one whose packages were all
   signed before format /3, by the public node, which its first /3 package
   takes on. Where neither finds one, the package that this one names as the
   one before it does, among the same account's under the same release: its
   publication, where this package's key is that package's or continues it
   (above, "A new key"), which then takes this package's ref and key; else a
   new publication that begins after it. Every package received is kept; a later one is a later row.
   The page is now public on the publisher's record (below, "Reading").
3. Where it carries a released page, the page becomes a source of the kind
   `published_page`, whose text is the page with its record and what the
   check confirmed and could not show. Where the package names a public
   node, the publisher's interest in the node is recorded on the source, as
   a fact about it: it chose to show this page.
4. A package that names no node this graph holds goes no further: the page
   is submitted to no node, nothing is reviewed and nothing is charged.
5. Nothing attaches itself. The first package of a publication that names
   a node here files an ordinary contribution on that node, which the
   Contribution Reviewer reviews as any contribution: that it is made in
   good faith and that the page is a page of this node. It is charged as a
   source submission, refunded if it is not admitted. A publication that
   named no node at first is submitted when a package first names one.
6. When the Reviewer admits it, the page is attached to the node as a
   source and the node's Steward is told. That opens a reassessment on the
   ledger, which runs when someone funds it. The publisher may fund it like
   anyone.
7. Whether the source stays on the node's page is that Steward's judgment,
   as for any source. A page the Steward has taken off is not attached
   again by a later package.
8. Later packages are kept in order whatever the review decided, since the
   page stays its publisher's record. Where the submission was admitted, the
   newest takes the earlier one's place on the node, and the Steward is told
   each time, including when a later version is held. A package that would
   move a page submitted to a node to no node or to another is refused
   (`NODE_CHANGED`); a node merged since is followed.

### Reading

- `GET /published-pages`: the index of published pages, newest first, 50 at
  a time (`limit`, and `before` with the last one's `first_received_at`);
  `node_id=` for those of a node, `account_id=` for those of a publisher,
  `on_a_node=true|false` for those of nodes this graph holds or does not.
  Each with its state, `on_a_public_node`, the node's `wording` as the page
  releases it, and where it stands on its node (whether its submission was
  admitted, `not submitted` where it names no node here, whether it is on
  the node's page, and which package of it the node's own assessment was
  made on).
- `GET /published-pages/:id`: one page in the shape of a node's page
  (`src/published-page/shape.ts`): summary and reasoning by paragraph,
  arguments with their evaluations, readings, sources, subclaims, each
  released part as written with `[redacted: <category>]` where a passage
  was removed, and each held part in its place as what it was, who holds it
  and any reason given. A subclaim that is a node this graph holds carries
  its `node_id`, and an argument its `premises`, from the public ids the
  released part cites (#1157); `cited` gives each such node's wording and
  status here, and the claim page links them. A subclaim the publisher's
  graph held alone carries its `ref`, and an argument its `premise_refs`
  (#1334); `cited_refs` gives for each the page its publisher published of
  that node under a key of the same record, with the public node where that
  page names one, or null where none is published, and the page links them.
  The source the Steward reads lists both ("Cites, on this graph: claim
  <id>", "Cites, in its publisher's graph: node ref <ref>"). With it: the
  record, the history of versions, and the check.
- `GET /published-pages/:id/package`: the package exactly as signed.
- `GET /published-layers`, `GET /published-layers/:account_id` and
  `GET /published-layers/:account_id/nodes`: each publisher's layer, below.

### A publisher's layer

What one organization publishes is a graph of its own laid over the public
graph: its judgments of nodes the public graph holds, kept beside the public
graph's and never replacing them, and nodes the public graph does not hold.
Read whole it is a **layer**, the same thing a label is inside a deployment
(`web/lib/label-layers.ts`, `src/services/overlay-service.ts`); the site
calls a publisher's layer its **published graph**
(`src/services/published-layer-service.ts`, #1334).

- **Its nodes.** One per node of the publisher's graph: the public node
  where a page names one, else the publisher's ref for it. Where the
  publisher released one node under several releases, the newest package
  received is the layer's.
- **Its edges** are the subclaims a page releases: to the public node where
  the part cites a public id (#1157), and where it cites the publisher's ref,
  to the layer's node of that ref, whose own page is published (#1334). A
  node the publisher proposed and the public graph admitted is the public
  node once a page of it names that node, and the edges that cite its ref
  follow. A subclaim whose node has no page published here is counted on the
  node that cites it (`unpublished_subclaims`).
- **Its records.** A ref is read within one record: the keys that continue
  one another (above, "A new key"). A key that does not continue the one
  before starts another record, and a node read under both is two nodes of
  the layer, the older record's keyed with its first key before the ref.
  `records` lists them, the newest first.
- **Against the public graph.** Each node has `here`, the layer's judgment
  in a word (a claim's status, a question's standing, `estimate`, or `held`
  where no page is shown), and `on_public`, the public graph's (the same
  words, `not assessed`, or `not on the public graph`). `compared` is
  `agrees`, `differs`, `not_assessed_on_the_public_graph`,
  `not_on_the_public_graph`, `held_here`, or `not_compared` for estimates of
  a quantity, which are read side by side.
- **Computed when read**, from the packages kept. It is a view of them, not a
  record of its own, and takes no trust of its own.

`GET /published-layers` lists the layers, the one most recently added to
first, each with its publisher, its counts and its newest few nodes.
`GET /published-layers/:account_id` is one layer: `table` crosses `here`
with `on_public`, one cell per pair that occurs; `roots` are the nodes no
other node of it releases as a subclaim, those with most under them first;
and its releases. `GET /published-layers/:account_id/nodes` lists its nodes,
narrowed by `compared`, by a cell of the table (`here`, `on_public`), by
words (`q`) or to given public nodes (`node_id`).

#### Reading a node at a layer

`GET /published-layers/:account_id/nodes/:node_id` reads one node the
public graph holds at a publisher's layer: `node`, the layer's own judgment
of it where it has one, and `subclaims`, its direct subclaims composed at
the layer:

- **The public graph's**, each with `on_public_decomposition`, and with the
  layer's judgment of the subclaim where the layer judges it, else the
  public graph's. `read_at` says whose (`layer` or `public_graph`), so each badge
  carries the square of the layer its judgment comes from.
- **Those the layer's page of the node adds**: subclaims the page releases
  that the public graph does not hold under the node. A ref resolves to the
  node's own page, or to the public node where a page of it names one; a
  ref that resolves to neither is a node of the layer whose page is not
  published, read at the layer as `held`, in the words the page released
  where it released them.
- **What the page leaves out.** `on_layer_page` says whether the layer's
  page releases a subclaim, and `leaves_out` how many of the public graph's
  it does not. Both are null where the page does not release its subclaims
  whole (it releases none, holds one, or took one out), since what is
  missing then cannot be told from what was left out.

Nothing in the composition is the public graph's judgment unless `read_at`
says so; the public graph's own decomposition is unchanged.

#### Where it differs

`GET /published-layers/:account_id/differences` gives `differs`, the public
nodes both have judged where the layer's judgment is not the public
graph's, each with both judgments, a summary of each where one is shown, and
when each was made; and `structure`, the public nodes whose page in the
layer adds subclaims the public graph does not hold under them (`adds`, of
which `adds_unpublished` have no page published) or leaves out some it does
(`leaves_out`). Neither judgment of a pair is read as the other's
correction.

On the site:

- **`/published`** lists published graphs, one card per publisher: its
  counts, each linking to the list of those nodes at it, its newest nodes,
  and links to its page and to the list of its nodes. "Recent pages" (`?view=recent`) is every
  published page, newest first, whoever published it.
- **`/published/graph/:accountId`** is one published graph: its statement
  of interest, a search of it, who writes and reads it and where it runs,
  "Released" (its roots, each with its judgment, the public graph's where
  they differ, and how many nodes sit under it), the table of its judgments
  against the public graph's, each cell opening the list of those nodes, a
  link to where it differs, its releases, and a link to its record.
- **`/published/graph/:accountId/differs`** sets each node it judges
  differently from the public graph beside the public graph's judgment, the
  publisher's on the left in its purple, the public graph's on the right,
  each with its summary and a link to its page; then the public nodes under
  which its pages add subclaims or leave some out.
- **The graph at a layer.** On the public graph, `/graph?at=<account id>`
  lists the layer's nodes, each badge marked with the layer's purple square,
  with the public graph's judgment beside it where they differ, and filters
  for nodes judged differently and nodes the public graph does not hold.
- **A claim at a layer.** Read at a layer, a public claim's Decomposition
  is the composition above: each subclaim with its judgment and the square
  of the layer it comes from, those the publisher adds with how its page
  says they bear, and a link to the public graph's decomposition with its
  arguments. Where the publisher's page of the node is shown, its arguments
  follow under "Arguments", as written. The left rail adds how many
  subclaims the layer judges, adds and leaves out.
- **The reading bar.** On the public graph it is hidden until a reader
  chooses a publisher's layer (from a claim's "Assessed in" strip, a
  published graph's page, or a published graph's counts). It names the
  layer, holds a picker that searches the others, and has "Public graph
  only" to go back. Inside a deployment a node is read at a label through
  the label strip instead (`web/components/claim/InsideVersions.tsx`).
- **Colour.** A publisher's layer is purple wherever it appears, the colour
  of an organization speaking (`--org-voice` in `web/app/globals.css`), also
  used in the header when a member acts as an organization. It is never a
  status: the status keeps its own colour beside it. Inside a deployment the
  `published` label takes the same purple, and no other label's hue is a
  purple (`labelColour`, `web/components/work/ui.tsx`).

### On a page of its own

Every published page is read at `/published/:id`, listed under its
publisher's published graph and in "Recent pages" at `/published?view=recent`
(linked from the site's footer and from the publisher's contributor page).
The head says first whose page it is: published by its
publisher from its own graph, that graph's assessment and not the public
graph's. Then whether the public graph holds the node, and if it does
where the page stands on it (among its sources and on its second tab,
waiting for review, not admitted, or taken off by the node's Steward); if
it does not, that the public graph has not assessed it and the page is
submitted to no node. Below that are the verdict, labelled as made in the
publisher's graph, and the same reading column as the claim's second tab.
A page of a node this graph does not hold carries "Challenge this page":
a challenge made on the page alone (`about_published_page_id` with no
`claim_id`), reviewed like any contribution, which reaches the publishing
graph by the way every contribution through a page does
([outward-acts.md](outward-acts.md)).

### On the claim's page

The public assessment is the page's default and stays the one assessment of
everything public, the published page included once the Steward has weighed
it. A line under the verdict says whether it has.

Where a published page is on the node's page, an "Assessed in" strip above
the page names the public graph and each such publisher, its newest page of
the node for each. Choosing one reads the node at that publisher's layer
(`?at=<account id>`; `?published=<id>` opens one page), with the reading bar
above. The page shown is the redacted assessment on sealed evidence. It is the claim page's own reading column
(`ClaimView`) fed the published page: the same verdict band, Assessment,
Full reasoning, Decomposition and Provenance, drawn by the same components.
What differs is marks and holds. A removal is marked inline. A held part
stands where the part stood, in ink and no status colour, with who holds
it. One line near the top says what was taken out. "How this page was
published" is closed to one line at the foot and opens to the record, the
history of versions and the release check, where "Check this page" fetches
the signed package and runs the check in the reader's browser.

## A published mandate

An organization can publish a mandate of its own graph on the public graph
as its face there ([the-gate.md](the-gate.md), "A published mandate"). It
arrives in a package of the same kind as a page's, signed with the same
registered key (`format` `minerval-published-mandate/1`;
`src/services/published-mandate-service.ts`): the mandate's name and terms
as the gate let them through, held parts named in place, and `face`, the
gate's settings for the mandate's work as the publishing deployment stamped
them, with the same words about money on every one. Packages of one
mandate are numbered and chained as a page's are, and each is kept as
received, so `GET /published-mandates` shows every change with its date.
A package is checked before anything is kept: its form, its hash, the
signature against the registered key, the account, and its place after the
one before. It is the publisher's own statement on its own record and is
not reviewed as a contribution is, and nothing checks that the publisher's
gate is set as stated: each page it publishes says which setting it was
released under, and the two can be read side by side. The request's
record (`addressed_to_mandate`) shows what the publisher did about each
request addressed to it.

### Asking a published mandate

Anyone signed in to the public graph can put a request to a published
mandate. On the publisher's contributor page each mandate that is not
withdrawn has an "Ask this mandate" button
(`web/components/claim/AskPublishedMandate.tsx`). It opens a form for what
is asked, why it matters and what would satisfy it, with optional links,
and submits a `propose_request` carrying `addressed_to_mandate`, the
mandate's `face_id` (`POST /contributions`, or `submit_contribution` over
MCP). The members-only build does not show the button.

- Only a `propose_request` takes `addressed_to_mandate`, and only for a
  mandate that is published and not withdrawn (`checkAddressedMandate`,
  `PUBLISHED_MANDATE`, 422). It is kept on the contribution
  (`contributions.addressed_to_face_id`).
- The Contribution Reviewer reviews it as any request: what it asks, why,
  and what would satisfy it. `get_contribution_details` shows it the
  mandate and its terms. When it accepts, the request is filed addressed
  to the mandate whatever the Reviewer passes as `addressed_to`: the
  addressee is the contributor's choice. If the mandate was withdrawn
  between submission and acceptance, the request is filed open to anyone,
  and the acceptance says so.
- From there it is an ordinary request on the public graph, addressed to
  the mandate, and the publisher's deployment reads it from the mirror's
  feed (`/admin/outside/requests`).
- An agent filing a request itself, such as a Steward, can still give the
  mandate's `face_id` as the request's `addressed_to`.

## What this does not do

- **A page tied to a public node by the Matcher on its own.** A page of a
  node the public graph does not hold is tied to a public node only when
  the publisher's deployment names one in a package, which it does for a
  node it proposed once the public graph admitted the proposal. Neither
  graph looks among published pages for one whose wording matches a node
  the public graph came to hold some other way.

- **A layer read as a map.** The claim map is not yet read at a layer, and
  a decomposition is composed at a layer one level down: below a subclaim,
  open it at the layer to go on.
- **What else passes between the two graphs** is in
  [outward-acts.md](outward-acts.md): what the public says back about a
  published page, requests taken up in public, public mandates and funding
  from inside, keeping the public version current, and a publisher's
  record.
- **A subclaim the public graph has since admitted, with no page of its
  own.** A part cites such a node by the publisher's ref, fixed when the page
  was recorded. The ref is joined to the public node only through a page of
  that node that names it; where the publisher publishes none, the subclaim
  stays a node of its graph whose page is not published.
- **A proposal that the public graph places on the denial of a node.** The
  Matcher may find that a proposed node is the negation of one it holds.
  The page then appears on that node, with its own wording as its first
  part, and the Steward is told the verdict is of that wording. Nothing
  reverses it.
- **Inside a members-only deployment** the receiving routes are mounted, as
  every route of the public graph is, and have not been exercised there.
