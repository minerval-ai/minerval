/**
 * The public graph's settings (docs/settings.md): what this deployment
 * decides, as opposed to where its machines are. Every process that runs
 * Minerval's code for it is given them, so loadConfig() sees the same
 * deployment wherever it runs: the API task and its mirror publisher
 * (api-stack.ts) and the eval session worker (eval-session-stack.ts), which
 * tells a session's copy of Minerval the models its roles run on here.
 *
 * Only settings belong here: rows of src/settings-registry.ts that are not
 * secrets and not facts about one task's machine (its port, the database's
 * address, its queues). Secrets are given by each stack through ECS secrets,
 * each to the tasks that need it. infra/test/deployment-settings.test.ts
 * fails if the eval worker's environment lacks one the API's has.
 *
 * The *_MODEL pins are read from this file's source by
 * scripts/corpus/production-pins.ts (the model guard and the corpus
 * harness's --profile=production), so keep each one a `NAME: "literal"` line.
 */
export const DEPLOYMENT_SETTINGS: Readonly<Record<string, string>> = {
  // Prizes stay off until a version of the prize rules is final: the one
  // in force (2026-09-04) still waits on counsel for its sponsor and
  // disputes terms, and a version letting organizations win is in draft
  // (docs/organizations.md, phase 3). Off, no prize can be posted or
  // claimed, and the prize routes, tools and runner lanes are absent
  // (src/features.ts). Mathematics stays on.
  FEATURES_OFF: "prizes",
  // Private graphs on the public graph (docs/private-graphs.md, "On an
  // open graph"): a signed-in account may make its own graph, and an
  // organization's admin the organization's. Read when the API starts,
  // which wires the routes that take a private label. The web app on
  // Vercel is built with PRIVATE_GRAPHS=on too, set in its project.
  PRIVATE_GRAPHS: "on",
  // OAuth issuer identity for the remote MCP server: must match the
  // public host clients dial, since it's baked into the /.well-known
  // metadata and token endpoint URLs. An eval session's report is filed as
  // a source at an address under it.
  PUBLIC_API_BASE_URL: "https://api.claimgraph.io",
  // Where the API sends users and points claim links — the OAuth consent
  // redirect (/oauth/authorize → /oauth/consent), MCP page_url values,
  // and the extension's claim links — rides the code default
  // (https://minerval.ai). This had been pinned to episteme.wiki while
  // that was the only zone that resolved; with minerval.ai live the pin
  // was leaking the old domain into citations, MCP links, and OAuth
  // (docs/infrastructure.md cutover step 5).
  //
  // Citation URLs (#290/#292/#322) use the permanent w3id form instead —
  // the registered namespace 302s to the claim page, and stays valid
  // across any future domain move.
  CITATION_URL_BASE: "https://w3id.org/minerval/claim",
  // The Steward assesses/decomposes the main claims — use Opus 5.6 there
  // (issue #77). The importance-priority drain means it only ever runs
  // on the top of the queue; the rest stay embedded stubs until budget
  // allows.
  STEWARD_MODEL: "claude-opus-5-6",
  // The solver runs on the frontier tier, Opus 5.6: a multi-hour
  // proof attempt is the long-horizon work that model is for, and the
  // attempt's ceiling bounds the spend. Config refuses production
  // without it (docs/mathematics.md §7.8).
  SOLVER_MODEL: "claude-opus-5-6",
  // The Steward's six money triggers (formalize, formalization_review,
  // prize_claim, prize_claim_voided, prize_window_closed,
  // attempt_completed) run on this tier from the workers that own
  // them, never on STEWARD_MODEL by way of the queue; config refuses
  // production without it (docs/mathematics.md §6.4). Setting it also
  // turns on model tiering: every assess/reassess group carries a
  // 'strong' variant the allocators buy by marginal return. Opus 5.6,
  // the standard pass's model: the variant is high effort and a larger
  // budget on it.
  STEWARD_STRONG_MODEL: "claude-opus-5-6",
  // The researcher (#298): the instrument a Steward or a Grantmaker
  // launches for one bounded investigation, and the runner of document
  // examinations (#507). Its tiers ride the config defaults (Opus 5.6 for
  // the strong and standard ones, GPT-6 Luna through OpenRouter); the daily cap, the
  // per-run ceiling, and the per-pass count are its backstops, and a
  // researcher_paused platform flag halts it without a deploy.
  RESEARCHER_ENABLED: "true",
  // The other load-bearing governance agents: the Curator adjudicates
  // merges/splits and the Audit Agent polices the governance system,
  // both on Opus 5.6. The Dispute Arbitrator resolves escalations and
  // appeals, the last word on a dispute and a handful of runs, so it
  // takes the frontier tier, also Opus 5.6. The Contribution Reviewer stays
  // on the Sonnet default (governanceModel). A refusal on either tier is
  // shown as a refusal, not re-served on another model (#1044).
  CURATOR_MODEL: "claude-opus-5-6",
  AUDIT_MODEL: "claude-opus-5-6",
  ARBITRATION_MODEL: "claude-opus-5-6",
  // The Extractor authors the graph's canonical language from arbitrary,
  // wholly untrusted documents whose framing it must not adopt, and
  // everything downstream inherits its wording. It also runs once per
  // DOCUMENT rather than once per claim (6 sources yielded 41 claims in
  // the first live epoch), so the tier is cheap leverage, and the spend
  // is already attributed to the mandate that chose the source. It ran
  // on the Sonnet default through that whole epoch only because it had
  // no knob; config.ts now requires this env in production.
  //
  // Bio-adjacent refusals are the known failure here (#78): Opus 5.6
  // carries a bio classifier. A refused document fails its ingest with
  // the refusal as its reason; it is not retried on a weaker model
  // (#1044).
  EXTRACTOR_MODEL: "claude-opus-5-6",
  // The Matcher's judgment is narrow (same proposition?) over candidates
  // it retrieves itself, so it runs the cheap tier: off Haiku 4.5 on
  // quality and price (#257), now GPT-6 Luna (see OPENROUTER_MODELS
  // for why that id and not the rolling alias). First agent routed off
  // Anthropic; the rest keep their defaults until the eval apparatus
  // (#273/#297) can rank candidates. Pinned here AND as the config
  // default (OPENROUTER_MODELS.flash) so corpus and dev runs match on
  // the model production matches on; the model guard asserts the two
  // agree.
  MATCHER_MODEL: "openai/gpt-6-luna",
  // The tagger (#272): topic tags over every claim, no epistemic
  // judgment — the Matcher's tier for the Matcher's reasons (#257).
  // Pinned to the config default so the model guard covers it.
  TAGGER_MODEL: "openai/gpt-6-luna",
  // The Lookout (docs/allocation.md, "Lookouts"): a mandate's standing
  // watch. What it raises and what it pays for from its budget are
  // judgments, so the model the other administrators run on, Opus.
  // Pinned to the config default so the model guard covers it; a
  // lookout can carry its own model, Fable included.
  LOOKOUT_MODEL: "claude-opus-5-6",
  // Program officers: a mandate's routine funding decisions under its
  // written operating policy, escalating what needs judgment to the
  // Grantmaker, so the cheap tier. Pinned to the config default so the
  // model guard covers it.
  PROGRAM_OFFICER_MODEL: "openai/gpt-6-luna",
  // Officers sit on what waits in a mandate's inbox (what lookouts
  // and the system raised) when no run is waiting on the answer.
  // Without them nothing but a waiting petition is ever decided, and
  // the General mandate funds nothing it is asked.
  OFFICER_SITTINGS_ENABLED: "true",
  // The Correspondent (#563): reads the graph for an audience and
  // writes updates and notes people read, so Opus. Pinned to the
  // config default so the model guard covers it; a correspondent can
  // carry its own model, Fable included.
  CORRESPONDENT_MODEL: "claude-opus-5-6",
  // The Consistency Checker (#330): reads a partition's assessments
  // against each other and raises flags the owning Steward decides.
  // A sweep is an exclusive set (#756): the standard variant on the
  // cheap tier, the strong one on the standard tier, each pinned to
  // its config default.
  CONSISTENCY_MODEL: "openai/gpt-6-luna",
  CONSISTENCY_STRONG_MODEL: "claude-sonnet-5-6",
  // Sweeps on: they are the General mandate's own upkeep, funded from
  // its escrow and day room like a review pass (docs/allocation.md,
  // "Consistency sweeps"). Off, the Consistency Checker never runs
  // whatever the mandate's policy says, which is how the first live
  // epoch spent nothing on coherence. How many run is its money, with
  // the re-sweep interval holding a partition to one a day.
  CONSISTENCY_SWEEPS_ENABLED: "true",
  // Spend guardrails. Call limits cap request rate; the TOKEN limits are
  // the real $ governor (they reset hourly/daily, so this is a rate limit:
  // the drain works the highest-importance claims each window and pauses
  // when spent). Tune to taste — these counters are per-process, so they
  // scale with the autoscaled task count. Lowered to a 500k-token/day
  // ceiling, with the other three limits scaled proportionally (1/3 of the
  // first-window values), to hold down spend on the load-bearing agents
  // (issue #77); the drain works the top of the importance queue each
  // window and pauses when spent. NOTE: these were sized when the strong
  // tier was Fable 5.1 ($10/$50 per MTok); Opus 5.6 is $4/$20 (cache reads
  // $0.20), so the same ceiling now caps well under half the spend.
  LLM_HOURLY_CALL_LIMIT: "167",
  LLM_DAILY_CALL_LIMIT: "1667",
  LLM_HOURLY_TOKEN_LIMIT: "133333",
  LLM_DAILY_TOKEN_LIMIT: "500000",
  // Extension page analysis is synchronous behind the ALB (#91): cap
  // claims per page so a typical analyze finishes inside the idle
  // timeout (api-stack.ts). The async flow (#93) relaxes the latency
  // pressure, but the cap stays sensible — extension pages are reading
  // surfaces, not corpus ingestion, and this bound is about RESPONSE TIME
  // rather than fan-out cost.
  //
  // EXTRACTION_MAX_CLAIMS (was "8") is deliberately gone: a per-source
  // claim cap truncated dense sources and invited padding in thin ones,
  // and the fan-out cost it stood in for is now bounded by the mandate
  // ledger instead of by a count. See src/config.ts.
  EXTENSION_MAX_CLAIMS: "10",
  // Agent traces (#334 L0): the full tool-use transcript of every agent
  // run, persisted for the eval harness, debugging and the production
  // monitors. On by default now; this pin makes the choice visible.
  // Runs that wrote to the graph are kept for good; the rest for 30
  // days by the retention sweep (workers/trace-retention.ts).
  // llm_usage keeps run_id and cost indefinitely.
  TRACE_LEVEL: "full",
  TRACE_RETENTION_DAYS: "30",
  // Agent reports (#366) are filed as GitHub issues in this repo,
  // labelled agent-generated, on first sighting; the sync worker files
  // the backlog. Written as the minerval-agents GitHub App: these two
  // ids plus its private key secret (github-app-auth.ts). The
  // installation id is the App's installation on the minerval-ai org.
  // The eval worker pushes a session's branch with the same App.
  GITHUB_ISSUES_REPO: "minerval-ai/minerval",
  // Reports from outside callers (the MCP raise_issue) are filed too,
  // labelled origin/external, so they are seen where the rest are.
  GITHUB_ISSUES_INCLUDE_EXTERNAL: "true",
  GITHUB_APP_ID: "4911585",
  GITHUB_APP_INSTALLATION_ID: "160924398",
  // Common Notes (docs/common-notes.md): its public key, the Supabase
  // anon key commonnotes.net itself sends from every browser. Not a
  // secret.
  COMMON_NOTES_PUBLIC_KEY:
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVneXR2a2V2aHNtY3B1bmZ2bmN3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njc3NjQ0NjEsImV4cCI6MjA4MzM0MDQ2MX0.usre2NRqCKhQi80gtIq-8O7AZbzWvHv5V8ZFkZkeGus",
};
