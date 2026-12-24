# Working notes for Claude

## What Minerval is

It is a mechanism for building and managing common knowledge, for the public and for individuals and organizations. It is for making what is knowable known and legible.

The parts are one system that serves that. Nodes state what can be asked and answered, and link to each other so that a reader can follow what an answer turns on. Agents with judgment assess them, decide what is worth doing next and pay for it from mandates, which is how people direct attention without buying answers. The public graph holds what everyone can know in common; a private graph does the same work for a person or an organization, is full of links to the public graph, and pays for and contributes to work there. Labels and gates govern what crosses between them.

Before building anything, check the design against the whole:

- What becomes known, or more legible, and to whom? If you cannot say, stop.
- Is it a judgment? Then an agent makes it, with the tools it already has, and an owner can say how far it may go or put a person in the loop (§VII.1). A setting that fires on every node is a rule where a judgment belongs.
- Follow one real case from end to end, a private claim page with its links or a mandate spending its budget, and see whether the design helps the agent and the reader there.
- When a rule, a limit or an existing mechanism makes the result absurd, say so and change it. Do not design around it.

## Notes

The constitution (`admin_constitution.md`) is the best source for understanding how Minerval works and what it is about. It is often appropriate to read it, preferably in whole, before design work, and especially before writing a prompt.

Constitutional avoidance. Every agent reads the constitution before its role prompt. Before writing or changing a prompt, a tool description or a constitution passage, read the whole constitution, not the section that seems relevant. In the prompt, don't restate or reinterpret what the constitution says: cite the section, and write only what the role needs beyond it (its job, its tools, how its work is recorded). A paraphrase drifts from the text and the agent then reads two rules. Most of all, don't put a reading into the prompt the constitution does not give; a narrower or looser version of a principle, stated with confidence, is worse than none.

Jackson often takes a few days to get to a PR review, so after opening a PR a check-in or two is plenty. Hourly re-checks over several days are not needed.

Comments and docs in the code describe what was built; they're good evidence of how it works and weaker evidence of what was intended. Most design choices are deliberate, but when something looks wrong from a user's point of view (an admin setting up a deployment, a member using a page), say so plainly and ask, rather than explaining it away.

The same holds for written rules, in this file, in `docs/` and in comments. Many were written by an earlier session, sometimes from an offhand remark taken further than it was meant. A rule records that something was decided, not that it was thought through. Follow it, and never work around it quietly; but where its stated reason does not fit the case in front of you, or following it leaves a user worse off, say so, name the rule and where it is written, and propose how to change it, rather than following it down a wrong path or citing it as settled.

When you edit a prompt, the constitution, a tool description or a doc to drop a rule or a requirement, state what holds now and stop. Don't argue against what was removed ("a single sentence is enough", "X is never required"): the old rule is gone, and an agent reading the new text never saw it.

`docs/` describes what is built. A design that is not built yet goes in a GitHub issue titled "Design: ...", not in a file under `docs/`: issues are where Jackson and others see and manage them. Write the doc when the thing is built, and close the issue with it.

MCP keeps parity with the REST API (docs/mcp.md, "Parity with the REST API"): a route added or renamed gets its line in `src/mcp/route-tools.ts`.

A new MCP tool that is not a read is classified in `src/llm/tools/assistant-tools.ts`, held for the user or running without asking. A page added, moved or removed under `web/app` is matched in `plugin/skills/using-minerval/SKILL.md`.

The caller skills in `plugin/skills/` carry the graph's principles to outside agents and are served over MCP (#620). When you change the constitution, a skill in `skills/`, a role prompt, a tool's name, or how a tool or agent behaves, update them in the same change: run `npx tsx scripts/sync-frontend-content.ts` and read the skills that mention what you changed. See docs/mcp.md, "Keeping them current".

A conflict in `src/db/migrations` is never resolved by hand: merge `origin/main`, leave the conflicts there, and run `npm run db:renumber`. A workflow does the same for open PRs each time main moves (docs/infrastructure.md, "Migration renumbering").

`web/content` is generated by `scripts/sync-frontend-content.ts`. Never edit it or merge it by hand: take either side and run the script.

A new environment variable in `src/config.ts` gets its row in `src/settings-registry.ts`; then run `npx tsx scripts/settings-docs.ts`. It is `live` only if every reader calls `loadConfig()` when it uses the value. It is the administrators' unless docs/settings.md, "What stays on the machine", keeps it there.

A setting added, retired or given a new default gets its line in `releases/next.md`. Write there too anything else a person upgrading should know, and an `operator_steps` line for anything they must do on the machine. `releases/settings.json` and the version are written only by `npm run release:cut` and `npm run version:set` (docs/releases.md).

Read a node's current judgment through the `*_in_force` views (`src/db/schema.ts`), not by filtering on `is_current` by hand: a file under `src` that mentions `is_current` must be listed with its reason in `tests/unit/db/judgment-in-force.test.ts`, which fails until it is.

Call a model only through `src/llm/client.ts`, from inside a run that `withAgent` opened (docs/run-log.md, "No model call outside a run").

The public graph's site is https://minerval.ai and its API is https://api.claimgraph.io.

A model named by family alone ("Opus", "Haiku", "Fable", ...) means the newest of that family: newer models are as a rule better and cheaper. Defaults and pins take the newest unless a written reason says otherwise; check the provider's live model list, not memory.

Before a rule, a limit or a default goes in, work through what it does to the people and agents it falls on in ordinary use: a lookout that has to open a news site, an owner setting up a graph. If it would stop something the product is for, don't make it the default. Put the trade-off to Jackson first, at the top of the PR and not in a table row or a doc, with what breaks and what it protects against. (`fetches.allowlist` kept agents at private labels from opening most of the web, and nobody was told what that cost.)

## Constraints on agents

Agents, like anyone, need to know their affordances and the constraints they work under.

- A tool you add is offered to every one of Minerval's agents unless there is a compelling reason one should not have it, written beside the exclusion. Roles say what each agent is for, not what it may know or do: a tool whose heartland is one role's concerns still belongs to the others, who judge for themselves when it serves.

- Lookouts and Correspondents are meant to be flexible: standing agents that act on what they find within their remit, not watchers confined to a few fixed actions.

- A tool behaves the same whichever agent calls it. Avoid variations of a tool by role: a refusal, a narrower reach or a different result for one agent.

- A tool's description says what the tool does: its inputs, its effects, what it returns, and facts about its behaviour needed to use it correctly. It does not advise when, how or by whom it ought to be used; that judgment is the agent's, in the context of its prompt.

- Every limit an agent works under is stated to it up front, with its running state as it goes (the way the turn counter and the spend line do), and with the reason for it. Never enforce a limit an agent has not been told.
- Prefer money to counts. Where a resource is metered, the run's budget bounds it (docs/allocation.md, "Agents work to a budget they can see"); do not add a per-run or per-day count on top.
- A new hard limit needs a reason money cannot serve (injected text near escrow, a loop that has stopped spending, a caller waiting on the result, human attention nothing prices), written in the comment beside it. Add one thoughtfully, not by reflex.
