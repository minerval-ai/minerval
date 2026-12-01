---
security: false
settings:
  added:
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
  retired:
    - key: models.extractor_fallback
      replaced_by: "nothing: a model's refusal is no longer retried on another model, and the Extractor's refusal is shown as one"
      note: "EXTRACTOR_FALLBACK_MODEL is read by nothing. Delete it from .env or api.env; a config file that still holds models.extractor_fallback is read, with a warning."
  defaults_changed: []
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

**A published page is the organization's own, whatever the public graph holds.** A page released outside used to leave the deployment only once the public graph held its node: a node that existed only in the deployment had first to be proposed there and admitted, and its page went nowhere until then. Now its page is published at once, as the organization's own, on its publisher's record on the public graph, and submitted to no node; proposing the node is a choice, which, once the public graph admits it, submits the same page to the node it became. A page whose submission the public graph's review does not admit stays published, and its later versions are still kept. Every published page has a page of its own on the public graph's site (`/published/:id`), listed at `/published`, marked first as its publisher's assessment and not the public graph's; a page of a node the public graph does not hold takes a challenge on the page alone, which comes back to the deployment as any challenge through a page does. The Outbox links each page to its address on the public graph. Packages are now built in format `minerval-published-page/3`, which a public graph running an earlier release refuses; minerval.ai runs this release before deployments do. Constitution §31 and §32 say what holds now. [docs/published-pages.md](../docs/published-pages.md) has the whole of it.

## What an upgrade asks

Nothing beyond the upgrade's own commands. Models set in `.env` stay fixed there; take one out of `.env` to choose it in the app instead.
