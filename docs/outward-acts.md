# The rest of the way out of a private graph, and what comes back

A private graph reaches the public graph in two ways. It can show a page
([releasing-a-page.md](releasing-a-page.md), [published-pages.md](published-pages.md)).
Or it can act there as any account does: take up a request, open or fund a
mandate, pay for a node's assessment, send its agents' reports of faults in
Minerval's machinery to the people who maintain it. This document is the
second way, and what comes back along both: what the public says about a
published page, and what the public record shows of a publisher.

Four things hold for every part.

- **A private graph acts on the public graph as an ordinary account and
  only as one.** Every act here is a call to a route any account could
  call, as the organization, over the deployment's connection to
  minerval.ai, signed with its own key ([organizations.md](organizations.md)). Where the public graph
  lacked such a route, one was added for every account ("What the public
  graph gained", below). Nothing on the public graph knows what a private
  graph is.
- **Every outward act shows something**, at least where the organization's
  attention is. What follows from work at a label (that a request was
  taken up or will not be worked, a mandate's terms, a request for a fresh
  public assessment, an agent's report, a node's proposal) is an item at
  the gate to outside and goes under that gate's settings, which its
  authorities set ([the-gate.md](the-gate.md), "Outside"). The rest,
  spending public owls and writing to the public Grantmaker, is the act of
  a signed-in person who holds the permission for it. A person is present in a signed-in session, or by pressing the
  card the Assistant shows for an outward act
  ([accounts.md](accounts.md), "The Assistant"; kind `send_outside`). A key
  or a token alone does not act. Each act is a row in `outward_acts` with
  who, holding what (or "the gate" where its setting sent it), exactly
  what was sent, and what the public graph answered (`GET /outside/log`).
- **Nothing private crosses except through releasing a page.** A call here
  carries ids the public graph already holds, amounts, a reason from a
  fixed list, or words a person wrote for the outside from a signed-in
  session. Words written at a label leave only through the gate. `tests/db/outward-acts.test.ts` tries to make something private
  cross by each route and fails.
- **No machinery reads the live public graph on behalf of private work.**
  A lookup made because a run, an agent or a page here touched a node would
  tell the public graph what the organization is attending to, and no one
  would have chosen to say it. So what the deployment needs to know of the
  public record comes with the mirror, which it pulls whole whatever is
  being worked on ([mirror.md](mirror.md)). The feed gained the public
  contribution record and requests for everyone who mirrors. Its other
  reads of the public graph are of the organization's own account: its
  balance, its mandates, its conversations with the public Grantmaker and
  with the public Assistant, its record as a publisher, and the reports it
  filed. A person who chooses to
  say something outside, from a signed-in session, is not this: that is an
  outward act, and shows what they chose to show.

Everything inside is mounted only where `READS=members`
(`src/routes/outward.ts`). The public graph's additions are mounted
everywhere, as all its routes are.

## Who may

`PUBLIC_ACTS_BY` names the permission whose holders may act on the public
graph in the organization's name: `direct` unless set (`fund` and
`administer` are the others). What goes through the gate to outside is
decided there, by its settings and, where they say so, by holders of
`consent` for the parties it rests on.

| Act | Takes | A person present | A tool |
| --- | --- | --- | --- |
| Adopt a public request (says nothing outside) | `direct` | session | no |
| Pass on a public request, or put it back (says nothing outside) | `direct` | no | yes |
| Offer to the gate to outside that the graph is taking a request up, or decline it | `PUBLIC_ACTS_BY` | session or card | yes |
| Open a public mandate; write to the public Grantmaker | `PUBLIC_ACTS_BY` | session | no: the words are a person's |
| Ask the public Assistant; write to it, press its cards, stop its reply | `PUBLIC_ACTS_BY` | session | no: the words and the choices are a person's |
| Fund a drafted public mandate; add public owls to one; fund a mirrored node; ask a public mandate about a node | `PUBLIC_ACTS_BY` | session or card | yes |
| Register the deployment's signing key to the organization's account there | `administer` | session | no: it decides who speaks for the deployment |
| Name the mandate that keeps public versions current; set the gate to outside | `administer` (a party's own setting: `consent` for it) | any credential | yes |
| Approve, hold or remove at the gate to outside where a person decides | `consent` for the parties an item rests on | any credential | yes |

## 1. What the public says back

A reader of a published page can challenge it, and can propose to the node
it is a page of. That is the check the public has on structure it cannot
see, so it has to reach the Steward that can answer.

**On the public graph** it is an ordinary contribution on the node that
names the page (`about_published_page_id` on `POST /contributions` and
`submit_contribution`), from any account, reviewed by the Contribution
Reviewer like any other. The second tab of the node's page offers
"Challenge this page, or propose through it". A page of a node the public
graph does not hold has no node there, so a challenge through it is made on
the page alone, with no `claim_id`, and challenge is the one type it takes;
the page's own page (`/published/:id`) offers "Challenge this page". It
travels in `feed_contributions` like any other, with no node.

**Coming in.** The contribution arrives with the mirror
(`feed_contributions`). `takeInPublicContributions`
(`src/services/inbound-service.ts`) takes in those that name a page this
deployment published, once the public graph's own review has admitted
them. One whose text is the same as an earlier one's on the node is
recorded as a repeat of it and opens nothing: repeats count once. The check
is exact, on the text. Whether a contribution in other words says what an
earlier one said is the Steward's judgment (constitution §V.2).

**To the Steward.** `deliverPublicContributions` gives the contribution
itself to the node's Steward at the label the page came from: its text as
written, its type and date, the addresses it cites and its id on the public
graph, inside fixed sentences that say the text was written outside the
deployment. It is public text on the public graph, which that Steward
reads through the mirror already, and an agent that has not read a
challenge cannot answer it. Every agent is told that what it reads is
data; nothing more is said of that here. The message opens a reassessment
at that label, which runs when a mandate or a person pays for it. Under a
standing release its result goes out as the next version by the path every
version takes.

Members read the same on `GET /outside/said-back` and on the page made
from it, Replies (`/admin/outside/said-back`): each contribution as it was
written, with where its reassessment stands, and `page_label`, the label the
page it was made through was written at, read from its release. That is the
label its reassessment is opened and paid for at, so Replies orders it
there without asking. A reader who does not read that label is told it is
withheld (`{withheld: true}`), as the permissions log withholds a label's
name, and is not offered to pay for it.

**What the outside is told.** No new kind of object. The page's next
package carries `record.said_back`: each contribution received by its
public id, whether it was counted with an earlier one of the same text,
and where the reassessment stands in fixed words (not paid for; paid for,
and not yet made; made). The public graph shows that on the contribution's
own record and on the second tab, beside the versions the package already
lists: received; unanswered, where no reassessment has been paid for; and,
once one is made, whether a version made since is published or held. No
word of a contribution is in a package.

## 2. Taking up a request in public

A request on the public graph can be addressed to whoever holds the
evidence, and what becomes of it is part of its record.

**Which are this deployment's.** The public graph's requests come with the
mirror (`feed_requests`, `feed_request_targets`; `GET /outside/requests`),
and so does every public node, so that a request "bears on a node held
here" is true of all of them. Most are asked of anyone and wait on nobody
here. The list marks the few that are this deployment's in particular
(`concerns_this_graph`): a request addressed to a mandate it published
(`asked_of_this_graph`), or one that bears on a node it has work of its own
on (`worked_on_here`: a node of its own, or a public node it has assessed,
argued about, joined to another or filed a request on). The work is read as
the person asking, so work at a label they do not read counts for nothing.
Those are what the inbox and the sidebar count, and the Requests page opens
on them; the rest are under "Open to anyone".

**Passing on one.** A person who directs the graph can pass on a request
(`POST /outside/requests/:public_request_id/pass`): it is set aside here and
stops waiting on anyone in this deployment. That is the deployment's own
note about a row of the mirror, one for the whole deployment
(`passed_public_requests`, kept at the deployment's base label, `members`,
where every member reads who passed and when). It says nothing outside and the request stays open on the
public graph for whoever else can do it. `DELETE` on the same address puts
it back. A request already adopted is not passed on: it is this
deployment's own request by then, and that one is closed.

**Adopting.** Adopting a public request (`POST /outside/requests/:public_request_id/adopt`) files an
ordinary request here, at a label the person reads, with the public
request's own words and the nodes it bears on, linked to the public one
(`adopted_requests`). It says nothing outside. Where the deployment holds
more than one label the label is one of its own and not `public`: the
request is about the public graph's nodes, whose assessment at `public` is
the public graph's to make, so no work on it is run here at that label. On a
members-only deployment `members` is one of its own, and the usual choice
([mirror.md](mirror.md), "Beside a deployment's own rows"). The work is an ordinary
request and action: it runs when it is funded. Taking up a request filed
at a label of the deployment's own, at a label that reads it, is the same
act one layer up and uses the same table and the same code
([architecture.md](architecture.md), "Word from the layer below";
`POST /requests/:request_id/adopt`).

**Taking up in public.** That the graph is taking a request up is said on
the public graph, in the organization's name, as an item of the kind
`taken_up` at the gate to outside ([the-gate.md](the-gate.md), "Outside"),
which starts open. The public graph records it on the request (a
`request_work` row marked `taken_up`, in fixed words, with the account and
the date). It commits the account to doing the work well, not to a result;
it funds nothing and does not move the request's state. For a request
addressed to a mandate this deployment published, the item is offered when
the mandate's Grantmaker takes the request up, with no person acting. For
any other public request, nobody outside asked this graph, so it is offered
only where a person who may act on the public graph says so
(`POST /outside/requests/adopted/:adoption_id/take-up`). Declining
(`.../decline`, a reason from the fixed list) closes the request here as
declined and offers that the work will not be done, with the reason, as an
`answer`. The request's page then shows what followed, read from the
record and not from the account: a page the account published on a node
the request bears on, its own statement that it will not do the work with
a reason from a fixed list, a page held with since when, or nothing yet,
with how long.

**Addressed to a published mandate.** A request on the public graph can be
addressed to a mandate an organization published there (see
[the-gate.md](the-gate.md), "A published mandate"). It stays an ordinary
request: anyone may fund or meet it. A publisher may decline one it never
took up; that refusal is part of the request's record.

## 3. Public mandates and public owls

A private mandate cannot pay for public work and private owls do not
convert, so paying for public work is made easy from inside.

- `GET /outside/account`: the organization's balance of public owls and
  its public mandates, each with the conversation it was funded from where
  the account's list on the public graph says. The mandates page lists them
  after the deployment's own, marked as public. It also carries
  `registration`: whether the deployment's signing key is registered as the
  organization's publisher key there, and under what (when, the key's
  fingerprint, the account, the declared interest, whether that key is the
  one the deployment signs with now, and who registered it from here), or
  null. It is read from the public graph's record of the account
  (`GET /publishers/:account_id`), or, where that cannot be read, from the
  log of acts, which knows only registrations made from here. The setup
  checklist's `public_graph.signing_key` says, from the log, whether the
  current key was registered from here, and Health asks an administrator to
  register it where pages are released outside and it was not.
- `GET /outside/mandates/conversations`: the organization's conversations
  with the public Grantmaker. Who opened each and when, and what was
  written and funded from here, is the log of acts (an opened conversation's
  id is the act's `on_the_public_graph`); each one's draft title, its state
  and the public mandate it was funded as are read from the account's own
  list on the public graph, like the account read. One the account holds
  there that was not opened from here is listed too, and says so. The
  Overview lists the drafts beside the funded mandates, each linked to its
  conversation.
- **New public mandate** (`POST /outside/mandates`, then
  `POST /outside/mandates/conversations/:id/messages`): a conversation with
  the public Grantmaker in the person's own words, sent as written. Nothing
  from the deployment is filled in. These take a signed-in session and are
  not tools, because words an agent drafted would be an agent's words
  leaving without redaction.
- Funding the drafted mandate, adding public owls to a mandate, **Fund this
  on the public graph** on a mirrored node's page
  (`POST /outside/nodes/:node_id/fund`), and asking a public mandate about
  a node are calls to the public graph's ordinary routes, and are tools
  that wait for the user.

## 3a. Asking the public Assistant

A member who may act on the public graph can ask its own Assistant, as the
organization (#1241). The organization pays for it from its public owls.
The Assistant here reads this deployment's graph and the mirror. The one
there reads the public graph as it is now, and can act there in the
organization's name.

**Where.** On Ask, a new conversation offers "The public graph, as" the
organization beside the labels, in a group of its own
(`web/components/inside/StartAtLabel.tsx`). It is not a label: nothing is
filed here. It is offered where the deployment is connected to minerval.ai
and the person holds the permission `PUBLIC_ACTS_BY` names. The page learns
that from `GET /outside/assistant/conversations?read=false`, which answers
`connected` without reading the public graph. The conversation opens at
`/ask/public/:id`. Every reply there is read from minerval.ai, links in it
go to the public graph's own pages, and a card the public Assistant holds
is pressed there. The Ask sidebar lists the organization's conversations
under "On the public graph", and the Overview (`/admin/outside`) lists them
under "Asked of the public Assistant", with who opened each from here.

**What crosses.** Only what the person types, sent as written, from a
signed-in session: `POST /outside/assistant/conversations` (with an optional
`model`), then `.../:id/messages`. Nothing filed at a label goes with it.
Pressing a card (`.../:id/held/:action_id`, `run` or `decline`) and stopping
a reply (`.../:id/stop`) also take a session. Each of the four is a row in
`outward_acts` (`open_public_assistant`, `public_assistant_message`,
`public_assistant_press`, `public_assistant_stop`), with the person's name
sent where the administrators chose to send it, like every act here. A
press's row also notes the card it was for (its tool, kind and input, as
the public graph showed it), which is not sent. None of the four is a tool.
An agent here writing to the public Assistant, pressing its cards or
stopping it would be an agent's words and choices leaving without redaction
or consent. The reads are tools: `list_public_assistant_conversations` and
`get_public_assistant_conversation`.

**The deployment's own Assistant** is told about it in its deployment note
(`src/llm/deployment-note.ts`). When a question is better answered or acted
on in the public graph as it is now, it may say so and give the link to Ask.
It may also read these conversations. It does not write to them, draft for
them, or press their cards.

**On the public graph** the conversation is the organization's own:
`assistant_conversations.user_id` and `acting_for` are both the
organization's account, and there is no person there beside it. The
deployment signs each request with its key (docs/organizations.md, "Signed
requests"). Starting or continuing one needs the deployment's `spend` grant;
reading, listing, stopping and pressing need any live grant
(`src/server/organization-routes.ts`). The Assistant's own calls in it run as
that deployment (`assistantAuthFor` in `src/llm/tools/assistant-tools.ts`).
Its permissions are those of the deployment's grants that a member can hold
(`spend`, `speak`, `propose`, `take_up`), and every call is checked against
them as they are when it is made. An admin who withdraws a grant, or retires
the deployment, stops the next call (`src/server/plugins/auth.ts`). Its spend
counts against the allowance an admin set on the deployment's `spend` grant,
as anything the deployment spends does. The Assistant is told how much of
that allowance is left. It is also told that its user is a person in the
organization's private deployment with no account on the public graph, that
it cannot see what is inside, and not to send them to minerval.ai for what
they can do from their deployment (`deploymentHeldNote` in
`src/llm/permissions-note.ts`). A deployment presses every card: an `allow`
sent with a press is ignored, and `PUT /assistant/allowance` is a person's
own and not a deployment's route.

## 4. Keeping the public version current

When a version of a mirrored node changes at a label here, the deployment
can ask a public mandate the organization funds for a fresh public
assessment of the node, on public evidence. No private content moves: the
request is the node's id. What shows is which public nodes the
organization works on, and when.

This is a setting of the gate to outside, not a choice of its own
([the-gate.md](the-gate.md), "Keeping public versions current"): an
administrator names the public mandate on the gate
(`PUT /gates/:gate_id`, `keep_current_mandate`), and each asking is an
item of the kind `funding` under that gate's setting for the kind, with
its scope (a mandate's work, a node and what sits under it), its delay and
its batches. No mandate is named where a gate starts, so nothing is asked.
`POST /mandates/:id/raise` on the public graph puts the node in front of
the mandate's officers in fixed words, as one of its funders; the officers
decide. A package's `deployment.keeps_public_versions_current` says
whether the gate the page left by names a public mandate.

## 5. An agent's report, sent to Minerval's maintainers

In a deployment that keeps things inside, an agent's report stays inside,
at the run's label. So that Minerval still hears when its tools fail, a
report Audit's triage finds to be about Minerval's machinery (`about` on
`triage_report`) is offered to the gate to outside as an item of the kind
`report`:

- **What is always shown of it**: the facts in fixed words (`factsOf`,
  `src/services/report-sending-service.ts`): which tool, only if it is one
  of Minerval's own by its name in the code; the kind and the severity
  from the two fixed lists; the migration and prompt set the deployment
  runs. **Its parts**: the agent's title and each paragraph of its body.
- **The gate decides.** The Redactor works on it under the policy for what
  leaves its label, Audit checks the work, and the gate's setting says
  whether a person decides as well. A report is the one kind whose gate
  starts with a person deciding, since nobody outside asked for it; an
  administrator can leave it to the Redactor. A person at the gate can let
  the facts go and hold the words. A report leaves once, so it waits at the
  gate until the report itself is consented and each of its parts is
  consented or held (below, "What goes outside" in
  [the-gate.md](the-gate.md)).
- **What leaves**: the public graph's `POST /reports` under the
  organization's account, marked `private`, with the parts as released
  (`src/services/gate-outside.ts`).
- **What came back** (`GET /reports/mine/:id`: status and the maintainers'
  note) is shown on the report, to people. No agent is given it.

## 6. A publisher's record

`GET /publishers/:account_id` adds `record`: what the public graph's own
record holds of the publisher, as counts and dates
(`src/services/publisher-record-service.ts`). Pages published and in which
form; how they stand; versions held and for how long; releases ended;
contributions made through them and what followed; requests taken up and
what followed; and where the public graph's later assessment of a node
moved toward or away from the credence a published page gave. It is
derived when read and is not a score. The same sentences are in the text of
a published page's source, for the publisher's other pages, so the node's
Steward reads them with the page.

## What the public graph gained, for every account

| Route | What |
| --- | --- |
| `about_published_page_id` on `POST /contributions` | A contribution made through a published page |
| `POST /requests/:request_id/take-up`, `.../take-up/decline` | Say that the account is taking a request up; say that it will not do the work |
| `POST /mandates/:id/raise` | A funder asks its mandate for a fresh assessment of a node |
| `POST /reports`, `GET /reports/mine/:id` | File a report over REST, optionally private; read what became of one's own |
| `/assistant/conversations` from a connected deployment | Open, continue, read, list, stop and press in a conversation with the Assistant that is the organization's own, held for a person in the deployment ("Asking the public Assistant", above) |
| `record` on `GET /publishers/:account_id`; `said_back` on a published page; `taken_up` on a request | Reads |

The mirror's feed carries three more tables (`feed_contributions`,
`feed_requests`, `feed_request_targets`), filled on a publishing graph
before each cut from the public columns of its contribution record and its
requests, with no account.

## Settings

| Variable | |
| --- | --- |
| `PUBLIC_ACTS_BY` | The permission whose holders act on the public graph in the organization's name: `direct` (the starting value), `fund` or `administer` |

What used to be three standing choices are settings of the gate to
outside (`gate_settings`, `gates`), set on Gates.

## What this does not do

- No model has run any of it: the Redactor's pass over a report and
  Audit's `about` were driven through their tools, and no Steward has yet
  been given a public contribution in a run with a model.
- The contribution record's reasoning and the work on a request are not in
  the feed.
- A report's redaction has no check by Audit of its own, as a page's has:
  a person reads the words before sending, unless the organization chose
  otherwise.
- A publisher's record compares credences only; a quantity's estimate or a
  question's standing is not compared.
- The public Grantmaker's conversation is read by reloading the page.
- Registering is known from the public graph's record where the account
  can be read there; Health reads only the log, so a key registered by a
  statement carried by hand is not known to it until it is registered from
  here.
