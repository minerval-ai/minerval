---
security: false
settings:
  added:
    - key: accounts.support_act_max_owls
      note: "The most owls one supporter's correction may return (SUPPORT_ACT_MAX_OWLS). Starts at 25; a larger correction takes the operator key. Set on the machine."
    - key: accounts.support_day_max_owls
      note: "The most owls one supporter may return in a rolling 24 hours (SUPPORT_DAY_MAX_OWLS). Starts at 100. Set on the machine."
    - key: releases.check
      note: "Whether the deployment reads the list of releases from the public graph: \"daily\", the starting value, or \"never\" where it must reach nothing outside."
    - key: releases.url
      note: "Where the list of releases is read from. The starting value is the public graph's API."
    - key: build.version
      note: "The version an image was built as (MINERVAL_VERSION). Set when the image is built, never by hand; an image knows its version without it."
    - key: build.commit
      note: "The commit an image was built from (MINERVAL_COMMIT). Set when the image is built. GIT_SHA, its older name, is still read."
    - key: accounts.members_label
      note: "The name of the label for the organization's own material that every member reads (MEMBERS_LABEL). Leave it unset unless the deployment had already defined a label named members."
    - key: accounts.published_label
      note: "The name of the label for what the organization released outside (PUBLISHED_LABEL). Leave it unset unless the deployment had already defined a label named published."
    - key: limits.event_webhooks_per_account
      note: "How many webhook subscriptions to events an account may hold at once (EVENT_WEBHOOK_MAX_PER_ACCOUNT). Starts at 20."
    - key: hosting.webhook_allowed_hosts
      note: "Hosts a webhook may deliver to although their addresses are not public (EVENT_WEBHOOK_ALLOWED_HOSTS): a receiver on the deployment's own network. Set on the machine. Empty, the starting value, reaches public addresses only."
    - key: model_providers.allowed
      note: "The model providers the deployment may call at all (MODEL_PROVIDERS_ALLOWED). Empty, the starting value, allows every one."
    - key: model_providers.bedrock_region
      note: "The region for Claude on Amazon Bedrock (BEDROCK_REGION). Needed only where a role's model is a bedrock: one."
    - key: model_providers.vertex_region
      note: "The region for Claude on Google Vertex (VERTEX_REGION). Needed only where a role's model is a vertex: one."
    - key: model_providers.vertex_project_id
      note: "The Google Cloud project for Claude on Vertex (VERTEX_PROJECT_ID)."
    - key: model_providers.bedrock_api_key
      note: "A Bedrock API key (AWS_BEARER_TOKEN_BEDROCK), used in place of the machine's AWS credentials. A secret: given on Settings or in the environment."
    - key: eval_sessions.enabled
      note: "Whether the eval session worker launches commissioned Claude Code sessions (EVAL_SESSIONS_ENABLED). Off, the starting value: nothing launches a container until someone chooses it."
    - key: eval_sessions.model
      note: "The Claude model an eval session runs on unless its commission names another (EVAL_SESSION_MODEL). Starts at Opus 5.5."
    - key: eval_sessions.hour_cost_micro_usd
      note: "What an hour of an eval session's container is charged to its budget, in millionths of a dollar (EVAL_SESSION_HOUR_COST_MICRO_USD). Starts at 250000."
    - key: eval_sessions.repo
      note: "The repository an eval session checks out and its branch is pushed to (EVAL_SESSION_REPO). Starts at minerval-ai/minerval."
    - key: eval_sessions.branch_prefix
      note: "The prefix of an eval session's branch (EVAL_SESSION_BRANCH_PREFIX). Starts at eval/."
    - key: eval_sessions.launcher
      note: "How eval sessions are started, ecs or docker (EVAL_SESSION_LAUNCHER). Set on the machine; starts at docker."
    - key: eval_sessions.image
      note: "The eval session image (EVAL_SESSION_IMAGE), built from eval-session/. Set on the machine."
    - key: eval_sessions.gateway_port
      note: "The port the eval session worker's model gateway listens on (EVAL_GATEWAY_PORT). Starts at 8790."
    - key: eval_sessions.gateway_url
      note: "The address a session's container reaches the gateway at (EVAL_GATEWAY_URL). Set on the machine."
    - key: eval_sessions.ecs_cluster
      note: "The ECS cluster eval sessions run in, for the ecs launcher (EVAL_SESSION_ECS_CLUSTER)."
    - key: eval_sessions.ecs_task_definition
      note: "The task definition a session's task starts from, for the ecs launcher (EVAL_SESSION_ECS_TASK_DEFINITION)."
    - key: eval_sessions.ecs_subnets
      note: "The subnets a session's task is placed in, for the ecs launcher (EVAL_SESSION_ECS_SUBNETS)."
    - key: eval_sessions.ecs_security_groups
      note: "The security groups a session's task is placed in, for the ecs launcher (EVAL_SESSION_ECS_SECURITY_GROUPS)."
    - key: eval_sessions.ecs_public_ip
      note: "Whether a session's task gets a public address, where its subnets have no NAT (EVAL_SESSION_ECS_PUBLIC_IP). Starts false."
    - key: eval_sessions.docker_network
      note: "The Docker network a session's container joins, for the docker launcher (EVAL_SESSION_DOCKER_NETWORK)."
    - key: eval_sessions.egress
      note: "Whether an eval session's container reaches only the hosts on the list, through the gateway (EVAL_SESSION_EGRESS). Starts at allowlist: a session whose container could reach anything else is not started, or is stopped before it is told its brief. open gives it whatever its network reaches."
    - key: eval_sessions.allowed_hosts
      note: "The hosts the gateway tunnels a session's container to (EVAL_SESSION_ALLOWED_HOSTS). Starts at the npm and Python package registries."
    - key: fetches.allowlist
      note: "Whether an agent's fetches are held to the list of hosts (FETCH_ALLOWLIST): auto, the starting value, holds them where the deployment holds material at a label other than public; on and off say so either way."
    - key: fetches.allowed_hosts
      note: "The hosts an agent's fetches may go to where the list is in force (FETCH_ALLOWED_HOSTS). Starts at a list of scholarly, reference and official hosts (src/egress-lists.ts); set to nothing, no host."
  retired:
    - key: models.extractor_fallback
      replaced_by: "nothing: a model's refusal is no longer retried on another model, and the Extractor's refusal is shown as one"
      note: "EXTRACTOR_FALLBACK_MODEL is read by nothing. Delete it from .env or api.env; a config file that still holds models.extractor_fallback is read, with a warning."
  defaults_changed:
    - key: processing.trace_always_agents
      from: "math_solver"
      to: "math_solver,eval_session"
      why: "An eval session's run is the record of every model call it made, so it is logged whatever TRACE_LEVEL says. A deployment that set TRACE_ALWAYS_AGENTS itself keeps its own list."
operator_steps: []
---

## What is new

**Settings an administrator changes in the app.** The settings that are choices about how a deployment works (which model serves each role, what is switched on, what a run may spend, the outside services) no longer need a shell on the machine. An administrator changes them on the Settings page, over the API or over MCP; each change is checked before it is saved, logged with who made it and why, and most are in force within seconds. A setting whoever runs the machine has put in the environment or the config file is fixed there, as before, and the page says so. What stays on the machine is the database, the trust root and the facts about the machine itself. [docs/settings.md](../docs/settings.md) has the whole of it.

**Keys given in the app.** The model providers' keys, Elicit's, Pangram's, Stripe's and the GitHub App's can be given on the Settings page, where they are sealed under `CREDENTIAL_ENCRYPTION_KEY` and never shown again. The environment variable of the same name still fixes each where it is set.

**A deployment can be set up without a shell.** Once whoever runs the machine has started it, the first person to sign in becomes the first administrator by giving the one-time code the API prints in its log, and names the organization and chooses the models on Health's first day. `FIRST_ADMINISTRATOR` still works for a scripted install.

**Versions.** Every build of Minerval now says what it is: at `GET /setup/version`, in the web app's footer and in the sandbox's health answer. Health says which version the deployment runs, what it ran before, and what changed between the two. An upgrade checks out a tag, not `main`. [docs/releases.md](../docs/releases.md) has the whole of it.

**New checks.** `version` fails when the API, the web app and the sandbox were not built from one version. `unknown_settings` names environment variables that look like settings and are read by nothing, with the nearest name, and retired settings that are still set. `settings` says whether what was set in the app is in force. `models_chosen` fails in production while a load-bearing role's model is nobody's choice. `releases` says whether the deployment learns of new releases.

**An accepted contribution gets its pass.** A challenge or other contribution the Contribution Reviewer admitted used to wait in its node's inbox until something else paid for a pass, which could be never. Now a contribution that asks for a fresh pass can pay for it when it is made (`assess`, by default whenever the contributor's balance covers the assessment cap, refunded on rejection), and the node is reassessed at once when it is accepted. A free one's pass is put to the General mandate's officers on acceptance, as a consistency flag is. [docs/accounts.md](../docs/accounts.md), "Contributing to a node", has the whole of it. A contributor with owls is now charged up to the assessment cap by default on these contributions; the claim page's form and the API say so, and `assess: false` turns it off.

**Artifacts are proposed like every other node.** A list or a safety case proposed from outside used to be minted at once, with no review, and the charge for its first pass was never settled. Now `POST /claims/propose-artifact` (MCP `propose_artifact`) replaces `POST /claims/propose-list` and `POST /claims/propose-case` (`propose_list`, `propose_safety_case`), which are gone. The proposal is reviewed by the Contribution Reviewer, the Matcher decides whether the graph already holds an artifact with the same specification, and its first pass is paid and settled as a proposed claim's is. The parts of a list's or a case's structure are optional on a proposal, and the artifact's Steward writes out what the proposer leaves out. A mandate's Grantmaker can now plan an artifact as it plans a claim. A caller of the two old tools moves to `propose_artifact` with `subtype` `list` or `safety_case`. [docs/artifacts.md](../docs/artifacts.md) has the whole of it.

**Connecting Claude.ai or another hosted client to a private deployment works again.** On a members-only deployment that holds material at more than one label, approving a connector on the consent page always failed with "Approval failed; try again.": the API wants the label the connector's tokens work at, and the page never asked. It now asks, and a refusal says what was wrong. [docs/mcp.md](../docs/mcp.md), "Connecting from Claude.ai / Cowork".
**Ask the public graph from inside.** On a private deployment connected to minerval.ai, a member who may act on the public graph can now ask the public graph's own Assistant, as the organization: on Ask, a new conversation offers "The public graph" beside the labels. The organization pays for it from its public owls, against the allowance an admin set on the deployment's spend there. What the person writes is sent as written and nothing in the deployment goes with it. Whatever the Assistant there would do in the organization's name waits on a card the person presses here, and every message and press is on the public graph's Overview, in the log of acts. The deployment's own Assistant may point to it, but never writes to it. The public graph's side is in this release too, so it works once minerval.ai runs it. [docs/outward-acts.md](../docs/outward-acts.md), "Asking the public Assistant", has the whole of it.
**Claims filtered by label.** On a deployment that holds material at more than one label, the Claims page has a Label filter beside Kind, Showing and Importance, and each result shows the label it is filed at. `GET /claims` and `GET /claims/search/:query` take `at_label`, and MCP's `search_claims` and `list_claims` take it too; every result carries its `label`. A label the reader does not read matches nothing.

**A deployment makes its own publishing key.** Publishing a page outside used to need `PUBLISH_SIGNING_KEY` set on the machine, and a deployment without one found out only when registering failed. Now, where it is unset, the deployment makes its own key the first time an administrator registers it as a publisher on the public graph (the Public graph page says "No key yet", and its button makes the key and registers it). The key is kept in the database, where no route returns it and nothing in the app replaces it; it is in the database's backups. A `PUBLISH_SIGNING_KEY` set on the machine still wins, so a deployment that has one changes nothing. The preflight's `publishing` check now counts the answer to where the deployment runs given when connecting, and lists the key as a thing to do on Health where the deployment is connected with `publish` and has none. [docs/published-pages.md](../docs/published-pages.md), "The key".
**Eval sessions: Minerval evaluating itself.** A person, or an agent from its budget, can commission a Claude Code session that designs and runs evals of Minerval: it gets a checkout of the code at a chosen commit, a Postgres of its own and a budget it is told up front, can change prompts and code, run the pipeline, score and compare, and hands back a report, a branch with its changes for a person to merge, and its whole transcript. Its model calls go through a gateway in the new eval session worker (`npm run worker:eval`), which charges them, and the container's hours, to the session's budget and keeps every call on the session's run. A session commissioned on claims about Minerval has its report filed as a source on them. Off by default (`EVAL_SESSIONS_ENABLED`). `POST /eval-sessions` (MCP `commission_eval_session`) and its siblings, and `commission` kind `eval_session` for agents. [docs/eval-sessions.md](../docs/eval-sessions.md) has the whole of it.
**Where agents' requests may go.** On a deployment that holds material at a label other than `public`, every page, document, feed or file an agent's run fetches is now held to a list of hosts, redirects included, and a run with a tool that takes an address is told the list and why in its first message. The list starts with the hosts research reads most (resolvers and indexes, preprint servers, the large publishers, reference works, official statistics), and administrators change it on the Settings page (`fetches.allowed_hosts`) or turn it off (`fetches.allowlist` = `off`). On the public graph it is off unless set `on`. It is independent of `private_runs.fetches`: that rule says which addresses a run may use, this one where they may lead. An eval session's container is held the same way: its only way out is the gateway, which tunnels to the package registries unless more hosts are listed (`eval_sessions.allowed_hosts`); a session whose container could reach anything else is not started, and the AWS stack now places sessions in the isolated subnets with no public address. `EVAL_SESSION_EGRESS=open` gives back the open network. [docs/egress.md](../docs/egress.md) has the whole of it.
**Signing in with a second provider.** Someone who signed in with GitHub and then tries Google with the same address used to get a session with no account behind it, and an account page that said "Unknown acting user (not provisioned)". Now the second provider opens the same account where both providers have vouched for the address; otherwise the sign-in is turned back to the sign-in page, which says which provider to use. An account made before this release is joined once it has signed in its own way again. A members-only deployment joins no second provider, so that a single sign-on's groups are never kept by a sign-in that does not carry them. [docs/accounts.md](../docs/accounts.md), "Signing in more than one way".

**Granting to an email domain.** On a members-only deployment an administrator can now grant a permission to everyone who signs in with a verified address at a domain, such as `read` at the members' label to everyone at `example.com`, on People's Grant access or with `email_domain` on `POST /permissions/grants`. Google counts only a Google Workspace account at that domain, the deployment's own single sign-on counts an address it marks verified, and GitHub never counts. It is matched exactly (not subdomains) and lapses with the sign-in, as a group does. A person who signs in and holds nothing is told which domains are let in. [docs/accounts.md](../docs/accounts.md), "Granting to an email domain".

**A published page is the organization's own, whatever the public graph holds.** A page released outside used to leave the deployment only once the public graph held its node: a node that existed only in the deployment had first to be proposed there and admitted, and its page went nowhere until then. Now its page is published at once, as the organization's own, on its publisher's record on the public graph, and submitted to no node; proposing the node is a choice, which, once the public graph admits it, submits the same page to the node it became. A page whose submission the public graph's review does not admit stays published, and its later versions are still kept. Every published page has a page of its own on the public graph's site (`/published/:id`), listed at `/published`, marked first as its publisher's assessment and not the public graph's; a page of a node the public graph does not hold takes a challenge on the page alone, which comes back to the deployment as any challenge through a page does. The Outbox links each page to its address on the public graph. Packages are now built in format `minerval-published-page/3`, which a public graph running an earlier release refuses; minerval.ai runs this release before deployments do. Constitution §VIII.6 and §VIII.7 say what holds now. [docs/published-pages.md](../docs/published-pages.md) has the whole of it.

**A correspondent's feed reads properly in a feed reader.** `/correspondents/:id/feed` now names the correspondent as its author (feed validators rejected it without one), links each entry to the output's page on the site instead of the API, and carries the body as HTML instead of raw Markdown, with the update's summary where it has one.

**The constitution is reorganized and renumbered.** Its sections are now grouped into eight Parts and numbered within their Part: §II.1 for what a claim is, §VI.2 for importance, §VII.3 for instruments. The text is unchanged apart from where it sits. Commitments that were spread over three Parts lead in Part I, and every kind of node is in Part II. Old sections 2, 3 and 19 are each split across several new sections. `constitution-concordance.json` maps every old section, Part and heading anchor to where its text is now. Links to the constitution page by an old anchor, such as `#4-instances`, still land on the right heading. A stored contribution review that cites an old section number also shows where that section is now. Anyone who cites the constitution by section in their own documents, prompts or agents should update to the new numbers: `npm run constitution:citations` lists the old citations in a checkout, and `-- --write` rewrites them.

**Support for the people who use the graph.** A new permission, `support`, lets the people who run a deployment help one of its users: find the account by email, sign-in identity, id or an API key's prefix, read its owls, purchases, paid work, keys and contributions, and act on it. A supporter can return owls against a debit on the account's ledger (never a free-standing grant, and never more than is still out on the entry), release a stuck job's escrow, credit a purchase Stripe says was paid, revoke a key or an app's access, and hold an account's spending and contributing. Each act takes a reason, is logged, and is shown to the account on `/account`; corrections are held to `SUPPORT_ACT_MAX_OWLS` and `SUPPORT_DAY_MAX_OWLS`, and a larger one takes the operator key. A person can now ask for help from `/account`, about one item of theirs, and a supporter reads a conversation they wrote only when they ticked that it may be read, while the request is open. The page `/support` counts every act and the owls returned, by month, with no names (`GET /support/record`). On the public graph only the operator key grants `support` (`POST /operator/supporters`); on a members-only deployment administrators grant it like any other permission, and the first administrator holds it. The page is `/support/desk`. It never touches a node, an assessment or a decision. [docs/support.md](../docs/support.md) has the whole of it.

**A reading room for Correspondents.** The site's `/correspondents` lists every correspondent, searched by name, audience or brief, with the latest outputs across all of them and the ones a reader follows. Following needs no account: signed out, follows are kept in the browser, and signing in moves them to the account, where each can be paused, outputs can be saved, and one private feed of all of them can be read in a feed reader. Each correspondent has a page of what it published, every run (including those that published nothing) and what it was asked to do. Every output is shown as one card and one page, whatever its form. The graph's judgment of a node an output quotes carries Minerval's mark, along with what it was when the output was published if it has moved since; everything else is the correspondent's own voice. A correspondent may now have a short `name`, and an update may have a `summary`. New routes `GET /correspondent-updates`, `GET /correspondents/:id/runs`, `PUT`/`DELETE /correspondents/:id/follow`, `GET /correspondents/following` and `PUT`/`DELETE /correspondent-updates/:id/save`, with their MCP tools. [docs/allocation.md](../docs/allocation.md), "Correspondents".

**The Assistant can search the web and read pages.** The Assistant now has `web_search` and `read_page` beside the account's tools, so it can look something up instead of answering from memory. They act on nothing in the graph and run without a card. On a deployment where the web is not cleared for a conversation's label, the Assistant goes without them there, as any run does, and where a conversation reads private material `read_page` follows the rule on addresses. The MCP server does not offer them: an outside agent brings its own. A card pressed while the Assistant was still writing a reply is now reported to it in its next reply; before, it was not told. The administrators' skills and role prompts that the `administrator-skills` skill names are now served over MCP (`minerval://skills/administrator-skills/skills/search.md` and the rest) and to the Assistant's `load_skill`. [docs/accounts.md](../docs/accounts.md), "The Assistant".
**Reading tools for callers.** Tools the graph's own agents use are now on the API and over MCP for any account: `check_doi` and `recent_retractions` (`GET /retractions/doi`, `GET /retractions/recent`), which read the Crossref record of retractions and corrections; `read_arxiv_source` (`GET /arxiv/source`), which reads the TeX and data files arXiv holds for a paper; and `cost_sheet` (`GET /costs`), the price list the agents budget from. These are free. Where mathematics is on, `lean_search` and `lean_elaborate` (`POST /lean/search`, `POST /lean/elaborate`) search Mathlib and type-check a draft statement at the platform's pin, charged to the caller's owls from the checker's time, a few cents a call. On a deployment that has not cleared the open web for a label, the Crossref and arXiv tools fetch nothing there and say so. [docs/mcp.md](../docs/mcp.md), "Reading tools".

**Support can be handed to an agent.** Everything a supporter does on the desk can now be done by an agent holding their credential, over MCP or the API, and the person is told when it was: each support act and reply records how it was made, and one an agent made reads "Rae Okafor (an agent, with an API key)" on the person's page. Every act's answer carries the supporter's ceilings as they stand after it. A new route, `POST /support/help-requests/:id/hand-over` (MCP `support_hand_over_request`), passes a request to a person on the team with a note; the desk lists those under "Handed to a person", and the queue takes `waiting_on` and `handed_over`. The caller skill `supporting-accounts` is the agent's runbook. [docs/support.md](../docs/support.md), "Agents at the desk".

## What an upgrade asks

Nothing beyond the upgrade's own commands. A private deployment's agents will now fetch only from the listed hosts: where they read from a host the starter list leaves out, add it on the Settings page (`fetches.allowed_hosts`), or set `fetches.allowlist` to `off` to keep the open web. Models set in `.env` stay fixed there; take one out of `.env` to choose it in the app instead.
