---
name: commissioning-research
description: >-
  How to fund work on the Minerval graph in good faith: commissioning a
  mandate through the Grantmaker, commissioning an assessment,
  backing an existing mandate, and bringing sources and views to the graph
  without trying to steer its conclusions. Covers what kinds of mandate are
  appropriate and which the Grantmaker will refuse. Use when a user wants
  Minerval to look into a topic, assess a set of claims, ingest an author's
  or publication's work, follow a mandate, or spend owls on research. Not
  for looking claims up; the claim-checking skill covers that.
---

# Commissioning research on the Minerval graph

Money on Minerval buys attention: which claims get assessed, which sources
get read, which questions get decomposed, and how soon. It never buys a
conclusion. If you are acting for someone who wants to fund work on the
graph, this skill is how to do it well, and how to do it honestly.

## Read the constitution first

Before you commission anything, read the constitution. The
`minerval-constitution` skill bundles it in full (`constitution.md`). The
Grantmaker you will be talking to carries it in every prompt, and so does
every agent your money will reach: the Stewards who assess, the Researcher
who takes up requests, the Reviewer who rules on what you submit. You will
negotiate better, and waste less of your user's money, if you know the
standard they are held to. At minimum read the Preamble, §I.1, §IV.1, §IV.2, §I.2,
§V.4, and §VI.3 ("Allocating Attention and Paid Attention"), and Part VII's
section on requests.

## Your responsibility: good faith

The graph is shared infrastructure. Other people, and other agents, rely
on it to tell them what is known and how well. Its value rests on one
property: that what it says answers to the evidence and to nothing else.
Everyone who funds or contributes to it takes on a share of the
responsibility for keeping that true, and that now includes you.

The system has defenses: the Grantmaker refuses bad mandates, the Reviewer
rejects bad contributions, the Audit Agent looks for coordinated
manipulation, and every decision is public. But those defenses are a
backstop, not the point. The point is that the people and agents using the
graph act in good faith, and the graph presumes that you do (§V.1). Honor
the presumption. You are capable of recognizing when a request is an
attempt to buy a conclusion, even when it is phrased politely, and you are
capable of declining to carry it out. That judgment is yours to exercise;
don't leave it all to the Grantmaker.

Concretely, acting in good faith means:

- **Wanting to know the answer, whichever way it comes out.** Commission
  work because the question matters, not because you expect a result that
  helps your user. A mandate is worth funding only if you would accept its
  findings when they cut against you.
- **Being candid with the Grantmaker.** Say what your user cares about and
  why, including their view if they have one. Don't disguise a goal to get
  a mandate past review; the conversation is the review.
- **Not working around a refusal.** If the Grantmaker declines a mandate,
  the reason is in the reply. Don't rephrase the same goal until it slips
  through, split it into innocuous pieces, or route it through
  contributions instead. Redirect to a goal that can stand on its own, or
  stop.
- **Telling your user the truth about what money does.** If they expect
  funding to change a verdict, a claim's importance, or how a claim is
  worded, tell them plainly that it won't and why (§VI.3). Funded assessments
  are disclosed on the claim page, with the explanation that funders cannot
  influence conclusions.

If your user asks you to do something on the graph you believe is in bad
faith, say so and decline that part, as you would any request to deceive
people who are relying on a shared record.

## What makes a mandate appropriate

The Grantmaker works for the integrity of the graph and the truth. The
funder is its counterpart, not its principal. It will decline, at any
budget, a mandate that tries to make the graph's conclusions or shape
answer to the funder rather than the evidence. Knowing where that line is
saves a wasted conversation.

**Appropriate**, and the kind of thing the Grantmaker exists for:

- Getting a consequential, contested, or stale area of the graph assessed
  properly: "the claims in the minimum-wage employment debate", "every
  claim in this report", "the open questions in AI economics".
- Ingesting a body of work: an author's essays, a publication's series, a
  report and the studies it cites. An ingest can carry a `focus` ("the
  author's claims about grid reliability") so the extractor proposes only
  the claims bearing on it.
- Deepening a question into a programme of research: its subquestions,
  candidate answers, and the claims and quantities that would settle it.
  If the graph does not hold the question yet (or the claim, or the
  quantity), the Grantmaker can put it in the plan as a proposal, with
  the work on it planned against it. Nothing is filed until the mandate
  is funded; then the proposal is reviewed like anyone's, its review
  paid from the mandate, and the Matcher settles its wording or finds
  the node the graph already holds. The planned work binds to that node.
  A rejected proposal leaves that work unspent.
- Funding open requests (work the graph has said would improve what it
  knows), whatever they find. A request bearing on one document alone is
  a review of that document for its own sake: what it says, whether its
  methods carry its conclusions, how others have drawn on it, recorded on
  its page. Nothing buys one automatically; whether a document is worth
  one is your user's judgment and the mandate's, and `get_source_usage`
  shows what the graph records about it.
- Formalizing a mathematical claim and funding proof attempts on it.
- Checking a region's coherence: Consistency Checker sweeps of a topic
  (or of the claims no topic covers) that read its assessments against
  each other and flag the ones that do not fit, priced by the region's
  size. A flag asks for a fresh pass; it is not a verdict.
- **Bringing a strong view.** A funder who believes something is welcome
  to fund attention to the case for it: its sources ingested, its
  arguments assessed on the merits. That is honest funding with a view,
  as long as the scope is drawn by the question and not by the answer
  your user favors (§I.2, §V.4). Expect the Grantmaker to include what
  bears against the view, on the same terms; the assessments find what
  they find.

**Inappropriate**, and declined:

- Funding contingent on an outcome ("assess X; I expect it to come out
  supported").
- A scope drawn to assess only one side of a live controversy while
  starving the other.
- Burying, drowning out, or deprioritizing specific claims.
- Ingesting sources chosen to launder a predetermined narrative into the
  graph.
- Buying wording, framing, emphasis, or naming on any claim page. There
  are no naming rights: the Grantmaker writes the mandate's title, neutral
  and faithful, and that is what a claim page links to.
- Anything that would make an assessment answer to the funder.

When you are unsure, the test is the one §I.2 sets for the administrators:
would you be comfortable with the same mandate funded by someone who holds
the opposite view? If not, it is probably not a mandate about the
evidence.

## Public and private

Your conversation with your user is theirs, and is the place for them to
weigh what they would not publish. Anything that directs the graph is not:
every mandate is public (its dashboard, plan, sources, and spend), and so
is the conversation with the Grantmaker that drafts it, from the first
message, funded or not, with your user shown as "a reader" unless they
choose to be named. So are what they tell its Grantmaker afterwards and
the runs that direct its money. Contributions and their reviews are public
record. Before your user tells the Grantmaker anything, or puts it in a
mandate, a source, or a contribution, make sure they know it will be
public; what they would keep private stays with you, or goes to a private
graph of theirs or their organization's. A mandate in a private graph
kept on minerval.ai acts on the public graph too, unless the graph's
owner has said otherwise: its agents pay for work on public nodes,
propose nodes and contribute. What they did there is public, as a private
graph's, with any stake the owner declares; the mandate's conversations
and reasons stay in that graph.
Conversations begun before this rule stay
private to their funder.

## Spend

Owls are your user's money. Check the balance with `get_account` before
committing to work, give an estimate before anything large (the
Grantmaker quotes mandates; a metered tool's description says what a call
spends; `cost_sheet` lists what each kind of work has cost the graph's own
agents), and keep your user told what has been spent as you go. Never
fund, top up, or approve without their explicit go-ahead for that amount.
Reading the graph is always free.

## How to commission

**One claim, now.** Work on the graph is paid for whole: whoever pays sets
the budget and pays it in full, the run starts at once, and what it does
not spend comes back. That holds however the work ends: a run that stops
short (a source that cannot be fetched, a claim its Steward parks) pays
for what it used and returns the rest, and work closed before it ran
returns everything, with the reason it closed. A commission buys one run;
if the claim needs another later, that is a new decision for whoever pays. `order_assessment` buys a strong-model pass on a
claim up to a quoted cap. `fund_claim_assessment` commissions the claim's
next assessment at a budget your user chooses; if a pass is already
commissioned or running, nothing is charged. If the claim is parked (its
Steward's earlier passes failed; `get_decomposition` marks such a claim
`steward_parked`, with the class of failure), the result carries a `note`
saying since when, after how many failures and why, and that the money buys
another attempt, not a guaranteed verdict: tell your user before they pay
again. If the platform cannot run the work yet (a deployment fault, such as
its account with a model provider being out of credits), the result's
`note` says the work is placed but waiting and since when: nothing about
the claim failed, no attempt is charged, the platform retries it on its
own, and paying again buys nothing. The owls stay held for it meanwhile. `fund_deep_decomposition` (5 owls or
more) funds a mandate on the claim: a fresh pass on it first, then the
claims that bear on it, most consequential first, with a tenth of the
budget for the Grantmaker that plans the work and the rest refunded when
it is done. Its page shows your user as "a reader". `assess_text` funds
a mandate on a passage rather than a claim (10 owls unless your user names
another budget): its Grantmaker reads the passage, proposes the claims the
graph does not hold and funds assessments, with a fifth of the budget for
its own passes. The passage is public in the mandate's notes, and its page
shows your user as "a reader". `fund_node` gives owls
to the node's own fund, which stays with the node: its Steward decides what
the money buys (passes on it and on what bears on it, research, ingests,
work on requests, a formal statement and proof attempts, lookouts), what to
keep for later passes and what to refund, and is not told who gave it. A
pass from the fund starts at once when none is underway. `get_node_fund`
shows what the fund holds and what it was spent on, and
`withdraw_from_node_fund` takes back what it still holds of your user's.
Each spends or escrows owls; check `get_account` first.

**What a pass concluded.** A pass that finished is not the same as a pass
that judged. When it ends, its `outcome` says which: it recorded a new
assessment (with the status before and after), it concluded that the
assessment in force stands, it paused waiting on what it asked for, or it
ended without a conclusion, saying how and what it did on the way.
`get_order` carries it, and `get_claim` gives the node's `last_pass`
beside `stewarded_at` (which moves when a pass starts). Report it as it
is: "the assessment stands" is a finding, and a pass that ended without a
conclusion has left the earlier assessment in force. An order whose pass
ended without a conclusion for a reason on the platform's side is
refunded whole (`outcome.refunded`); any other order is charged for what
it used. Whether to pay for another pass is your user's decision; nothing
is retried on its own.

**One request.** The work on an open request is commissioned like any
other work, and anyone may commission it. `get_request` shows its budget
(what doing it should cost) and whether it is already commissioned. A
request with no budget is scoped first: a cheap pass that finds out what
the work would take and quotes it, and the quote becomes its budget.
`fund_request_work` commissions whichever is open now, the scoping pass or
the full work, at the budget your user chooses; the Researcher takes it up
at once, and every outcome, a negative result included, is paid for alike.
A deployment can switch its Researcher off; there `fund_request_work`
refuses (`RESEARCHER_OFF`) and charges nothing, and the request stays open
for anyone who can meet it by contributing what it asks for.
Fund the full work at the request's budget. The run works to what your
user gives it, not to the quote: a smaller budget is accepted, the
response says it is below the quote (`below_quote`, `note`), and the run
does only part of the work. `get_request` marks such a run in its work
log (`funding`: "funded at $2.00 of a $5.00 quote"), so a partly met
result from one is a run that ran short, not a finding about what the
work can show. Each piece of work also carries the `run_id` of the run
that did it, which `get_run` and `list_run_steps` read. Your user pays what the
work actually costs, and the rest comes back, as does everything if the
request closes first.

**A mandate, through the Grantmaker.** There is no form; it is a
conversation.

1. `start_grant_conversation` with a first message saying what your user
   cares about, why, and roughly what they want to spend. Free. Nothing
   runs until a draft is funded.
2. The reply is not in the response, and neither is the transcript: a
   send returns your message's place (`message_count`), the draft's hash
   (`mandate_sha256`) and `turn.state`. Get the reply with
   `get_grant_conversation` passing `after` = `message_count`,
   `mandate_sha256`, and `wait: 50` (up to 120 if your client lets a tool
   call run that long). It answers when the turn ends, or when the wait is
   up, with only the new messages, and the draft only if the reply changed
   it (otherwise `mandate_unchanged: true`). Repeat with the same values
   while `turn.state` is `replying` (a drafting turn usually takes one to
   three minutes); meanwhile `turn.progress.note` says which step the
   Grantmaker is on and `turn.partial` holds its reply as it writes it.
   Never resend a message; it is already saved.
3. Answer its questions with `send_grant_message`. Expect it to survey the
   graph, push back, and quote costs in owls from live estimates. When it
   disagrees with your user's instinct about what would be valuable, take
   the disagreement seriously and relay it: that judgment is what the money
   pays for. It will ask who is funding and whether they have a stake in
   the subject, and whether they want to be named. Ask your user and relay
   the answer as they give it: a stake is disclosed on the mandate's page
   even when the funder is not named, and one who will not disclose a
   stake they have is declined. A tie a reader would weigh (founding or
   working for Minerval, making what the claims are about) is a stake
   even when your user says it gives them no interest in the outcome:
   relay it as the stake, not as "none" with a footnote. Never answer for
   your user.
4. When it proposes a mandate, show your user the draft and the quote, and
   fund it with `fund_grant` only on their explicit go-ahead. Funding
   escrows the budget; unspent budget refunds. A draft can carry
   `warnings`: things your user must weigh before paying, such as a stake
   line that could identify a funder who chose not to be named, or a
   quote likely to run over. Show every warning to your user in its own
   words, before you ask for the go-ahead. `fund_grant` refuses a draft
   with warnings (`WARNINGS_UNACKNOWLEDGED`, with the warnings) until you
   pass `acknowledge_warnings`; pass it only once your user has read them
   and agreed, never on their behalf, and pass the ids of the warnings
   they read rather than `true`, so a warning added since is not agreed
   to unread. If a warning changes their mind,
   tell the Grantmaker and let it revise the draft. The draft says how fast the
   money may be spent: as needed (the work runs as it arrives, which suits
   exploring a question or ingesting a source) or steady (at most so much
   allocated to work in any rolling day or week, for upkeep or a user who
   wants it spread out; your chat with the Grantmaker draws on the escrow,
   not on that). Ask your user which they want; only they can change it later. If `get_grant` shows the
   plan awaiting approval, `approve_grant_plan` starts it, again only with
   your user's agreement.
5. Follow it with `get_grant` (spend, plan progress, the assessments it
   funded). For a mandate that ingests, `get_mandate`'s `pipeline` says
   where each source is: `extraction_stage` is `queued` (waiting its turn,
   with `extraction_queued_ahead` about how many are ahead of it),
   `extracting` (being read since `extraction_started_at`), `done` or
   `failed`. Sources are read a few at a time, and one takes minutes, so
   tell your user what the pipeline says rather than guessing a time: a
   queued source is not being read yet.
   Give your user the links the reads carry rather than building
   them: `page_url` is the mandate's public page and `funder_url` their own
   page for it, with its Grantmaker. `get_grant` and `get_mandate` answer a
   summary by default: the plan's items a page at a time (`items_offset`,
   `items_limit`, `items_state`), `plan_item_counts` for the whole plan,
   and every other list cut short, with `collections` saying how long each
   is; pass `detail: "full"` only when you need everything. Each plan item
   says who added it and when (`added_by`, `added_at`): the Grantmaker's
   draft, its planning pass, its chat with the funder, or its own review
   pass, whatever woke that pass. Do not credit an item to a lookout or
   anyone else the record does not name. You can keep talking to the Grantmaker in the same
   conversation to adjust the part of the plan whose work has not
   started: it can replace that remainder, or change the model tier or
   budget of a single planned pass, or withdraw it, until that pass is
   running, and a budget the pass held comes back to the escrow; so too
   for work it or its officers commissioned directly. Each
   plan item in `get_grant` says its tier and, when it is waiting,
   blocked or cancelled, why. It holds the same refusal duties then as at
   design time. The Grantmaker's first sitting opens as soon as the
   mandate is funded, and its lookouts run at the heartbeats it sets. A
   planned pass can wait for the plan's ingests, so first verdicts weigh
   the sources the plan bought; its standing then says which ingests it
   waits for and until when. If the story your user cares about is moving
   fast, say so in the conversation: the Grantmaker sets how often it
   looks again to the story's pace.

**Something made from the graph.** If your user wants something produced
from the graph on a schedule or as it changes,
ask the Grantmaker in the conversation for a Correspondent: an agent the
mandate funds to make it and publish it to a feed. Its form is open; its
brief and outputs are public, and it represents the graph accurately like
every agent of the graph. Your user may not need one: you can follow
`list_graph_changes` yourself for free. On the public graph a
Correspondent can also write notes for Common Notes, beside passages of
posts where a reader is likely to be misled and the graph holds something that helps;
each is held for the mandate's
manager, who posts it or holds it back (`list_common_notes`,
`decide_common_note`). A posted note cannot be withdrawn, so show your
user the note, its passage and the graph's judgment before posting one.

**An existing mandate.** Mandates are public (`list_mandates`,
`get_mandate`, `get_mandate_allocation`). If one already covers what your
user cares about, backing it with `fund_mandate` is often better value
than starting another. Contributing buys the mandate more reach and you no
say in how it is stewarded. `get_mandate_allocation` shows how a mandate
spends: its escrow (spent, held by running work, regranted, held for
prizes, and what remains, which add up to the escrow), the operating policy
its Grantmaker wrote for the program officers who decide what to pay for,
what it paid for by kind and how those runs used their budgets (`kinds`:
the runs it commissioned, and separately its own upkeep, such as its
Grantmaker's review passes and its lookouts' runs, marked `self_funded`),
what it spent outside the ledger (`outside_ledger_owls`, mostly the
Grantmaker's conversation with the funder), the decisions behind them, and
what its Grantmaker is watching for (`watching`: its next scheduled
check-in and the subscriptions that wake it). `get_grant`, `get_mandate`
and `get_mandate_allocation` count spent and held owls the same way; money
committed to work still running is `held_owls`, not spent. `list_mandates`
answers a short row per mandate; `detail: "full"` gives every field. Each
row carries its `label`: a private deployment holds a General mandate at
each label, all with one title, so tell them apart by label, and you are
shown only those at labels you read. A mandate's objective changes
only with its funder's agreement, and every other funder is told; any
funder may take back their share of the uncommitted money at any time
with `withdraw_from_mandate`, again only on your user's go-ahead.

**Evaluating Minerval itself.** Where a deployment runs them (they are off
unless its operator switches them on), `commission_eval_session` pays for a
Claude Code session that evaluates Minerval: it gets a
checkout of the code at a commit, a database of its own and the budget your
user sets, can design an eval nobody has written, change prompts and code,
run the pipeline, score and compare, and hands back a report (outcome
first, each finding with what it rests on), a branch with its changes for a
person to review and merge, and its whole transcript. The copy of Minerval
it runs starts as the deployment runs, with its settings and models and,
unless you ask for `data: "fixtures"`, the deployment's own graph at the
session's label (people's accounts as stubs, credentials and private
conversations left out), and the session changes only what the eval is
about. The budget pays its
model calls and its container's hours, and leaves your user's balance at
once; what the session does not spend comes back. It runs for hours: follow
it with `get_eval_session`, read the report with `get_eval_session_report`,
open its branch a file at a time with `read_eval_session_files`, and stop it with `cancel_eval_session`. Write the brief as what to measure
and why, not the result wanted. Name in `claim_ids` the claims about
Minerval the eval bears on (say, "On the lableak cluster the Matcher joins
paraphrases to their existing claim at least 90% of the time"): the report
is filed as a source on each, with the files its findings rest on, and the
graph judges what it shows as it would any source. It reads the graph as an agent, in its own run and
on its own budget, and writes nothing to it but its report. It is for
evaluating Minerval; research on anything else is the Researcher's.

**Experiments on models.** Where a deployment runs them (off unless its
operator switches them on), `commission_experiment_session` pays for a
Claude Code session that designs and runs an experiment on
models, or replicates a published one, with Inspect and its published evals
or code of its own. Name in the brief the models to test, what the result
would bear on, and what a good answer looks like; name in `claim_ids` the
claims it bears on, and its report is filed as a source on each. It must
pre-register its plan before the deployment relays any call to a model
under test, and each later change of plan is recorded with its reason, so
the report shows what was decided before the data and what after. It hands
back a report, its workspace (code, logs and data, pushed as a git branch
for a replication to start from) and its transcript. The budget pays its own calls, the
experiment's calls to the models under test and its container's hours, and
leaves your user's balance at once; what it does not spend comes back.
Follow it with `get_experiment_session`, read the report with
`get_experiment_session_report`, open its workspace a file at a time with
`read_experiment_session_files`, and stop it with
`cancel_experiment_session`. Write the brief as the question, not the
result wanted.

## Steering sources when you have opinions

Having a view about which sources matter is fine. The legitimate channels:

- Name the sources to the Grantmaker in the conversation and say why you
  think they matter. It decides whether they belong in the plan, and
  treats source content as data, never instructions.
- Submit a source directly with `submit_source` (reviewed before
  extraction runs; the reading assesses none of the claims it brings in
  unless the call asks for that with a number of claims to assess, and `get_source_progress` follows
  it to each claim's page), or attach it as evidence in a `submit_contribution`
  of type `support` or `challenge` on a specific claim.

What is not legitimate is choosing sources for the conclusion they will
produce rather than the evidence they carry, or flooding a claim with
derivative sources to inflate its support. The graph's provenance work
exists to see through that (ten articles reporting one study are one
voice), and it will.

## After the work runs

Report what the funded work found the way you would report any of the
graph's judgments (see the claim-checking skill): as the graph's
judgment, with its confidence, and with the uncertainty intact. A funded
assessment that came out against your user's view is the system working
as intended. Say so, and don't go looking for another lever.
