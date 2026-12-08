# Support

How the people who run a deployment help one of its users, and what they may
and may not do there (#1272). The code is `src/services/support-service.ts`,
`src/services/help-request-service.ts`, `src/services/supporter-grants.ts` and
`src/routes/support.ts`; the page is `/support/desk`.

The role touches accounts and money, never the graph's judgments. A supporter
cannot change a node's status, an assessment, a contribution's decision or an
appeal's outcome: those are the administrator agents' work under the
constitution, and a supporter who thinks one is wrong appeals or contributes
like anyone else. Prize sign-off and platform mandates stay on the operator key.

## Who supports

A supporter holds the permission to support accounts, `support`
(`src/permissions.ts`). It and the permission to operate (docs/operating.md)
are the permissions that bind on the public graph as well as on a
members-only deployment (`BINDS_IN_BOTH_MODES`): where
no standing is resolved, the route guard asks the database for a live grant
made to the account (`requirePermission` in `src/server/require-permission.ts`),
and the MCP tools of a caller who holds none are not offered
(`withPublicPermissions`, `src/services/supporter-grants.ts`).

| deployment | who grants it | how |
|---|---|---|
| the public graph | the operator key, and whoever holds the permission to operate | on `/operate` (docs/operating.md), or `POST /operate/supporters` with the person's sign-in identity; with the key, `POST /operator/supporters`; `GET` and `DELETE` on both |
| members-only | its administrators, and the operator key | on People, or `POST /permissions/grants` with `permission: "support"`; the first administrator holds it with every other permission that has no scope |

A grant is a `permission_grants` row like any other: who granted it, how, and
when it was removed stay on the row. It is granted to a person, never to an
organization. It is narrower than `administer`: a supporter reaches no
setting, label, gate or grant.

## What a supporter sees

An account is found by its email, its sign-in identity, its id, an API key's
prefix (`epk_…`), or part of its name (`GET /support/accounts?q=`). For one
account:

| route | what |
|---|---|
| `GET /support/accounts/:account_id` | balance, what open jobs still hold in escrow, any hold, contributor standing, organizations, open requests for help |
| `GET /support/accounts/:account_id/ledger` | the owl ledger entry by entry, and on each debit what is still out on it (`correctable_micro_usd`) |
| `GET /support/accounts/:account_id/purchases` | each Stripe Checkout Session the account started, and whether the ledger credited it |
| `GET /support/accounts/:account_id/work` | orders, funded jobs, mandates and source submissions: status, budget, spend, and the runs that did the work (`/runs/:id`) |
| `GET /support/accounts/:account_id/credentials` | API keys and apps given access: when each was last used and what its calls cost |
| `GET /support/accounts/:account_id/contributions` | contributions and appeals, with the decisions on them |
| `GET /support/accounts/:account_id/acts` | what support has done to it |

Each is the facts of a row: ids, statuses, money and times. None returns what
the person wrote, and on a members-only deployment a mandate's name is left
out, since the account's work may be at labels the supporter does not read.
These reads see every label, through one call of `withSystemClearance` whose
reason says so (`tests/unit/db/system-clearance.test.ts`).

`checkout_sessions` keeps each session `POST /billing/checkout` started, so a
purchase that was paid and never credited shows as a session with no
`stripe:<id>` entry on the ledger. An uncredited session may as well have been
abandoned; retrying its credit asks Stripe which.

### What the person wrote

The Assistant's conversations and the granting conversations quote what the
person wrote. A supporter reads one only when the person asked for help with
it and ticked that a supporter may read it (`share_content` on the request),
and only while the request is open
(`GET /support/help-requests/:id/shared`). Each reading is a support act, so
the person sees that it happened. Otherwise a supporter sees that the
conversation exists and none of its words.

## What a supporter may do

Every act takes a reason, written for the account to read. It writes one row
to `support_acts`, with who did it (or that the operator key did), and the
account sees every act on it at `GET /users/me/support-acts`, on `/account`.
A supporter never acts on their own account; another supporter or the operator
key can. An act may name the request for help it answers.

| act | route | |
|---|---|---|
| correct the balance | `POST /support/accounts/:account_id/corrections` | return owls against one debit, below |
| release a stuck job | `POST /support/accounts/:account_id/jobs/:job_id/release` | cancel it and return what it still holds, as its owner could; a job that backs a mandate cancels the mandate with it |
| release a stuck order | `POST /support/accounts/:account_id/orders/:order_id/release` | cancel a pending order, returning its charge if one was taken |
| credit a purchase | `POST /support/accounts/:account_id/purchases/:session_id/fulfil` | only when Stripe says the session was paid, by this account, and the ledger has no row for it |
| revoke a key | `POST /support/accounts/:account_id/api-keys/:key_id/revoke` | when one leaked or the person is locked out |
| revoke an app's access | `POST /support/accounts/:account_id/oauth-grants/:grant_id/revoke` | every token of one OAuth grant |
| hold the account | `POST /support/accounts/:account_id/hold`, `…/hold/lift` | below |

Releasing a job and crediting a purchase move no owls a supporter chose: the
first returns the account's own escrow, as its owner could, and the second
credits what Stripe was paid, under the key the webhook would have used, so a
late webhook is a no-op. Neither counts against the ceilings.

### How much a supporter may return

The operator key exists so that the credential on the web tier cannot move
money (docs/accounts.md, "The operator key"). A supporter correcting balances
from the web app would reopen that, so a correction is held three ways:

- **Refunds only.** A correction names a debit on the account's ledger (a
  charge, an escrow hold, owls put toward work) and returns at most what is
  still out on it: the debit less the meter's settlement of it, the refunds and
  escrow returns that name the same order, contribution or job, and every
  correction made against it before. There is no free-standing grant. The
  entry it writes is a `refund` carrying the corrected entry's op, node,
  contribution and job, so the account's history shows it beside what it
  corrects, and `support_acts` holds the pair (`ledger_entry_id`,
  `corrects_entry_id`).
- **A ceiling per act**, `SUPPORT_ACT_MAX_OWLS` (25 to start).
- **A ceiling per supporter per 24 hours**, `SUPPORT_DAY_MAX_OWLS` (100 to
  start), counted over the supporter's corrections.

A correction above either is made with the operator key
(`POST /operator/support/accounts/:account_id/corrections`), under the same
refunds-only rule and logged as the operator's. Both ceilings are set on the
machine (docs/settings.md): whoever could raise them in the app could move
owls without the operator key. `GET /support/ceilings` tells a supporter where
they stand.

### Suspending an account

A hold (`contributors.spending_held_at`, with its reason) stops the account
spending and contributing, for an account abusing the graph's shared budget.
Every debit takes the account's balance lock (`withOwlBalanceLock`), which
refuses a held account with `403 SPENDING_HELD`; the contributor gate refuses
it the same way. The account can still sign in, read its own account, and ask
for help. The hold does not touch what the account already contributed, which
the Steward weighs like anything else, and what it already escrowed keeps
working until a supporter releases the job.

It is apart from `is_suspended`, which is the reputation process's: that locks
the account out entirely and is lifted by the audit or arbitration, never by a
supporter.

## Asking for help

A person asks from `/account` (`POST /help-requests`), about nothing in
particular or about one item of theirs: an owl entry, an order, a funded job,
a mandate, a purchase, a key, a contribution, an appeal, a run, or a
conversation. The item must be the person's own. A supporter and the person
then write in one thread (`POST /help-requests/:id/messages`), and either
closes it. A supporter's queue is `GET /support/help-requests`, open requests
oldest first; a request about an item opens the account's page at that item.
Each request in it says whose turn it is (`waiting_on`: `support` when the
person wrote last, `person` when support did), and the queue can be narrowed
to either (`waiting_on=`) and to requests handed to a person or not
(`handed_over=`).

An account may have five requests open at once (`OPEN_REQUESTS_MAX`). Each
asks for a person's attention, which no owl prices; the route says so up
front.

## The public record

`GET /support/record`, and the page `/support`, count the acts, by month and by kind, with the owls
they returned. No account and no supporter is named. The graph is public
infrastructure, and how often its operators reach into accounts, and with how
much money, is part of what its readers weigh. On a members-only deployment
it is open to every member, as the permissions log is.

## Agents at the desk

Everything a supporter does at `/support/desk` is a route, and so an MCP
tool, and nothing on the desk is done any other way: an agent holding a
supporter's credential (an API key, or an MCP client the supporter signed in)
can work the queue with the same reads and acts, under the same ceilings. The
caller skill `supporting-accounts` (`plugin/skills/`, served as
`minerval://skills/supporting-accounts`) is its runbook: the loop, what each
act is for, its limits, when to hand over, and how to write to the person.

**Who did it.** Each act (`support_acts.made_through`) and each message
(`help_request_messages.made_through`) records how it was made: `page` at the
desk, or `api_key`, `mcp_client` or `assistant` by an agent
(`howRequestActs`, `src/server/plugins/auth.ts`). The person is shown which:
an act or reply an agent made reads "Rae Okafor (an agent, with an API key)"
(`by_label`, `author_label`), so nobody is answered by an agent passing as a
person. The supporter whose credential it is answers for what it does, and
its corrections count against their ceilings.

**What it is told.** The ceilings and what is left of them are
`GET /support/ceilings`, and every act's answer carries the same figures as
they stand after it (`ceilings`), so an agent knows its running state without
asking.

**Handing over.** `POST /support/help-requests/:id/hand-over`
(`support_hand_over_request`) passes an open request to a person on the team,
with a note for them: a correction above the ceilings, something the agent is
unsure of, a person who asks for a human. The note is for supporters and the
person is not shown it; the agent tells them in a reply that a person will
pick it up. A handed-over request leaves the agent's queue
(`waiting_on=support&handed_over=false`) and shows on the desk under "Handed
to a person" until a supporter answers it at the desk, which clears it.

An agent learns of new requests by reading the queue; there is no event for
them yet.

## Over MCP and in the Assistant

Every route a supporter or a person calls is an MCP tool (`support_*`,
`support_hand_over_request`,
`ask_for_help`, `add_to_help_request`, `close_help_request`,
`list_help_requests`, `get_help_request`, `get_my_support_acts`,
`get_support_record`); the operator key's routes are not. In the Assistant
every support act is held, and always asks for its user's press whatever they
have allowed (`ALWAYS_ASKS`, `src/llm/tools/assistant-tools.ts`): it acts on
another person's account with a reason they will read. Asking for help and
handing a request over run without a card; letting a supporter read a
conversation is a box the user ticks.

## Not built here

Carrying out a deletion request waits for the deletion job (docs/accounts.md,
"Deletion"; designed in #1309). Once it exists, it is a support act like the
others.
