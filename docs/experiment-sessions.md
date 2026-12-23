# Experiment sessions: pre-registered experiments on models

An experiment session is a Claude Code session for experiments on models,
launched by Minerval, that designs and runs an experiment, or
replicates a published one, and hands back what it found and the record of
how. It works with Inspect (`inspect_ai`), its published evals
(`inspect_evals`) and Petri (`inspect-petri`), or with code of its own. It
was built for #1351.

It is commissioned as the Researcher and eval sessions are (§VII.3):
funded, briefed, working to a budget it can see, and reporting back. It carries the constitution, and its report is evidence for
the Stewards of the claims it bears on to weigh (§IV.1).

It is not an eval session. Eval sessions evaluate Minerval and need its
code and a copy of the deployment; an experiment session needs neither, and
a deployment can run either without the other. The two share the container
session harness: the gateway, the launcher and the worker loop.

## What it is made of

| part | where |
|---|---|
| The record: commissioning, states, how a report reads | `src/services/experiment-session-service.ts`, table `experiment_sessions` |
| The worker: its `SessionKind`, the pre-registration book, what comes back | `src/workers/experiment-session-executor.ts` (`npm run worker:experiment`) |
| The harness: the ledger, the run, the container and the watch | `src/workers/session-harness.ts` |
| The gateway the session's model calls go through | `src/services/session-gateway.ts`, in the worker's process |
| Starting and stopping containers | `src/services/session-launcher.ts` (`ecs` or `docker`) |
| The session's image and the runner inside it | `experiment-session/` |
| The routes | `src/routes/experiment-sessions.ts` |
| Running the worker on the Compose package | `deploy/experiment-sessions.yml` |

## Commissioning

A person commissions a session with `POST /experiment-sessions` (MCP
`commission_experiment_session`), giving:

- `brief`: what to find out, about which models, and why; the context, and
  what a good answer looks like. It is the session's whole task, and it
  names the models to experiment on.
- `budget_owls`: the whole budget. It leaves the person's balance at once,
  as any commission does, and what the session does not spend comes back
  when it settles.
- `model` (optional): the Claude model the session itself runs on.
  `EXPERIMENT_SESSION_MODEL` when left out. The models it experiments on
  can be any the deployment's providers serve.
- `claim_ids` (optional): claims the experiment bears on. Its report is
  filed as a source on each, with a message in each claim's inbox.

The route starts something new, so the person names its label; the
session's run, its calls to the models under test and the source its report
is filed as are all at that label. The Assistant holds the tool for the
person's press, under "fund".

An agent commissions one from its own budget with `commission` kind
`experiment_session`, where the deployment runs them, on the same terms as
`eval_session` (docs/eval-sessions.md, "Commissioning"): from a run that
serves a node or is funded by a mandate, its report to that node's inbox or
the mandate's and filed as a source on the node. The Grantmaker and its
officers commission one from the mandate's money in the same way.

`GET /experiment-sessions` lists a person's sessions,
`GET /experiment-sessions/:id` shows one (status, spend, pre-registrations,
the models it called, report), `GET /experiment-sessions/:id/report` is the
report as text with its pre-registrations, `GET /experiment-sessions/:id/workspace`
downloads its workspace as a tarball (GitHub's, of its branch at its head),
`GET /experiment-sessions/:id/files` reads it a file at a time, `GET /experiment-sessions/:id/transcript` downloads its
transcript, and `POST /experiment-sessions/:id/cancel` stops it. The
workspace tarball and the transcript are files for a person to download, so
they are not MCP tools; reading the workspace's files is
(`read_experiment_session_files`).

## How a session runs

The session is a row on the ledger, kind `experiment_session`, group
`experiment:<session id>`, and the experiment session worker takes it. The
harness does for it what it does for an eval session (docs/eval-sessions.md,
"How a session runs"): it opens the session's run
(`withAgent("experiment_session")`) under the budget the commission paid,
mints a token, starts the container, charges its hours every 30 seconds
(`experiment_container` usage), and closes and settles the row when the
session hands back its result.

The container is given the gateway's address, the session's id, its token
and whether it is held to the list of hosts (`EXPERIMENT_*`). Held to the
list, the runner (`experiment-session/runner.mjs`) first checks that it can
reach nothing without the gateway. Then it asks the gateway for the session
(the brief, the budget, the claims, the providers it can test, the
constitution), sets up a workspace at `/work/experiment` as a git
repository, and runs Claude Code on the brief through the Agent SDK with
permissions bypassed: no person is watching, and the container is the
boundary.

### Two kinds of model call

- **The session's own**: Claude Code designing, writing code and reading
  results. Its process has `ANTHROPIC_BASE_URL` set to the gateway, and the
  gateway relays these as it relays an eval session's.
- **The experiment's**: the models under test, and any grader, judge or
  auditor model the experiment uses. These go to the gateway's `/test/`
  routes (`/test/v1/messages`, `/test/openai/v1/responses`,
  `/test/openrouter/v1/chat/completions`, `/test/endpoints/<name>/v1/chat/completions`).
  Every shell command Claude Code runs sources `CLAUDE_ENV_FILE`, which
  points the providers' variables there (`ANTHROPIC_BASE_URL`,
  `OPENAI_BASE_URL`, `OPENROUTER_BASE_URL`, `<ENDPOINT>_BASE_URL`, each with
  the token as its key), so Inspect and the providers' SDKs reach them with
  nothing more.

Both are metered on the session's budget and recorded on its run. A call on
the `/test/` routes is recorded with `under_test: true`, the request whole
(not as a delta of a conversation) and the model that served it, and the
worker keeps on the row, by model asked for, how many calls it made and
which models answered (`models_under_test`).

The gateway relays OpenAI's Responses API and the Chat Completions of
OpenRouter and the deployment's endpoints, not OpenAI's Chat Completions;
the session is told to pass Inspect `-M responses_api=true` for an OpenAI
model Inspect would otherwise call through Chat Completions. The
OpenAI-dialect relays are not streamed, and Inspect streams only when
asked.

### Pre-registration

The `/test/` routes are held until the session has pre-registered. The
session posts its plan with its `preregister` tool, which the runner sends
to the gateway (`POST /session/preregistration`): the hypothesis, the
claims it bears on and how each outcome would bear on them, the design, the
models, the analysis, the sample size and stopping rule, and what would
count as a null. Until then a call to a `/test/` route is refused with a
message that says why and how; the session's own calls are not held, so it
can design and pilot on its own model.

Each plan is recorded with its sha256 as a step of the session's run, then
on the row (`preregistrations`), then committed in the workspace under
`preregistration/`. A later plan is an amendment: the gateway refuses one
without `amends`, the reason for the change, and records with each how
many calls under test came before it, so a reader sees what was decided
before the data and what after. Exploration can be pre-registered as
exploratory. The report quotes the first plan, lists every amendment with
its hash and reason, and names the models the experiment called.

This puts §IV.1's "settles how it will analyze the data before it sees the
result" on the record rather than in the session's care. It is not an
approval: nothing is reviewed before the routes open.

### The budget is the one limit

As for eval sessions (docs/eval-sessions.md, "The budget is the one
limit"): the session is told its budget up front, what it pays for (its own
calls, the experiment's calls and its container's hours) and that the
gateway relays nothing once it is spent; it sees its spend after every tool
call, and past 85% is told to commit and report.

One limit is the machine's, and the session is told it up front: what it
hands back must fit in 150 MB compressed, because the gateway reads a
session's result into memory (256 MB with the base64 and the transcript).
If the workspace does not fit, files over 10 MB are left out and the report
names them.

### What comes back

- **A report**, through the session's `report` tool: the outcome first, a
  null as plainly as any other result; what kind of work it was (a new
  experiment, an exact or a modified replication, a reanalysis, or
  exploration); each finding with what it rests on; the design and why it
  measures what the claim asks; every model called, as asked for and as
  served, with its role; effect sizes with intervals; and the deviations
  from the pre-registration; with a title, a short headline for each
  finding, and the files the findings rest on (`evidence_files`). A session
  that ended without one is asked once to give it.
- **The files the findings rest on**, read by the runner from the
  workspace when the session ends, under the limits an eval session's are
  read under ([eval-sessions.md](eval-sessions.md), "What comes back"). They are
  filed with the report, so the evidence is in the source a Steward weighs.
- **The workspace, as a branch**: `/work/experiment`, its code, Inspect's
  logs and its data, committed as the session went (the runner commits
  what is left at the end), is pushed to `experiment/<id>` in
  `experiment_sessions.repo`, its commits as the session made them; the
  row records the branch and its head (`branch`, `head_sha`). The runner
  hands the history back as a git bundle
  (`experiment-session/workspace-bundle.mjs`), after taking out of every
  commit `.github/workflows` (GitHub refuses a push that changes workflows
  without a permission the worker's credential does not have) and any file
  of 95 MB or more (GitHub refuses those). A bundle over 150 MB, more than
  the gateway holds, loses its files over 10 MB too, and if it is still
  over, nothing comes back. What was taken out is named in the report
  (`workspace_left_out`), and a commit it touched is rewritten, so its sha
  differs from the session's. The session is told all this in its brief.
  `GET /experiment-sessions/:id/files?path=` (MCP
  `read_experiment_session_files`; the agents' `read_session_files`) reads
  the branch a file at a time at its head: a directory's entries, or a
  file's text in windows. A session from before branches kept a gzipped
  tarball on its row instead, which both routes still read.
- **The transcript**: the session's Claude Code JSONL files, gzipped.

When the report bears on claims, it is filed as a source on each, at
`<API>/experiment-sessions/<id>/report`, with its pre-registrations,
provenance (the model that designed and ran it, who commissioned it, its
label) and the models it called. It is a markdown document, each field of
the report under its own heading, then the files, the plan it
pre-registered and the session's record
(`src/services/session-report-text.ts`). The Steward weighs it as any source; the
session decides nothing about the claim.

### Who reads what

A session, its report and its workspace are open to whoever may read its
label, as a research run's report is: the workspace is what a replication
starts from. Its branch is in a repository that GitHub's permissions guard,
not the label, so the worker pushes a session's history only where its
label allows: to a private repository, or to any when anyone reads the
deployment and the session works at an open label. Otherwise, or when no
repository is named, the session fails at its start, before anything is
spent, saying so (`experimentRepoRefused` in
`src/workers/experiment-session-executor.ts`). Members read the branch
through the routes above, which read it with the worker's credential. The transcript is its commissioner's, and the mandate funder's
where a mandate commissioned it, as an eval session's is. The session's run
is public at `public` (`src/llm/run-visibility.ts`): its brief, its
pre-registrations and its calls to the models under test are the record its
report is checked against. A session commissioned at another label works
and is read at that label (§VIII.3); what goes beyond the label goes through
the deployment's gate like anything else (§VIII.6).

## Its network

As for eval sessions (docs/eval-sessions.md, "Its network"), with its own
settings: `experiment_sessions.egress` (`allowlist` unless set) and
`experiment_sessions.allowed_hosts`, which starts at the package
registries, Hugging Face (`huggingface.co`, `hf.co`) and GitHub
(`github.com`, `githubusercontent.com`), where `inspect_evals` tasks fetch
their datasets. A session held to the fetch list (docs/egress.md, "Eval
sessions' containers", which says where) reaches that list and its own; one
that is not reaches any public host.

## The image

`experiment-session/Dockerfile`: Python 3.12 (Petri needs it) and Node 22
on Debian bookworm, Claude Code through the Agent SDK, and a virtual
environment at `/opt/venv` with the pinned `experiment-session/requirements.txt`:
`inspect-ai`, `inspect-evals`, `inspect-petri`, the Anthropic and OpenAI
SDKs Inspect calls through, and numpy, pandas, scipy, statsmodels and
matplotlib. A session installs more from the package registries. The
versions are pinned so a report names what it ran.

The container has no Docker, so Inspect's sandbox is `local`: an
`inspect_evals` task that needs a Docker sandbox does not run as written,
and the session is told so. It has no GPU and loads no model weights: models
are called through their providers' APIs.

## Setting it up

1. Build the image: `docker build -t minerval-experiment-session:latest experiment-session`.
2. Run the worker where it can start containers. On the Compose package,
   name `deploy/experiment-sessions.yml` in `COMPOSE_FILE` and set
   `DOCKER_GID` (docs/self-hosting.md, "Experiment sessions"). Elsewhere,
   `npm run worker:experiment` with `EXPERIMENT_SESSION_LAUNCHER`,
   `EXPERIMENT_GATEWAY_URL` and, for docker, an internal
   `EXPERIMENT_SESSION_DOCKER_NETWORK` the worker joins (docs/deployment.md,
   `[experiment_sessions]`).
3. Name the repository a session's branch is pushed to,
   `experiment_sessions.repo` (`EXPERIMENT_SESSION_REPO`), as `owner/name`,
   and give the deployment a GitHub credential that can push to it and
   read it (the GitHub App's, or `GITHUB_TOKEN`). It has no default, and
   sessions cannot be turned on without it. An empty repository will do;
   sessions add branches and nothing else.
4. Turn `experiment_sessions.enabled` on in the app. The worker reads it as
   it starts, and exits when it is off.

## What is not built

- **Compute beyond the container.** GPUs and other remote compute
  (Modal and the like), metered against the session's budget, are not
  built; a session calls models through their providers' APIs only.
- **An AWS stack** like `infra/lib/eval-session-stack.ts`. The `ecs`
  launcher works with a cluster and task definition a deployment makes
  itself; the Compose package runs sessions on its own machine only.
- **Bloom**, which is not published as a package to install.
- **The graph's read tools** in the session, which eval sessions have. An
  experiment session is told the claims it bears on and carries the
  constitution, and reads nothing else of the graph.
- **A Docker sandbox** for `inspect_evals` tasks that need one.
