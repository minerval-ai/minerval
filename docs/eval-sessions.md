# Eval sessions: Minerval evaluating itself

An eval session is a Claude Code
session for evaluating Minerval, launched by Minerval, that designs and runs evals of it. It can
write an eval nobody has written yet, run the pipeline on a copy, score the
output, and compare what changes when prompts or code do. The `corpus:*`
suites (`scripts/corpus/`) are a library it may use, not the list of what
can be measured. Its work is shown in code: the evals it built and ran are
kept as a branch, and many of them belong in the codebase. It was built for
#1183.

Experiment sessions (docs/experiment-sessions.md), which run experiments on
models and need nothing of Minerval's code, are a kind of session of their own on
the same container session harness (`src/workers/session-harness.ts`): the
ledger, the run, the container and the watch described below are the
harness's, and what is eval sessions' own (the checkout, the copy of Minerval,
the branch) is in `src/workers/eval-session-executor.ts`.

It is commissioned as the Researcher is (§VII.3): funded, briefed, working
to a budget it can see, and reporting back; what it found reaches the graph
as a source the Stewards of the claims it bears on weigh. Research on anything other than Minerval is the
Researcher's. Anyone who runs a deployment can switch it on.

## What it is made of

| part | where |
|---|---|
| The record: commissioning, states, how a report reads | `src/services/eval-session-service.ts`, table `eval_sessions` |
| The worker: takes `eval_session` rows from the ledger, launches, watches, settles | `src/workers/eval-session-executor.ts` (`npm run worker:eval`), on `src/workers/session-harness.ts` |
| The gateway the session's model calls go through | `src/services/session-gateway.ts`, in the worker's process |
| The relay through the LLM seam | `relayMessages` in `src/llm/client.ts`, `relay` in `src/llm/providers/anthropic.ts` |
| Starting and stopping containers | `src/services/session-launcher.ts` (`ecs` or `docker`) |
| The session's image and the runner inside it | `eval-session/` |
| The routes | `src/routes/eval-sessions.ts` |
| The AWS stack | `infra/lib/eval-session-stack.ts` (`cdk deploy -c evalSessions=true`) |

## Commissioning

A person commissions a session with `POST /eval-sessions` (MCP
`commission_eval_session`), giving:

- `brief`: what to measure about Minerval and why, the context, and what a
  good answer looks like. It is the session's whole task.
- `budget_owls`: the whole budget. It leaves the person's balance at once,
  as any commission does (`src/services/commission-service.ts`), and what
  the session does not spend comes back when it settles.
- `model` (optional): a Claude model. `EVAL_SESSION_MODEL` when left out.
- `commit` (optional): the commit, branch or tag to check out, in
  `EVAL_SESSION_SOURCE_REPO`. When left out, the commit the deployment runs
  (`build.commit`), so the copy runs the deployment's code and schema. The
  worker resolves it to a sha when the session starts and records that.
- `claim_ids` (optional): claims about Minerval the session bears on (see
  "Through the graph").
- `data` (optional): what the copy's database starts from. `graph`, the
  default, is the deployment's own graph (see "Its data"); `fixtures` is an
  empty database, with the committed `corpus/` clusters to load.
- `run_logs` (optional, with `graph`): whether the run log's steps come
  too. Off by default: they are most of a deployment's database, and few
  evals need them.

The route starts something new, so the person names its label
(`src/server/request-labels.ts`); the session's run, its graph key and the
source its report is filed as are all at that label. The Assistant holds the
tool for the person's press, under "fund".

An agent commissions one from its own budget with `commission` kind
`eval_session`, where the deployment runs them. Every agent that holds the
shared `commission` tool is offered the kind (the Steward, Curator,
Auditor, Consistency checker and Correspondent), and it is accepted from a
run that serves a node or is funded by a mandate, since the report has to
go somewhere: the node's inbox or the mandate's. It is filed as a source
on the node. The Grantmaker's own `commission`, and its officers', offer the
kind too (`src/llm/agents/program-officer.ts`): the session is paid from the
mandate's escrow under its pace like any entry, its report comes to the
mandate's inbox, and an entry's optional `target` names the node it is filed
on as a source. An officer may commission one within its per-decision limit,
since nothing waits in a session for the report.
The commission tool offers the kind only where the deployment runs
sessions, and says it is for evaluating Minerval, research on anything else
being the Researcher's.

`GET /eval-sessions` lists a person's sessions, `GET /eval-sessions/:id`
shows one (status, spend, report, branch), `GET /eval-sessions/:id/report`
is the report as text, `GET /eval-sessions/:id/files` reads its branch a file
at a time, `GET /eval-sessions/:id/transcript` downloads the
transcript (for whoever commissioned it or funds the mandate that did; it
is not an MCP tool, since it is a file of megabytes for a person to read),
and `POST /eval-sessions/:id/cancel` stops it.

## How a session runs

The session is a row on the ledger, kind `eval_session`, group
`eval:<session id>`, and the eval session worker takes it:

1. It opens the session's run (`withAgent("eval_session")`) under the
   budget the commission paid, mints a token for the session, registers it
   with the gateway, and has the launcher start the container. The run's
   first step records the brief, the commit, the budget and the hour rate.
2. The container is given four things in its environment: the gateway's
   address, the session's id, its token, and whether it is held to the
   list of hosts (below, "Its network"). It holds no production
   credential. Held to the list, the runner (`eval-session/runner.mjs`)
   first checks that it can reach nothing without the gateway. Then it asks the gateway for
   the session (brief, commit, budget, the claims, where its graph tools are),
   fetches the checkout through the gateway (which uses the worker's GitHub
   credential), starts its own Postgres, sets up the copy of Minerval as the
   deployment runs (below, "The copy runs as the deployment does"), and runs Claude Code on the brief
   through the Agent SDK with permissions bypassed: no person is watching,
   and the container is the boundary.
3. Every model call the session makes, and every call the copy of Minerval
   it runs makes, goes to the gateway (`ANTHROPIC_BASE_URL`, with the token
   as the key). The gateway relays it inside the session's run, so it is
   metered on the session's budget and recorded as a step of its run.
4. Every 30 seconds the worker charges the container's hours to the budget
   (`EVAL_SESSION_HOUR_COST_MICRO_USD`, recorded as `eval_container` usage),
   writes the spend to the row, stamps the ledger row, and looks for a
   cancellation or a stopped container.
5. When the session ends, the runner commits any uncommitted work and hands
   back, to `POST /session/result`, its report, its commits as patches, and
   its transcript. The worker pushes the patches as branch
   `<EVAL_SESSION_BRANCH_PREFIX><session id>` on the checked-out commit,
   stores the report and transcript, files the report as a source (below),
   stops the container, revokes the graph key, closes the row and completes
   the ledger row with what was spent, so the rest goes back.

Sessions run side by side, each paid by its own commission; nothing counts
how many are live.

### The budget is the one limit

The session is told its budget up front, in its prompt: what it pays for
(its model calls, the calls of the Minerval it runs, and its container's
hours) and that the gateway relays nothing once it is spent. After every
tool call it sees what it has spent (a PostToolUse hook reading
`GET /session/spend`), and past 85% it is told to commit and report. There
is no turn count and no clock: an idle session spends its budget on hours
and ends.

Two waits are the worker's own and bound no agent: a container whose
budget is spent has ten minutes to hand back its result before it is
stopped (it can no longer call a model, so it is only packing up), and a
container that stopped has two minutes for its result to land. A session
that never reports closes `budget` or `failed`, with its spend settled.

### When the worker stops

A session cannot outlive the worker serving it: its gateway is in the
worker's process, so when the worker stops (a restart for a deploy, or a
crash) the container loses every model call and the work it had not handed
back is lost. While it holds a session, the worker stamps the row's
`heartbeat_at` every 30 seconds, from the start through the finish. A row
left unstamped for five minutes belongs to a stopped worker, and the next
worker of the kind closes it as `orphaned` (`closeStaleSessions` in
`src/workers/session-harness.ts`), with the time it was last seen in its
error: its container is stopped, its ledger row settled at what it spent
(the rest goes back), and whoever commissioned it is told, as of a session
that ends. Five minutes is how long a dead worker goes unnoticed, not a
limit on any session. A deploy that restarts the worker ends the sessions
it was serving; a design for sessions that survive one is #1580.

Agents follow a session with `get_commissioned_session` (its status, its
spend so far, `last_seen_at`, its error, its report's outcome) and read
what it handed back with `read_session_files`; people and outside agents
with `GET /eval-sessions/:id`, which carries `last_seen_at` too.

### What comes back

- **A report**, through the session's `report` tool: a title, the outcome
  first, each finding with a short headline and what it rests on, the
  eval's design and why it measures what the brief asks, scorecards, what
  remains open, what the commits change, and the files the findings rest
  on (`evidence_files`). A session that ended without one is asked once to
  give it.
- **The files the findings rest on**, read by the runner from the checkout
  when the session ends (`eval-session/report-files.mjs`): each named path
  inside it that is a text file, at most 20 files, 100,000 characters each
  and 400,000 in all, a file past a limit cut short or left out with the
  reason. The session is told these limits in the tool. They are filed with
  the report so that the evidence is in the source a Steward weighs
  (constitution §IV.1); the rest of the branch is read a file at a time
  (below). The limits are on what one
  source holds (`REPORT_FILE_LIMITS` in `src/services/session-report-text.ts`
  says why); the session's record (`GET /eval-sessions/:id`) lists the
  files by path, and their text is in the report.
- **Code changes**, as a branch a person reviews and merges. The container
  never holds a GitHub credential: it hands back `git format-patch` output
  against its checkout. The worker reads the checkout's commit from
  `EVAL_SESSION_SOURCE_REPO` (the repository the deployment was built
  from, `minerval-ai/minerval` by default), puts its tree in the private
  `EVAL_SESSION_REPO` as a child of that repository's main, applies the
  patches on it, and pushes. Only that tree goes, none of the source's
  history, and the private repository's own `.github/workflows` are kept as
  they are: GitHub lets no token without its workflows permission change
  them, and none of the source's belongs there (Deploy runs on a push). The
  worker is the only writer, so the branch is always under the configured
  prefix.
- **Reading the branch.** `GET /eval-sessions/:id/files?path=` (MCP
  `read_eval_session_files`; the agents' `read_session_files`) serves the
  branch at the commit the worker pushed, through the deployment's GitHub
  credential: a directory's entries, or a file's text in windows
  (`offset`, `max_chars`, as a source is read), a file that is not text by
  its size and kind only. It is open to whoever reads the session's label,
  as the report is; nothing else of the repository is served, and nothing
  is written (`src/services/session-files.ts`).
- **The transcript**: the session's Claude Code JSONL files, gzipped, kept
  on the row. The run log has every model call; the shell commands and
  edits are only in the transcript.

## Its network

Held to the gateway (`EVAL_SESSION_EGRESS=allowlist`, the default), a
session's container reaches nothing outside but the gateway. Its HTTP and
HTTPS go through the gateway as a proxy (`HTTPS_PROXY` and `HTTP_PROXY`,
set for npm, pip, git, curl, Claude Code and Node). The gateway answers
`CONNECT` with the session's token by opening a tunnel to port 443, and a
plain HTTP request by forwarding it to port 80, of a host the session may
reach that resolves to public addresses. Anything else is refused with the
reason.

A session may reach what the deployment's own agents may fetch from, so
that the copy of Minerval it runs reads sources as the deployment does,
and the package registries (`sessionHosts` in
`src/workers/eval-session-executor.ts`):

- where the deployment holds its agents' fetches to a list
  (`fetches.allowlist`, in force by default where it holds material at a
  label other than `public`; [egress.md](egress.md)), the hosts on that list
  and on `EVAL_SESSION_ALLOWED_HOSTS` (the npm and Python registries unless
  more are listed);
- where it does not, as on the public graph, any public host.

The container's network resolves no outside name, so the gateway resolves
each one, and the copy's fetches leave the name to it: the copy is given
`FETCH_PROXY_CHECKS_ADDRESSES=true` (`url-guard.ts`,
`sentThroughCheckingProxy`), and the gateway refuses a host that resolves
to an address that is not public, as the copy's own check would. The copy
still holds its fetches to the deployment's list where the list is in force,
since its settings are the deployment's. The session is told where it may
reach and why in its brief, and the hosts it asked for, opened and refused,
are on its run's last step. What it may reach is asked again at each
request, so a change an administrator makes is in force at once.

What holds the container to the gateway is its network, and two checks
make sure it is so before the session is given anything:

- **The launcher's**, before a container starts. Docker: the session's
  network (`EVAL_SESSION_DOCKER_NETWORK`) must be set and made with
  `--internal`. ECS: the task must have no public address
  (`EVAL_SESSION_ECS_PUBLIC_IP=false`). A session that fails it closes
  `failed`, with the reason and how to set the network up, and nothing is
  started.
- **The container's**, before it asks for anything. The runner tries to
  open connections to public addresses and to a registry without the
  gateway, and reports what it reached (`POST /session/egress-probe`).
  Until it reports that it reached nothing, the gateway refuses it the
  brief, the checkout, the graph and model calls. A container that reached
  something is stopped and the session closes `failed`, having been told
  nothing.

Setting the network up:

- **Docker.** `docker network create --internal minerval_eval`; run the
  worker on that network as well as one with a route out, and set
  `EVAL_SESSION_DOCKER_NETWORK=minerval_eval` and `EVAL_GATEWAY_URL` to the
  worker's name on it (`http://worker-eval:8790`). The worker must run in a
  container for this: a container on an internal network cannot reach the
  host.
- **AWS.** The eval session stack does it: by default
  (`-c evalSessionEgress=allowlist`) it places sessions in the isolated
  subnets with no public address, and their security group reaches the
  gateway's port and the VPC endpoints their image and logs come through
  (the Lean checker stack's), and no CIDR.

`EVAL_SESSION_EGRESS=open` runs sessions as before the list existed: the
container's network is whatever the launcher gives it, and the stack's
`-c evalSessionEgress=open` gives it public subnets, a public address and
HTTPS to anywhere. [egress.md](egress.md) says what the list does not
close.

## The gateway

The gateway runs in the worker's process, because a run is a context of
the process that opened it and the worker holds the session's run open for
the hours it lasts. It speaks enough of the Messages API for Claude Code:
`POST /v1/messages` (streamed or not, with the client's `anthropic-beta`
ids passed on) and `POST /v1/messages/count_tokens`. A token that names no
live session is refused, and once the session's spend reaches its budget
every model call is refused with a message saying so.

Each call goes through `relayMessages`, the seventh function of the LLM
seam: the same door as every other call (the logged-run guard, the
provider allowed and cleared for the run's label, the model priced), so
"no model call outside a run" (docs/run-log.md) holds without an
exception. The session itself runs on a Claude model, since it is a Claude
Code session.

The copy of Minerval a session runs calls its other providers through the
gateway too, each on the API Minerval's own adapter for it speaks:
`POST /openai/v1/responses` for OpenAI, `POST /openrouter/v1/chat/completions`
for OpenRouter, and `POST /endpoints/<name>/v1/chat/completions` for each
endpoint the deployment declares (`MODEL_ENDPOINTS`). Each goes through
`relayOpenAiDialect`, the eighth function of the seam, by the same door:
the request's model must route to the provider the path names, the provider
is allowed and cleared for the session's label, and the call is metered on
the session's budget and recorded on its run. The request is sent as the
copy wrote it, but for the deployment's own terms with each provider:
`store: false` for OpenAI, and for OpenRouter usage reported and only hosts
that do not train on prompts (`data_collection: deny`). An endpoint's call is
priced from its declared rates, and refused when it reports no token counts,
as every call to one is. These calls are not streamed, since Minerval's own
adapters never stream them. Embeddings go through the gateway too, at
`POST /openai/v1/embeddings`, for the deployment's one embedding model
(`text-embedding-3-small` at 1536 dimensions; any other is refused, since
every vector in a graph must come from one model), cleared for the
session's label. They are not charged to the budget, as they are charged
nowhere in Minerval: they cost too little to count. Without them the copy
would search and match by keywords alone, and an eval of the Matcher would
measure a weaker system than a deployment runs.

The session's start tells the runner which of these the deployment has: a
provider it holds a key for, and its endpoints with their rates. The runner
points the copy's adapters at the gateway for each, with the session's token
as the key (`eval-session/copy-env.mjs`: `OPENAI_BASE_URL`,
`OPENROUTER_BASE_URL`, and `MODEL_ENDPOINTS` naming each endpoint at its
route), and the brief names them.

## The copy runs as the deployment does

An eval measures the deployment only as far as the copy behaves like it, so
the copy starts as the deployment runs and the session changes only what
its eval is about.

- **Its settings.** The session's start carries every setting the
  deployment has set, as its environment variable holds it: from the
  machine's environment or config file, or set by the administrators in the
  app (`relayedProviders` in `src/workers/eval-session-executor.ts`), and
  the model each role runs on. No secret is among them, and of the
  machine's settings only those that decide what the deployment does
  (`ENVIRONMENT`, `PROVIDER_LABELS`, `READS`, the members' and published
  labels, the support limits, the sign-in time, the webhook hosts), not
  facts about its machine. The runner writes them into the copy's `.env`
  (`copyEnv` in `eval-session/copy-env.mjs`), then what is the copy's own (its
  database, unencrypted in the container; the key its API takes; read-only
  SQL's two login roles and the cleared role's password, each made fresh),
  then the gateway for every provider. A setting the deployment left unset
  takes the checkout's default, as it would on the deployment running that
  commit. The copy runs as production unless the deployment says otherwise.
- **Its database.** Before the session begins, the runner installs the
  copy's dependencies, loads the deployment's graph where the commission
  asked for it (see "Its data"), and runs `scripts/prepare-database.ts`, the steps the
  API's own start takes (`src/db/prepare-database.ts`): migrations and
  read-only SQL's roles in production, a members-only deployment's label
  split, and the enforcement step. If a step fails, the brief says which
  and what it printed, and the session finishes it.
- **Its outside services.** Where the deployment has Elicit, Pangram or the
  Lean checker (with mathematics on), the gateway relays the copy's calls
  to them at `/services/<name>` (`src/services/eval-services.ts`): the copy's
  address for each is the gateway's route and its key the session's token,
  and the gateway sends the call on to the deployment's own address with the
  deployment's own credential. Each call is made in the session's run, so
  Elicit and Pangram are held to the session's label, and charged to the
  session's budget as the deployment charges its runs: Elicit per tool
  call, Pangram per word sent, the Lean checker from its own record of the
  time a check took, once per check. A service the deployment does not
  have is not offered, and the copy goes without it as the deployment does.
- **Its prices.** The session's start carries the price catalog the
  deployment meters at (`platform_flags.model_prices`,
  `src/services/model-price-service.ts`), and the runner stores it in the
  copy's database, so the copy's spend lines and cost rows are priced as
  the deployment's are, not at the snapshot the checkout shipped with.
- **The brief** says that the copy is set this way, lists the models, and
  asks the session to change a setting only where its eval is about it and
  to say in its report what it changed.

What the run log keeps of a call is what is new since the session's last
call in the same conversation (a conversation is known by its system prompt
and first message): each request repeats the whole conversation, and
keeping each one whole would store a long session's history once per call.
The response is kept whole. `eval_session` is in `TRACE_ALWAYS_AGENTS` by
default, so the run is logged whatever `TRACE_LEVEL` says.

## Its data

A session starts, by default, from the deployment's own graph, so an eval
of how Minerval handles a claim measures it on the claims, sources,
assessments and edges the deployment holds, not on a cluster built for the
test.

- **What is read.** The worker reads every table in one read-only snapshot,
  in the session's run and at its label (`exportGraphData` in
  `src/services/eval-data.ts`), so a row the label does not read is not in
  it, and streams the rows to the container (`GET /session/data`, gzipped
  JSON lines ending with each table's count).
- **What is left out.** `src/services/eval-data.ts` decides every table,
  each with its reason, and a test fails when a table is added without a
  decision. Left out are credentials and keys, sign-ins, invitations, the
  deployment's own settings, its connections, email, payments, event
  deliveries, and people's own conversations with the Assistant and
  support. People's accounts come as stubs: their roles, balances and
  ledger stay, their names, emails, avatars and sign-in identities do not.
  An account that had a sign-in identity gets `eval:<its id>` in its place,
  so the session can act as any account in the copy's API with
  `x-acting-user: eval:<id>`; the brief names the commissioner's.
  The run log's steps (`agent_steps`, `agent_sessions`) come only with
  `run_logs`.
- **How it is loaded.** The runner builds the copy's database at the
  deployment's own schema from the deployment's migrations
  (`GET /session/migrations`), loads the rows into it with foreign keys and
  triggers held (`eval-session/copy-data.mjs`), labels first and then the
  step that gives each label its own current judgment (as the deployment's
  indexes do when it has more than one label), all in one transaction, so a
  failed load leaves nothing half loaded. It moves each sequence past
  the largest value it gave out, and then runs the checkout's
  `prepare-database`, whose newer migrations upgrade the data as they would
  upgrade the deployment.
- **Where it may go.** A session can commit anything it holds, and its
  branch is pushed to `EVAL_SESSION_REPO`. So a graph that not everyone may
  read (any but an open label on a deployment anyone reads; accounts and the
ledger come whatever the label) is copied only
  when GitHub says that repository is private; otherwise the session fails
  at its start, before anything is spent, saying so
  (`graphCopyRefused` in `src/workers/eval-session-executor.ts`).
- **The brief** says what was loaded (the label, the row counts, what was
  left out), or what failed and what the export held, for the session to
  finish. The counts are also in `/work/data/counts.json`.

On the private deployment the run log's steps are 355 MB of its 779 MB
database (measured December 2026), and the rest, mostly sources and their
segments, is what a session copies by default. The export holds one
read-only transaction open while it streams.

## Through the graph

Questions about Minerval become claims in the deployment's graph: "On the
lableak cluster the Matcher joins paraphrases to their existing claim at
least 90% of the time." A session commissioned with such claims in
`claim_ids` is told them, and when it reports, its report is filed as a
source (at `/eval-sessions/:id/report` on the deployment's API) and each
claim's inbox gets a message pointing its Steward to it.

The source is a markdown document (`src/services/session-report-text.ts`),
so the segmenter divides it by its headings: Outcome, Findings (one
heading per finding, its headline), How it was measured, Scores, What
remains open, What the commits change, Files the findings rest on (each
file whole, a markdown file as markdown and any other fenced), and About
this session (its spend, model, commissioner, branch and run, the
deployment's record rather than the session's words). Its title is the
session's own, or the brief's first sentence cut at a word. Delivered to
an agent's or a mandate's inbox, the same text names the files instead of
carrying them. The graph's
ordinary machinery then judges whether the eval is any good, whether the
result counts, and where it is still disputed. A session that ended without
a report files nothing.

## The graph

A session reads the graph as the Researcher does: as an agent, in its own
run. The gateway serves it an MCP server at `/mcp`, which the runner gives
Claude Code with the session's token, offering the Researcher's read tools
(`src/services/eval-graph-tools.ts`): the graph's nodes, assessments,
decompositions, sources and requests, read-only SQL over the public views,
and `raise_issue`. Every call runs inside the session's run, at its label,
and is recorded as a step of that run; what a call costs (read-only SQL's
database time) is charged to the session's budget. Nothing acts as a
person, and the session writes nothing to the graph directly: its report is
what reaches the graph, filed as a source as above. Who commissioned it
makes no difference to what it can read.

## Setting it up

1. Build the image: `docker build -t minerval-eval-session eval-session/`.
2. Run the worker with `EVAL_SESSIONS_ENABLED=true` and the settings below.
   `EVAL_SESSION_REPO` has no default, and sessions cannot be turned on
   without it: name a private copy of Minerval's repository, and give the
   worker a GitHub credential that can push to it (the GitHub App's, or
   `GITHUB_TOKEN`).
3. Docker (`EVAL_SESSION_LAUNCHER=docker`). A deployment from the
   Compose package runs the worker from `deploy/eval-sessions.yml` or
   `deploy/eval-sessions-remote.yml`, which set what follows
   ([self-hosting.md](self-hosting.md), "Eval sessions"). Otherwise: the worker needs the Docker CLI
   and socket; `EVAL_GATEWAY_URL` is where a container reaches the worker,
   and `EVAL_SESSION_DOCKER_NETWORK` the network the containers join. Held
   to the list, that network is an internal one the worker also joins
   ("Its network"); open, `http://host.docker.internal:8790` reaches a
   worker on the host.
   A container may use 8 GB of memory and 2 CPUs, the Fargate task's size,
   unless `EVAL_SESSION_DOCKER_MEMORY` and `EVAL_SESSION_DOCKER_CPUS` say
   otherwise; the brief tells the session what it has.
4. AWS (`EVAL_SESSION_LAUNCHER=ecs`): `cdk deploy -c evalSessions=true -c
   evalSessionsEnabled=true` deploys the worker with a private name for the
   gateway and the session's task definition, and sets the
   `EVAL_SESSION_ECS_*` settings for it. The worker is given the
   deployment's settings as the API is (`infra/lib/deployment-settings.ts`),
   so what it tells a session of the models its roles run on is what
   production runs.

docs/settings.md lists every `eval_sessions.*` setting.

## What is not built

- **Files beyond the database.** A session's copy gets the deployment's
  graph but not its file sets or the sandbox's files.
- **A cost series.** cost_sheet does not name `eval_session` among its
  kinds of work. A line for it appears once a session has finished in the
  last 30 days; until then agents price sessions from the costing skill's
  guidance alone.
- **A page in the web app.** Sessions are followed over the API and MCP.

These are designed in #1318.
