import { z } from "zod";
import { MODELS, OPENROUTER_MODELS, modelSupportsLongRun } from "./llm/models.js";
import {
  isSupportedModelId,
  unresolvableModelIdMessage,
} from "./llm/providers/routing.js";
import {
  featureOnGiven,
  parseFeaturesOff,
  unknownFeatureNames,
  unknownFeaturesMessage,
} from "./features.js";
import { applyConfigFile, setByConfigFile } from "./config-file.js";
import { SETTINGS } from "./settings-registry.js";
import { configChanged } from "./config-changes.js";
import { noteGivenVariables } from "./given-variables.js";
import { parseModelEndpoints } from "./llm/providers/endpoint-config.js";
import { parseProviderLabels, providerSettingProblems } from "./provider-labels.js";
import { parseLabelPosture } from "./label-posture.js";
import { parseModelPrices } from "./llm/model-prices.js";
import { DEFAULT_EVAL_SESSION_HOSTS, DEFAULT_EXPERIMENT_SESSION_HOSTS, STARTER_FETCH_HOSTS } from "./egress-lists.js";

/**
 * Requests per minute one IP address may make without credentials. The one
 * place the number is written: the OpenAPI description reads the config
 * value this defaults, and tests/unit/server/public-read.test.ts fails if
 * docs/architecture.md or docs/infrastructure.md state a different figure.
 */
export const ANONYMOUS_RATE_LIMIT_PER_MINUTE_DEFAULT = 300;

const DEFAULT_DB_URL =
  "postgresql://episteme:episteme_dev@localhost:5432/episteme";

// A model-ID field: defaults to an Anthropic API ID and accepts any ID that
// RESOLVES TO A KNOWN PROVIDER — "claude-…", "gpt-…"/"o3", or an OpenRouter
// "vendor/model" (see src/llm/providers/routing.ts). Bedrock-style
// "us.anthropic.*" IDs resolve to nothing and are still rejected with the
// original helpful message, because they 404 against the Anthropic API
// (issue #11).
const modelId = (defaultId: string) =>
  z
    .string()
    .superRefine((id, ctx) => {
      if (!isSupportedModelId(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: unresolvableModelIdMessage(id),
        });
      }
    })
    .default(defaultId);

/**
 * A PEM private key arrives from Secrets Manager with its newlines intact,
 * but an operator pasting it into a .env line writes "\n" and some tools
 * hand it over base64-encoded whole. Accept all three.
 */
function normalizePrivateKey(raw: string): string {
  const unescaped = raw.replace(/\\n/g, "\n").trim();
  if (!unescaped || unescaped.includes("-----BEGIN")) return unescaped;
  const decoded = Buffer.from(unescaped, "base64").toString("utf8");
  return decoded.includes("-----BEGIN") ? decoded.trim() : unescaped;
}

const configSchema = z.object({
  env: z
    .enum(["development", "staging", "production"])
    .default("development"),
  port: z.coerce.number().default(3000),
  host: z.string().default("0.0.0.0"),
  logLevel: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),

  // Features this deployment switches off (src/features.ts): comma-separated
  // names, empty by default, so everything is on. A name that is not a
  // feature fails the load with the list of those that are: a typo must not
  // leave a feature on unnoticed.
  featuresOff: z
    .string()
    .superRefine((raw, ctx) => {
      const unknown = unknownFeatureNames(raw);
      if (unknown.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: unknownFeaturesMessage(unknown),
        });
      }
    })
    .transform((raw) => (unknownFeatureNames(raw).length > 0 ? [] : parseFeaturesOff(raw)))
    .prefault(""),

  // Database — either a full URL or individual fields (for ECS Secrets Manager)
  databaseUrl: z.string(),
  dbHost: z.string().optional(),
  dbPort: z.coerce.number().optional(),
  dbUser: z.string().optional(),
  dbName: z.string().optional(),
  dbPassword: z.string().optional(),

  // API auth — comma-separated entries of "key" or "key:contributor_external_id".
  // Binding a key to a contributor lets contribution/appeal endpoints derive the
  // acting identity from the authenticated key instead of trusting a body field
  // (issue #10). Unbound keys still authenticate but cannot act as a contributor.
  apiKeys: z
    .string()
    .transform((s) => s.split(",").map((k) => k.trim().split(":")[0]!))
    .prefault(""),
  apiKeyContributors: z
    .string()
    .transform((s) => {
      const map: Record<string, string> = {};
      for (const entry of s.split(",")) {
        const sep = entry.indexOf(":");
        if (sep === -1) continue;
        const key = entry.slice(0, sep).trim();
        const contributor = entry.slice(sep + 1).trim();
        if (key && contributor) map[key] = contributor;
      }
      return map;
    })
    .prefault(""),

  // Who this deployment serves (src/permissions.ts; docs/accounts.md,
  // "Members-only deployments"). "open", the starting value, is the public
  // graph: a read needs no account and the rules for every act are the ones
  // each route already carries. "members" serves nothing to anyone who is
  // not signed in, and what a signed-in person may do follows from the
  // permissions the deployment's administrators have granted them.
  reads: z.enum(["open", "members"]).default("open"),
  // The sign-in identity ("<provider>:<subject>", as an account's
  // external_id reads) of the person setting a members-only deployment up.
  // It is used once: the first time that person signs in while the
  // deployment has never had an administrator, they are granted every
  // permission, and the grants are logged as made by this setting. After
  // that it does nothing, whatever it says. Empty by default.
  firstAdministrator: z
    .string()
    .trim()
    .refine((id) => id === "" || /^[a-z0-9_-]+:.+$/i.test(id), {
      message:
        'FIRST_ADMINISTRATOR must be a sign-in identity of the form "<provider>:<subject>", ' +
        'for example "oidc:00u1abcd". A person who has signed in and holds no permission is ' +
        "shown their own.",
    })
    .default(""),
  // How long a sign-in vouches for the groups it carried, in hours, in a
  // members-only deployment. The API never asks the identity provider
  // anything, so a person removed from a group there is known here only by
  // their next sign-in: a group's grants reach an account while its latest
  // sign-in is younger than this. The web app ends a session at the same
  // age (web/auth.ts reads the same variable), so a person at work signs in
  // again before their groups lapse.
  signInValidHours: z.coerce.number().positive().default(12),
  // The names of the two labels a members-only deployment's `public` is
  // split into at start (services/label-split.ts; src/labels.ts, "The
  // layers at the bottom"): the organization's own material that every
  // member reads, and what it released outside. Left empty they are
  // "members" and "published", which is what the docs and the agents'
  // briefs call them. They are read once, by the split, and only matter to
  // a deployment that had already defined a label of one of those names:
  // a label is never renamed, so such a deployment says here what the new
  // one is to be called instead.
  membersLabel: z
    .string()
    .trim()
    .refine((name) => name === "" || /^[a-z][a-z0-9_-]{0,62}$/.test(name), {
      message: "MEMBERS_LABEL must be a label's name: a short lower-case word (letters, digits, hyphens and underscores, starting with a letter).",
    })
    .default(""),
  publishedLabel: z
    .string()
    .trim()
    .refine((name) => name === "" || /^[a-z][a-z0-9_-]{0,62}$/.test(name), {
      message: "PUBLISHED_LABEL must be a label's name: a short lower-case word (letters, digits, hyphens and underscores, starting with a letter).",
    })
    .default(""),

  // Where this deployment's owls come from (docs/accounts.md, "Owls a
  // deployment creates for itself"). "sold", the starting value, is the
  // public graph: owls are bought through Stripe where it is configured, and
  // granted or earned as the settings below say. "created" is for a
  // deployment that pays its own model providers: its administrators create
  // owls, each act logged, and nothing is sold. The Stripe routes and the
  // packs are then not mounted, so it says more than payments being off:
  // payments off leaves a deployment with no way to get owls, and this
  // gives it one. It needs READS=members, because creating owls is an
  // administrator's act and only a members-only deployment has
  // administrators, and it refuses to load beside a Stripe key.
  owls: z.enum(["sold", "created"]).default("sold"),
  // How many hours apart this process reads the public price lists and
  // updates the price catalog calls are metered at
  // (services/model-price-service.ts). 0 never reads them: calls are then
  // metered at whatever a refresh stored before, or at the committed
  // snapshot (src/llm/price-snapshot.ts). Every task may read them; the
  // write holds a lock.
  modelPriceRefreshHours: z.coerce.number().min(0).default(6),
  // Prices this deployment states for models, in US dollars per million
  // tokens (src/llm/model-prices.ts): for a model the price catalog does not
  // know, or in place of the catalog's for one it does. A JSON list, empty by
  // default. A value that cannot be read fails the load with what is wrong.
  modelPrices: z
    .string()
    .superRefine((raw, ctx) => {
      for (const problem of parseModelPrices(raw).problems) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
      }
    })
    .transform((raw) => {
      const parsed = parseModelPrices(raw);
      return parsed.problems.length > 0 ? [] : parsed.prices;
    })
    .prefault(""),
  // How a members-only deployment pays toward the public graph it reads
  // (docs/usage-report.md). "metered", the starting value: it reports the
  // owls its runs spent each UTC day, one total and nothing else, and pays
  // in proportion. "flat": it pays a flat price for the feed and reports
  // nothing. Read only where READS=members; the public graph reports to
  // no one.
  publicGraphPrice: z.enum(["metered", "flat"]).default("metered"),
  // Where a metered deployment's usage reports go. Over its connection to
  // minerval.ai, signed with its own key and the report_usage grant, by
  // default; or:
  //   usageReportUrl: another address of the receiving route, the operator's
  //     override of the connection's (signed the same way);
  //   usageReportDir: a directory the reports are written to as files, for
  //     a deployment the network does not join, to be uploaded by an admin.
  // Until it is connected, reports are prepared and kept, readable by the
  // administrators, and sent once it is.
  usageReportUrl: z
    .string()
    .trim()
    .refine(
      (url) => {
        if (url === "") return true;
        try {
          const parsed = new URL(url);
          return parsed.protocol === "https:" || parsed.protocol === "http:";
        } catch {
          return false;
        }
      },
      {
        message:
          "USAGE_REPORT_URL must be the http or https address of the receiving route on Minerval's " +
          'server, for example "https://api.claimgraph.io/usage-reports".',
      }
    )
    .default(""),
  usageReportDir: z.string().trim().default(""),
  // The first UTC day a metered deployment reports, as YYYY-MM-DD. Empty by
  // default: the first day reported is the first day anything was metered.
  // A deployment that moves from the flat price to the metered one sets the
  // day the metered price starts, so that days it paid for flat are not
  // reported.
  usageReportFrom: z
    .string()
    .trim()
    .refine((day) => day === "" || (/^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`))), {
      message: 'USAGE_REPORT_FROM must be a day written as YYYY-MM-DD, for example "2026-11-01".',
    })
    .default(""),
  // How often the usage report worker looks for closed days to report and
  // for reports not yet sent, in seconds.
  usageReportIntervalSeconds: z.coerce.number().positive().default(3600),

  // CORS
  corsOrigins: z.string().default(""),

  // Public reads (src/server/plugins/public-read.ts): how long a browser or
  // the edge may reuse an anonymous GET, and how long it may serve the stale
  // copy while it fetches a fresh one. Short, because the graph changes.
  publicReadMaxAgeSeconds: z.coerce.number().int().min(0).default(60),
  publicReadStaleWhileRevalidateSeconds: z.coerce.number().int().min(0).default(300),

  // The per-IP limit on requests with no recognised credential, per minute,
  // enforced by each API instance (src/server/plugins/anonymous-rate-limit.ts)
  // and stated to callers in the OpenAPI description and the
  // RateLimit-Policy header.
  anonymousRateLimitPerMinute: z.coerce
    .number()
    .int()
    .positive()
    .default(ANONYMOUS_RATE_LIMIT_PER_MINUTE_DEFAULT),

  // Public web frontend base URL, used to build human-readable claim-page
  // links returned by the MCP server (#73) and to send OAuth users to the
  // consent page.
  publicWebBaseUrl: z.string().default("https://minerval.ai"),

  // This API's own public base URL — the OAuth issuer identifier and the base
  // for the endpoint URLs advertised in /.well-known metadata. Must match
  // what MCP clients dial (https://api.claimgraph.io in production).
  publicApiBaseUrl: z.string().default("http://localhost:3000"),

  // Persistent citation URL base (#290). Empty (the default) makes citations
  // carry the claim-page URL under publicWebBaseUrl. Once the w3id.org
  // namespace is registered (docs/infrastructure.md), set this to
  // "https://w3id.org/minerval/claim" so the cutover to permanent
  // identifiers is a config change, not a code change.
  citationUrlBase: z.string().default(""),

  // OpenAI — embeddings AND the OpenAI LLM provider (one key serves both).
  openaiApiKey: z.string().default(""),

  // Anthropic API
  anthropicApiKey: z.string().default(""),
  // OpenRouter — the "vendor/model" provider (src/llm/providers/openrouter.ts).
  openrouterApiKey: z.string().default(""),
  // How OpenRouter picks among a model's hosts. Unset (the default) keeps
  // OpenRouter's own routing, which favors the cheapest host; "throughput"
  // or "latency" prefers the fastest, which is what a long serial corpus
  // run on a cheap-tier model wants (a slow host there turns an hour into a
  // day). Any value still routes only to data_collection: deny hosts.
  openrouterProviderSort: z.enum(["price", "throughput", "latency"]).optional(),
  // OpenRouter's API address. Changed in an eval session's copy of Minerval,
  // whose OpenRouter calls go to the session's gateway (docs/eval-sessions.md).
  openrouterBaseUrl: z.string().url().default("https://openrouter.ai/api/v1"),

  // Claude on Amazon Bedrock (src/llm/providers/bedrock.ts): the region its
  // calls go to, from BEDROCK_REGION, else AWS_REGION. Empty, a
  // "bedrock:…" model has nowhere to go and the preflight says so. The
  // credentials are AWS's own (the default credential chain: an instance or
  // task role, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, a profile), or a
  // Bedrock API key in AWS_BEARER_TOKEN_BEDROCK, which is used instead when set.
  bedrockRegion: z.string().default(""),
  bedrockApiKey: z.string().default(""),
  // Claude on Google Vertex AI (src/llm/providers/vertex.ts): the region
  // ("global" for the global endpoint), from VERTEX_REGION, else
  // CLOUD_ML_REGION; and the Google Cloud project, from VERTEX_PROJECT_ID,
  // else ANTHROPIC_VERTEX_PROJECT_ID or GOOGLE_CLOUD_PROJECT, else the
  // project of the credentials. Credentials are Google's application default
  // credentials (GOOGLE_APPLICATION_CREDENTIALS, or the machine's service
  // account).
  vertexRegion: z.string().default(""),
  vertexProjectId: z.string().default(""),

  // The model providers this deployment may call at all, by name
  // (src/provider-labels.ts, allowedProviderProblems): a comma-separated
  // list. Empty, the default, allows every one. Set, a call to any other is
  // refused before anything is sent, and a role whose model is on another
  // stops the server at start. A deployment that runs every agent on a
  // cloud account it controls names that one ("bedrock").
  modelProvidersAllowed: z
    .string()
    .transform((raw) =>
      raw
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
    )
    .prefault(""),

  // Endpoints this deployment serves models from itself (vLLM, llama.cpp's
  // server, TGI, Ollama): a JSON list, one object per endpoint, with its
  // name, its base URL, the name of the environment variable that holds its
  // key if it takes one, and what a call costs
  // (src/llm/providers/endpoint-config.ts). A model id of the shape
  // "endpoint:<name>/<model>" routes to one. Empty by default: none.
  modelEndpoints: z
    .string()
    .superRefine((raw, ctx) => {
      for (const message of parseModelEndpoints(raw).problems) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      }
    })
    .transform((raw) => parseModelEndpoints(raw).endpoints)
    .prefault(""),
  // The labels each model provider and outside service may receive text at
  // (src/provider-labels.ts): a JSON object from a provider's name to a
  // list of label names. Unset by default, and then the deployment's
  // administrators choose on the labels page, starting from nothing cleared
  // beyond `public`. Set, it fixes the clearance and that choice is not
  // offered: undefined here is "not set", and {} is set, to nothing.
  providerLabels: z
    .string()
    .superRefine((raw, ctx) => {
      for (const message of parseProviderLabels(raw).problems) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      }
    })
    .transform((raw): Record<string, string[]> | undefined =>
      raw.trim() ? parseProviderLabels(raw).labels : undefined
    )
    .prefault(""),
  // Each label's own posture (src/label-posture.ts): a JSON object from a
  // label's name to the settings it changes for its own runs. Empty by
  // default: every label works under the deployment's settings.
  labelPosture: z
    .string()
    .superRefine((raw, ctx) => {
      for (const message of parseLabelPosture(raw).problems) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      }
    })
    .transform((raw) => parseLabelPosture(raw).posture)
    .prefault(""),
  awsRegion: z.string().default("us-east-1"),

  // Accounts / owls (#70, owl economy)
  // The two sides of the owl, kept deliberately distinct:
  //
  //   owlPriceMicroUsd — what one owl costs to BUY ($4). Used only for
  //     purchase-pack discount math and price display. The platform's whole
  //     margin lives here, and it is public.
  //   owlCostMicroUsd — what one owl of SPEND covers: one dollar of metered
  //     cost, one for one. Cost is measured in dollars, not owls: an action
  //     that costs a dollar costs a whole owl, regardless of what the owl
  //     sold for. Every ledger/charge/estimate conversion uses this.
  owlPriceMicroUsd: z.coerce.number().positive().default(4_000_000),
  owlCostMicroUsd: z.coerce.number().positive().default(1_000_000),
  // Per-run CAPS for bounded agentic operations, in owls (fractions
  // allowed) — the most a run may cost, not a fixed price. Everything is
  // metered at cost-plus; the cap is charged up front, the unused fraction
  // settles back after the run, and overage past the cap is absorbed. Set
  // each cap near the operation's average cost so the figure on the button
  // is honest. See src/services/owl.ts. Open-ended work (deep
  // decomposition, grants) is budgeted, not capped per run.
  //
  // A proposal and an assessment order fund the same Steward pass, so the
  // two caps stay equal (a proposal's charge funds its order). The cap is
  // what the buyer pays at most, not what the pass may spend: that is
  // paidAssessmentBudgetOwls below, and the platform absorbs the gap.
  capClaimProposalOwls: z.coerce.number().default(2),
  capAssessmentOwls: z.coerce.number().default(2),
  capSourceIngestOwls: z.coerce.number().default(10),
  // A page analysis's cap is also its run budget: the Extractor and every
  // Matcher on the page spend from it (withAgenticCharge's pass budget), and
  // the Extractor is told it in its task message with the cost of a match.
  // So it is set for the work a long page needs rather than at the average
  // run, which settles back well under it.
  capExtensionAnalysisOwls: z.coerce.number().default(1),
  capTextAnalysisOwls: z.coerce.number().default(0.1),
  // An assess_text call's cap is also its run budget: the Extractor and a
  // Matcher for each judged claim (up to 20, each with up to
  // matcherBudgetUsd) spend from it, and a Matcher gets no more than the run
  // has left. Set for the most claims a call may judge, not the average
  // call, which settles back well under it.
  capTextAssessmentOwls: z.coerce.number().default(10),
  // One lookout run (kind 'lookout_run'): an agent reading its brief, its
  // inbox, the graph and the open web, and raising candidates. The run is
  // shown this as its budget and works to it, so it is set for a run that
  // reads what it needs to, not at the average run; what is not spent stays
  // in the lookout's budget. A run is placed with all its budget holds, which
  // pays for what it commissions too.
  capLookoutRunOwls: z.coerce.number().default(1),
  // One Correspondent run (kind 'correspondent_run', #563): reading the
  // change stream and the graph in its scope, the assessments it writes
  // from, and writing for its audience, on the standard tier. The run is
  // shown this as its budget, so it is set as a Curator's or Audit's run
  // is (5 owls): enough to read the constitution and the assessments
  // behind what it writes. What is not spent goes back to the mandate.
  capCorrespondentRunOwls: z.coerce.number().default(5),
  // One matching run on a filed request (request-matching-service.ts): the
  // request matcher reads the request, searches the notes of accounts and
  // mandates near it, and records whom it judges well placed, on the
  // Matcher's tier. Whoever filed the request pays, from the filing run's
  // budget or, for a person, from their owls, and the matcher is shown this
  // ceiling (or what the filing run has left, if less) as its budget.
  capRequestMatchingOwls: z.coerce.number().default(0.5),
  // The ceiling of one consistency sweep (kind 'consistency_sweep', #330,
  // #756), a ceiling only: a partition's row is priced by its size, at the
  // variant's expected cost per assessed node (observed once its sweeps have
  // run, else its model's price times the tokens a node is expected to take;
  // action-service consistencySweepPrice), so a big tag or the residual
  // bucket gets the budget to be read rather than a small tag's. The
  // allocation reserves the row's price against the General mandate's day
  // only until the run settles. At the default estimate (0.005 owl a node
  // for the flash reader) this covers 400 nodes; above that the sweep is
  // told the ceiling binds and to note where it stopped.
  capConsistencySweepOwls: z.coerce.number().default(2),
  // The strong variant's ceiling (#756): the same partition read by
  // consistencyStrongModel, a standard-tier reader that catches more of the
  // subtle tensions the sweep exists for. About 256 nodes at its
  // price-based estimate (Sonnet 5.5's list rates, about 0.039 owl a node).
  capConsistencySweepStrongOwls: z.coerce.number().default(10),
  // The budget a paid assessment's Steward pass works to (an order, or a
  // proposal's first pass), shown to the Steward and enforced on its paid
  // tools. Deliberately above the buyer's cap: the buyer pays at most
  // capAssessmentOwls and the platform absorbs the rest. At a 1-owl budget
  // a strong-tier pass ran out before it could search or read its sources
  // and concluded on what it already knew; the budget is what the work
  // needs, the cap what the buyer is asked to pay.
  paidAssessmentBudgetOwls: z.coerce.number().positive().default(5),
  // The budget a Curator run (a 'curate' ledger action) and an Audit run
  // (an 'audit' action) work to, shown to the agent and enforced on its
  // paid tools: the larger of this and what its funders' allocations
  // cover. As with paidAssessmentBudgetOwls, the budget is what the work
  // needs and the price is something else: funders are asked to cover the
  // action's expected cost (the live p80, or est_curate_cost_owls /
  // est_audit_cost_owls), and a run that needs more draws the rest from
  // the funding mandate's escrow as metered cost. A run held to its
  // expected cost would stop short of reading the claims a merge or an
  // audit turns on, the failure #671 saw at 1 owl.
  curateRunBudgetOwls: z.coerce.number().positive().default(5),
  auditRunBudgetOwls: z.coerce.number().positive().default(5),
  // Program officers (petition-service.ts): each run that works a
  // mandate's inbox is commissioned from that mandate at this budget, and a
  // Grantmaker's run deciding what its officers escalated at the second.
  // Both are ceilings; a run returns what it does not spend.
  officerRunBudgetOwls: z.coerce.number().positive().default(1),
  // How long a paused agent session waits for what it asked for before its
  // answers go to its node's inbox instead (session-service.ts). Stated to
  // the agent in the tools that pause it.
  sessionWaitHours: z.coerce.number().positive().default(24),
  // The longest transcript a session resumes from. A longer one is not
  // resumed: its answers go to the node's inbox and the next pass starts
  // fresh, since replaying it would cost more than reading the answers anew.
  sessionMaxTranscriptChars: z.coerce.number().int().positive().default(400_000),
  // How long wait_for_answers holds a run that has nothing else to do while
  // an answer is outstanding (a petition, research, a reply). Waiting holds
  // the node's lock and a worker, so it is short; past it, the run ends its
  // turn and its session pauses instead (session-service.ts).
  sessionWaitForAnswersSeconds: z.coerce.number().int().positive().default(60),
  // How long an officer waits after taking a mandate's inbox, so petitions
  // that arrive together are decided together.
  officerBatchMs: z.coerce.number().int().min(0).default(2000),
  // The most a program officer commits in one decision unless the mandate's
  // operating policy says otherwise (its delegation section).
  defaultOfficerLimitOwls: z.coerce.number().positive().default(5),
  // The budget a mandate's review pass works to when its operating policy
  // names none (review_pass_owls, operating-policy-service.ts), and the
  // budget of a planning pass, which runs before there is a policy. The
  // same figure a Curator run, an Audit run and a paid assessment work to:
  // a pass opens by reading its whole briefing and tool list, then has a
  // survey and its decisions to pay for (#820 saw 1 owl leave nothing after
  // the opening turn). A ceiling: the pass returns what it does not spend.
  defaultReviewPassBudgetOwls: z.coerce.number().positive().default(5),
  // The least a review or planning pass is started with when the pace
  // or the escrow cannot fund its budget in full
  // (allocation-service.ts, fundGrantSelfActions), and the least a
  // lookout's budget must hold, when less than a run's cap, for a run to be
  // placed (lookout-service.ts, lookoutRunFloorMicroUsd). Money alone cannot
  // serve here: a run started with less than its opening turn costs
  // spends it reading the briefing, decides nothing, and is opened again,
  // so its payer would pay for nothing repeatedly. Below this the pass
  // waits for room, and the lookout pauses. Stated to the Grantmaker in its
  // briefing, and to a lookout's poster in its tools.
  reviewPassFloorOwls: z.coerce.number().positive().default(1),
  // Whether the scheduler holds program officer sittings for inboxes no run
  // is waiting on. A deployment off-switch, like the lookout and review ones,
  // and on by default as they are: without sittings nothing but a waiting
  // petition is decided, and the General mandate funds nothing it is asked.
  // What a sitting spends is the mandate's money, not a count.
  officerSittingsEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("true"),
  // Read-only SQL (sql-service.ts). Each audience has its own login role,
  // with nothing but SELECT on the public_read views; callers' points at a
  // read replica. Unset, the SQL tools say they aren't configured.
  sqlAgentDatabaseUrl: z.string().optional(),
  sqlCallerDatabaseUrl: z.string().optional(),
  // The password of the role every connection held to a clearance logs in
  // as (db/clearance.ts, clearedRolePassword). Unset, it is derived from
  // the owner's credentials in DATABASE_URL, which needs nothing
  // configured. Set it, to any long random secret, where the owner's
  // password changes while tasks run (managed rotation) or is a
  // short-lived token: a derived password would change with it, and tasks
  // started before the change could no longer open such a connection.
  clearedRolePassword: z.string().optional(),
  // How connections to the database are encrypted (db/client.ts,
  // databaseSsl). Unset is what it always was: in production, TLS verified
  // against the RDS certificate bundle the image carries, and none
  // elsewhere. A deployment whose Postgres is not on RDS says which of two
  // things holds: DATABASE_CA_FILE names the certificate authority its
  // server's certificate is verified against, or DATABASE_TLS=off says the
  // database is reached over a network that is the deployment's own (the
  // packaged Compose network, docs/self-hosting.md) and connections are
  // not encrypted. There is no setting that encrypts without verifying.
  databaseTls: z.enum(["off"]).optional(),
  databaseCaFile: z.string().optional(),
  /** The replica read-only SQL runs on, and the two login roles (infra/lib/database-stack.ts). */
  sqlDbHost: z.string().optional(),
  sqlDbPort: z.coerce.number().optional(),
  sqlAgentDbUser: z.string().optional(),
  sqlAgentDbPassword: z.string().optional(),
  sqlCallerDbUser: z.string().optional(),
  sqlCallerDbPassword: z.string().optional(),
  // How long a query may run: an agent's run is waiting on it, and a
  // caller's query shares a replica with other callers.
  sqlAgentTimeoutSeconds: z.coerce.number().positive().default(20),
  sqlCallerTimeoutSeconds: z.coerce.number().positive().default(5),
  // The planner's cost estimate above which a query is refused before it runs.
  sqlMaxPlanCost: z.coerce.number().positive().default(500_000),
  // Callers' free database time per day, and its price past that.
  sqlFreeAllowanceSeconds: z.coerce.number().min(0).default(60),
  sqlPaidAllowanceSeconds: z.coerce.number().min(0).default(600),
  sqlOwlsPerSecond: z.coerce.number().min(0).default(0.01),
  // Free tier: a one-time signup grant (the "see a claim you care about,
  // get it assessed" hook — 5 owls covers two capped assessments, and the
  // unused part of each cap settles back after the run) plus a small monthly
  // trickle so returning users always have something. 0 disables either.
  signupGrantOwls: z.coerce.number().default(10),
  monthlyGrantOwls: z.coerce.number().default(1),
  // Support (docs/support.md, "How much a supporter may return"): the most
  // owls one supporter's correction may return, and the most one supporter
  // may return in a rolling 24 hours. A larger correction takes the operator
  // key, which is held outside the web deployment.
  supportActMaxOwls: z.coerce.number().min(0).default(25),
  supportDayMaxOwls: z.coerce.number().min(0).default(100),
  // Guests on /ask (docs/accounts.md, "Guests"): a visitor with no account
  // may talk to the Assistant on owls the platform gives, up to
  // guestAskOwls each. The platform's money is what bounds it, so the whole
  // day's giving is a sum of owls (guestAskDailyOwls, over a rolling 24
  // hours); 0 for either turns guests off. guestAskPerAddressPerDay is a
  // count, for the reason the anonymous rate limit is one: a visitor has no
  // account or budget of their own, and an address is the only thing that
  // tells one visitor from the next. Guests are a public-graph offer: a
  // members-only deployment has none.
  guestAskOwls: z.coerce.number().min(0).default(5),
  guestAskDailyOwls: z.coerce.number().min(0).default(100),
  guestAskPerAddressPerDay: z.coerce.number().int().min(0).default(1),
  // Owls earned per kudos point of an accepted contribution (the old 1–5
  // scale from claim importance, paid in the spendable currency). OFF at
  // launch (0 = no awards minted): accepted contributions minting
  // spendable owls is a faucet whose gaming surface (sybil contributions
  // past the reviewer) we want to observe before it pays real money. Turn
  // it on deliberately via CONTRIBUTION_AWARD_OWL_PER_POINT (e.g. 0.25
  // owl/point → $1–$5 face per acceptance); the award machinery,
  // idempotency keys, and leaderboard accounting are all live and tested,
  // so enabling is a config change, not a deploy.
  contributionAwardOwlPerPoint: z.coerce.number().default(0),
  // Per-key rate limit on agentic endpoints (requests/hour, 0 = unlimited),
  // for the traffic no price covers: service calls with no acting user,
  // which run as system work and are charged to nobody. A caller acting as
  // a user pays for each operation from their owl balance, which is the
  // bound on what they can spend, so their calls are not rate-limited.
  agenticRateLimitPerHour: z.coerce.number().default(30),

  // Stripe (#309). Empty/placeholder secret key = payments off: owls can't
  // be purchased (free grants still work) and /billing/checkout returns 503.
  // The swap keys off the secret LOOKING like a Stripe key ("sk_…"/"rk_…") because
  // infra provisions placeholder secrets before they're populated — see
  // stripeConfigured() in src/services/billing-service.ts.
  stripeSecretKey: z.string().default(""),
  // Signing secret for the /billing/webhook endpoint ("whsec_…"), from the
  // Stripe dashboard's webhook-endpoint config. Required for purchases to be
  // credited — without it every webhook delivery is rejected.
  stripeWebhookSecret: z.string().default(""),
  // Purchase packs: "owls:cents[:name]" entries, comma-separated. Larger
  // packs price owls below the $4 face value — the bulk discount. The
  // ladder: Clutch (entry, face value), Perch (10% off), Wisdom (25% off),
  // Parliament (50% off — mandate-scale funding; a parliament of owls).
  // A malformed entry FAILS startup rather than silently dropping packs —
  // a typo'd OWL_PACKS must never quietly turn purchases off. An empty
  // string is the explicit way to sell no packs.
  owlPacks: z
    .string()
    .transform((s, ctx) => {
      const entries = s
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const packs = entries.map((entry) => {
        const [owls, cents, name] = entry.split(":");
        const pack = {
          owls: Number(owls),
          priceCents: Number(cents),
          name: name?.trim() || null,
        };
        if (
          !Number.isFinite(pack.owls) ||
          !Number.isFinite(pack.priceCents) ||
          pack.owls <= 0 ||
          pack.priceCents <= 0
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `OWL_PACKS entry "${entry}" is not owls:cents[:name] with positive numbers`,
          });
        }
        return pack;
      });
      return packs;
    })
    .prefault("5:2000:Clutch,25:9000:Perch,100:30000:Wisdom,500:100000:Parliament"),
  // Reputation / good-faith policy (#71)
  // Hourly cap on FREE contributions per contributor (0 = unlimited): POST
  // /contributions, submit_contribution, and prize-claim filings. Each one
  // commands a Contribution Reviewer run that nobody pays for, so money
  // can't bound them. Priced intake (claim proposals, sources) is exempt —
  // its owl charge is the bound...
  contributionRateLimitPerHour: z.coerce.number().default(10),
  // ...tightened for low-reputation (< 50) or brand-new (< 24h) accounts to
  // blunt sybil floods. Reputation itself is governed by constants in
  // src/services/reputation-service.ts (deltas, thresholds), not env config —
  // the rules are policy, not deployment tuning.
  newContributorRateLimitPerHour: z.coerce.number().default(3),
  // Hourly cap on granting-conversation turns per user (0 = unlimited).
  // Every turn runs the Grantmaker on the best model, synchronously, and
  // deliberately free: nothing is charged until a drafted mandate is funded,
  // because charging people to be told their mandate is unfundable is the
  // wrong incentive. That leaves the turn itself with no cost ceiling of its
  // own, so it needs a rate one. 30 an hour is far above a real design
  // conversation and far below a loop.
  grantConversationRateLimitPerHour: z.coerce.number().default(30),

  // Browser extension (#72)
  // Cap on claims extracted per analyzed page. A count rather than money
  // because a reader is waiting on the page: each claim costs a Matcher loop
  // before the annotations can render, so the cap bounds latency, which a
  // budget does not. Extension pages are ephemeral reading surfaces, not
  // corpus ingestion, and the cap is stated to the Extractor with its
  // running remainder.
  extensionMaxClaims: z.coerce.number().default(25),

  // Budget limits (0 = unlimited)
  llmHourlyCallLimit: z.coerce.number().default(0),
  llmDailyCallLimit: z.coerce.number().default(0),
  llmHourlyTokenLimit: z.coerce.number().default(0),
  llmDailyTokenLimit: z.coerce.number().default(0),

  // Agent trace persistence (#334 L0): "full" records agent_runs +
  // agent_steps, "off" records nothing. Unset defaults are resolved in
  // trace-service.ts: off under vitest (unit tests must not attempt DB
  // writes), full everywhere else, production included — the retention
  // sweep below bounds what production keeps.
  traceLevel: z.enum(["off", "full"]).optional(),
  // How much a run depends on its log (#552). "best_effort", the default:
  // a step that cannot be written is logged and the run carries on, closing
  // unsealed. "record": every run is traced whatever TRACE_LEVEL says, the
  // ones over a reader's own content included (untraced in
  // llm/usage-context.ts), a model call with no run to log it in is refused
  // (llm/logged-run.ts), nothing in a step is cut to a size cap, the run
  // does not return until its log is sealed, a run whose log could not be
  // written whole fails, and the retention sweep deletes nothing. A private
  // graph runs in record mode, since a page it publishes names its log; the
  // public graph stays best-effort until record mode has run somewhere in
  // earnest.
  runLogMode: z.enum(["best_effort", "record"]).default("best_effort"),
  // How long agent_runs (and, by cascade, agent_steps) are kept before the
  // retention sweep (workers/trace-retention.ts) deletes them. Runs that
  // wrote to the graph (agent_runs.wrote_to_graph) are never deleted: they
  // are the record of how the graph's content was made. The rest are a
  // window, not history; llm_usage rows keep their run_id and cost forever.
  // 0 disables the sweep (keep everything; the corpus harness wants that).
  traceRetentionDays: z.coerce.number().default(30),
  // Enqueue-event telemetry (#334 L0, #217): one tiny row per enqueue through
  // the queue-service chokepoint. Unset resolves in enqueue-events-service.ts:
  // off under vitest, ON everywhere else including production — fan-out data
  // is the point.
  enqueueEvents: z.enum(["on", "off"]).optional(),
  // Queue-depth snapshot cadence (#217): hours between persisted samples of
  // the steward lane + action ledger. 0 disables.
  queueDepthSampleIntervalHours: z.coerce.number().default(6),

  // SQS queues
  sqsUrlExtractionQueue: z.string().default(""),
  sqsClaimPipelineQueue: z.string().default(""),
  // The queue pollers (workers/poller.ts; docs/infrastructure.md, "The
  // extraction lane"). How many URL extractions one process reads at once:
  // an extraction is an Extractor run and a Matcher run per claim, minutes
  // of mostly waiting on a model, so the lane holds several. Every other
  // queue keeps one at a time, as it always has.
  urlExtractionConcurrency: z.coerce.number().int().min(1).default(3),
  // How long a message's handler may go without progress (a model call
  // finishing, a claim matched) before its poller gives up on it, frees its
  // place and returns the message to the queue. Not a limit on the work:
  // a long document reads for as long as it keeps moving. It exists because
  // a call that never returns used to hold the whole lane (2026-11-13:
  // nothing extracted for 20 hours behind one hung handler), and nothing
  // spends while it hangs, so no budget can stop it.
  urlExtractionStallMinutes: z.coerce.number().min(1).default(15),
  queueStallMinutes: z.coerce.number().min(1).default(30),

  // Processing
  // The pipeline epoch every newly created claim is stamped with
  // (claims.pipeline_epoch). Bump the default whenever the prompts/constitution
  // change materially enough that claims minted before the change form a
  // distinct cohort (different claim bar, importance standard, or decomposition
  // behavior) — that makes "which claims predate fix X" a query instead of
  // archaeology, and lets scripts/archive-legacy-claims.ts retire a cohort
  // wholesale. NULL pipeline_epoch = legacy claims from before stamping existed.
  // Current epoch: assessment as thinking (#523, #526). The constitution
  // stopped decomposing the first source's argument and deferring to it, so
  // claims minted before it form a distinct cohort. That change shipped on
  // 2026-10-22 without this bump, so claims minted from then until the bump
  // still carry the previous tag, 2026-09-domain-skills (the Mathematics
  // skill, docs/mathematics.md §3); the AI cohort retired under the old rules
  // was selected by date instead (scripts/cohorts/).
  pipelineEpoch: z.string().default("2026-10-assessment-as-thinking"),
  // The commit the running code was built from, baked into the image at
  // build time (Dockerfile GIT_SHA, from GITHUB_SHA in the deploy). Stamped
  // on every agent run and on each setup part the first time it is seen, so
  // a run's prompts link to their source at that commit. Unset in local runs.
  gitSha: z.string().optional(),
  // Prompt cache lifetime for the cached system blocks ("5m" or "1h"). The
  // five-minute cache is the default; the one-hour cache is a metering
  // question for the skilled Steward population once a domain mandate's run
  // frequency is known. Read by the provider seam once it takes a TTL.
  promptCacheTtl: z.enum(["5m", "1h"]).default("5m"),
  matchingTopK: z.coerce.number().default(20),
  // What one Matcher decision may spend, in USD (#727). The money, not a
  // turn count, bounds how long the Matcher searches: on the flash tier a
  // turn costs well under a cent, so this allows many more searches than
  // the old 12-turn cap, which was the limit runs actually hit (#419, #467).
  // It exists because a caller (a Steward mid-run, an ingest job, a reader's
  // page) is blocked on the decision. Never more than the caller's own pass
  // has left; the retry after a run that ends undecided gets a quarter more.
  matcherBudgetUsd: z.coerce.number().min(0.005).default(0.1),
  // There is deliberately no per-source claim cap here any more.
  // EXTRACTION_MAX_CLAIMS (8 in production) truncated every source to the same
  // number, which is the wrong shape: how many reusable propositions a document
  // turns on is a property of the document, not a constant. A dense NBER paper
  // and a blog post do not contain the same amount, and a fixed ceiling either
  // discards real claims from the former or invites padding in the latter.
  //
  // What it was really standing in for was fan-out cost, and that now has a
  // proper control: extracted claims become ledger actions, and a mandate's
  // allocator funds only what clears its pace. Claims beyond what anyone
  // will pay to assess simply sit pending — bounded by money, which is the
  // honest bound, rather than by a count chosen in advance. The claim bar in
  // the extractor's own prompt ("emit only claims that pass the bar; a short
  // list is the expected result; do not pad") is the quality control.
  //
  // Callers that genuinely want a bound still pass one per call (the MCP text
  // tools' `max_claims`, the extension's own cap).
  // There is deliberately no confidence floor on extracted claims either.
  // The Extractor scores each record's confidence that it is a well-formed
  // claim, and the floors that dropped records below a number second-guessed
  // the judgment that recorded them (Judgment over Mechanism). What it
  // records is matched; its budget, stated to it, bounds the matching.
  // Output allowance for one turn of the Extractor's loop. The Extractor
  // records claims with tool calls across as many turns as it needs, so
  // this no longer bounds a document's extraction: a turn cut off here keeps
  // what it recorded and carries on. Thinking draws on the same allowance
  // (GLM 5.3 Flash spent 16k on a long post before emitting anything, when
  // extraction was one structured call), so raise it for a model that
  // thinks at length; the tokens are billed.
  extractionMaxTokens: z.coerce.number().int().min(1024).default(16384),
  // Importance prior for user-proposed claims admitted through intake review
  // (#157). Deliberately below the 0.5 default: an approved suggestion enters
  // the importance-ordered steward queue behind corpus work rather than ahead
  // of it, and Steward effort (including decomposition depth) scales with
  // importance, so a typed-in seed can no longer command a full contested-
  // debate subtree by default. The Steward revises it with a considered
  // judgment like any other prior.
  proposedClaimImportancePrior: z.coerce.number().default(0.3),

  // --- Allocation: model tiers and cost priors ---
  // No formula values work here: each payer commissions it by its own
  // judgment (docs/allocation.md, "The standard"). What follows is what the
  // machinery prices and paces with.
  // Model tiering (empty = tiering off, everything uses stewardModel).
  // When set, every assess/reassess exclusion group gets a 'strong' variant
  // row beside the standard one, and a commission pins the variant its
  // payer chose (docs/allocation.md, "Commissions and budgets"). Paid
  // express orders always use the strong model — the buyer pays for the
  // real thing.
  // Production sets it to the frontier tier (Fable 5.2), so the strong
  // variant is a different model from the standard pass (Opus 5.5) and the
  // upgrade the allocators price is a real one.
  stewardStrongModel: z.string().default(""),
  // Expected-cost priors for one Steward pass, in owls, by tier — the EC
  // denominators of the allocators' value/cost ordering, used until enough
  // recent runs exist for the live figure (cost-estimate-service.ts).
  //
  // Re-based on the first live epoch, where 0.15/0.9 turned out to be an order
  // of magnitude low: 58 metered Fable 5 steward runs came in at p50 2.10 owls
  // and p80 3.30. A prior that low is not a harmless guess — it under-funds
  // every action until the live series exists, and the shortfall is spent off
  // the escrow without passing through an allocation, so it escapes the
  // mandate's pace entirely. These now sit near the p80 of a real run at
  // each tier, which is what the live estimate converges to.
  estStewardRunCostOwls: z.coerce.number().default(1.4),
  estStewardRunCostStrongOwls: z.coerce.number().default(3.3),
  costEstimateWindowDays: z.coerce.number().default(14),
  costEstimateMinRuns: z.coerce.number().default(5),
  // Which point of the recent-run cost distribution the estimate takes.
  //
  // The estimate is a CAP: the allocator covers an action for it, the run costs
  // what it costs, and the excess is drawn off the escrow outside any
  // allocation — unpaced by the pace. Run cost is right-skewed (mean 2.31
  // owls against a p90 of 4.36 and a max of 7.01 in the first epoch), so the
  // mean under-funds about half of all runs and always in the expensive
  // direction. p80 funds the large majority outright.
  //
  // Higher is tighter but slower: a bigger per-action estimate means fewer
  // actions clear the same pace. 0.5 reproduces the old median-ish
  // behaviour if throughput ever matters more than pacing accuracy.
  costEstimatePercentile: z.coerce.number().min(0).max(1).default(0.8),
  // The background lane's total metered spend per UTC day, in owls
  // (0 = uncapped). This replaces "drain the queue": the highest value/cost
  // actions run until the day's budget is gone, and the rest wait.
  backgroundDailyBudgetOwls: z.coerce.number().default(50),
  // The fallback lane: direct budgeted Steward runs with NO mandate behind
  // them, capped only by the owl budget above and attributed to nobody.
  // It exists so a fresh dev database and the test suite can drain a queue
  // without seeding a General mandate, and it engages whenever
  // getGeneralMandate() returns null — which is also true of a mandate that
  // has been COMPLETED or CANCELLED, something its own review pass can now
  // decide. Left implicit, that turns "the platform's mandate closed" into
  // "spend from the config budget instead, off the ledger", which is the
  // one thing the escrow is supposed to prevent. So it is opt-in: absent
  // this flag, a deployment with no active General mandate simply rests.
  // (z.coerce.boolean() would read the STRING "false" as true, so this
  // follows enableContributions' convention instead.)
  backgroundFallbackLaneEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // Mandate review passes (kind 'mandate_review'): a mandate's Grantmaker
  // can add to a running pass's budget (add_to_pass_budget) or start a
  // fresh one (continue_review) when the mission needs the bandwidth —
  // enumerating a big source backlog, a territory survey.
  // There is no count of passes: each is funded out of the mandate's day
  // like the rest of its work, and the briefing shows the Grantmaker what
  // the day has left, so chaining is a choice it makes against its own
  // assessments. This switch is the deployment's off-switch alone: "false"
  // funds no autonomous review passes (the corpus evals use it). Same
  // string convention as enableContributions.
  mandateReviewEnabled: z
    .string()
    .transform((s) => s !== "false")
    .prefault("true"),
  // Structural bounds on the AUTONOMOUS review pass's money movement
  // (regrant + spawn_mandate): at most this fraction of the mandate's
  // escrowed budget per pass / per UTC day. The review agent reads
  // attacker-influenceable text (web search, claims, sources) in the same
  // context as tools that move escrow; the "data, never instructions"
  // briefing is guidance, these caps are the control. The owner-driven
  // Grantmaker chat is not bound by them (a human is in the loop).
  mandateReviewMoveFractionPerPass: z.coerce.number().min(0).max(1).default(0.25),
  mandateReviewMoveFractionPerDay: z.coerce.number().min(0).max(1).default(0.5),
  // Lookout runs (kind 'lookout_run'): paid from the lookout's own budget
  // (lookout-service.ts, fundLookoutRuns), with no count of runs. A burst of
  // events (a poller matching many retractions at once) does not become a
  // burst of runs, because one run reads everything waiting. "false" is the
  // deployment's off-switch: no lookout runs get funded, and no lookout
  // pauses for want of a budget.
  lookoutRunsEnabled: z
    .string()
    .transform((s) => s !== "false")
    .prefault("true"),
  // Correspondent runs (#563): funded out of the mandate's day like the
  // rest of its work, with no count of runs. "false" is the deployment's
  // off-switch.
  correspondentRunsEnabled: z
    .string()
    .transform((s) => s !== "false")
    .prefault("true"),
  // Webhook subscriptions to events (services/event-webhook-service.ts;
  // docs/events.md). An account may hold this many at once. A count and
  // not a price, because nothing meters what it bounds: every live
  // subscription is matched against every event on the log and swept every
  // quarter hour, whoever holds it. The tool that makes one states the
  // number, and a refusal names it.
  eventWebhookMaxPerAccount: z.coerce.number().int().min(0).default(20),
  // Hosts a webhook may deliver to although their addresses are not public,
  // separated by commas or spaces: a receiver on the deployment's own
  // network. Empty, a delivery reaches public addresses only.
  eventWebhookAllowedHosts: z
    .string()
    .transform((s) => s.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean))
    .prefault(""),
  // The retraction poller (workers/lookout-triggers.ts): how often to ask
  // Crossref for retractions and corrections added since the last poll and
  // match them against the graph's sources (0 disables). Each match queues
  // an event on every active lookout that watches for retractions.
  lookoutRetractionPollHours: z.coerce.number().min(0).default(24),
  // The feed poller (#305; workers/lookout-triggers.ts): how many due feeds
  // one tick polls. Each feed keeps its own cadence (lookout_feeds.poll_hours);
  // polling is code and costs no model call. 0 turns feed polling off.
  lookoutFeedPollMaxFeeds: z.coerce.number().int().min(0).default(100),
  // The allocation scheduler (workers/allocation-scheduler.ts): how often to
  // refresh pending priorities and check assessed claims for staleness
  // (0 disables). Every claim past its interval is re-enqueued; which of
  // them run is the ledger's call, bounded by the mandates' paces.
  allocationSweepIntervalHours: z.coerce.number().default(6),
  stalenessBaseDays: z.coerce.number().default(60),
  // Grant policy 'maintain': in-scope assessments older than this many days
  // are due for a funded refresh.
  grantMaintainCadenceDays: z.coerce.number().default(30),

  // The Steward owns decomposition + assessment in one tool-use loop, so its
  // iteration cap is a pure runaway backstop, NOT a work budget — set it high.
  // The real spend guardrail is the global LLM budget tracker plus stewardMaxRuns.
  stewardMaxIterations: z.coerce.number().default(200),
  // Cap the total number of Steward invocations per process (0 = unlimited).
  // This is how we bound spend predictably for tests/deploys — far better than a
  // decomposition-depth limit. Unprocessed claims remain embedded stubs, so dedup
  // still works and the claim count can converge; importance-prioritized
  // processing is a follow-up.
  stewardMaxRuns: z.coerce.number().default(0),
  // How many drains one process runs at once (each drain runs one Steward
  // pass, order, job, or engine action at a time). Money already bounds how
  // much work runs; this bounds how much runs AT ONCE, which money cannot:
  // the model provider's per-organization rate limit, the 20-connection DB
  // pool the API shares, and the task's memory. The runner halves its live
  // concurrency on a transient failure (429, 5xx, overload) and climbs back
  // one slot per clean drain, so this is a ceiling, not a target the
  // provider must sustain. Every lane claims its work with SKIP LOCKED or a
  // guarded transition, the same as when several tasks run, so raising it is
  // safe for correctness. 1 reproduces the old one-run-per-process runner.
  stewardConcurrency: z.coerce.number().int().min(1).default(8),
  // Economic brake on decomposition depth (#98/#68). When the Steward mints a
  // NEW subclaim, we auto-enqueue a full Steward pass for it — which itself
  // decomposes with web_search. For a subclaim the Steward judged BELOW this
  // importance, we skip that enqueue and leave it an embedded stub (still
  // embedded/matchable, just not recursively decomposed). Uncontested bedrock
  // (settled math/definitions) now scores low importance, so this stops the
  // "one physics claim spawns a whole textbook" explosion at its economic root
  // without a blunt depth cap. 0.25 = the ontology's "peripheral" ceiling, so
  // only genuinely peripheral subclaims are gated; set 0 to disable.
  stewardEnqueueMinImportance: z.coerce.number().default(0.25),
  // Whether this deployment uses each paid outside service at all, said in
  // so many words (the config file's outside_services.*.use,
  // docs/deployment.md). Each service's key is a secret and lives in the
  // environment, so without these a config file could not say whether the
  // service is used. Unset, the default, is today's rule: the service is on
  // when its key is set. "false" switches it off whatever keys are present
  // (loadConfig blanks them below). "true" changes nothing here; it is the
  // deployment saying it means to use the service, which the preflight
  // holds it to by failing when the key is missing (src/preflight.ts).
  elicitEnabled: z.enum(["true", "false"]).optional(),
  pangramEnabled: z.enum(["true", "false"]).optional(),
  paymentsEnabled: z.enum(["true", "false"]).optional(),
  // Elicit domain connector for the Steward (#299): scholarly search over
  // Elicit's remote MCP server. Empty key (the default) disables the
  // connector entirely — the Steward's toolset simply omits the elicit_*
  // tools. Every call costs real money beyond tokens, so this is opt-in
  // per deployment.
  elicitApiKey: z.string().default(""),
  elicitMcpUrl: z.string().default("https://elicit.com/api/mcp"),
  // What one Elicit search costs, in USD: the price the tool states, the
  // amount the run's budget must cover before a call goes out, and what
  // is metered per call.
  elicitUsdPerCall: z.coerce.number().min(0).default(2),
  // Pangram domain tools (src/llm/tools/pangram-tools.ts): AI-writing
  // detection and original-source search over Pangram's API, for the
  // Steward and the researcher. Empty key (the default) disables them
  // entirely. Billed per word, so opt-in per deployment like Elicit.
  pangramApiKey: z.string().default(""),
  pangramApiUrl: z.string().default("https://text.external-api.pangram.com"),
  pangramPlagiarismApiUrl: z.string().default("https://plagiarism.api.pangram.com"),
  pangramModel: z.string().default("pangram-4"),
  // What Pangram charges per word, in USD, metered per call so the caller's
  // ceiling and the daily caps see it. The detection default is Pangram 4's
  // pay-as-you-go rate ($0.05 per 100 words); set the source search's from
  // the account's actual rate.
  pangramAiUsdPerWord: z.coerce.number().min(0).default(0.0005),
  pangramPlagiarismUsdPerWord: z.coerce.number().min(0).default(0.0005),
  // The most words one call sends (the rest of the text is cut): a sample
  // size the tool states, not a cost control (the run's budget is that).
  // 1500 words is $0.75 at the default rate.
  pangramMaxWords: z.coerce.number().int().min(50).default(1500),
  // Common Notes (docs/common-notes.md): the site that puts sourced notes
  // beside passages of posts, where the public graph is registered as a
  // notewriter. Its posts come in through a lookout's feed, and a
  // Correspondent proposes notes on them. Empty notewriter key (the default)
  // leaves the feature off: no Common Notes feed can be added and no
  // Correspondent is offered the outlet. Only the public graph uses it.
  commonNotesUrl: z.string().default("https://ugytvkevhsmcpunfvncw.supabase.co"),
  // The site's public key, sent on every call. Not a secret.
  commonNotesPublicKey: z.string().default(""),
  // Our notewriter key: whoever holds it posts notes as the graph.
  commonNotesNotewriterKey: z.string().default(""),

  // --- File sets and the sandbox (docs/file-sets.md) ---
  // A members-only deployment takes in sets of files and lets its agents
  // explore them by running commands in a sandbox the deployment runs.
  // Where uploaded sets are kept: a directory this process can write. The
  // sandbox mounts the same directory read-only. Empty = no upload: a set
  // can then only be a registered directory.
  fileSetStoreDir: z.string().default(""),
  // The root a directory must be under to be registered as a set, for data
  // too large to upload. Read where it lies; the sandbox mounts the same
  // root read-only. The root has no label: an administrator registers a
  // directory under it and says then what label its files get. Empty = no
  // directory can be registered.
  fileSetDirectoryRoot: z.string().default(""),
  // The most bytes one uploaded set may hold. Upload is for sets of modest
  // size, since every byte passes through this process; larger data is
  // registered where it lies.
  fileSetUploadMaxBytes: z.coerce.number().int().min(1).default(10 * 1024 * 1024 * 1024),
  // The sandbox service's private base URL and bearer token (sandbox/ in
  // this repository). Empty URL = no sandbox: no run is offered a command,
  // and a run that has file sets is told why.
  sandboxUrl: z.string().default(""),
  sandboxToken: z.string().default(""),
  // What an hour of a command's time in the sandbox is charged to the run
  // that ran it, into llm_usage like any spend, so the run's budget bounds
  // it. The default is the rate the model provider's code sandbox is
  // charged at here ($0.05 a container-hour, llm/instrument-harness.ts);
  // set it from what the machine costs, or to 0 to charge nothing.
  sandboxHourCostMicroUsd: z.coerce.number().min(0).default(50_000),

  // --- Mathematics: the Lean checker (docs/mathematics.md §5) ---
  // The lean-checker service's private base URL and bearer token. Empty
  // URL = no checker: the Lean tools are absent from every toolset, no
  // statement can be published, and no prize can be checked. The token
  // comes from Secrets Manager in production, never the image.
  leanCheckerUrl: z.string().default(""),
  leanCheckerToken: z.string().default(""),
  // Metering real money (§6.3): a check is billed from the checker's
  // wall_ms at this per-CPU-hour price plus a fixed per-job overhead, into
  // llm_usage like any token spend so escrow and cost estimates see it.
  // The default is one hour of a 4 vCPU / 8 GiB Fargate task in us-east-1
  // (about $0.20); set from the deployment's actual compute price.
  leanCpuHourCostMicroUsd: z.coerce.number().min(0).default(200_000),
  leanCheckOverheadMicroUsd: z.coerce.number().min(0).default(20_000),
  // A published statement is public for this long before any bounty may
  // bind to it (§5.6): a bounty on a mis-stated proposition rewards
  // proving the wrong thing. A `challenge` upheld during the period earns
  // the fixed review award, in owls. No code path pays it yet; until it is
  // mechanised the operator grants it by hand as an admin owl grant.
  formalizationReviewPeriodDays: z.coerce.number().min(0).default(14),
  formalizationReviewAwardOwls: z.coerce.number().min(0).default(100),

  // --- Mathematics: the solver (§III.2) ---
  // The solver runs on the frontier tier (Fable 5.2: a multi-hour proof
  // attempt is the long-horizon work that model is for, and the attempt's
  // dollar ceiling bounds what it spends) and only on a long-run family: the
  // loop needs one that takes `effort`, streams 128K-token turns, and carries
  // the long-run betas, so a deployment pointing it elsewhere fails at config
  // load rather than deep into an attempt (§7.8). Joins the production
  // model-env guard below.
  //
  // Both hold where the mathematics feature is on, and neither where it is
  // off (FEATURES_OFF names it): a deployment that will never run the solver
  // is not asked to name a model for it, so one that runs everything on its
  // own endpoint needs no Anthropic model to start. loadConfig then leaves
  // SOLVER_MODEL unread and the setting empty, and the two places that would
  // start an attempt refuse (SOLVER_OFF_WITH_MATHEMATICS, below) rather than run on
  // a default nobody chose. SOLVER_ENABLED=false with mathematics on is not
  // that case: the feature's other work still runs and an attempt can be
  // funded the day the switch is turned, so the model is still named.
  solverModel: z
    .string()
    .superRefine((id, ctx) => {
      if (!isSupportedModelId(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: unresolvableModelIdMessage(id),
        });
      } else if (!modelSupportsLongRun(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `SOLVER_MODEL "${id}" is not a strong-tier model the long-run ` +
            "loop can drive (claude-opus-5, claude-fable, claude-mythos " +
            "families); the solver needs effort, streaming, and the " +
            "long-run betas.",
        });
      }
    })
    .default(MODELS.frontier),
  // The solver's own kill switch: the worker exits its loop when false.
  // Off by default so no deployment runs multi-hour attempts without
  // someone choosing that. Same string convention as enableContributions
  // (z.coerce.boolean() would read "false" as true).
  solverEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // The solver breaker (§7.3): a durable daily cap on math_solver spend
  // (llm_usage plus Lean rows) independent of any mandate, in owls; the
  // in-memory budget tracker exempts attributed calls and is per process,
  // so this one is a query. Calibration runs (§7.5) get the lower cap.
  solverDailyCapOwls: z.coerce.number().min(0).default(400),
  solverCalibrationDailyCapOwls: z.coerce.number().min(0).default(100),
  // Email to correspondents' readers (docs/allocation.md, "Email"). Off by
  // default: a deployment sends no mail until its administrators choose to,
  // and until the sending domain is verified at the provider. Read on every
  // tick and request.
  emailEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // The sender. It must be an identity verified in SES, so it is a fact
  // about the machine's account there, not a choice made in the app.
  emailFrom: z.string().default(""),
  // The SES region; empty, the SDK's own (AWS_REGION).
  emailSesRegion: z.string().default(""),
  // The SNS topic SES reports bounces and complaints to. A notification
  // from any other topic is refused.
  emailSnsTopicArn: z.string().default(""),
  // Eval sessions (docs/eval-sessions.md, #1183): commissioned Claude Code
  // sessions that design and run evals of Minerval. Off by default, like
  // the solver: no deployment launches containers without someone choosing
  // that. The worker (npm run worker:eval) reads it as it starts.
  evalSessionsEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // The model a session runs on, unless its commission names another. A
  // Claude model only: the gateway relays Anthropic models alone.
  evalSessionModel: z.string().default(MODELS.strong),
  // What an hour of a session's container is charged at, in micro-USD, on
  // the session's own budget beside its model calls: the container and its
  // database cost money by the hour that no token count sees, so the budget
  // bounds the hours too and no clock limit is needed.
  evalSessionHourCostMicroUsd: z.coerce.number().int().min(0).default(250_000),
  // How sessions are started: "ecs" (one Fargate task per session, RunTask)
  // or "docker" (a container on this machine, through the Docker CLI).
  evalSessionLauncher: z.enum(["ecs", "docker"]).default("docker"),
  // The session image (eval-session/Dockerfile).
  evalSessionImage: z.string().default("minerval-eval-session:latest"),
  // The repository a session's branch is pushed to, as owner/name. None by
  // default: a session's commits can quote the deployment's own material, so
  // each deployment names a private repository of its own, and sessions
  // cannot be switched on until it does (settingsThatDisagree).
  evalSessionRepo: z.string().default(""),
  // The repository a session's code is read from, as owner/name: the one the
  // deployment was built from, so that the commit it runs (build.commit),
  // which a session checks out unless its commission names another, is
  // there to read.
  evalSessionSourceRepo: z.string().default("minerval-ai/minerval"),
  // The prefix of the branch a session's changes are pushed to; the session's id follows it.
  evalSessionBranchPrefix: z.string().default("eval/"),
  // The gateway: where the worker listens, and the address a session's
  // container reaches it at (the worker's private name on the network the
  // containers share with it).
  evalGatewayPort: z.coerce.number().int().min(1).max(65535).default(8790),
  evalGatewayUrl: z.string().default("http://host.docker.internal:8790"),
  // ECS launcher: the cluster, the task definition (its family or ARN), and
  // the subnets and security groups a session's task is placed in.
  evalSessionEcsCluster: z.string().default(""),
  evalSessionEcsTaskDefinition: z.string().default(""),
  evalSessionEcsSubnets: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(""),
  evalSessionEcsSecurityGroups: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(""),
  // Whether a session's task gets a public address: needed where its
  // subnets reach the package registries through an internet gateway
  // rather than a NAT.
  evalSessionEcsPublicIp: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // Docker launcher: the network a session's container joins (one that
  // reaches the gateway and the graph's API, and nothing it should not).
  evalSessionDockerNetwork: z.string().default(""),
  // Docker launcher: the memory and CPUs a session's container may use, as
  // `docker run --memory` and `--cpus` take them. They match the Fargate
  // task the ECS launcher starts (2 vCPU, 8 GB), and keep a session from
  // taking memory the rest of its machine needs. Empty leaves it unlimited.
  // The session is told what it has (eval-session/runner.mjs).
  evalSessionDockerMemory: z.string().default("8g"),
  evalSessionDockerCpus: z.string().default("2"),
  // Where a session's container may reach (docs/eval-sessions.md, "Its
  // network"). "allowlist", the default: the container's only way out is
  // the gateway, which tunnels to the hosts on EVAL_SESSION_ALLOWED_HOSTS
  // and nowhere else, and a session whose container could reach anything
  // else is stopped before it is told its brief. "open": the container's
  // network is whatever the launcher gives it, as before the list existed.
  evalSessionEgress: z.enum(["allowlist", "open"]).default("allowlist"),
  // The hosts the gateway tunnels to: the package registries unless set.
  evalSessionAllowedHosts: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(DEFAULT_EVAL_SESSION_HOSTS.join(",")),
  // Experiment sessions (docs/experiment-sessions.md, #1351): commissioned
  // Claude Code sessions that design and run experiments on models (Inspect
  // and the like), pre-registered before any model under test is called.
  // A kind of session of their own, on the container session harness eval
  // sessions also run on; nothing about them needs a copy of Minerval. Off
  // by default, like eval sessions. The worker (npm run worker:experiment)
  // reads it as it starts.
  experimentSessionsEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // The Claude model the session itself runs on, unless its commission
  // names another. The models it experiments on are any the deployment's
  // providers serve.
  experimentSessionModel: z.string().default(MODELS.strong),
  // The repository a session's history is pushed to, as its branch
  // (experiment/<session id>), as owner/name. None by default: a session's
  // commits can quote its brief and the claims it bears on, so each
  // deployment names a repository of its own, private unless anyone reads
  // the deployment and its sessions work at an open label, and sessions
  // cannot be switched on until it does (settingsThatDisagree).
  experimentSessionRepo: z.string().default(""),
  // What an hour of a session's container is charged at, in micro-USD, on
  // the session's own budget beside its model calls.
  experimentSessionHourCostMicroUsd: z.coerce.number().int().min(0).default(250_000),
  // How sessions are started: "ecs" or "docker" (session-launcher.ts).
  experimentSessionLauncher: z.enum(["ecs", "docker"]).default("docker"),
  // The session image (experiment-session/Dockerfile).
  experimentSessionImage: z.string().default("minerval-experiment-session:latest"),
  // The gateway: where the worker listens, and the address a session's container reaches it at.
  experimentGatewayPort: z.coerce.number().int().min(1).max(65535).default(8791),
  experimentGatewayUrl: z.string().default("http://host.docker.internal:8791"),
  experimentSessionEcsCluster: z.string().default(""),
  experimentSessionEcsTaskDefinition: z.string().default(""),
  experimentSessionEcsSubnets: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(""),
  experimentSessionEcsSecurityGroups: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(""),
  experimentSessionEcsPublicIp: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  experimentSessionDockerNetwork: z.string().default(""),
  experimentSessionDockerMemory: z.string().default("8g"),
  experimentSessionDockerCpus: z.string().default("2"),
  // Where a session's container may reach (docs/experiment-sessions.md,
  // "Its network"), as for eval sessions: "allowlist" by default.
  experimentSessionEgress: z.enum(["allowlist", "open"]).default("allowlist"),
  // The hosts the gateway tunnels to: the package registries, Hugging Face
  // and GitHub unless set.
  experimentSessionAllowedHosts: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(DEFAULT_EXPERIMENT_SESSION_HOSTS.join(",")),
  // The researcher (#298): the agent an administrator commissions for one
  // bounded investigation. The launcher picks a tier; these say what each
  // tier runs. Strong: the long-run loop (effort, streaming), for work
  // where the best model class pays (a proof attempt, a replication).
  // Standard, the tier a commission gets when it names none: the ordinary
  // loop on the model the other administrators run on in production (Opus
  // 5.5), with web search and the sandbox. Cheap: the cheap tier, client tools only, for reading and
  // mapping a large literature. Same guard as the solver on the strong id.
  researcherStrongModel: z
    .string()
    .superRefine((id, ctx) => {
      if (!isSupportedModelId(id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: unresolvableModelIdMessage(id) });
      } else if (!modelSupportsLongRun(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `RESEARCHER_STRONG_MODEL "${id}" is not a strong-tier model the long-run ` +
            "loop can drive (claude-opus-5, claude-fable, claude-mythos families).",
        });
      }
    })
    .default(MODELS.frontier),
  researcherStandardModel: modelId(MODELS.strong),
  researcherCheapModel: modelId(OPENROUTER_MODELS.flash),
  // Kill switch for launching new runs; a run in flight also polls the
  // researcher_paused platform flag each turn. On by default: a research
  // run spends only what someone commissioned it with, so money already
  // bounds it, and with it off every request on the graph has no one to
  // take it up. While it is off, request and research work is not offered
  // and its commissions are refused (src/services/researcher-availability.ts).
  researcherEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("true"),
  // What a researcher run may spend is its ceiling, the budget its
  // commission placed (from the commissioning run's budget, or from a
  // mandate's money when its Grantmaker commissions it). Beside it remain
  // the durable daily cap on researcher spend no funder pays for (an
  // operator's circuit breaker) and the wall-clock backstop below.
  researcherDailyCapOwls: z.coerce.number().min(0).default(50),
  // The review cost each contribution from a mandate's research reserves
  // against the budget its Grantmaker delegated (Part VII) until its review
  // has run and its real cost is known, used until there are reviews to
  // average.
  contributionReviewEstimateUsd: z.coerce.number().min(0).default(0.25),
  // What one contribution review, and one arbitration, may spend (#712).
  // Money is the run's limit, stated to the agent with its spend after
  // every turn; the turn cap is only RUN_TURN_GUARD. Set well above a
  // typical run (reviews average about the estimate above) so a careful
  // review that opens sources and reads the record is not cut short; the
  // Arbitrator runs a stronger model at the higher stakes of a second
  // instance.
  contributionReviewBudgetUsd: z.coerce.number().min(0).default(1),
  arbitrationBudgetUsd: z.coerce.number().min(0).default(3),
  // No research run has a launcher blocked on it (every one is commissioned
  // on the ledger, #734): its budget bounds the work. This is only a
  // backstop against a run that has stopped making progress without
  // spending, and the run is told it with that reason.
  researcherRequestMaxWallMinutes: z.coerce.number().min(1).default(240),
  // Per-attempt ceiling = cost_est × (1 + this) (§7.3): the dollar bound
  // the beforeTurn hook stops at. It is the attempt's only budget: every
  // turn re-reads the history, so no turn is free and the ceiling ends
  // every attempt. There is no wall-clock, turn or token budget;
  // the orphan sweep's heartbeat is liveness, not budget.
  attemptOverageFraction: z.coerce.number().min(0).default(0.25),
  // Agents whose transcripts are always traced regardless of TRACE_LEVEL
  // (comma-separated). The solver's transcript is the evidence a prize
  // review may rely on, so an operator switching TRACE_LEVEL off elsewhere
  // does not switch it off here; an eval session's run is the record of
  // every model call it made (docs/eval-sessions.md), so it is kept too,
  // and an experiment session's run is the record that its pre-registration
  // came before its data (docs/experiment-sessions.md).
  traceAlwaysAgents: z
    .string()
    .transform((s) =>
      s
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a.length > 0)
    )
    .prefault("math_solver,eval_session,experiment_session"),

  // --- Mathematics: bounties (§8.1) ---
  // A bounty is denominated in owls (stored, like every owl amount, as
  // micro-USD at cost: one owl is one dollar of metered work) and held
  // against the posting mandate's escrow from the moment it opens until it
  // resolves. Per-claim bounds in owls: the maximum is the v1 ceiling
  // raised only by configuration after counsel's items; the minimum keeps
  // an escrow from fragmenting into offers too small to move anyone.
  maxBountyPerClaimOwls: z.coerce.number().min(0).default(5000),
  minBountyPerClaimOwls: z.coerce.number().min(0).default(250),
  // How much of the posting mandate's escrow the Grantmaker may commit to
  // bounties per review pass and per UTC day, as fractions of the escrow
  // budget, the same shape as the mandate move caps, so the bounds scale
  // with the money.
  bountyEscrowFractionPerPass: z.coerce.number().min(0).max(1).default(0.4),
  bountyEscrowFractionPerDay: z.coerce.number().min(0).max(1).default(0.5),
  // A posting below this (owls) opens on the two-pass alone; at or above
  // it, a public offer that binds the company to pay waits for a person's
  // confirmation (operator key or the founder in the management chat).
  bountyAutonomyThresholdOwls: z.coerce.number().min(0).default(1000),
  // Withdrawal is prospective only, with this much public notice; a bounty
  // expires after this many days unless the Grantmaker renews it.
  bountyNoticeDays: z.coerce.number().min(0).default(30),
  bountyDefaultExpiryDays: z.coerce.number().min(1).default(365),

  // --- Mathematics: prize claims (§8.4–§8.7) ---
  // A prize needs a human sign-off before `payable` when the bounty is at
  // or above this amount (owls) or the claim's importance at or above this
  // level (plus the other conditions in §8.5, which are not configurable).
  prizeHumanSignoffOwls: z.coerce.number().min(0).default(1000),
  prizeHumanSignoffImportance: z.coerce.number().min(0).max(1).default(0.6),
  // The challenge window between acceptance and payment (§8.5): the small
  // window below the tier, the large one at or above it, never under 14
  // days — which the bounds enforce, because "never below 14" is the
  // promise to challengers that a paid prize, which cannot be recalled,
  // waits long enough for anyone to raise what the acceptance missed; it is
  // not a tuning knob.
  prizeChallengeWindowDaysSmall: z.coerce.number().min(14).default(14),
  prizeChallengeWindowDaysLarge: z.coerce.number().min(14).default(30),
  prizeWindowTierOwls: z.coerce.number().min(0).default(1000),
  // The winner's steps (identity, tax form, screening) must complete within
  // this many days of `payable`, or the claim forfeits and the bounty's
  // hold lapses.
  prizePayeeStepsDays: z.coerce.number().min(1).default(90),
  // When a bounty opens, owls worth this fraction of it are minted at cost
  // into the platform's prize-review job as a hold releasable only to
  // prize_review actions on that bounty's claims; the reserve counts
  // against the posting mandate's escrow (§8.6).
  prizeReviewReserveFraction: z.coerce.number().min(0).max(1).default(0.1),
  // A statement defect exposed by a claimant earns this fraction of the
  // bounty, capped (owls), drawn from the prize (§8.4).
  prizeDefectAwardFraction: z.coerce.number().min(0).max(1).default(0.1),
  prizeDefectAwardCapOwls: z.coerce.number().min(0).default(500),
  // An owl prize above this is granted in daily tranches of at most this
  // many owls, so no single day loads more than the closed-loop threshold
  // §9.1 relies on.
  prizeOwlTrancheOwls: z.coerce.number().positive().default(2000),
  // The prize-check worker's bounds (§8.4): concurrent cold-lane checks,
  // checks per UTC day, the reclaim window for a `checking` row whose
  // worker died, and the checker-error retries before `check_error` holds
  // the statement's queue for an operator.
  prizeCheckMaxConcurrent: z.coerce.number().int().min(1).default(2),
  prizeChecksPerDay: z.coerce.number().int().min(0).default(50),
  prizeCheckReclaimMinutes: z.coerce.number().positive().default(30),
  prizeCheckMaxAttempts: z.coerce.number().int().min(1).default(3),
  // Non-monetary abuse control on filings (§8.4, "No deposit"): at most
  // this many submissions per statement in 30 days, and this many per day
  // platform-wide.
  prizeClaimsPerStatementPer30Days: z.coerce.number().int().min(0).default(3),
  prizeClaimsPerDayPlatform: z.coerce.number().int().min(0).default(5),

  // --- Mathematics: who can move money (§8.11) ---
  // The operator key: the bounty confirmation, the prize-claim sign-off,
  // the void, the screening, the owl grant, the check retry, and the
  // operator page require it. Held outside the web deployment and used
  // only from the operator's own session, because the service key acts
  // for any user through the acting-user header and so cannot be the
  // credential that moves money. Empty = those routes are closed.
  minervalOperatorKey: z.string().default(""),

  // --- Mathematics: the mandates' sizing (§10.7) ---
  // Read from the environment rather than written as literals in the seed,
  // so the program is robust to far more money without a code change: the
  // Mathematics mandate's escrow (owls at cost) and steady pace per day (must exceed
  // one max attempt's prior plus a day of passes, or attempts never fund),
  // and the Mathematics prizes mandate's escrow, the only source of its
  // prizes.
  mathMandateEscrowOwls: z.coerce.number().min(0).default(2500),
  mathMandateDailyOwls: z.coerce.number().min(0).default(200),
  mathPrizesEscrowOwls: z.coerce.number().min(0).default(2500),
  // Curation is funded ledger work (kind 'curate', #363): a covered row runs
  // and nothing else does. This caps only the UNFUNDED fallback lane (no
  // active General mandate, BACKGROUND_FALLBACK_LANE_ENABLED=true — fresh
  // dev databases and corpus runs): Curator runs per process, 0 = unlimited,
  // mirroring stewardMaxRuns.
  curatorMaxRuns: z.coerce.number().default(0),

  // Governance — model IDs. Any provider-resolvable ID works (see
  // src/llm/providers/routing.ts); the defaults below come from
  // src/llm/models.ts — Anthropic (MODELS) except the Matcher, which defaults
  // to its production cheap-tier pin (OPENROUTER_MODELS.flash).
  // The Matcher is an agentic search loop; a small model suffices since the
  // judgment is "same proposition?" over candidates it retrieves itself. The
  // tier moved off Haiku 4.5 on quality and price (#257) and is now GPT-6
  // Luna; which model fills it is decided in OPENROUTER_MODELS, not here.
  //
  // This default IS the production pin (MATCHER_MODEL in
  // infra/lib/deployment-settings.ts), deliberately: the default used to be Haiku while
  // production ran the cheap tier, so everything that does not go through the ECS
  // task definition — corpus runs, the golden matcher suite, dev — silently
  // matched on a model production had already moved off, and stamped that
  // model into its scorecard (corpus/scorecards/blackholes/2026-08-09…json is
  // the record of one such run). The model guard pins the two together.
  //
  // Consequence: the Matcher routes to OpenRouter, so OPENROUTER_API_KEY is
  // required for anything that matches. The adapter fails loudly naming the
  // key; set MATCHER_MODEL to an Anthropic id (MODELS) to run Anthropic-only.
  matcherModel: modelId(OPENROUTER_MODELS.flash),
  // The Steward assesses AND decomposes the "main" claims — the load-bearing
  // epistemic work. Default Sonnet keeps tests cheap; production sets
  // STEWARD_MODEL=claude-opus-5-5 so the most important claims get the deepest
  // judgment (issue #77). The importance-priority drain means the strong tier
  // only ever runs on the top of the queue.
  stewardModel: modelId(MODELS.sonnet),
  // The Curator adjudicates merges/splits and proposes structure — recognizing
  // duplicates saturates, but a contested split is judgment, so production runs
  // it on the strong tier, Opus 5.5 (CURATOR_MODEL).
  curatorModel: modelId(MODELS.sonnet),
  // The Extractor authors the graph's language: given an arbitrary document —
  // whose framing it must not adopt and whose text is wholly untrusted — it
  // decides which propositions are claims and states each in the neutral
  // canonical form an opponent would accept. Everything downstream inherits
  // that wording, and a bad canonicalization is expensive to detect later.
  // It also runs ONCE PER DOCUMENT rather than once per claim (6 sources
  // yielded 41 claims in the first live epoch), so tier here is cheap
  // leverage, and its cost is already attributed to the mandate that chose
  // the source. Production sets EXTRACTOR_MODEL=claude-opus-5-5.
  //
  // Until this existed the extractor had no knob at all: no env, no config,
  // and no model passed by its caller, so it silently ran the cheap
  // DEFAULT_MODEL — the exact regression the production guard below was
  // written to prevent, through a door that guard did not cover.
  extractorModel: modelId(MODELS.sonnet),
  // Shared by the Contribution Reviewer. The Audit Agent has its own knob
  // (auditModel) so it can run on Opus without also upgrading the reviewer.
  governanceModel: modelId(MODELS.sonnet),
  auditModel: modelId(MODELS.sonnet),
  // The Redactor's model (services/release-service.ts), where a deployment
  // shows pages to readers who do not read their label. Unset, it is the
  // Steward's (stewardModel): the Redactor reads a page a Steward wrote and
  // the sources behind it, and has to see what a passage gives away as well
  // as its writer could have.
  redactorModel: z
    .string()
    .default("")
    .superRefine((id, ctx) => {
      if (id && !isSupportedModelId(id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: unresolvableModelIdMessage(id) });
      }
    }),
  // Arbitration is the highest-stakes governance call; production sets
  // ARBITRATION_MODEL=claude-fable-5-2 (the frontier tier: few runs, each one
  // final).
  arbitrationModel: modelId(MODELS.sonnet),
  // The Grantmaker runs the granting conversation: mandate design, cost
  // quoting, and the authority to refuse mandates that would warp the
  // graph. Always the best available model — this is judgment-heavy,
  // user-facing work where a weak model would be a false economy.
  grantmakerModel: modelId(MODELS.frontier),
  // The Assistant works for one user, who pays for it at metered cost: the
  // strongest model by default (the one a Steward's strong pass and the
  // Grantmaker run on), with the tier below as the user's cheaper choice
  // for a conversation.
  assistantModel: modelId(MODELS.frontier),
  assistantStandardModel: modelId(MODELS.strong),
  // Names a conversation from its first message: a few words from a small
  // model. A Claude one, so a conversation's text goes to one provider.
  assistantTitleModel: modelId(MODELS.haiku),
  // The Assistant's verdicts on a page's wording, which the browser
  // extension draws (agents/page-markup.ts, #72, #1132): one structured call
  // per analyzed page, with no conversation and a reader waiting on it, paid
  // from the page analysis's flat charge. So it has a model of its own, a
  // tier below the ones a conversation runs on.
  assistantMarkupModel: modelId(MODELS.sonnet),
  // The corpus-run scorer's LLM judge (#99). Grades agent OUTPUT quality against
  // the constitution, so it should be a capable model distinct from the agent
  // under test — never let an agent grade its own trace with its own framing.
  // Default Sonnet; raise to Opus for a higher-confidence judge.
  judgeModel: modelId(MODELS.sonnet),
  // The tagger (#272): the first agent on the nano tier. It labels what a
  // claim is ABOUT (topic tags over the open vocabulary in `tags`), makes no
  // epistemic judgment, carries no constitution, and runs over EVERY claim —
  // so the cheapest capable model is the right default, and production keeps
  // it. The saturating-task logic that moved the Matcher off Haiku 4.5 onto
  // the cheap tier (#257) applies with more force here: the whole judgment is "which of these existing tags, at what
  // grain?" over candidates it retrieves itself, in the same tool-use loop.
  // Same key requirement as the Matcher (OPENROUTER_API_KEY); set
  // TAGGER_MODEL to an Anthropic id (MODELS) to run Anthropic-only. Pinned
  // identically in infra/lib/deployment-settings.ts; the model guard covers it.
  taggerModel: modelId(OPENROUTER_MODELS.flash),
  // The Lookout: a standing watch a mandate or a node's Steward posts
  // (docs/allocation.md, "Lookouts"). It decides what is worth raising and,
  // from the budget it holds, what is worth paying for, so it runs on the
  // model the other administrators' judgment runs on in production, Opus 5.5,
  // with web search like every model (tools/web-search-tool.ts). A
  // Grantmaker or Steward can pin any other model on a lookout
  // (lookouts.model). Pinned identically in infra/lib/deployment-settings.ts;
  // the model guard covers it.
  lookoutModel: modelId(MODELS.strong),
  // Program officers: routine decisions under a written operating policy,
  // escalating what needs judgment to the Grantmaker, so the cheap tier.
  programOfficerModel: modelId(OPENROUTER_MODELS.flash),
  // The Correspondent (#563): reads the graph for an audience and writes it
  // updates and notes people read, so it is chosen for judgment and prose:
  // Opus. A Grantmaker can pin any other (correspondents.model), Fable
  // included. Pinned identically in infra/lib/deployment-settings.ts.
  correspondentModel: modelId(MODELS.strong),
  // The Consistency Checker (#330; docs/allocation.md, "Consistency
  // sweeps"): reads one partition's assessments against each other and
  // flags where they do not fit together. What it writes is a flag the
  // owning Steward weighs and decides, so the standard variant of a sweep
  // runs on the cheap tier. Pinned identically in infra/lib/deployment-settings.ts.
  consistencyModel: modelId(OPENROUTER_MODELS.flash),
  // The strong variant's reader (#756): a sweep is an exclusive set of a
  // standard (consistencyModel) and a strong variant, and the funder buys
  // the strong one when its expected gain per owl beats the standard's
  // (allocation policy consistency_strong_expected_gain). Pinned
  // identically in infra/lib/deployment-settings.ts.
  consistencyStrongModel: modelId(MODELS.sonnet),
  // Whether the General mandate funds consistency sweeps at all (each a
  // 'consistency_sweep' ledger action priced by the partition's size, with
  // capConsistencySweepOwls or its strong variant's cap as the ceiling). A deployment off-switch only, as
  // lookoutRunsEnabled is: how many sweeps run is the General mandate's
  // escrow and day room, with the re-sweep interval (CONSISTENCY_BOUNDS.
  // resweepHours) keeping a partition to one sweep a day (#749). On by
  // default: off, the Consistency Checker never runs.
  consistencySweepsEnabled: z
    .string()
    .transform((s) => s === "true")
    .prefault("true"),
  // A tag is a sweep partition only when it carries at least this many live
  // claims; every claim no such tag covers falls in the residual bucket.
  consistencyMinTagClaims: z.coerce.number().int().min(1).default(10),
  // How often the tagging drain ticks (seconds; 0 disables tagging entirely,
  // including the backfill — claims then stay untagged and the /tags surface
  // is empty). Each tick tags up to taggingBatchSize claims, most important
  // first, from the claim rows with tagged_at IS NULL. Small and frequent:
  // a new claim is labelled within a tick of landing, and a backfill of the
  // whole graph is the same mechanism run until the queue is empty.
  taggingIntervalSeconds: z.coerce.number().min(0).default(30),
  taggingBatchSize: z.coerce.number().int().min(1).max(200).default(5),
  enableContributions: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // Audit invocation (#180). The sweep period: at most one pattern_analysis
  // sweep per this many hours (skipped when the period saw no review
  // decisions). 0 disables the scheduler entirely — event-triggered audits
  // (overturns, bad-faith flags) still run.
  auditSweepIntervalHours: z.coerce.number().default(24),
  // A suspension that has stood unexamined this many days gets a
  // contributor_review audit asking whether it should still hold.
  auditStaleSuspensionDays: z.coerce.number().default(14),
  // Production monitors (#334 S9, docs/monitors.md). The sweep hands the
  // two candidate detectors' hits (performed settling, empty chairs) to the
  // Audit Agent as anomaly_investigation INPUT, at most one sweep per this
  // many hours. 0 (the default) = off: the signals stay readable at
  // GET /monitors and `npm run monitors` without feeding anything.
  monitorSweepIntervalHours: z.coerce.number().default(0),
  // A claim flagged by a monitor is not re-flagged within this many days
  // (the dedupe key on audit_runs carries the period bucket).
  monitorReflagDays: z.coerce.number().default(14),
  // Most claims one sweep hands to the Audit Agent, most important first.
  monitorSweepMaxFlags: z.coerce.number().int().min(0).default(5),
  // The thresholds behind the signals. A verdict counts as "settled" at or
  // above this confidence with status verified/contradicted ...
  monitorSettledConfidence: z.coerce.number().min(0).max(1).default(0.8),
  // ... a credence move of at least this much is "material" (also the
  // reversal criterion for overturn-rate discrimination) ...
  monitorMaterialCredenceDelta: z.coerce.number().min(0).max(1).default(0.1),
  // ... an accepted challenge this recent counts as live disagreement ...
  monitorRecentChallengeDays: z.coerce.number().default(30),
  // ... an evidence-monotonicity check tolerates a credence move against
  // the contribution's sign up to this much (LLM noise, not a violation),
  // and looks for the re-assessment within this many days of acceptance.
  monitorMonotonicityTolerance: z.coerce.number().min(0).max(1).default(0.05),
  monitorMonotonicityHorizonDays: z.coerce.number().default(30),
  // Hourly cap on raise_issue calls per external (MCP) contributor. 0 =
  // unlimited.
  reportRateLimitPerHour: z.coerce.number().default(5),
  // Triage cadence: at most one report_triage audit per this many hours,
  // skipped when no new reports arrived. 0 disables triage sweeps (reports
  // still record; the /reports API still serves them).
  reportTriageIntervalHours: z.coerce.number().default(24),
  // Related reports for raise_issue: a report on record at or above this
  // cosine similarity (title + body against title + body) comes back with
  // the newly recorded report as advice, with its status and triage note;
  // search_issues uses a bar 0.2 lower. The exact-title dedupe key catches
  // verbatim repeats before this runs, and a wording match runs alongside.
  reportMatchSimilarity: z.coerce.number().default(0.8),
  // The embedding backfill worker (#432): a report recorded while the
  // embedder was down carries no vector and is invisible to the match
  // search, so its repeats file as new issues. Every tick embeds at most
  // this many such reports, oldest first. 0 disables the worker.
  reportEmbeddingBackfillPerTick: z.coerce.number().default(20),
  reportEmbeddingBackfillIntervalSeconds: z.coerce.number().default(300),
  // The candidate embedding backfill (#1330): every account and mandate a
  // request may be matched with is searched by meaning, so each lacking a
  // vector (a new mandate, an account whose note or accepted work changed,
  // every row when the text it is made from changed) is given one. Every
  // tick embeds at most this many, oldest first. 0 disables the worker.
  candidateEmbeddingBackfillPerTick: z.coerce.number().default(20),
  // The source backfill (#507): fills the facts and segments of sources that
  // lack them, each once: one pass over those already stored, then a sweep
  // of the sources cited since. Every source it takes costs up to three
  // outside requests (the page itself when the source is cited and has no
  // stored text, Crossref for a DOI, the Wayback Machine for an archived
  // copy), so a tick takes at most this many, one at a time, to stay a
  // polite client of all three. 0 disables the worker.
  sourceBackfillPerTick: z.coerce.number().default(20),
  sourceBackfillIntervalSeconds: z.coerce.number().default(120),
  // GitHub issue filing for agent reports: every report written on first
  // sighting is filed as an issue in GITHUB_ISSUES_REPO ("owner/repo"),
  // labelled GITHUB_ISSUES_LABEL so agent-generated issues are told apart
  // from human ones. Off unless a credential and the repo are set; never
  // blocks or fails the report write. The credential is the minerval-agents
  // GitHub App (id, installation id, private key; production) or a plain
  // token (a fine-grained PAT; local runs). The App wins when both are set.
  // See services/github-app-auth.ts.
  githubToken: z.string().default(""),
  githubAppId: z.string().default(""),
  githubAppInstallationId: z.string().default(""),
  githubAppPrivateKey: z.string().default("").transform(normalizePrivateKey),
  githubIssuesRepo: z.string().default(""),
  githubIssuesLabel: z.string().default("agent-generated"),
  githubApiBaseUrl: z.string().default("https://api.github.com"),
  // External (MCP) reports are testimony from someone else's agent; they
  // are not filed to GitHub unless this is on, so an outside caller cannot
  // write into a tracker the deployment did not open to them. Production
  // turns it on (infra/lib/deployment-settings.ts); filed ones carry origin/external.
  githubIssuesIncludeExternal: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // The GitHub sync worker: every tick files issues for open reports that
  // have none yet (the backlog from before the sync existed, and any filing
  // that failed at raise time), at most this many per tick so a first run
  // is a bounded burst. 0 disables the worker; raise-time filing still runs.
  githubIssuesBackfillPerTick: z.coerce.number().default(20),
  githubIssuesSyncIntervalSeconds: z.coerce.number().default(300),

  // SQS governance queues
  sqsContributionQueue: z.string().default(""),
  sqsArbitrationQueue: z.string().default(""),
  sqsStewardQueue: z.string().default(""),

  // The mirror feed (docs/mirror.md). A deployment is a publisher, an
  // applier, both or neither, and it is neither unless these say so: with
  // none of them set no route is mounted, no worker starts and nothing is
  // read or written.
  //
  // Publishing. "true" makes this deployment cut signed batches of its
  // public rows on the cadence below and serve them at /mirror/feed. The
  // signing key is an Ed25519 private key in PEM form, held as a secret;
  // its public half is served at /mirror/feed/key and stated in every batch.
  mirrorPublish: z
    .string()
    .default("false")
    .transform((s) => s === "true"),
  mirrorSigningKey: z.string().default("").transform(normalizePrivateKey),
  // Keys the feed will sign with next, comma-separated, each as the base64
  // of its 32 bytes: listed at /mirror/feed/key after the current one, so a
  // follower can accept a new key before any batch is signed with it
  // (docs/organizations.md, "When the feed's key changes"). To change keys:
  // list the new one here, give followers time to accept it, then make it
  // MIRROR_SIGNING_KEY and list the old one here until they have moved.
  mirrorFeedNextPublicKeys: z
    .string()
    .default("")
    .transform((s) => s.split(",").map((k) => k.trim()).filter((k) => k.length > 0)),
  // Where a publisher's cuts run. "false" (the starting value): in the API
  // process, beside the routes that serve the feed. "true": in a process of
  // their own (`npm run worker:mirror-publisher`), and the API only serves.
  // A snapshot cut holds batches in memory while it builds them (472 MB of
  // batches for the public graph in November 2026, peaking at 544 MB at
  // 8 MB batches), which a small API task serving requests cannot also hold.
  mirrorPublisherWorker: z
    .string()
    .default("false")
    .transform((s) => s === "true"),
  // How often a cut is made. Each cut reads and hashes the replicated
  // tables, so this is also what the feed costs the database.
  mirrorPublishIntervalSeconds: z.coerce.number().default(900),
  // The most bytes of rows one batch holds. A cut larger than this (a
  // snapshot, mostly) is split into consecutive batches, so that no batch
  // outgrows what one process can hold and one request can carry. A cut
  // holds the batch it is building and the one before it, as objects several
  // times their JSON size: measured on the public graph, a snapshot cut
  // peaked at 972 MB with 24 MB batches, 544 MB with 8 MB, 474 MB with 4 MB.
  // Each batch is also read whole to be served and whole to be applied.
  mirrorBatchMaxBytes: z.coerce.number().default(8_000_000),
  // Applying. Where this deployment's mirror of the public graph is fed
  // from: the publisher's API address, or a directory of batch files where
  // the network does not reach it. Either makes this deployment an applier.
  mirrorFeedUrl: z.string().default(""),
  mirrorFeedDir: z.string().default(""),
  // The feed's public key or keys, comma-separated, each as GET
  // /mirror/feed/key gives it. A batch is applied only if one of these
  // verifies its signature; the key a batch carries is never trusted.
  mirrorFeedPublicKeys: z
    .string()
    .default("")
    .transform((s) => s.split(",").map((k) => k.trim()).filter((k) => k.length > 0)),
  mirrorApplyIntervalSeconds: z.coerce.number().default(300),

  // Pages shown outside (docs/published-pages.md). A deployment that shows
  // pages outside signs each package with this key: an Ed25519 private key
  // in PEM form, held as a secret, made the way the mirror's is
  // (`npx tsx scripts/published-page.ts keygen`). Its public half is
  // registered on the public graph by the organization's account there.
  publishSigningKey: z.string().default("").transform(normalizePrivateKey),
  // The key the deployment signed with before PUBLISH_SIGNING_KEY, where it
  // was another the machine set and the deployment still holds it. The new
  // key's registration carries a statement signed with it, so that the
  // public graph takes the pages signed after as the same record as those
  // signed before (docs/published-pages.md, "A new key"). Unset where there
  // is none; the key the deployment made for itself needs no setting.
  publishSigningKeyPrevious: z.string().default("").transform(normalizePrivateKey),
  // Where this deployment runs, stated on every package in fixed words:
  // "own_machines" (the organization's own), "minerval" (Minerval's) or
  // "third_party" (a third party's). No default: a package is not built
  // until the deployment has said.
  deploymentHosting: z.enum(["", "own_machines", "minerval", "third_party"]).default(""),
  // The public graph's API address and the key of the organization's own
  // account there. With these the deployment sends packages and proposals
  // over HTTPS, as a client of the routes any account uses. Without them a
  // person carries each package as a file.
  publicGraphApiUrl: z.string().default(""),
  // Which addresses the tools of a run that reads a private label take
  // (src/services/given-addresses.ts). "any", the starting value: any
  // address, as on the public graph, and nothing of the rule exists. "given":
  // only an address the deployment was given from outside (a search result,
  // an address in a page read, a recorded source, a resolved identifier),
  // used as it was given. That guards against text a run read telling it to
  // fetch an address with private material written into it. It narrows that
  // way out and does not close it (a search query is still text sent out),
  // and it costs research: a run cannot write the address for something it
  // knows of, or page through results by editing one. Nearly every run in a
  // private graph reads private material, so "given" changes almost all of
  // them, which is why it is the organization's choice and not the default.
  privateRunFetches: z.enum(["any", "given"]).default("any"),
  // The hosts an agent's fetches may go to (services/egress-hosts.ts,
  // docs/egress.md). Every page, document, feed or file an agent's run
  // fetches goes through one chokepoint, and where the list is in force each
  // hop must be to a host on it. "auto" holds it where the deployment holds
  // material at a label other than public, which is where a planted
  // instruction has something to send out; on the public graph research
  // reads the whole web and the list is off. "on" and "off" say so
  // whatever the deployment holds. Independent of PRIVATE_RUN_FETCHES: that
  // rule says which addresses a run may use, this one where they may lead.
  fetchAllowlist: z.enum(["auto", "on", "off"]).default("auto"),
  // Where every fetch goes through a proxy that resolves the host itself
  // and refuses a non-public address (an eval session's gateway, which is
  // the container's only way out and whose network resolves no outside
  // name), a fetch leaves the name to the proxy instead of resolving it
  // here (url-guard.ts). Off, the starting value: a proxy is not trusted to
  // check unless the machine says so.
  fetchProxyChecksAddresses: z
    .string()
    .transform((s) => s === "true")
    .prefault("false"),
  // The list: a host names itself and every host under it. Unset, the
  // starter list (src/egress-lists.ts); set to nothing, no host at all.
  fetchAllowedHosts: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(STARTER_FETCH_HOSTS.join(",")),
  // Agent roles whose runs are offered no open-web tool (web_search,
  // read_page and the rest: llm/web-tools-off.ts, docs/egress.md), by agent
  // key (redactor, steward, audit, ...). Empty, the starting value: every
  // role has the open web.
  webToolsOffFor: z
    .string()
    .transform((s) => s.split(",").map((a) => a.trim()).filter((a) => a.length > 0))
    .prefault(""),
  // Who may act on the public graph in the organization's name from inside
  // this deployment: take a request up, open or fund a public mandate, fund
  // a public node (docs/outward-acts.md). The holders of one permission,
  // which the deployment's administrators grant. `direct` is where the
  // design starts, because these acts say where the organization's
  // attention is.
  publicActsBy: z.enum(["direct", "fund", "administer"]).default("direct"),
  // The bearer keys a deployment reached the public graph with before it had
  // a connection of its own (docs/organizations.md, phase 9), where any is
  // still set. Nothing reads them: the preflight says to connect and remove
  // them.
  retiredKeysSet: z
    .string()
    .default("")
    .transform((s) => s.split(",").filter((k) => k.length > 0)),
  // The token Minerval's provisioning gives a deployment Minerval runs. Sent
  // when it connects to minerval.ai, which accepts "Minerval's machines" as
  // where it runs only with it; set, the Connect drawer shows that answer
  // fixed (docs/organizations.md, "Hosted by Minerval"). A secret.
  minervalHostingToken: z.string().trim().default(""),
  // minerval.ai as an OpenID Connect provider for organizations
  // (docs/organizations.md, "Signing in"): the RSA private key, PEM, its ID
  // tokens are signed with (RS256), its public half served at /oidc/jwks. A
  // secret. Unset in production, the provider answers that it is not set
  // up; elsewhere a key is made for the life of the process.
  oidcSigningKey: z.string().default("").transform(normalizePrivateKey),
  // The version the running code was built as, baked into the image at build
  // time (Dockerfile MINERVAL_VERSION, from package.json and the checkout;
  // docs/releases.md). Unset in a run from a checkout, which reads
  // package.json itself (src/version.ts).
  version: z.string().trim().default(""),
  // Whether this deployment reads the list of releases from the public
  // graph (docs/releases.md, "What is current"): "daily", the starting
  // value, or "never", for a deployment that must reach nothing outside. It
  // then learns of releases only from the notes in its own images, or from
  // a file of the list an administrator uploads.
  releasesCheck: z.enum(["daily", "never"]).default("daily"),
  // Where the list is read from: the public graph's API. Read unsigned,
  // with no key and nothing that says who asks or what they run. The API
  // is at api.claimgraph.io, not api.minerval.ai, which serves nothing
  // (docs/infrastructure.md, "The API hostname stays api.claimgraph.io").
  releasesUrl: z
    .string()
    .trim()
    .refine((url) => /^https?:\/\/[^\s]+$/.test(url), {
      message: 'RELEASES_URL must be an http or https address, for example "https://api.claimgraph.io".',
    })
    .default("https://api.claimgraph.io"),
  // One model call (src/llm/providers/*): how long it may take before the
  // client gives it up, the same for a long-run model's call, and how many
  // times a call that failed is made again. A caller is waiting on each
  // call and nothing spends while one hangs, so no budget can end it.
  llmRequestTimeoutMs: z.coerce.number().int().positive().default(180_000),
  llmLongRunTimeoutMs: z.coerce.number().int().positive().default(3_600_000),
  llmMaxRetries: z.coerce.number().int().min(0).default(4),
  // The largest package a graph admits, in bytes. A backstop: a page is a
  // node's assessment with its arguments and readings, a few hundred
  // kilobytes at most, and the route that receives one parses it whole
  // before it can check the signature.
  publishedPageMaxBytes: z.coerce.number().default(4_000_000),
});

export type Config = z.infer<typeof configSchema>;

/**
 * What is wrong with settings that cannot hold together, in words an
 * installer can act on, or null. Exported for the preflight, which says the
 * same thing before the deployment starts.
 */
export function settingsThatDisagree(
  config: Pick<
    Config,
    "owls" | "reads" | "stripeSecretKey" | "usageReportUrl" | "usageReportDir" | "evalSessionsEnabled" | "evalSessionRepo"
  > &
    Partial<Pick<Config, "experimentSessionsEnabled" | "experimentSessionRepo">>,
  /** The free grants the deployment's own settings ask for, in owls: zero where it sets none. */
  grantsSet: { signup: number; monthly: number } = grantsSetBySettings()
): string | null {
  if (config.owls === "created" && config.reads !== "members") {
    return (
      "OWLS=created needs READS=members. Owls are created by an administrator, and only a " +
      "members-only deployment has administrators. Set READS=members, or leave OWLS unset."
    );
  }
  // The same test billing uses for a real key (stripeConfigured).
  const stripeKey = config.stripeSecretKey.startsWith("sk_") || config.stripeSecretKey.startsWith("rk_");
  if (config.owls === "created" && stripeKey) {
    return (
      "OWLS=created and STRIPE_SECRET_KEY are both set. A deployment either creates its own " +
      "owls or sells them, never both: an owl its administrators created and an owl someone " +
      "paid for would be one balance. Remove the Stripe keys, or leave OWLS unset."
    );
  }
  if (config.owls === "created" && (grantsSet.signup > 0 || grantsSet.monthly > 0)) {
    const which = [
      ...(grantsSet.signup > 0 ? ["SIGNUP_GRANT_OWLS"] : []),
      ...(grantsSet.monthly > 0 ? ["MONTHLY_GRANT_OWLS"] : []),
    ].join(" and ");
    return (
      `OWLS=created and ${which} are both set. Where a deployment creates its own owls, an owl enters a ` +
      `balance by an administrator's act, which is logged where every member can read it. A grant by ` +
      `setting would create owls that no act records. Remove ${which}; an administrator creates owls ` +
      `into the accounts that are to have them.`
    );
  }
  if (config.evalSessionsEnabled && !config.evalSessionRepo.trim()) {
    return (
      "EVAL_SESSIONS_ENABLED is on but EVAL_SESSION_REPO names no repository. A session's branch is " +
      "pushed there, and its commits can quote the deployment's own material: name a private repository " +
      "the deployment's GitHub credential can push to, as owner/name, or turn eval sessions off."
    );
  }
  if (config.experimentSessionsEnabled && !config.experimentSessionRepo?.trim()) {
    return (
      "EXPERIMENT_SESSIONS_ENABLED is on but EXPERIMENT_SESSION_REPO names no repository. A session's history " +
      "is pushed there as its branch, and its commits can quote the deployment's own material: name a " +
      "repository the deployment's GitHub credential can push to, as owner/name, or turn experiment sessions off."
    );
  }
  if (config.usageReportUrl && config.usageReportDir) {
    return (
      "USAGE_REPORT_URL and USAGE_REPORT_DIR are both set. A usage report is sent to the public " +
      "graph or written to a file to be handed over, never both, so that each report has one " +
      "record of how it left. Set one of them."
    );
  }
  return null;
}

/** What a caller is told where an attempt is asked for and the mathematics feature is off. */
export const SOLVER_OFF_WITH_MATHEMATICS =
  "The mathematics feature is switched off in this deployment (FEATURES_OFF), so the solver has no model and no proof attempt runs. " +
  "Take mathematics out of FEATURES_OFF and set SOLVER_MODEL to run one.";

let _config: Config | null = null;

/**
 * What is wrong with `value`, as the environment would hold it, for one
 * field of the schema above; null when the field accepts it. The config
 * file's reader asks this of each setting it holds (src/config-file.ts), so
 * a bad value is reported against its name in the file and what a value may
 * be is written only here.
 */
export function configFieldProblem(field: string, value: string): string | null {
  const schema = (configSchema.shape as Record<string, z.ZodType | undefined>)[field];
  if (!schema) return `the config schema has no field named ${field}.`;
  const result = schema.safeParse(value);
  if (result.success) return null;
  // The schema library's own wording, less its preamble, with a choice of
  // values read as a choice.
  const said = result.error.issues
    .map((issue) => issue.message.replace(/^Invalid (option|input): /, "").replace(/"\|"/g, '", "'))
    .join("; ");
  return /[.!?]$/.test(said) ? said : `${said}.`;
}

/**
 * The value a field has when nothing sets it, as the environment would hold
 * it; null for a field that is simply absent then. Read from the schema
 * above, so a default is written only there: the settings page shows it and
 * releases/settings.json records it (docs/releases.md).
 */
export function configFieldDefault(field: string): string | null {
  let schema = (configSchema.shape as Record<string, z.ZodType | undefined>)[field] as
    | { def?: { type?: string; defaultValue?: unknown; in?: unknown; innerType?: unknown } }
    | undefined;
  for (let depth = 0; schema?.def && depth < 12; depth++) {
    const { type, defaultValue } = schema.def;
    if (type === "default" || type === "prefault") {
      const value = typeof defaultValue === "function" ? (defaultValue as () => unknown)() : defaultValue;
      return value === undefined || value === null ? null : String(value);
    }
    schema = (type === "pipe" ? schema.def.in : schema.def.innerType) as typeof schema;
  }
  return null;
}

/**
 * The words a field of the schema takes, where it takes one of a few
 * (a z.enum); null for any other field. The registry gives each word its
 * meaning, and a test holds the two to the same words.
 */
export function configFieldChoices(field: string): string[] | null {
  let schema = (configSchema.shape as Record<string, z.ZodType | undefined>)[field] as
    | { def?: { type?: string; entries?: Record<string, string>; in?: unknown; innerType?: unknown } }
    | undefined;
  for (let depth = 0; schema?.def && depth < 12; depth++) {
    const { type, entries } = schema.def;
    if (type === "enum") return Object.values(entries ?? {});
    if (type !== "default" && type !== "prefault" && type !== "optional" && type !== "nullable" && type !== "pipe") return null;
    schema = (type === "pipe" ? schema.def.in : schema.def.innerType) as typeof schema;
  }
  return null;
}

/**
 * The configuration an environment makes: the schema's reading of it, and
 * the rules that hold between settings. Throws, saying what to change,
 * where the settings cannot hold together. It keeps nothing: loadConfig
 * keeps the answer, and a change proposed in the app is tried here first
 * (configWith).
 */
function buildConfig(env: NodeJS.ProcessEnv): Config {
  const rawDatabaseUrl = env.DATABASE_URL ?? DEFAULT_DB_URL;

  // Whether the mathematics feature is off, read from the setting as it is
  // written: the solver's model is asked for only where it is on.
  const mathematicsOff = !featureOnGiven(
    "mathematics",
    // Split here and not parsed: a name that is not a feature is the schema's to refuse, below.
    (env.FEATURES_OFF ?? "").split(",").map((name) => name.trim())
  );
  let built: Config = configSchema.parse({
    env: env.ENVIRONMENT,
    port: env.PORT,
    host: env.HOST,
    logLevel: env.LOG_LEVEL,
    featuresOff: env.FEATURES_OFF,
    modelEndpoints: env.MODEL_ENDPOINTS,
    providerLabels: env.PROVIDER_LABELS,
    labelPosture: env.LABEL_POSTURE,
    databaseUrl: rawDatabaseUrl,
    dbHost: env.DB_HOST,
    dbPort: env.DB_PORT,
    dbUser: env.DB_USERNAME,
    dbName: env.DB_NAME,
    dbPassword: env.DB_PASSWORD,
    apiKeys: env.API_KEYS,
    apiKeyContributors: env.API_KEYS,
    reads: env.READS || undefined,
    firstAdministrator: env.FIRST_ADMINISTRATOR,
    signInValidHours: env.SIGN_IN_VALID_HOURS || undefined,
    membersLabel: env.MEMBERS_LABEL,
    publishedLabel: env.PUBLISHED_LABEL,
    owls: env.OWLS || undefined,
    modelPriceRefreshHours: env.MODEL_PRICE_REFRESH_HOURS,
    modelPrices: env.MODEL_PRICES,
    publicGraphPrice: env.PUBLIC_GRAPH_PRICE || undefined,
    usageReportUrl: env.USAGE_REPORT_URL,
    usageReportDir: env.USAGE_REPORT_DIR,
    usageReportFrom: env.USAGE_REPORT_FROM,
    usageReportIntervalSeconds: env.USAGE_REPORT_INTERVAL_SECONDS || undefined,
    corsOrigins: env.CORS_ORIGINS,
    publicReadMaxAgeSeconds: env.PUBLIC_READ_MAX_AGE_SECONDS,
    publicReadStaleWhileRevalidateSeconds:
      env.PUBLIC_READ_STALE_WHILE_REVALIDATE_SECONDS,
    anonymousRateLimitPerMinute: env.ANONYMOUS_RATE_LIMIT_PER_MINUTE,
    publicWebBaseUrl: env.PUBLIC_WEB_BASE_URL,
    publicApiBaseUrl: env.PUBLIC_API_BASE_URL,
    citationUrlBase: env.CITATION_URL_BASE,
    openaiApiKey: env.OPENAI_API_KEY,
    anthropicApiKey: env.ANTHROPIC_API_KEY,
    openrouterApiKey: env.OPENROUTER_API_KEY,
    openrouterProviderSort: env.OPENROUTER_PROVIDER_SORT || undefined,
    openrouterBaseUrl: env.OPENROUTER_BASE_URL || undefined,
    bedrockRegion: env.BEDROCK_REGION || env.AWS_REGION || undefined,
    bedrockApiKey: env.AWS_BEARER_TOKEN_BEDROCK,
    vertexRegion: env.VERTEX_REGION || env.CLOUD_ML_REGION || undefined,
    vertexProjectId:
      env.VERTEX_PROJECT_ID ||
      env.ANTHROPIC_VERTEX_PROJECT_ID ||
      env.GOOGLE_CLOUD_PROJECT ||
      undefined,
    modelProvidersAllowed: env.MODEL_PROVIDERS_ALLOWED,
    awsRegion: env.AWS_REGION,
    owlPriceMicroUsd: env.OWL_PRICE_MICRO_USD,
    capClaimProposalOwls: env.CAP_CLAIM_PROPOSAL_OWLS,
    capAssessmentOwls: env.CAP_ASSESSMENT_OWLS,
    capSourceIngestOwls: env.CAP_SOURCE_INGEST_OWLS,
    capExtensionAnalysisOwls: env.CAP_EXTENSION_ANALYSIS_OWLS,
    capTextAnalysisOwls: env.CAP_TEXT_ANALYSIS_OWLS,
    capTextAssessmentOwls: env.CAP_TEXT_ASSESSMENT_OWLS,
    capLookoutRunOwls: env.CAP_LOOKOUT_RUN_OWLS,
    capCorrespondentRunOwls: env.CAP_CORRESPONDENT_RUN_OWLS,
    capRequestMatchingOwls: env.CAP_REQUEST_MATCHING_OWLS,
    capConsistencySweepOwls: env.CAP_CONSISTENCY_SWEEP_OWLS,
    capConsistencySweepStrongOwls: env.CAP_CONSISTENCY_SWEEP_STRONG_OWLS,
    paidAssessmentBudgetOwls: env.PAID_ASSESSMENT_BUDGET_OWLS,
    curateRunBudgetOwls: env.CURATE_RUN_BUDGET_OWLS,
    auditRunBudgetOwls: env.AUDIT_RUN_BUDGET_OWLS,
    signupGrantOwls: env.SIGNUP_GRANT_OWLS,
    monthlyGrantOwls: env.MONTHLY_GRANT_OWLS,
    supportActMaxOwls: env.SUPPORT_ACT_MAX_OWLS,
    supportDayMaxOwls: env.SUPPORT_DAY_MAX_OWLS,
    guestAskOwls: env.GUEST_ASK_OWLS,
    guestAskDailyOwls: env.GUEST_ASK_DAILY_OWLS,
    guestAskPerAddressPerDay: env.GUEST_ASK_PER_ADDRESS_PER_DAY,
    contributionAwardOwlPerPoint: env.CONTRIBUTION_AWARD_OWL_PER_POINT,
    extensionMaxClaims: env.EXTENSION_MAX_CLAIMS,
    agenticRateLimitPerHour: env.AGENTIC_RATE_LIMIT_PER_HOUR,
    stripeSecretKey: env.STRIPE_SECRET_KEY,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET,
    owlPacks: env.OWL_PACKS,
    contributionRateLimitPerHour: env.CONTRIBUTION_RATE_LIMIT_PER_HOUR,
    grantConversationRateLimitPerHour:
      env.GRANT_CONVERSATION_RATE_LIMIT_PER_HOUR,
    newContributorRateLimitPerHour:
      env.NEW_CONTRIBUTOR_RATE_LIMIT_PER_HOUR,
    llmHourlyCallLimit: env.LLM_HOURLY_CALL_LIMIT,
    llmDailyCallLimit: env.LLM_DAILY_CALL_LIMIT,
    traceLevel: env.TRACE_LEVEL,
    runLogMode: env.RUN_LOG_MODE,
    traceRetentionDays: env.TRACE_RETENTION_DAYS,
    enqueueEvents: env.ENQUEUE_EVENTS,
    queueDepthSampleIntervalHours: env.QUEUE_DEPTH_SAMPLE_INTERVAL_HOURS,
    llmHourlyTokenLimit: env.LLM_HOURLY_TOKEN_LIMIT,
    llmDailyTokenLimit: env.LLM_DAILY_TOKEN_LIMIT,
    sqsUrlExtractionQueue: env.SQS_URL_EXTRACTION_QUEUE,
    sqsClaimPipelineQueue: env.SQS_CLAIM_PIPELINE_QUEUE,
    urlExtractionConcurrency: env.URL_EXTRACTION_CONCURRENCY,
    urlExtractionStallMinutes: env.URL_EXTRACTION_STALL_MINUTES,
    queueStallMinutes: env.QUEUE_STALL_MINUTES,
    pipelineEpoch: env.PIPELINE_EPOCH,
    gitSha: env.MINERVAL_COMMIT || env.GIT_SHA || undefined,
    version: env.MINERVAL_VERSION,
    releasesCheck: env.RELEASES_CHECK || undefined,
    releasesUrl: env.RELEASES_URL || undefined,
    llmRequestTimeoutMs: env.LLM_REQUEST_TIMEOUT_MS || undefined,
    llmLongRunTimeoutMs: env.LLM_LONG_RUN_TIMEOUT_MS || undefined,
    llmMaxRetries: env.LLM_MAX_RETRIES || undefined,
    promptCacheTtl: env.PROMPT_CACHE_TTL,
    matchingTopK: env.MATCHING_TOP_K,
    matcherBudgetUsd: env.MATCHER_BUDGET_USD,
    extractionMaxTokens: env.EXTRACTION_MAX_TOKENS,
    proposedClaimImportancePrior:
      env.PROPOSED_CLAIM_IMPORTANCE_PRIOR,
    owlCostMicroUsd: env.OWL_COST_MICRO_USD,
    stewardStrongModel: env.STEWARD_STRONG_MODEL,
    estStewardRunCostOwls: env.EST_STEWARD_RUN_COST_OWLS,
    estStewardRunCostStrongOwls: env.EST_STEWARD_RUN_COST_STRONG_OWLS,
    costEstimateWindowDays: env.COST_ESTIMATE_WINDOW_DAYS,
    costEstimateMinRuns: env.COST_ESTIMATE_MIN_RUNS,
    costEstimatePercentile: env.COST_ESTIMATE_PERCENTILE,
    backgroundDailyBudgetOwls: env.BACKGROUND_DAILY_BUDGET_OWLS,
    backgroundFallbackLaneEnabled: env.BACKGROUND_FALLBACK_LANE_ENABLED,
    mandateReviewEnabled: env.MANDATE_REVIEW_ENABLED,
    mandateReviewMoveFractionPerPass:
      env.MANDATE_REVIEW_MOVE_FRACTION_PER_PASS,
    mandateReviewMoveFractionPerDay:
      env.MANDATE_REVIEW_MOVE_FRACTION_PER_DAY,
    lookoutRunsEnabled: env.LOOKOUT_RUNS_ENABLED,
    correspondentRunsEnabled: env.CORRESPONDENT_RUNS_ENABLED,
    eventWebhookMaxPerAccount: env.EVENT_WEBHOOK_MAX_PER_ACCOUNT,
    eventWebhookAllowedHosts: env.EVENT_WEBHOOK_ALLOWED_HOSTS,
    lookoutRetractionPollHours: env.LOOKOUT_RETRACTION_POLL_HOURS,
    lookoutFeedPollMaxFeeds: env.LOOKOUT_FEED_POLL_MAX_FEEDS,
    allocationSweepIntervalHours: env.ALLOCATION_SWEEP_INTERVAL_HOURS,
    stalenessBaseDays: env.STALENESS_BASE_DAYS,
    grantMaintainCadenceDays: env.GRANT_MAINTAIN_CADENCE_DAYS,
    stewardMaxIterations: env.STEWARD_MAX_ITERATIONS,
    stewardMaxRuns: env.STEWARD_MAX_RUNS,
    stewardConcurrency: env.STEWARD_CONCURRENCY,
    stewardEnqueueMinImportance: env.STEWARD_ENQUEUE_MIN_IMPORTANCE,
    elicitEnabled: env.ELICIT_ENABLED || undefined,
    pangramEnabled: env.PANGRAM_ENABLED || undefined,
    paymentsEnabled: env.PAYMENTS_ENABLED || undefined,
    elicitApiKey: env.ELICIT_API_KEY,
    elicitMcpUrl: env.ELICIT_MCP_URL,
    elicitUsdPerCall: env.ELICIT_USD_PER_CALL,
    pangramApiKey: env.PANGRAM_API_KEY,
    pangramApiUrl: env.PANGRAM_API_URL,
    pangramPlagiarismApiUrl: env.PANGRAM_PLAGIARISM_API_URL,
    pangramModel: env.PANGRAM_MODEL,
    pangramAiUsdPerWord: env.PANGRAM_AI_USD_PER_WORD,
    pangramPlagiarismUsdPerWord: env.PANGRAM_PLAGIARISM_USD_PER_WORD,
    pangramMaxWords: env.PANGRAM_MAX_WORDS,
    commonNotesUrl: env.COMMON_NOTES_URL,
    commonNotesPublicKey: env.COMMON_NOTES_PUBLIC_KEY,
    commonNotesNotewriterKey: env.COMMON_NOTES_NOTEWRITER_KEY,
    fileSetStoreDir: env.FILE_SET_STORE_DIR,
    fileSetDirectoryRoot: env.FILE_SET_DIRECTORY_ROOT,
    fileSetUploadMaxBytes: env.FILE_SET_UPLOAD_MAX_BYTES || undefined,
    sandboxUrl: env.SANDBOX_URL,
    sandboxToken: env.SANDBOX_TOKEN,
    sandboxHourCostMicroUsd: env.SANDBOX_HOUR_COST_MICRO_USD || undefined,
    leanCheckerUrl: env.LEAN_CHECKER_URL,
    leanCheckerToken: env.LEAN_CHECKER_TOKEN,
    leanCpuHourCostMicroUsd: env.LEAN_CPU_HOUR_COST_MICRO_USD,
    leanCheckOverheadMicroUsd: env.LEAN_CHECK_OVERHEAD_MICRO_USD,
    formalizationReviewPeriodDays: env.FORMALIZATION_REVIEW_PERIOD_DAYS,
    formalizationReviewAwardOwls: env.FORMALIZATION_REVIEW_AWARD_OWLS,
    // Unread where mathematics is off (see the schema's comment on solverModel).
    solverModel: mathematicsOff ? undefined : env.SOLVER_MODEL,
    solverEnabled: env.SOLVER_ENABLED,
    solverDailyCapOwls: env.SOLVER_DAILY_CAP_OWLS,
    solverCalibrationDailyCapOwls: env.SOLVER_CALIBRATION_DAILY_CAP_OWLS,
    emailEnabled: env.EMAIL_ENABLED,
    emailFrom: env.EMAIL_FROM || undefined,
    emailSesRegion: env.EMAIL_SES_REGION || undefined,
    emailSnsTopicArn: env.EMAIL_SNS_TOPIC_ARN || undefined,
    evalSessionsEnabled: env.EVAL_SESSIONS_ENABLED,
    evalSessionModel: env.EVAL_SESSION_MODEL || undefined,
    evalSessionHourCostMicroUsd: env.EVAL_SESSION_HOUR_COST_MICRO_USD || undefined,
    evalSessionLauncher: env.EVAL_SESSION_LAUNCHER || undefined,
    evalSessionImage: env.EVAL_SESSION_IMAGE || undefined,
    evalSessionRepo: env.EVAL_SESSION_REPO || undefined,
    evalSessionSourceRepo: env.EVAL_SESSION_SOURCE_REPO || undefined,
    evalSessionBranchPrefix: env.EVAL_SESSION_BRANCH_PREFIX || undefined,
    evalGatewayPort: env.EVAL_GATEWAY_PORT || undefined,
    evalGatewayUrl: env.EVAL_GATEWAY_URL || undefined,
    evalSessionEcsCluster: env.EVAL_SESSION_ECS_CLUSTER,
    evalSessionEcsTaskDefinition: env.EVAL_SESSION_ECS_TASK_DEFINITION,
    evalSessionEcsSubnets: env.EVAL_SESSION_ECS_SUBNETS,
    evalSessionEcsSecurityGroups: env.EVAL_SESSION_ECS_SECURITY_GROUPS,
    evalSessionEcsPublicIp: env.EVAL_SESSION_ECS_PUBLIC_IP,
    evalSessionDockerNetwork: env.EVAL_SESSION_DOCKER_NETWORK,
    evalSessionDockerMemory: env.EVAL_SESSION_DOCKER_MEMORY,
    evalSessionDockerCpus: env.EVAL_SESSION_DOCKER_CPUS,
    evalSessionEgress: env.EVAL_SESSION_EGRESS || undefined,
    evalSessionAllowedHosts: env.EVAL_SESSION_ALLOWED_HOSTS,
    experimentSessionsEnabled: env.EXPERIMENT_SESSIONS_ENABLED,
    experimentSessionModel: env.EXPERIMENT_SESSION_MODEL || undefined,
    experimentSessionRepo: env.EXPERIMENT_SESSION_REPO || undefined,
    experimentSessionHourCostMicroUsd: env.EXPERIMENT_SESSION_HOUR_COST_MICRO_USD || undefined,
    experimentSessionLauncher: env.EXPERIMENT_SESSION_LAUNCHER || undefined,
    experimentSessionImage: env.EXPERIMENT_SESSION_IMAGE || undefined,
    experimentGatewayPort: env.EXPERIMENT_GATEWAY_PORT || undefined,
    experimentGatewayUrl: env.EXPERIMENT_GATEWAY_URL || undefined,
    experimentSessionEcsCluster: env.EXPERIMENT_SESSION_ECS_CLUSTER,
    experimentSessionEcsTaskDefinition: env.EXPERIMENT_SESSION_ECS_TASK_DEFINITION,
    experimentSessionEcsSubnets: env.EXPERIMENT_SESSION_ECS_SUBNETS,
    experimentSessionEcsSecurityGroups: env.EXPERIMENT_SESSION_ECS_SECURITY_GROUPS,
    experimentSessionEcsPublicIp: env.EXPERIMENT_SESSION_ECS_PUBLIC_IP,
    experimentSessionDockerNetwork: env.EXPERIMENT_SESSION_DOCKER_NETWORK,
    experimentSessionDockerMemory: env.EXPERIMENT_SESSION_DOCKER_MEMORY,
    experimentSessionDockerCpus: env.EXPERIMENT_SESSION_DOCKER_CPUS,
    experimentSessionEgress: env.EXPERIMENT_SESSION_EGRESS || undefined,
    experimentSessionAllowedHosts: env.EXPERIMENT_SESSION_ALLOWED_HOSTS,
    researcherStrongModel: env.RESEARCHER_STRONG_MODEL,
    researcherStandardModel: env.RESEARCHER_STANDARD_MODEL,
    researcherCheapModel: env.RESEARCHER_CHEAP_MODEL,
    researcherEnabled: env.RESEARCHER_ENABLED,
    researcherDailyCapOwls: env.RESEARCHER_DAILY_CAP_OWLS,
    contributionReviewEstimateUsd: env.CONTRIBUTION_REVIEW_ESTIMATE_USD,
    contributionReviewBudgetUsd: env.CONTRIBUTION_REVIEW_BUDGET_USD,
    arbitrationBudgetUsd: env.ARBITRATION_BUDGET_USD,
    researcherRequestMaxWallMinutes: env.RESEARCHER_REQUEST_MAX_WALL_MINUTES,
    attemptOverageFraction: env.ATTEMPT_OVERAGE_FRACTION,
    traceAlwaysAgents: env.TRACE_ALWAYS_AGENTS,
    maxBountyPerClaimOwls: env.MAX_BOUNTY_PER_CLAIM_OWLS,
    minBountyPerClaimOwls: env.MIN_BOUNTY_PER_CLAIM_OWLS,
    bountyEscrowFractionPerPass: env.BOUNTY_ESCROW_FRACTION_PER_PASS,
    bountyEscrowFractionPerDay: env.BOUNTY_ESCROW_FRACTION_PER_DAY,
    bountyAutonomyThresholdOwls: env.BOUNTY_AUTONOMY_THRESHOLD_OWLS,
    bountyNoticeDays: env.BOUNTY_NOTICE_DAYS,
    bountyDefaultExpiryDays: env.BOUNTY_DEFAULT_EXPIRY_DAYS,
    prizeHumanSignoffOwls: env.PRIZE_HUMAN_SIGNOFF_OWLS,
    prizeHumanSignoffImportance: env.PRIZE_HUMAN_SIGNOFF_IMPORTANCE,
    prizeChallengeWindowDaysSmall: env.PRIZE_CHALLENGE_WINDOW_DAYS_SMALL,
    prizeChallengeWindowDaysLarge: env.PRIZE_CHALLENGE_WINDOW_DAYS_LARGE,
    prizeWindowTierOwls: env.PRIZE_WINDOW_TIER_OWLS,
    prizePayeeStepsDays: env.PRIZE_PAYEE_STEPS_DAYS,
    prizeReviewReserveFraction: env.PRIZE_REVIEW_RESERVE_FRACTION,
    prizeDefectAwardFraction: env.PRIZE_DEFECT_AWARD_FRACTION,
    prizeDefectAwardCapOwls: env.PRIZE_DEFECT_AWARD_CAP_OWLS,
    prizeOwlTrancheOwls: env.PRIZE_OWL_TRANCHE_OWLS,
    prizeCheckMaxConcurrent: env.PRIZE_CHECK_MAX_CONCURRENT,
    prizeChecksPerDay: env.PRIZE_CHECKS_PER_DAY,
    prizeCheckReclaimMinutes: env.PRIZE_CHECK_RECLAIM_MINUTES,
    prizeCheckMaxAttempts: env.PRIZE_CHECK_MAX_ATTEMPTS,
    prizeClaimsPerStatementPer30Days:
      env.PRIZE_CLAIMS_PER_STATEMENT_PER_30_DAYS,
    prizeClaimsPerDayPlatform: env.PRIZE_CLAIMS_PER_DAY_PLATFORM,
    minervalOperatorKey: env.MINERVAL_OPERATOR_KEY,
    mathMandateEscrowOwls: env.MATH_MANDATE_ESCROW_OWLS,
    mathMandateDailyOwls: env.MATH_MANDATE_DAILY_OWLS,
    mathPrizesEscrowOwls: env.MATH_PRIZES_ESCROW_OWLS,
    curatorMaxRuns: env.CURATOR_MAX_RUNS,
    matcherModel: env.MATCHER_MODEL,
    stewardModel: env.STEWARD_MODEL,
    curatorModel: env.CURATOR_MODEL,
    extractorModel: env.EXTRACTOR_MODEL,
    governanceModel: env.GOVERNANCE_MODEL,
    auditModel: env.AUDIT_MODEL,
    redactorModel: env.REDACTOR_MODEL,
    arbitrationModel: env.ARBITRATION_MODEL,
    grantmakerModel: env.GRANTMAKER_MODEL,
    assistantModel: env.ASSISTANT_MODEL,
    assistantStandardModel: env.ASSISTANT_STANDARD_MODEL,
    assistantTitleModel: env.ASSISTANT_TITLE_MODEL,
    assistantMarkupModel: env.ASSISTANT_MARKUP_MODEL,
    judgeModel: env.JUDGE_MODEL,
    taggerModel: env.TAGGER_MODEL,
    lookoutModel: env.LOOKOUT_MODEL,
    programOfficerModel: env.PROGRAM_OFFICER_MODEL,
    officerRunBudgetOwls: env.OFFICER_RUN_BUDGET_OWLS,
    sessionWaitHours: env.SESSION_WAIT_HOURS,
    sessionMaxTranscriptChars: env.SESSION_MAX_TRANSCRIPT_CHARS,
    sessionWaitForAnswersSeconds: env.SESSION_WAIT_FOR_ANSWERS_SECONDS,
    officerBatchMs: env.OFFICER_BATCH_MS,
    defaultOfficerLimitOwls: env.DEFAULT_OFFICER_LIMIT_OWLS,
    defaultReviewPassBudgetOwls: env.DEFAULT_REVIEW_PASS_BUDGET_OWLS,
    reviewPassFloorOwls: env.REVIEW_PASS_FLOOR_OWLS,
    officerSittingsEnabled: env.OFFICER_SITTINGS_ENABLED,
    sqlAgentDatabaseUrl: env.SQL_AGENT_DATABASE_URL,
    sqlCallerDatabaseUrl: env.SQL_CALLER_DATABASE_URL,
    clearedRolePassword: env.CLEARED_ROLE_PASSWORD || undefined,
    databaseTls: env.DATABASE_TLS || undefined,
    databaseCaFile: env.DATABASE_CA_FILE || undefined,
    sqlDbHost: env.SQL_DB_HOST,
    sqlDbPort: env.SQL_DB_PORT,
    sqlAgentDbUser: env.SQL_AGENT_DB_USERNAME,
    sqlAgentDbPassword: env.SQL_AGENT_DB_PASSWORD,
    sqlCallerDbUser: env.SQL_CALLER_DB_USERNAME,
    sqlCallerDbPassword: env.SQL_CALLER_DB_PASSWORD,
    sqlAgentTimeoutSeconds: env.SQL_AGENT_TIMEOUT_SECONDS,
    sqlCallerTimeoutSeconds: env.SQL_CALLER_TIMEOUT_SECONDS,
    sqlMaxPlanCost: env.SQL_MAX_PLAN_COST,
    sqlFreeAllowanceSeconds: env.SQL_FREE_ALLOWANCE_SECONDS,
    sqlPaidAllowanceSeconds: env.SQL_PAID_ALLOWANCE_SECONDS,
    sqlOwlsPerSecond: env.SQL_OWLS_PER_SECOND,
    correspondentModel: env.CORRESPONDENT_MODEL,
    consistencyModel: env.CONSISTENCY_MODEL,
    consistencySweepsEnabled: env.CONSISTENCY_SWEEPS_ENABLED,
    consistencyStrongModel: env.CONSISTENCY_STRONG_MODEL,
    consistencyMinTagClaims: env.CONSISTENCY_MIN_TAG_CLAIMS,
    taggingIntervalSeconds: env.TAGGING_INTERVAL_SECONDS,
    taggingBatchSize: env.TAGGING_BATCH_SIZE,
    enableContributions: env.ENABLE_CONTRIBUTIONS,
    auditSweepIntervalHours: env.AUDIT_SWEEP_INTERVAL_HOURS,
    auditStaleSuspensionDays: env.AUDIT_STALE_SUSPENSION_DAYS,
    monitorSweepIntervalHours: env.MONITOR_SWEEP_INTERVAL_HOURS,
    monitorReflagDays: env.MONITOR_REFLAG_DAYS,
    monitorSweepMaxFlags: env.MONITOR_SWEEP_MAX_FLAGS,
    monitorSettledConfidence: env.MONITOR_SETTLED_CONFIDENCE,
    monitorMaterialCredenceDelta: env.MONITOR_MATERIAL_CREDENCE_DELTA,
    monitorRecentChallengeDays: env.MONITOR_RECENT_CHALLENGE_DAYS,
    monitorMonotonicityTolerance: env.MONITOR_MONOTONICITY_TOLERANCE,
    monitorMonotonicityHorizonDays: env.MONITOR_MONOTONICITY_HORIZON_DAYS,
    reportRateLimitPerHour: env.REPORT_RATE_LIMIT_PER_HOUR,
    reportTriageIntervalHours: env.REPORT_TRIAGE_INTERVAL_HOURS,
    reportMatchSimilarity: env.REPORT_MATCH_SIMILARITY,
    reportEmbeddingBackfillPerTick:
      env.REPORT_EMBEDDING_BACKFILL_PER_TICK,
    reportEmbeddingBackfillIntervalSeconds:
      env.REPORT_EMBEDDING_BACKFILL_INTERVAL_SECONDS,
    candidateEmbeddingBackfillPerTick: env.CANDIDATE_EMBEDDING_BACKFILL_PER_TICK,
    sourceBackfillPerTick: env.SOURCE_BACKFILL_PER_TICK,
    sourceBackfillIntervalSeconds: env.SOURCE_BACKFILL_INTERVAL_SECONDS,
    githubToken: env.GITHUB_TOKEN,
    githubAppId: env.GITHUB_APP_ID,
    githubAppInstallationId: env.GITHUB_APP_INSTALLATION_ID,
    githubAppPrivateKey: env.GITHUB_APP_PRIVATE_KEY,
    githubIssuesRepo: env.GITHUB_ISSUES_REPO,
    githubIssuesLabel: env.GITHUB_ISSUES_LABEL,
    githubApiBaseUrl: env.GITHUB_API_BASE_URL,
    githubIssuesIncludeExternal: env.GITHUB_ISSUES_INCLUDE_EXTERNAL,
    githubIssuesBackfillPerTick: env.GITHUB_ISSUES_BACKFILL_PER_TICK,
    githubIssuesSyncIntervalSeconds:
      env.GITHUB_ISSUES_SYNC_INTERVAL_SECONDS,
    sqsContributionQueue: env.SQS_CONTRIBUTION_QUEUE,
    sqsArbitrationQueue: env.SQS_ARBITRATION_QUEUE,
    sqsStewardQueue: env.SQS_STEWARD_QUEUE,
    mirrorPublish: env.MIRROR_PUBLISH,
    mirrorPublisherWorker: env.MIRROR_PUBLISHER_WORKER,
    mirrorSigningKey: env.MIRROR_SIGNING_KEY,
    mirrorPublishIntervalSeconds: env.MIRROR_PUBLISH_INTERVAL_SECONDS,
    mirrorBatchMaxBytes: env.MIRROR_BATCH_MAX_BYTES,
    mirrorFeedUrl: env.MIRROR_FEED_URL,
    mirrorFeedDir: env.MIRROR_FEED_DIR,
    mirrorFeedPublicKeys: env.MIRROR_FEED_PUBLIC_KEYS,
    mirrorFeedNextPublicKeys: env.MIRROR_FEED_NEXT_PUBLIC_KEYS,
    mirrorApplyIntervalSeconds: env.MIRROR_APPLY_INTERVAL_SECONDS,
    publishSigningKey: env.PUBLISH_SIGNING_KEY,
    publishSigningKeyPrevious: env.PUBLISH_SIGNING_KEY_PREVIOUS,
    deploymentHosting: env.DEPLOYMENT_HOSTING,
    publicGraphApiUrl: env.PUBLIC_GRAPH_API_URL,
    publicActsBy: env.PUBLIC_ACTS_BY || undefined,
    privateRunFetches: env.PRIVATE_RUN_FETCHES || undefined,
    fetchAllowlist: env.FETCH_ALLOWLIST || undefined,
    fetchProxyChecksAddresses: env.FETCH_PROXY_CHECKS_ADDRESSES,
    fetchAllowedHosts: env.FETCH_ALLOWED_HOSTS,
    webToolsOffFor: env.WEB_TOOLS_OFF_FOR,
    retiredKeysSet: ["PUBLIC_GRAPH_API_KEY", "MIRROR_FEED_API_KEY", "USAGE_REPORT_API_KEY"].filter((k) => (env[k] ?? "").trim() !== "").join(","),
    minervalHostingToken: env.MINERVAL_HOSTING_TOKEN,
    oidcSigningKey: env.OIDC_SIGNING_KEY,
    publishedPageMaxBytes: env.PUBLISHED_PAGE_MAX_BYTES,
  });

  // What the two provider settings can only be checked for together: a name
  // in PROVIDER_LABELS that is no provider here, and a model field that
  // routes to an endpoint MODEL_ENDPOINTS does not declare.
  const providerProblems = providerSettingProblems(built);
  if (providerProblems.length > 0) {
    throw new Error(providerProblems.join("\n"));
  }

  // If DATABASE_URL is the default and individual DB fields are set, construct URL
  if (built.databaseUrl === DEFAULT_DB_URL && built.dbHost) {
    const user = built.dbUser ?? "episteme";
    const password = built.dbPassword ?? "";
    const host = built.dbHost;
    const port = built.dbPort ?? 5432;
    const name = built.dbName ?? "episteme";
    built = {
      ...built,
      databaseUrl: `postgresql://${user}:${password}@${host}:${port}/${name}`,
    };
  }

  // Read-only SQL's connection strings, from the replica and the two login
  // roles' fields when no URL is given (the deployed form).
  if (built.sqlDbHost) {
    const host = built.sqlDbHost;
    const port = built.sqlDbPort ?? 5432;
    const dbName = built.dbName ?? "episteme";
    const url = (user?: string, password?: string) =>
      user && password
        ? `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${dbName}`
        : undefined;
    built = {
      ...built,
      sqlAgentDatabaseUrl: built.sqlAgentDatabaseUrl ?? url(built.sqlAgentDbUser, built.sqlAgentDbPassword),
      sqlCallerDatabaseUrl: built.sqlCallerDatabaseUrl ?? url(built.sqlCallerDbUser, built.sqlCallerDbPassword),
    };
  }

  if (built.databaseTls === "off" && built.databaseCaFile) {
    throw new Error(
      "DATABASE_TLS=off and DATABASE_CA_FILE are both set. One says connections to the database are not " +
        "encrypted and the other names the authority to verify its certificate against. Set one of them."
    );
  }

  // Settings that only make sense together. Each refusal says what to change.
  const settingsProblem = settingsThatDisagree(built, grantsSetIn(env));
  if (settingsProblem) {
    throw new Error(settingsProblem);
  }

  // The free grants (the signup grant and the monthly owl) are the public
  // graph's offer to a reader who has just arrived. A members-only
  // deployment's accounts are its own people, and owls there are the
  // organization's budget for its agents' work, so an account receives a
  // grant only when the deployment sets one: the defaults do not apply.
  if (built.reads === "members") {
    built = {
      ...built,
      signupGrantOwls: env.SIGNUP_GRANT_OWLS ? built.signupGrantOwls : 0,
      monthlyGrantOwls: env.MONTHLY_GRANT_OWLS ? built.monthlyGrantOwls : 0,
      // Guests are the public graph's offer alone: a members-only
      // deployment's readers are its members.
      guestAskOwls: 0,
    };
  }

  // An outside service the deployment has switched off is off whatever keys
  // the environment holds: each of these services is "configured" when its
  // key is set, so the switch is honored by not carrying the key.
  if (built.elicitEnabled === "false") built = { ...built, elicitApiKey: "" };
  if (built.pangramEnabled === "false") built = { ...built, pangramApiKey: "" };
  if (built.paymentsEnabled === "false") {
    built = { ...built, stripeSecretKey: "", stripeWebhookSecret: "" };
  }

  // Where mathematics is off the solver has no model: the setting is empty,
  // not the default, so nothing can run an attempt on a model nobody chose.
  if (mathematicsOff) built = { ...built, solverModel: "" };

  // The constitution's "strongest model for non-saturating assessment" mandate
  // (#77) lives entirely in deploy-time env — the code defaults keep tests and
  // local dev cheap on Sonnet, so out of the box the defaults invert the
  // mandate (#100). Production must therefore say explicitly which model each
  // load-bearing agent runs (the CDK stack does; this catches a deploy that
  // regresses it). Any other environment gets a once-per-process warning so a
  // new setup — e.g. the corpus harness — doesn't run assessment on the cheap
  // tier without anyone choosing that.
  const defaultedModelEnvs = loadBearingModelVariables(mathematicsOff).filter((k) => !env[k]);
  if (defaultedModelEnvs.length > 0) {
    // On the public graph the environment is the only place a model can be
    // chosen, so a production start without one stops here. A members-only
    // deployment's administrators choose them in the app (docs/settings.md),
    // after it has started: there the preflight's `models_chosen` check says
    // which nobody has chosen, and holds agent work where private material
    // is held (modelsNobodyChose).
    if (built.env === "production" && built.reads !== "members") {
      throw new Error(
        `Missing model env(s) in production: ${defaultedModelEnvs.join(", ")}. ` +
          "The load-bearing agents (Steward/Curator/Extractor/Audit/" +
          "Arbitration/solver) and the Steward's money triggers " +
          "(STEWARD_STRONG_MODEL) must run an explicitly chosen tier (issue " +
          "#77, docs/mathematics.md §6.4) — set the env(s) rather than " +
          "silently falling back to the default."
      );
    }
    if (!process.env.VITEST && !warnedOfDefaultedModels && built.reads !== "members") {
      warnedOfDefaultedModels = true;
      console.warn(
        `[config] ${defaultedModelEnvs.join(", ")} not set — the ` +
          "Steward/Curator/Extractor/Audit/Arbitration agents will run on the " +
          `cheap default (${MODELS.sonnet}), the solver on ${MODELS.frontier}, ` +
          "and the Steward's money triggers on STEWARD_MODEL. " +
          "Fine for local dev; set the env(s) (production uses " +
          `${MODELS.strong}, and ${MODELS.frontier} for STEWARD_STRONG_MODEL, ` +
          "ARBITRATION_MODEL and SOLVER_MODEL) if this environment does real " +
          "assessment work."
      );
    }
  }

  return built;
}

/**
 * The variables of the roles whose model must be somebody's choice: the
 * load-bearing agents, the solver where mathematics is on, and the
 * Steward's strong tier.
 */
function loadBearingModelVariables(mathematicsOff: boolean): string[] {
  return [
    "STEWARD_MODEL",
    "CURATOR_MODEL",
    "AUDIT_MODEL",
    "ARBITRATION_MODEL",
    // EXTRACTOR_MODEL joins the list because its absence is what let the
    // extractor run the cheap default unnoticed through the whole first live
    // epoch: the agent authoring the graph's canonical language was the one
    // load-bearing agent this guard did not cover.
    "EXTRACTOR_MODEL",
    // The solver (docs/mathematics.md §7.8): a multi-hour attempt on a
    // model nobody chose is a different product than the mandate funded,
    // so production names it wherever the mathematics feature is on, even
    // while SOLVER_ENABLED is false. Where mathematics is off no attempt
    // can run, so there is nothing to choose and it is not asked for.
    ...(mathematicsOff ? [] : ["SOLVER_MODEL"]),
    // The Steward's six money triggers (formalize, formalization_review,
    // prize_claim, prize_claim_voided, prize_window_closed,
    // attempt_completed) run on this tier and nowhere else (§6.4); the
    // direct invocation refuses to run without it in production, so a
    // deploy that forgot it would fail on the first prize claim instead of
    // at boot. Naming it here fails the boot.
    "STEWARD_STRONG_MODEL",
  ];
}

let warnedOfDefaultedModels = false;

/** The free grants an environment's own settings ask for, in owls: zero where it sets none. */
function grantsSetIn(env: NodeJS.ProcessEnv): { signup: number; monthly: number } {
  return { signup: Number(env.SIGNUP_GRANT_OWLS) || 0, monthly: Number(env.MONTHLY_GRANT_OWLS) || 0 };
}

// ---------------------------------------------------------------------------
// The layers (docs/settings.md, "How a value is chosen")
//
// Four, the first that has a value winning: the environment, the config
// file (which applyConfigFile turns into environment variables that the
// environment does not already have), what an administrator set in the app,
// and the code's default.
//
// The third is this process's copy of the deployment_settings table. The
// settings service reads the table and hands the copy over
// (noteStoredSettings), at start and again every few seconds, so a change
// made in one process is in force in every other within that time
// (services/settings-service.ts). loadConfig keeps the configuration the
// layers made and makes it again when the copy changes, so every reader of
// loadConfig() reads the current value.
//
// A setting that applies at a restart keeps the value this process started
// with: the copy first handed over. A setting that stays on the machine is
// never read from the copy, whatever the table holds.
// ---------------------------------------------------------------------------

/**
 * Why settings could not be used, as sentences: the schema's findings each
 * against the setting it is about, or the rule between settings that was
 * broken, as it was thrown.
 */
export function configProblem(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .map((issue) => {
        const field = String(issue.path[0] ?? "");
        const row = SETTINGS.find((s) => s.field === field);
        const said = /[.!?]$/.test(issue.message) ? issue.message : `${issue.message}.`;
        return row ? `${row.key} (${row.env}): ${said}` : said;
      })
      .join(" ");
  }
  return err instanceof Error ? err.message : String(err);
}

/** The administrators' layer as last read: environment variable to text. */
let _stored: Readonly<Record<string, string>> = {};
/** The copy this process started with, which the settings that apply at a restart keep. */
let _storedAtStart: Readonly<Record<string, string>> | null = null;
/** Why the stored settings are not in force, when they could not be: the configuration then leaves them out. */
let _storedProblem: string | null = null;

const blank = (value: string | undefined): boolean => value === undefined || value.trim() === "";

/**
 * Whether whoever runs the machine fixed a setting: its variable is in the
 * environment with something in it, or the config file sets it (to
 * anything, empty included). A variable that is present and empty is not a
 * choice: a Compose file passes one for every variable it names. So the
 * app may set such a setting; while it does not, the empty variable is read
 * as it always was.
 */
export function fixedOnTheMachine(env: string): "environment" | "file" | null {
  if (setByConfigFile(env)) return "file";
  return blank(process.env[env]) ? null : "environment";
}

function layeredEnvironment(stored: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const atStart = _storedAtStart ?? stored;
  for (const row of SETTINGS) {
    if (row.where === "machine" || row.retired) continue;
    if (fixedOnTheMachine(row.env)) continue;
    const value = (row.applies === "restart" ? atStart : stored)[row.env];
    if (value !== undefined) env[row.env] = value;
  }
  return env;
}

/**
 * Take the administrators' layer as the settings service just read it.
 * Returns null when it is in force, or why it is not: settings that cannot
 * hold together with the machine's (a model id that no longer resolves
 * after an upgrade, say). The configuration then stands without the stored
 * layer, and the preflight's `settings` check says so.
 */
export function noteStoredSettings(values: Readonly<Record<string, string>>): string | null {
  const first = _storedAtStart === null;
  if (first) _storedAtStart = { ...values };
  const same =
    !first &&
    Object.keys(values).length === Object.keys(_stored).length &&
    Object.entries(values).every(([name, value]) => _stored[name] === value);
  if (same) return _storedProblem;
  _stored = { ...values };
  noteGivenVariables(_stored);
  if (!_config) return _storedProblem;
  // The configuration was made before this copy was read: make it again.
  const before = _config;
  try {
    _config = buildConfig(layeredEnvironment(_stored));
    _storedProblem = null;
  } catch (err) {
    _storedProblem = configProblem(err);
    try {
      _config = buildConfig(layeredEnvironment({}));
    } catch {
      _config = before;
    }
  }
  configChanged();
  return _storedProblem;
}

/** Why the stored settings are not in force; null when they are. */
export function storedSettingsProblem(): string | null {
  return _storedProblem;
}

/** The administrators' layer as this process holds it, and as it held it when it started. */
export function storedSettings(): { now: Readonly<Record<string, string>>; atStart: Readonly<Record<string, string>> } {
  return { now: _stored, atStart: _storedAtStart ?? _stored };
}

/**
 * The configuration there would be with these values in the administrators'
 * layer in place of the stored ones: `null` for a setting returned to its
 * default. Throws what loadConfig would. Nothing is kept: this is how a
 * change is tried before it is saved.
 */
export function configWith(changes: Readonly<Record<string, string | null>>): Config {
  const stored: Record<string, string> = { ..._stored };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete stored[name];
    else stored[name] = value;
  }
  // A change is tried as it will be in force once every process has started again.
  const saved = _storedAtStart;
  _storedAtStart = stored;
  try {
    return buildConfig(layeredEnvironment(stored));
  } finally {
    _storedAtStart = saved;
  }
}

/** The free grants the deployment's own settings ask for, from any layer. */
export function grantsSetBySettings(): { signup: number; monthly: number } {
  return grantsSetIn(layeredEnvironment(_stored));
}

/**
 * The load-bearing roles whose model nothing has set, by their variables:
 * each would run on the code's default, which is the cheap tier. Empty
 * where every one is somebody's choice.
 */
export function modelsNobodyChose(changes: Readonly<Record<string, string | null>> = {}): string[] {
  const stored: Record<string, string> = { ..._stored };
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete stored[name];
    else stored[name] = value;
  }
  const env = layeredEnvironment(stored);
  const mathematicsOff = !featureOnGiven(
    "mathematics",
    (env.FEATURES_OFF ?? "").split(",").map((name) => name.trim())
  );
  return loadBearingModelVariables(mathematicsOff).filter((name) => blank(env[name]));
}

export function loadConfig(): Config {
  if (_config) return _config;

  // The deployment's config file, when it names one, is a layer under the
  // environment: each setting it holds becomes its environment variable
  // unless the environment already has one (src/config-file.ts). With no
  // file this does nothing, and everything below reads what it always read.
  applyConfigFile(configFieldProblem);

  try {
    _config = buildConfig(layeredEnvironment(_stored));
    _storedProblem = null;
  } catch (err) {
    // The stored layer must not keep a process from starting: without it
    // the machine's own settings either load or say what is wrong with them.
    if (Object.keys(_stored).length === 0) throw err;
    _storedProblem = configProblem(err);
    _config = buildConfig(layeredEnvironment({}));
  }
  return _config;
}
