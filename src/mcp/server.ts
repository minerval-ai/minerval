/**
 * Remote MCP server: the claim graph for MCP clients (#73).
 *
 * One McpServer instance is built per HTTP request (stateless streamable-HTTP
 * transport — see routes/mcp.ts) and closed when the response finishes. The
 * caller's resolved identity (RequestAuth, from the shared auth plugin) is
 * baked into the instance, so every tool call is attributed to a user.
 *
 * Tool tiers mirror the REST API's metering split (#70):
 *   - Free reads: search_claims, get_claim, get_decomposition, get_dependents
 *     — no LLM work.
 *   - Agentic (metered + quota-gated): match_claim, extract_claims — these
 *     run the Matcher/Extractor, so each call passes the
 *     same rate-limit + monthly-grant gate as the REST agentic endpoints, and
 *     runs inside a usage context so the per-token meter attributes the spend.
 *   - Writes: submit_contribution — routes through the existing contribution
 *     pipeline (Contribution Reviewer + reputation rules, #71).
 *   - Feedback: raise_issue (#366) — the external agent's channel for
 *     reporting a failure or gap in THIS server's tools. Free, attributed,
 *     rate-limited; lands in agent_reports beside our own agents' reports.
 *   - Route tools: every other REST route an account can call, generated
 *     from the route and dispatched into it in-process (route-tools.ts),
 *     so MCP keeps parity with the REST API.
 */
import { getContributionProgress } from "../services/work-progress.js";
import { runReaderOf } from "../services/run-view-service.js";
import { z } from "zod";
import { publicContributionRefusal } from "../services/mirrored-node-service.js";
import { mergedAliasRefusal, resolveClaimId } from "../services/claim-alias-service.js";
import type { FastifyInstance } from "fastify";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { registerEventMethods } from "./events.js";
import { loadConfig } from "../config.js";
import { featureOn } from "../features.js";
import { getConstitution } from "../llm/prompts/constitution.js";
import {
  getCallerSkill,
  getCallerSkillFile,
  listCallerSkills,
  MCP_INSTRUCTIONS,
} from "./caller-skills.js";
import { ACTING_AS, ACTING_AS_DESCRIPTION, actingAsNote, type ActableOrganization } from "./acting-as.js";
import { howRequestActs, type RequestAuth } from "../server/plugins/auth.js";
import {
  checkAgenticQuota,
  withAgenticCharge,
  type QuotaDecision,
} from "../server/plugins/quota.js";
import type { PricedOp } from "../services/owl.js";
import { runWithUsageContext, untraced } from "../llm/usage-context.js";
import { listTags, searchTags } from "../services/tag-service.js";
import { graphReadDefinitions, runGraphRead } from "../services/graph-read-service.js";
import { graphChangeDefinition, runGraphChanges } from "../services/graph-change-service.js";
import {
  getClaimById,
  listClaims,
} from "../services/claim-service.js";
import { getCurrentAssessment } from "../services/assessment-service.js";
import { getClaimTree } from "../services/tree-service.js";
import {
  getBountyTerms,
} from "../services/formalization-service.js";
import { matchClaim } from "../llm/agents/matcher.js";
import { extractClaims } from "../llm/agents/extractor.js";
import { inferDomainPrior } from "../llm/agents/domain-prior.js";
import {
  createContribution,
  formatContribution,
  checkAboutPublishedPage,
  checkAddressedMandate,
  checkArgumentTarget,
  getContributionById,
  getReviewForContribution,
  withAnsweredRequest,
} from "../services/contribution-service.js";
import { getOrCreateContributor } from "../services/contributor-service.js";
import { checkContributionRateLimit } from "../services/reputation-service.js";
import { enqueueContribution } from "../services/queue-service.js";
import {
  CLAIM_ID_REQUIRED_MESSAGE,
  contributionMayOmitClaim,
  contributionTypeEnum,
  reportKindEnum,
  reportSeverityEnum,
  STATED_VIEW_CONTRIBUTION_TYPE,
} from "../schemas/common.js";
import { statedViewForContribution } from "../services/stated-view-service.js";
import {
  checkReportRateLimit,
  raiseIssue,
  REPORT_BODY_MAX_CHARS,
  REPORT_TITLE_MAX_CHARS,
} from "../services/report-service.js";
import { nativeToolRoute, organizationRefusal, registerRouteTools, routeOfTool, withheldRouteTools } from "./route-tools.js";
import { logActedAs, memberStanding } from "../services/organization-service.js";
import { permissionsNote } from "../llm/permissions-note.js";
import { deploymentNote, skillTextHere } from "../llm/deployment-note.js";
import { membersOnly } from "../permissions.js";
import { READ_ONLY_KEY_NOTE, readOnlyOffersTool } from "../server/read-only-key.js";
import { enforcementLastKnown } from "../db/clearance.js";
import { REQUEST_LABELS } from "../server/request-labels.js";
import { isOpenLabel } from "../labels.js";
import { OPEN_LABEL_FIELD, decideOpenLabel, decideRequestLabel } from "../server/plugins/request-label.js";
import { normalizePageUrl, pageUrlHash } from "../services/page-url.js";
import { getRecordedPage } from "../services/recorded-page-service.js";
import { getSharedAnalysis } from "../services/shared-analysis-service.js";
import { graphStateOf, loadMatchedClaim, PAGE_CLAIMS_MAX_IDS } from "../services/extension-service.js";
import { REPORT_FIELD_GUIDANCE } from "../llm/tools/report-tools.js";
import {
  CLAIM_VIEW_DESCRIPTION,
  CLAIM_VIEW_LAYERS_DESCRIPTION,
  CLAIM_VIEW_INCLUDE_DESCRIPTION,
  CLAIM_VIEW_INCLUDES,
  DEFAULT_DEPENDENTS_PAGE,
  MAX_DEPENDENTS_PAGE,
  getClaimView,
} from "../services/claim-view-service.js";
import {
  ARGUMENT_VIEW_DESCRIPTION,
  ARGUMENT_VIEW_INCLUDE_DESCRIPTION,
  ARGUMENT_VIEW_INCLUDES,
  DEFAULT_INSTANCES_PAGE,
  MAX_INSTANCES_PAGE,
  getArgumentView,
} from "../services/argument-view-service.js";
import {
  getTextAnalysis,
  startTextAnalysis,
  type ReportProgress,
  type TextAnalysisType,
} from "../services/text-analysis-service.js";
import { nodeKindEnum, type NodeKind } from "../schemas/kinds.js";
import { getCurrentEstimate } from "../services/quantity-service.js";
import { getCurrentStanding } from "../services/question-service.js";
import { PLATFORM_FAULT_LABELS, deploymentFaultOf } from "../services/deployment-fault.js";
import { overlaid } from "../services/overlay-service.js";
import { passOnAcceptCapOwls } from "../services/contribution-pass-service.js";
import {
  planPassCharge,
  takePassCharge,
  attachPassCharge,
  refundPassCharge,
  passChargeMessage,
} from "../server/contribution-pass-charge.js";

export interface McpRequestContext {
  auth: RequestAuth;
  requestId: string;
  /** The app whose REST routes become route tools; omitted, there are none. */
  app?: FastifyInstance;
  /** The organizations a call may name in `acting_as`, where the request asks what the tools are (acting-as.ts). */
  organizations?: readonly ActableOrganization[];
}

// ---- helpers ----------------------------------------------------------------

function claimPageUrl(claimId: string): string {
  return `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/claims/${claimId}`;
}

function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(code: string, message: string, extra?: object): CallToolResult {
  return {
    isError: true,
    content: [
      { type: "text", text: JSON.stringify({ error: { code, message, ...extra } }) },
    ],
  };
}

function formatAssessment(
  a: {
    status: string;
    confidence: number;
    alternativeStatus?: string | null;
    claimCredence: number | null;
    summary: string | null;
    reasoningTrace: string;
    assessedAt: Date;
    model?: string | null;
    runId?: string | null;
  } | null
) {
  if (!a) return null;
  return {
    status: a.status,
    // Verdict confidence — how sure the Steward is of the status, not P(true).
    confidence: a.confidence,
    // The other reading (§IV.2): the status the evidence could otherwise be
    // read as; null where the Steward named none.
    alternative_status: a.alternativeStatus ?? null,
    // Credence that the claim is true; null where one number would be false
    // precision (constitution §IV.2).
    claim_credence: a.claimCredence ?? null,
    // Reader-facing body first; fall back to the trace for pre-split rows.
    summary: a.summary ?? a.reasoningTrace,
    reasoning_trace: a.reasoningTrace,
    assessed_at: a.assessedAt.toISOString(),
    // The assessor behind the verdict (#294); null for legacy rows.
    model: a.model ?? null,
    // The run that wrote this verdict (GET /runs/:id); null when written
    // outside a traced run or before runs were linked.
    run_id: a.runId ?? null,
  };
}

/**
 * Gate + attribute an agentic (LLM-backed) tool call: enforce the shared
 * rate-limit/owl-price quota, charge the flat price as the work starts
 * (refunded if it throws — the user shouldn't pay for our failure), and run
 * the work inside a usage context so the metering chokepoint (llm/client.ts)
 * attributes every token to the calling account and key.
 *
 * The work runs untraced (#356): these tools analyze text the caller hands
 * over on demand — a draft, a memo, a passage from wherever they are reading
 * — which is theirs, not the graph's. Metering keeps counts and cost; no
 * transcript of the text is kept. Text meant to become provenance goes
 * through source submission, where the fetched document is public by
 * construction and its transcript is part of the record.
 *
 * That holds while the run log is best-effort, as on the public graph. In
 * record mode untraced() suppresses nothing (llm/usage-context.ts): each
 * Extractor, Matcher and domain-prior run the tool makes is logged and
 * sealed like any run, private to its caller, and the tool fails if a log
 * could not be written. The runs of one call share its request id. The
 * charge is the metered cost either way.
 */
async function agentic<T>(
  ctx: McpRequestContext,
  op: PricedOp,
  fn: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; denied: CallToolResult }> {
  const toDenied = (decision: QuotaDecision): CallToolResult =>
    errorResult(
      decision.code!,
      decision.message!,
      decision.entitlement ? { entitlement: decision.entitlement } : undefined
    );

  const decision = await checkAgenticQuota(ctx.auth, op);
  if (!decision.allowed) return { ok: false, denied: toDenied(decision) };

  let run: Awaited<ReturnType<typeof withAgenticCharge<T>>>;
  try {
    run = await withAgenticCharge(ctx.auth, op, {}, () =>
      runWithUsageContext(
        {
          userId: ctx.auth.userId,
          apiKeyId: ctx.auth.apiKeyId,
          requestId: ctx.requestId,
        },
        () => untraced(fn)
      )
    );
  } catch (err) {
    // A deployment fault is answered by its class (#967): the provider's
    // own text ("402 ... your available credits") reads to a caller as
    // their owls, and names things that are not theirs to see. The charge
    // was refunded when the work threw.
    const fault = deploymentFaultOf(err);
    if (!fault) throw err;
    return {
      ok: false,
      denied: errorResult(
        "PLATFORM_FAULT",
        `This could not run because of ${PLATFORM_FAULT_LABELS[fault]}. It is not your balance or your ` +
          `request, and you were not charged. Try again later.`,
        { platform_fault: fault }
      ),
    };
  }
  if (!run.ok) return { ok: false, denied: toDenied(run.denied) };
  return { ok: true, value: run.value };
}

/**
 * Start an agentic analysis in the background and answer at once with its
 * job id. The quota is checked before anything starts, so a denial is the
 * tool's answer; the charge is taken when the work starts, and settled to
 * the metered cost when it ends, as for a synchronous call.
 */
async function startAgentic(
  ctx: McpRequestContext,
  op: PricedOp,
  type: TextAnalysisType,
  params: Record<string, unknown>,
  work: (progress: ReportProgress) => Promise<Record<string, unknown>>
): Promise<CallToolResult> {
  const decision = await checkAgenticQuota(ctx.auth, op);
  if (!decision.allowed) {
    return errorResult(
      decision.code!,
      decision.message!,
      decision.entitlement ? { entitlement: decision.entitlement } : undefined
    );
  }
  const job = await startTextAnalysis(
    type,
    params,
    { userId: ctx.auth.userId ?? null, apiKeyId: ctx.auth.apiKeyId ?? null },
    async (progress) => {
      const run = await withAgenticCharge(ctx.auth, op, {}, () =>
        runWithUsageContext(
          {
            userId: ctx.auth.userId,
            apiKeyId: ctx.auth.apiKeyId,
            requestId: ctx.requestId,
          },
          () => untraced(() => work(progress))
        )
      );
      if (!run.ok) throw new Error(run.denied.message ?? "The charge for this analysis was refused");
      return run.value;
    }
  );
  return jsonResult({
    job_id: job.id,
    status: "processing",
    note:
      "The analysis runs in the background; get_text_analysis with this " +
      "job_id reads it. Its status is \"processing\" while it runs, with what " +
      "is ready so far, then \"complete\" with the full result or " +
      "\"failed\" with the error. It takes from under a minute to several " +
      "minutes, growing with the text.",
  });
}

/** Said in each background tool's description: how to get the result. */
const RUNS_IN_BACKGROUND =
  " Runs in the background: returns a job_id at once; read the result with " +
  "get_text_analysis (it takes from under a minute to several minutes, " +
  "growing with the text).";

/**
 * Match one assertion against the graph and shape the shared result.
 * `domains` are the Extractor's prior when the assertion came out of an
 * extraction; a bare assertion gets its prior made here, so the Matcher
 * carries the domain skills the claim calls for (#469).
 */
async function matchAssertion(
  assertion: string,
  context?: string,
  domains?: readonly string[],
  kind?: NodeKind,
  /**
   * The Extractor's proposed canonical form, when the assertion came out of
   * an extraction (#721): the Matcher's best search query. A bare assertion
   * is its own proposal.
   */
  proposedCanonical?: string
) {
  const decision = await matchClaim({
    extractedText: assertion,
    proposedCanonical: proposedCanonical?.trim() || assertion,
    context: context ?? null,
    // The kind of node proposed (§II.1, §II.5): a figure is matched to the
    // quantity it is a value of, a question to the question it asks.
    kind,
    domains:
      domains ?? (await inferDomainPrior({ text: assertion, context: context ?? null })),
  });

  // No verdict (#419): `matched: null`, distinct from `false`. The Matcher
  // ran out of search budget; this says nothing about whether the claim
  // exists, so no canonical form is proposed.
  if (decision.outcome === "undecided") {
    return {
      matched: null,
      confidence: decision.confidence,
      reasoning: decision.reasoning,
    };
  }

  if (!decision.is_match || !decision.matched_claim_id) {
    return {
      matched: false as const,
      proposed_canonical_form: decision.new_canonical_form ?? assertion,
      // The Matcher may re-kind a new node (a question asking how much is a
      // quantity); otherwise it keeps the kind proposed.
      proposed_kind: decision.kind ?? kind ?? "claim",
      confidence: decision.confidence,
      reasoning: decision.reasoning,
    };
  }

  const claim = await getClaimById(decision.matched_claim_id);
  const nodeKind: NodeKind = nodeKindEnum.safeParse(claim?.kind).data ?? "claim";
  // Each kind has its own judgment: a proposition's assessment, a
  // quantity's estimate, a question's standing (§II.5). Only the matched
  // kind's is read; the others are null.
  const [assessment, estimate, standing] = await Promise.all([
    claim && nodeKind === "claim" ? getCurrentAssessment(claim.id) : null,
    claim && nodeKind === "quantity" ? getCurrentEstimate(claim.id) : null,
    claim && nodeKind === "question" ? getCurrentStanding(claim.id) : null,
  ]);
  return {
    matched: true as const,
    claim: claim
      ? {
          id: claim.id,
          kind: nodeKind,
          canonical_form: claim.text,
          claim_type: claim.claimType,
          state: claim.state,
          importance: claim.importance,
          page_url: claimPageUrl(claim.id),
        }
      : { id: decision.matched_claim_id },
    // "affirms": the assertion states the canonical claim. "denies": it states
    // the negation, so the canonical assessment applies inverted. "poses": it
    // states the proposition as an open question and takes no side (#445).
    stance: decision.instance_stance,
    assessment: formatAssessment(assessment),
    estimate: estimate
      ? { ...estimate.estimate, assessed_at: estimate.assessed.assessed_at.toISOString() }
      : null,
    standing,
    confidence: decision.confidence,
    reasoning: decision.reasoning,
  };
}

// ---- server -----------------------------------------------------------------

/**
 * What a caller is told about the labels its key or token reaches
 * (server/request-labels.ts), where the deployment holds material at more
 * than one: a limit it works under, stated up front with the reason. The
 * Assistant is told of its conversation's one label in its run's brief
 * (llm/label-note.ts).
 */
export function connectionLabelNote(label: string): string {
  return (
    `This deployment holds material that only some of its readers may see, and everything in it ` +
    `carries a label saying who may read it. This connection was made at the label \`${label}\` ` +
    `by your user, and it reads what that label reads, within what your user may read. Within ` +
    `that it acts as your user does: something you act on that is already there (a conversation, ` +
    `a contribution, a mandate) keeps its own label, and what you add to it is filed there. A tool ` +
    `that starts something new, or starts work on a node, takes an optional \`label\` among the ` +
    `labels this connection reads; left out, it is \`${label}\`, which has the fewest readers of ` +
    `them. What you file at a label is read by everyone who reads that label: get_my_labels lists ` +
    `the labels you may name and who reads each. Tools ` +
    `that are not routes of the API file what they add at \`${label}\`.`
  );
}

/**
 * What a caller is told where its key or connection was made at a label of
 * a private graph on an open graph (docs/private-graphs.md, "A key or a
 * connection at a label"): the limit it works under, with the reason.
 */
export function graphConnectionNote(label: string): string {
  return (
    `This connection was made by your user at a label of a private graph kept for them here: \`${label}\` ` +
    `(labels: the constitution, §VIII.3). Everything you do through it is done at that label. You read what ` +
    `the label reads, which includes the public graph. What you file or start (a proposed node, a source, a ` +
    `contribution, an order) is filed at the label and read only by those who read it, and the work on it is ` +
    `done there. You can start work on a public node at this label; what that work writes is read at this ` +
    `label only. A tool that would add to something public, such as a contribution to a public node, is ` +
    `refused, so that nothing read in the private graph is written where everyone reads it; your user does ` +
    `that on the site or with a connection made for the public graph. list_private_graphs says whose graph ` +
    `this is, who reads each of its labels, and which model providers may be sent text at each.`
  );
}

function withPermissions(instructions: string, ctx: McpRequestContext): string {
  const notes = [
    // On a private deployment, that it is one: its own addresses, who reads
    // it, and what the instructions above say of the public graph that does
    // not hold here (llm/deployment-note.ts, #1120).
    deploymentNote(),
    ctx.app ? permissionsNote(withheldRouteTools(ctx.app, ctx.auth)) : "",
    // The members-only hook asked whether labels are held before this
    // request got here, so what this process last learned is current.
    membersOnly() && ctx.auth.credentialLabel && enforcementLastKnown() === true
      ? connectionLabelNote(ctx.auth.credentialLabel.label)
      : "",
    // On an open graph only a key or a connection made at a private graph's label carries one.
    !membersOnly() && ctx.auth.credentialLabel ? graphConnectionNote(ctx.auth.credentialLabel.label) : "",
    ctx.auth.readOnly ? READ_ONLY_KEY_NOTE : "",
    actingAsNote(ctx.organizations ?? []),
  ].filter((note) => note.length > 0);
  return notes.length > 0 ? `${instructions}\n\n${notes.join("\n\n")}` : instructions;
}

/** Whether a call names a label to file at. */
function namesALabel(input: object): boolean {
  const { label } = input as { label?: unknown };
  return typeof label === "string" && label !== "";
}

export function buildMcpServer(ctx: McpRequestContext): McpServer {
  const server = new McpServer(
    {
      name: "minerval",
      version: "0.1.0",
    },
    // The principles for callers, for clients that load no skills (#620).
    // In a members-only deployment a caller whose user lacks a permission
    // is not offered the tools that need it (route-tools.ts), and is told
    // so here, with the reason, as the Assistant is in its own brief
    // (llm/permissions-note.ts). Everywhere else the note is empty.
    { instructions: withPermissions(MCP_INSTRUCTIONS, ctx) }
  );

  // A row looked up before a write has its label: read as the call's reads are.
  const asRead = <T>(fn: () => Promise<T>): Promise<T> =>
    ctx.auth.namedOnCall && ctx.auth.standing ? runWithUsageContext({ clearance: ctx.auth.standing.clearance }, fn) : fn();

  // A credential acting as an organization is offered only the tools the
  // person may use as it (docs/organizations.md, "Acting as the
  // organization"; route-tools.ts organizationRefusal). The hand-written
  // tools below are many registrations; each is asked once, here, by name.
  // Every call is checked again when it reaches its route.
  // A hand-written tool reaches its service directly, not through a route,
  // so each call is also checked here against the person's standing as it is
  // then, as a route checks a dispatched call (server/plugins/auth.ts).
  if (ctx.auth.actingStanding) {
    const auth = ctx.auth;
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
      const name = String(args[0]);
      const tool = { routeKey: nativeToolRoute(name), name };
      // A connection made for the organization is not offered the tool. One
      // whose call named it was, and is answered with why it may not.
      if (!auth.namedOnCall && organizationRefusal(auth, tool)) return undefined;
      const reads = (args[1] as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint === true;
      const run = args[args.length - 1] as (...a: unknown[]) => Promise<CallToolResult>;
      const checked = async (...a: unknown[]): Promise<CallToolResult> => {
        const now = auth.userId && auth.actingMember ? await memberStanding(auth.userId, auth.actingMember.accountId) : null;
        const refusal = now
          ? organizationRefusal({ ...auth, actingStanding: { ...auth.actingStanding!, ...now } }, tool)
          : { permission: null, reason: "Your user is no longer a member of the organization this conversation acts for." };
        if (refusal) {
          return errorResult(
            refusal.permission ? "PERMISSION_NOT_HELD" : "NOT_AN_ORGANIZATION_ACT",
            refusal.permission
              ? `Acting as ${auth.actingStanding!.organizationName}, this needs ${refusal.permission}. An admin of it grants that on its Members tab.`
              : refusal.reason
          );
        }
        // A call that named the organization reads its private graph beside
        // the public one, as a page read by a person acting as it does. What
        // writes is given its label by its route's rule.
        if (reads && auth.standing && auth.namedOnCall) {
          return runWithUsageContext({ clearance: auth.standing.clearance }, () => run(...a));
        }
        const result = await run(...a);
        // A write through a route is logged there, as the request it makes
        // (server/plugins/auth.ts). One made here directly is logged here,
        // under the route it stands for.
        if (!reads && tool.routeKey && !tool.routeKey.startsWith("GET ") && auth.userId && auth.actingMember) {
          const [method, route] = tool.routeKey.split(" ") as [string, string];
          await logActedAs({
            organizationId: auth.userId,
            actorId: auth.actingMember.accountId,
            method,
            route,
            status: result.isError ? 400 : 200,
            how: howRequestActs(auth),
            ...(auth.apiKeyId ? { apiKeyId: auth.apiKeyId } : {}),
          }).catch((err) => console.error("[mcp] could not record an act made for an organization:", err));
        }
        return result;
      };
      return register(...args.slice(0, -1), checked);
    };
  }

  // Where the connection's calls may name an organization, every tool that
  // can be used as one of them takes `acting_as`. It is taken off a call
  // before the tool sees it (routes/mcp.ts), so this only describes it.
  if (ctx.organizations?.length) {
    const organizations = ctx.organizations;
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
      const name = String(args[0]);
      const routeKey = nativeToolRoute(name) ?? routeOfTool(name);
      const offered = organizations.some(
        (o) =>
          !organizationRefusal(
            { ...ctx.auth, userId: o.id, actingMember: { accountId: ctx.auth.userId!, externalId: null }, actingStanding: o.standing },
            { routeKey, name }
          )
      );
      if (!offered) return register(...args);
      const config = args[1] as { inputSchema?: z.ZodRawShape | z.ZodObject };
      const field = { [ACTING_AS]: z.string().optional().describe(ACTING_AS_DESCRIPTION) };
      const inputSchema =
        config.inputSchema instanceof z.ZodObject ? config.inputSchema.extend(field) : { ...(config.inputSchema ?? {}), ...field };
      return register(name, { ...config, inputSchema }, ...args.slice(2));
    };
  }

  // A read-only key is offered the tools that read. The hand-written ones
  // reach their services directly, so for them this is the check; a tool
  // built from a route is checked again when its call arrives there.
  if (ctx.auth.readOnly) {
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
      const { annotations } = args[1] as { annotations?: { readOnlyHint?: boolean } };
      return readOnlyOffersTool(String(args[0]), annotations) ? register(...args) : undefined;
    };
  }

  // ---- free read tools ----

  // search_claims, get_decomposition and get_dependents, defined once with
  // the agents' (graph-read-service.ts, #726): the same inputs and payloads
  // on both sides, with a caller-facing description suffix. get_claim is
  // claim-view-service.ts's, below.
  for (const def of graphReadDefinitions("caller")) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: z.fromJSONSchema(
          def.input_schema as Parameters<typeof z.fromJSONSchema>[0]
        ) as z.ZodObject,
        annotations: { readOnlyHint: true },
      },
      async (args: Record<string, unknown>) => {
        const result = await runGraphRead(def.name, args);
        if (!result) return errorResult("NOT_FOUND", `No read named ${def.name}`);
        return result.ok ? jsonResult(result.payload) : errorResult(result.code, result.message);
      }
    );
  }

  // The change stream (#562, #563): the same definition and function the
  // graph's own Correspondents read, so one built outside Minerval sees
  // exactly what ours do.
  {
    const def = graphChangeDefinition("caller");
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: z.fromJSONSchema(
          def.input_schema as Parameters<typeof z.fromJSONSchema>[0]
        ) as z.ZodObject,
        annotations: { readOnlyHint: true },
      },
      async (args: Record<string, unknown>) => {
        const result = await runGraphChanges(args);
        return result.ok ? jsonResult(result.payload) : errorResult(result.code, result.message);
      }
    );
  }

  server.registerTool(
    "list_tags",
    {
      title: "List topic tags",
      description:
        "The graph's topic vocabulary: the tags claims carry, with how many " +
        "claims carry each. Tags say what a claim is ABOUT (a field, a " +
        "subject, an entity) — never whether it is true. With `query`, " +
        "ranks tags by meaning instead of by use, which is how to find the " +
        "slug for a topic before passing it to search_claims. Free.",
      inputSchema: {
        query: z
          .string()
          .max(200)
          .optional()
          .describe("A topic to look for; omit for the most-used tags"),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => {
      if (query?.trim()) {
        const hits = await searchTags(query, { limit: Math.min(50, limit) });
        return jsonResult({
          tags: hits.map((h) => ({
            slug: h.slug,
            name: h.name,
            description: h.description,
            claim_count: h.claim_count,
            similarity: h.similarity,
          })),
        });
      }
      const rows = await listTags({ limit });
      return jsonResult({
        tags: rows.map((t) => ({
          slug: t.slug,
          name: t.name,
          description: t.description,
          claim_count: t.claim_count,
        })),
      });
    }
  );

  server.registerTool(
    "get_claim",
    {
      title: "Get claim",
      // One description and one view for MCP and the graph's own agents
      // (#774): src/services/claim-view-service.ts.
      description: CLAIM_VIEW_DESCRIPTION + (overlaid() ? CLAIM_VIEW_LAYERS_DESCRIPTION : ""),
      inputSchema: {
        claim_id: z.guid(),
        include: z
          .array(z.enum(CLAIM_VIEW_INCLUDES))
          .default([])
          .describe(CLAIM_VIEW_INCLUDE_DESCRIPTION),
        dependents_limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_DEPENDENTS_PAGE)
          .default(DEFAULT_DEPENDENTS_PAGE),
        dependents_offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ claim_id, include, dependents_limit, dependents_offset }) => {
      const view = await getClaimView(claim_id, {
        include,
        dependentsLimit: dependents_limit,
        dependentsOffset: dependents_offset,
      });
      if (!view) return errorResult("NOT_FOUND", "Claim not found");
      return jsonResult(view);
    }
  );

  server.registerTool(
    "get_argument",
    {
      title: "Get argument",
      // One description and one view for MCP and the graph's own agents
      // (#541): src/services/argument-view-service.ts.
      description: ARGUMENT_VIEW_DESCRIPTION,
      inputSchema: {
        argument_id: z.guid(),
        include: z
          .array(z.enum(ARGUMENT_VIEW_INCLUDES))
          .default([])
          .describe(ARGUMENT_VIEW_INCLUDE_DESCRIPTION),
        instances_limit: z.number().int().min(1).max(MAX_INSTANCES_PAGE).default(DEFAULT_INSTANCES_PAGE),
        instances_offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ argument_id, include, instances_limit, instances_offset }) => {
      const view = await getArgumentView(argument_id, {
        include,
        instancesLimit: instances_limit,
        instancesOffset: instances_offset,
      });
      if (!view) return errorResult("NOT_FOUND", "Argument not found");
      return jsonResult(view);
    }
  );

  // Hand-written tools are not built from the route catalog, so the ones
  // that belong to a feature are registered only while it is on
  // (src/features.ts); the generated tools follow their routes by themselves.
  if (featureOn("prizes")) {
    server.registerTool(
      "get_bounty_terms",
      {
        title: "Get the terms of a claim's prize",
        description:
          "The machine-readable terms of the live prize on a claim, for an " +
          "outside solver: the amount and status, the formal statement it is " +
          "pinned to (id, namespace, source and expression hashes, the Lean " +
          "toolchain and Mathlib revision, and the URL of the statement file), " +
          "the axioms a proof may use, the static policy the checker applies, " +
          "the rules version in force, and whether claims are being accepted " +
          "now (the statement's review period must have ended). Offering a " +
          "prize does not change how the claim is assessed. Free.",
        inputSchema: { claim_id: z.guid() },
        annotations: { readOnlyHint: true },
      },
      async ({ claim_id }) => {
        const claim = await getClaimById(claim_id);
        if (!claim) return errorResult("NOT_FOUND", "Claim not found");
        const terms = await getBountyTerms(claim_id);
        if (!terms) {
          return errorResult("NO_BOUNTY", "No live prize is offered on this claim", {
            page_url: claimPageUrl(claim_id),
          });
        }
        return jsonResult({ ...terms, page_url: claimPageUrl(claim_id) });
      }
    );
  }

  if (featureOn("extension")) {
    server.registerTool(
      "get_page_analysis",
      {
        title: "Get what the graph holds about a web page",
        description:
          "What the graph holds about a web page, by its URL (normalized and " +
          "hashed on the server). Two things, either or both: the analysis a " +
          "reader of the Minerval browser extension chose to share (the " +
          "claims the page makes, each matched into the graph with its stance " +
          "and a verdict on how the page words it), and `recorded`, the " +
          "passages the graph itself took from the page when it read it as a " +
          "source, each with its claim, quantity or question and no verdict " +
          "on the page. Statuses are read now. A page with neither is " +
          "NOT_SHARED: extract_claims and match_claim read the page's text " +
          "against the graph, and assess_text funds a mandate to assess it. Free.",
        inputSchema: {
          url: z.string().url().max(4000).describe("The page's address"),
        },
        annotations: { readOnlyHint: true },
      },
      async ({ url }) => {
        const normalized = normalizePageUrl(url);
        if (!normalized) return errorResult("NOT_A_PAGE", "Only an http or https page has a shared analysis");
        const hash = pageUrlHash(normalized);
        const [analysis, recorded] = await Promise.all([
          getSharedAnalysis(hash),
          getRecordedPage(hash),
        ]);
        if (!analysis && !recorded) {
          return errorResult(
            "NOT_SHARED",
            "No shared analysis of this page, and the graph has not read it as a source"
          );
        }
        // A page only the graph read has no analysis, which is not the same
        // as an analysis that found nothing: it gets no annotations at all.
        return jsonResult({ ...(analysis ?? { url: normalized, shared: false }), recorded });
      }
    );

    server.registerTool(
      "get_page_claims",
      {
        title: "Get the graph's state on claims a page makes",
        description:
          "What the graph holds now on nodes that passages of a web page were " +
          "matched to, in the shape a verdict on the page's wording is judged " +
          "from: for each id the node's wording and kind, a claim's status " +
          "and the confidence in it, a quantity's definition and estimate, a " +
          "question's standing, the reader-facing summary of the current " +
          "judgment, and how many subclaims it has. The Minerval browser " +
          "extension marks a passage egregious, contested, oversimplified, " +
          "noteworthy or fine by setting how the page words a claim against " +
          "this state; use it to explain or re-examine such a mark, or to " +
          "judge a passage you hold yourself. A verdict is of the page's " +
          "wording, not of the claim: report the graph's status as the " +
          "graph's. It runs no model and changes no mark. An id the graph " +
          "does not hold, or that you may not read, comes back in " +
          `\`not_found\`. At most ${PAGE_CLAIMS_MAX_IDS} ids a call, which is ` +
          "the most the extension lists for one page. Free.",
        inputSchema: {
          claim_ids: z
            .array(z.guid())
            .min(1)
            .max(PAGE_CLAIMS_MAX_IDS)
            .describe(`The nodes' ids, at most ${PAGE_CLAIMS_MAX_IDS}`),
        },
        annotations: { readOnlyHint: true },
      },
      async ({ claim_ids }) => {
        const ids = [...new Set(claim_ids.map((id) => id.toLowerCase()))];
        const loaded = await Promise.all(ids.map(async (id) => [id, await loadMatchedClaim(id)] as const));
        return jsonResult({
          claims: loaded.flatMap(([id, matched]) =>
            matched
              ? [
                  {
                    claim_id: id,
                    canonical_form: matched.canonicalForm,
                    page_url: matched.claimUrl,
                    graph: graphStateOf(matched),
                  },
                ]
              : []
          ),
          not_found: loaded.filter(([, matched]) => !matched).map(([id]) => id),
        });
      }
    );
  }

  // ---- agentic (metered) tools ----

  server.registerTool(
    "match_claim",
    {
      title: "Match an assertion to a canonical claim",
      description:
        "Ask Minerval's Matcher whether an assertion is already a claim in " +
        "the graph, under any wording or as its negation (a claim and its " +
        "denial are one node). On a match, returns the canonical claim, " +
        "its `stance` (affirms: the assertion states the claim; denies: it " +
        "states the negation, so read the assessment inverted; poses: it asks " +
        "the question and takes no side, so it makes no claim to check), and " +
        "its current assessment; otherwise, a proposed canonical form. A node is a " +
        "claim, a quantity, or a question (`kind`): pass `kind: \"quantity\"` " +
        "for a figure, matched to the quantity it is a value of, or " +
        "`\"question\"` for a question. A matched quantity carries its " +
        "`estimate` and a matched question its `standing` in place of an " +
        "assessment. Runs a model: metered to your account and quota-gated.",
      inputSchema: {
        assertion: z
          .string()
          .min(1)
          .max(2000)
          .describe("The assertion to check, as a single claim"),
        context: z
          .string()
          .max(2000)
          .optional()
          .describe("Optional surrounding text for disambiguation"),
        kind: nodeKindEnum
          .default("claim")
          .describe("The kind of node the assertion is: claim, quantity, or question"),
      },
    },
    async ({ assertion, context, kind }) => {
      const run = await agentic(ctx, "text_analysis", () =>
        matchAssertion(assertion, context, undefined, kind)
      );
      if (!run.ok) return run.denied;
      return jsonResult(run.value);
    }
  );

  server.registerTool(
    "extract_claims",
    {
      title: "Extract claims from text",
      description:
        "Run a passage through Minerval's Extractor to surface the claims it " +
        "asserts or relies on: single reusable propositions assessable with " +
        "evidence and reasons, each with a proposed canonical form, claim " +
        "type, kind (claim, quantity, or question; a quantity's canonical " +
        "form is its definition with its unit), and provisional importance. " +
        "Claims worth minting are scarce " +
        "relative to text, so most sentences yield none. It writes nothing to the " +
        "graph and assesses nothing: submit_source reads a document into the graph. " +
        "Runs a model: metered to your " +
        "account and quota-gated. At most 100,000 characters and 50 claims per " +
        "call, so one call stays within the text_analysis charge; split longer text." +
        RUNS_IN_BACKGROUND +
        " While it runs, the result holds the claims recorded so far.",
      inputSchema: {
        text: z.string().min(1).max(100_000).describe("The text to extract from"),
        source_type: z
          .string()
          .max(100)
          .optional()
          .describe('Kind of text, e.g. "news_article", "documentation"'),
        max_claims: z.number().int().min(1).max(50).default(20),
      },
    },
    async ({ text, source_type, max_claims }) =>
      startAgentic(
        ctx,
        "text_analysis",
        "extract_claims",
        { text_chars: text.length, source_type: source_type ?? null, max_claims },
        async (progress) => ({
          claims: await extractClaims({
            content: text,
            sourceType: source_type,
            maxClaims: max_claims,
            // Each claim is readable as soon as the Extractor records it.
            onClaims: (claims) => {
              void progress({ claims }).catch(() => {
                // Progress is a view of the work; a missed write loses nothing.
              });
            },
          }),
        })
      )
  );

  server.registerTool(
    "get_text_analysis",
    {
      title: "Get a text analysis's result",
      description:
        "Read an analysis started by extract_claims. status is " +
        "\"processing\" while it runs (result holds the claims recorded so " +
        "far), \"complete\" with the " +
        "full result, or \"failed\" with an error. Only the account that " +
        "started an analysis can read it, and only for a day after it " +
        "finishes: the result quotes the text, which is not kept. Free.",
      inputSchema: {
        job_id: z.string().uuid().describe("The job_id the analysis tool returned"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ job_id }) => {
      const view = await getTextAnalysis(job_id, {
        userId: ctx.auth.userId ?? null,
        apiKeyId: ctx.auth.apiKeyId ?? null,
      });
      if (!view) return errorResult("NOT_FOUND", "No analysis of yours has that job_id");
      return jsonResult(view);
    }
  );

  // ---- writes ----

  server.registerTool(
    "submit_contribution",
    {
      title: "Submit a contribution",
      description:
        "Contribute to an existing node; contribution_type says what kind of " +
        "contribution it is. A request (propose_request) may bear on several " +
        "nodes, on sources, or on something the graph does not hold yet: omit " +
        "claim_id and say in content what it bears on. " +
        "A contribution gets a hearing, not " +
        "automatic admission: a reviewer evaluates it on its merits, the " +
        "exchange is recorded on the claim, and the graph changes only if " +
        "the contribution succeeds. Attributed to your account; returns a " +
        "contribution id for checking the outcome. A challenge, support, " +
        "propose_edit, add_instance, propose_argument, add_estimate, " +
        "propose_answer or comment asks for a fresh pass on its node: by default that " +
        `pass is paid for now, up to the assessment cap (${passOnAcceptCapOwls()} owls), ` +
        "when your balance covers it, and runs at once if the contribution is " +
        "accepted; a rejection refunds it. " +
        "Spends owls from your balance; get_account shows the balance and the cap on each operation. " +
        "assess: false charges nothing and puts the pass to the General " +
        "mandate's officers, who decide when it runs; assess: true refuses " +
        "with INSUFFICIENT_OWLS when the balance does not cover it. A free " +
        `contribution is capped at ${loadConfig().contributionRateLimitPerHour} per hour ` +
        `(${loadConfig().newContributorRateLimitPerHour} for accounts under a ` +
        "day old or below 50 reputation), because each one commands a " +
        "review nobody pays for; past it you get CONTRIBUTION_RATE_LIMITED. " +
        "Paid contributions and priced proposals (propose_claim, submit_source) do not count toward it.",
      inputSchema: {
        claim_id: z
          .guid()
          .optional()
          .describe("The node the contribution is about. Required for every type but propose_request."),
        contribution_type: contributionTypeEnum.describe(
          "challenge: dispute the claim or its assessment. support: evidence " +
            "or reasoning for it. add_instance: a source where it appears. " +
            "propose_argument: a named argument for or against it. " +
            "propose_merge (with merge_target_claim_id), propose_split, " +
            "propose_edit (with proposed_canonical_form: a better wording of the node's canonical form). " +
            "comment: a note to the node's Steward, in whatever form, proposing no particular change. About one " +
            "of the node's arguments, with argument_id: add_instance (a " +
            "source that makes, attacks or mentions it), propose_split (it " +
            "carries several lines of reasoning), propose_merge (with " +
            "merge_target_argument_id: two arguments on the node are one). On a " +
            "quantity, add_estimate: a source's figure for it. On a question, " +
            "propose_answer: a candidate answer. On any node, propose_request: " +
            "work that would improve what the graph knows; answer_request: " +
            "material offered to meet one of its requests (with request_id)."
        ),
        content: z
          .string()
          .min(1)
          .max(10_000)
          .describe("The contribution itself, engaging what the node already records; cite ids, not pasted text"),
        evidence_urls: z.array(z.string().url()).max(20).default([]),
        merge_target_claim_id: z.guid().optional(),
        argument_id: z
          .guid()
          .optional()
          .describe(
            "One of the node's arguments (get_claim with include arguments lists them; get_argument opens one), " +
              "when the contribution is about it rather than the node."
          ),
        merge_target_argument_id: z
          .guid()
          .optional()
          .describe("propose_merge of two arguments on the node: the other argument."),
        about_published_page_id: z
          .guid()
          .optional()
          .describe(
            "A published page, when the contribution is made through it (get_published_page; list_published_pages lists them): a challenge to what the page says or to how it was made, or a proposal about what the node rests on. For a page on a node this graph holds, give that node as claim_id. A page of a node this graph does not hold takes a challenge alone, with no claim_id. It is reviewed as any contribution is, and the graph that published the page learns of it from the public record."
          ),
        proposed_canonical_form: z.string().max(2000).optional(),
        addressed_to_mandate: z
          .guid()
          .optional()
          .describe(
            "With propose_request, and only with it: a mandate another graph published here (list_published_mandates gives its face_id), " +
              "which the request is put to. The request is reviewed as any is; once filed it is addressed to that mandate, and its record " +
              "shows what the mandate's publisher did about it."
          ),
        request_id: z
          .guid()
          .optional()
          .describe(
            "Required with answer_request, and only with it: the request the " +
              "material is offered for. It must bear on claim_id and be open " +
              "(get_claim lists the node's requests)."
          ),
        assess: z
          .boolean()
          .optional()
          .describe(
            "For a type that asks for a fresh pass on its node: pay for that pass now (true), " +
              "never (false), or when your balance covers it (left out). Confirm with your user before " +
              "spending their owls."
          ),
        ...(ctx.auth.mayActFor?.length || ctx.auth.namedOnCall
          ? { label: z.string().max(63).optional().describe(OPEN_LABEL_FIELD.description) }
          : {}),
      },
    },
    async (input) => {
      // Contributing requires a real contributor identity (#71): a key bound
      // to an account, or a session acting user — never anonymous.
      const externalId = ctx.auth.contributorExternalId;
      if (!externalId) {
        return errorResult(
          "NO_CONTRIBUTOR_IDENTITY",
          "This API key is not bound to a contributor identity; contributions must be attributable"
        );
      }

      // A propose_request may name no node (#724); every other type is
      // about one.
      if (!input.claim_id && !contributionMayOmitClaim(input.contribution_type, input.about_published_page_id)) {
        return errorResult("VALIDATION_ERROR", CLAIM_ID_REQUIRED_MESSAGE);
      }
      if (input.claim_id) {
        const claim = await asRead(() => getClaimById(input.claim_id!));
        if (!claim) return errorResult("NOT_FOUND", "Claim not found");
      }
      // The label the contribution is filed at, by the rule of the route
      // this tool stands in for (server/request-labels.ts): the node's own,
      // or a new request's at the label the connection was made at. The
      // rest runs at that label, as the route's handler does. Decided in a
      // members-only deployment, and on an open graph for a connection made
      // at a private graph's label or a call made as an organization, as for
      // the route.
      let at: string | undefined;
      if (membersOnly() || ctx.auth.credentialLabel || ctx.auth.namedOnCall || namesALabel(input)) {
        const decided = await (membersOnly() ? decideRequestLabel : decideOpenLabel)(REQUEST_LABELS["POST /contributions"]!, {
          auth: ctx.auth,
          params: {},
          body: input,
        });
        if ("refusal" in decided) return errorResult(decided.refusal.code, decided.refusal.error);
        at = decided.label;
      }
      const contribute = async () => {
        // A contribution addressed to a merged node is refused and told the
        // survivor (#884), as POST /contributions refuses it.
        for (const id of [input.claim_id, input.merge_target_claim_id]) {
          const merged = await mergedAliasRefusal(id);
          if (merged) {
            return errorResult("CLAIM_MERGED", merged.message, { merged_into: merged.survivorId });
          }
        }
        // A mirrored node at its own label takes no contribution here, as
        // POST /contributions refuses it (services/mirrored-node-service.ts).
        const notTaken = await publicContributionRefusal(input.claim_id);
        if (notTaken) return errorResult("PUBLIC_GRAPH_NODE", notTaken);

        const answered = await withAnsweredRequest({
          contributionType: input.contribution_type,
          claimId: input.claim_id,
          requestId: input.request_id,
          content: input.content,
        });
        if (!answered.ok) return errorResult(answered.code, answered.message);

        const argumentTarget = await checkArgumentTarget({
          type: input.contribution_type,
          claimId: input.claim_id ?? null,
          argumentId: input.argument_id,
          mergeTargetArgumentId: input.merge_target_argument_id,
          mergeTargetClaimId: input.merge_target_claim_id,
        });
        if (!argumentTarget.ok) return errorResult("ARGUMENT_TARGET", argumentTarget.message);

        const aboutPage = await checkAboutPublishedPage(input.claim_id ?? null, input.about_published_page_id);
        if (!aboutPage.ok) return errorResult("PUBLISHED_PAGE", aboutPage.message);

        const addressed = await checkAddressedMandate(input.contribution_type, input.addressed_to_mandate);
        if (!addressed.ok) return errorResult("PUBLISHED_MANDATE", addressed.message);

        const contributor = await getOrCreateContributor({
          externalId,
          displayName: externalId,
        });
        if (contributor.isSuspended) {
          return errorResult(
            "CONTRIBUTOR_SUSPENDED",
            `Contributor is suspended: ${contributor.suspensionReason ?? "No reason provided"}`
          );
        }

        // Good-faith-free / bad-faith-pay (#71), same gate as POST
        // /contributions: a suspected-bad-faith flag put this contributor in
        // must-pay standing, and the deposit rail doesn't exist yet.
        if (contributor.contributionStanding === "must_pay") {
          return errorResult(
            "DEPOSIT_REQUIRED",
            "A suspected bad-faith contribution moved this account to " +
              "pay-to-contribute standing. Deposits are not yet available; " +
              "the flag can be appealed with submit_appeal (REST: POST /appeals)."
          );
        }

        // Whether the pass it asks for is paid for now, as POST /contributions
        // decides it (server/contribution-pass-charge.ts).
        const passPlan = await planPassCharge(ctx.auth, input.contribution_type, input.assess);
        if ("denied" in passPlan) {
          const d = passPlan.denied;
          return errorResult(d.code!, d.message!, d.entitlement ? { entitlement: d.entitlement } : undefined);
        }

        // Sybil / flood sandbox (#71): low-reputation and brand-new accounts
        // get a tighter hourly cap. A paid contribution is bounded by its charge.
        const rate = passPlan.charge ? { limited: false as const } : checkContributionRateLimit(contributor);
        if (rate.limited) {
          return errorResult(
            "CONTRIBUTION_RATE_LIMITED",
            rate.sandboxed
              ? `New and low-reputation accounts are limited to ${rate.limitPerHour} contributions per hour; retry later`
              : `Contribution rate limit (${rate.limitPerHour}/hour) exceeded; retry later`
          );
        }

        const taken = await takePassCharge(ctx.auth, passPlan, input.assess);
        if ("denied" in taken) {
          const d = taken.denied;
          return errorResult(d.code!, d.message!, d.entitlement ? { entitlement: d.entitlement } : undefined);
        }
        let contribution;
        try {
          contribution = await createContribution({
            claimId: input.claim_id ?? null,
            contributorId: contributor.id,
            contributionType: input.contribution_type,
            content: answered.content,
            evidenceUrls: input.evidence_urls,
            mergeTargetClaimId: input.merge_target_claim_id,
            argumentId: argumentTarget.argumentId,
            mergeTargetArgumentId: argumentTarget.mergeTargetArgumentId,
            proposedCanonicalForm: input.proposed_canonical_form,
            aboutPublishedPageId: aboutPage.publishedPageId,
            addressedToFaceId: addressed.faceId,
          });
          await attachPassCharge(taken.entryId, contribution.id);
        } catch (err) {
          await refundPassCharge(ctx.auth, taken.charged);
          throw err;
        }
        await enqueueContribution({ contributionId: contribution.id });

        const passMessage = passChargeMessage(input.contribution_type, taken.charged, passPlan);
        return jsonResult({
          contribution: formatContribution(contribution),
          ...(passMessage ? { assess_on_accept: taken.charged, message: passMessage } : {}),
        });
      };
      if (at === undefined || (ctx.auth.namedOnCall && isOpenLabel(at))) return contribute();
      const clearance = ctx.auth.namedOnCall ? ctx.auth.standing?.clearance : undefined;
      return runWithUsageContext({ label: at, ...(clearance ? { clearance } : {}) }, contribute);
    }
  );

  // ---- feedback ----

  server.registerTool(
    "raise_issue",
    {
      title: "Raise an issue about this server",
      description:
        "Report a problem with THIS SERVER or its tools, or a concrete idea " +
        "for improving it — never a judgment about a claim (that is what " +
        "submit_contribution is for). Use it when a tool errored or returned " +
        "something the docs say is impossible (system_failure); when the tool " +
        "you need does not exist, is misdescribed, or cannot express what you " +
        "need to say (tool_gap); or when working here showed you a specific, " +
        "actionable improvement to the graph or its machinery (improvement). " +
        "Reports go to the people who maintain the graph; they never affect a " +
        "claim, a contribution, or its review. Cite ids, never paste content. " +
        "Free and attributed to your account, and so limited to " +
        `${loadConfig().reportRateLimitPerHour} reports an hour, because each ` +
        "one takes maintainer attention nothing prices; past it you get " +
        "REPORT_RATE_LIMITED. Joining an existing report counts as one.",
      inputSchema: {
        // The agents' raise_issue explains each field (report-tools.ts);
        // callers get the same guidance, since repeats collapse by title.
        kind: reportKindEnum.describe(REPORT_FIELD_GUIDANCE.kind),
        severity: reportSeverityEnum.describe(REPORT_FIELD_GUIDANCE.severity),
        title: z.string().min(1).max(REPORT_TITLE_MAX_CHARS).describe(REPORT_FIELD_GUIDANCE.title),
        body: z.string().min(1).max(REPORT_BODY_MAX_CHARS).describe(REPORT_FIELD_GUIDANCE.body),
        surface: z.string().max(200).optional(),
        context_refs: z
          .record(z.string(), z.union([z.string().max(500), z.number(), z.boolean()]))
          .optional(),
        joins: z
          .guid()
          .optional()
          .describe(
            "The id of a report on record that yours repeats (a related " +
              "report from an earlier raise): your body is added to it as a " +
              "sighting and nothing new is filed."
          ),
      },
    },
    async (input) => {
      // Same attribution rule as contributions: a report is cheap to file
      // and "the reviewer's tool is broken" is a convenient thing for a
      // rejected contributor's agent to claim, so every one names its filer.
      const externalId = ctx.auth.contributorExternalId;
      if (!externalId) {
        return errorResult(
          "NO_CONTRIBUTOR_IDENTITY",
          "This API key is not bound to a contributor identity; reports must be attributable"
        );
      }
      const contributor = await getOrCreateContributor({
        externalId,
        displayName: externalId,
      });
      if (contributor.isSuspended) {
        return errorResult(
          "CONTRIBUTOR_SUSPENDED",
          `Contributor is suspended: ${contributor.suspensionReason ?? "No reason provided"}`
        );
      }
      const rate = checkReportRateLimit(contributor.id);
      if (rate.limited) {
        return errorResult(
          "REPORT_RATE_LIMITED",
          `Report rate limit (${rate.limitPerHour}/hour) exceeded; retry later`
        );
      }

      const result = await raiseIssue({
        kind: input.kind,
        severity: input.severity,
        title: input.title,
        body: input.body,
        surface: input.surface ?? null,
        contextRefs: input.context_refs ?? null,
        origin: "external",
        agent: "mcp",
        reporterContributorId: contributor.id,
        joins: input.joins ?? null,
      });
      if (!result.reportId) {
        return errorResult(
          "REPORT_NOT_RECORDED",
          result.problem ?? "The report could not be recorded; retry later"
        );
      }
      return jsonResult({
        report: {
          id: result.reportId,
          status: result.existing?.status ?? "new",
          occurrence_count: result.occurrenceCount,
          deduplicated: result.deduplicated,
        },
        // Reports on record that read like this one, as advice: if yours is
        // one of them, raise again with joins set to its id.
        related: (result.related ?? []).map((m) => ({
          id: m.id,
          title: m.title,
          status: m.status,
          occurrence_count: m.occurrence_count,
          last_seen_at: m.last_seen_at,
        })),
      });
    }
  );

  server.registerTool(
    "get_contribution_status",
    {
      title: "Get contribution review status",
      description:
        "Check the outcome of a submitted contribution: pending until " +
        "reviewed, then the decision (accept, reject, or escalate) with the " +
        "reviewer's reasoning and policy citations. An accepted proposal " +
        "carries became_claim_id and page_url, the node it became. A " +
        "state_view carries stated_view: the view as stated, the instance it " +
        "became once admitted, and what the node's Steward answered to its " +
        "reasons. With progress: true it also returns progress: the stage " +
        "it has reached, what the Contribution Reviewer's run is doing or " +
        "did, the card of the node it is about or became, and the first " +
        "assessment its charge paid for with what the Steward's run is " +
        "doing. Lost the " +
        "id? list_contributions with mine: true lists yours. Free.",
      inputSchema: { contribution_id: z.guid(), progress: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ contribution_id, progress: wantsProgress }) => {
      const contribution = await getContributionById(contribution_id);
      if (!contribution) {
        return errorResult("NOT_FOUND", "Contribution not found");
      }
      const review = await getReviewForContribution(contribution_id);
      const statedView =
        contribution.contributionType === STATED_VIEW_CONTRIBUTION_TYPE
          ? await statedViewForContribution(contribution_id)
          : null;
      const progress = wantsProgress
        ? await getContributionProgress(contribution, runReaderOf(ctx.auth))
        : null;
      return jsonResult({
        // The same shape GET /contributions/:id serves (#723).
        contribution: formatContribution(contribution),
        ...(statedView ? { stated_view: statedView } : {}),
        ...(progress ? { progress } : {}),
        review: review
          ? {
              decision: review.decision,
              reasoning: review.reasoning,
              confidence: review.confidence,
              policy_citations: review.policyCitations,
              reviewed_at: review.reviewedAt.toISOString(),
            }
          : null,
      });
    }
  );

  // ---- the Events extension's own methods (events.ts) ----
  registerEventMethods(server, ctx);

  // ---- resources ----

  server.registerResource(
    "claim",
    new ResourceTemplate("claim://{claim_id}", { list: undefined }),
    {
      title: "Canonical claim",
      description:
        "One claim with its current assessment and decomposition tree, " +
        "suitable to attach as context.",
      mimeType: "application/json",
    },
    async (uri, { claim_id }) => {
      // A merged id resolves to its survivor (#884), as get_claim reads it.
      const resolution = await resolveClaimId(String(claim_id));
      if (!resolution) throw new Error(`Claim not found: ${String(claim_id)}`);
      const id = resolution.id;
      const claim = await getClaimById(id);
      if (!claim) throw new Error(`Claim not found: ${id}`);
      const [assessment, tree] = [
        await getCurrentAssessment(id),
        await getClaimTree(id),
      ];
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                ...(resolution.resolvedFrom ? { resolved_from: resolution.resolvedFrom } : {}),
                claim: {
                  id: claim.id,
                  canonical_form: claim.text,
                  claim_type: claim.claimType,
                  state: claim.state,
                  importance: claim.importance,
                  page_url: claimPageUrl(claim.id),
                },
                assessment: formatAssessment(assessment),
                tree,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerResource(
    "recent-claims",
    "claims://recent",
    {
      title: "Recently updated claims",
      description:
        "The most recently updated claims: a live view of where the graph " +
        "is changing.",
      mimeType: "application/json",
    },
    async (uri) => {
      const { results } = await listClaims({ limit: 30, assessed: "all" });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                results: results.map((r) => ({
                  ...r,
                  page_url: claimPageUrl(r.id),
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // The constitution and the caller skills (#620): the same files the plugin
  // ships, for clients that load resources but not skills.
  server.registerResource(
    "constitution",
    "minerval://constitution",
    {
      title: "The Minerval constitution",
      description:
        "The constitution every Minerval administrator works under, " +
        "verbatim: what a claim is, how claims are assessed, what each " +
        "status means, how contributions are judged, and what funding can " +
        "and cannot buy. Read it before contributing or funding work.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "text/markdown", text: getConstitution() },
      ],
    })
  );

  server.registerResource(
    "caller-skill",
    new ResourceTemplate("minerval://skills/{name}", {
      list: async () => ({
        resources: listCallerSkills().map((s) => ({
          uri: `minerval://skills/${s.name}`,
          name: s.name,
          description: s.description,
          mimeType: "text/markdown",
        })),
      }),
    }),
    {
      title: "Skills for using Minerval",
      description:
        "Agent Skills for callers of this server: checking and citing " +
        "claims, commissioning research in good faith, and a reader's " +
        "guide to the constitution (whose full text is " +
        "minerval://constitution).",
      mimeType: "text/markdown",
    },
    async (uri, { name }) => {
      const skill = getCallerSkill(String(name));
      if (!skill) throw new Error(`Skill not found: ${String(name)}`);
      return {
        contents: [
          // Headed, on a private deployment, by what differs there.
          { uri: uri.href, mimeType: "text/markdown", text: skillTextHere(skill.text) },
        ],
      };
    }
  );

  // The files a skill bundles beside its SKILL.md, which it names by path:
  // administrator-skills points to the role prompts and the administrators'
  // own skills (roles/curator.md, skills/search.md), and a caller without
  // the plugin on disk has no other way to open them.
  server.registerResource(
    "caller-skill-file",
    new ResourceTemplate("minerval://skills/{name}/{+file}", {
      list: async () => ({
        resources: listCallerSkills().flatMap((s) =>
          s.files.map((file) => ({
            uri: `minerval://skills/${s.name}/${file}`,
            name: `${s.name}/${file}`,
            mimeType: "text/markdown",
          }))
        ),
      }),
    }),
    {
      title: "Files the skills bundle",
      description:
        "The files a skill names beside its SKILL.md, by path: the administrators' role prompts " +
        "and skills that administrator-skills points to, and the constitution's text.",
      mimeType: "text/markdown",
    },
    async (uri, { name, file }) => {
      const text = getCallerSkillFile(String(name), String(file));
      if (text === null) throw new Error(`No file ${String(file)} in skill ${String(name)}`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    }
  );

  // ---- prompts ----

  server.registerPrompt(
    "fact_check_document",
    {
      title: "Fact-check a document against Minerval",
      description:
        "Check every disputable claim a document makes against the Minerval " +
        "claim graph and report what the graph's assessments establish.",
      argsSchema: {
        document: z.string().describe("The document text to fact-check"),
      },
    },
    ({ document }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Fact-check the following document against the Minerval claim graph.\n\n" +
              "Use `extract_claims` on the document, then `match_claim` on each " +
              "claim it returns. For each, report the verdict the graph " +
              "returned, not your own recollection. A claim the graph does " +
              "not hold, or holds with no assessment yet, is not assessed: " +
              "say so; `unknown` is an assessed status (the evidence is " +
              "insufficient to assess), a finding to report as such; " +
              "`undecided` means the Matcher reached no verdict (say so, do " +
              "not read it as unknown). " +
              "Watch the `stance` field: `denies` means the document asserts " +
              "the negation of the canonical claim, so invert the assessment " +
              "when judging the document's sentence, and `poses` means the " +
              "document asks the question without asserting either side. " +
              "extract_claims takes at most 50,000 characters a call, so " +
              "split a longer document on section boundaries. Cite each claim's " +
              "`page_url`. Where claims that matter are unassessed or missing, " +
              "`assess_text` funds a public mandate to assess the document's " +
              "claims; it escrows owls, so ask before calling it.\n\n" +
              "Document:\n\n" +
              document,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "check_assertion",
    {
      title: "Check a single assertion",
      description:
        "Check one assertion against the graph and explain its standing.",
      argsSchema: {
        assertion: z.string().describe("The assertion to check"),
      },
    },
    ({ assertion }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Check this assertion against the Minerval claim graph using the " +
              "`match_claim` tool, then explain its standing: the canonical " +
              "claim it maps to, if any, and the current assessment with its " +
              "confidence. Call `get_decomposition` if you need to show where " +
              "agreement ends and dispute begins. Report the graph's judgment, " +
              "not your own recollection, and link the claim's `page_url`.\n\n" +
              `Assertion: ${assertion}`,
          },
        },
      ],
    })
  );

  if (ctx.app) registerRouteTools(server, ctx.app, ctx.auth);

  return server;
}
