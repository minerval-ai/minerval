/**
 * Remote MCP server (#73): end-to-end over real streamable HTTP with the
 * official MCP client, against a Fastify app whose DB/LLM services are
 * mocked. Covers the three tool tiers — free reads, agentic (quota-gated,
 * usage-attributed), and the contribution write path — plus auth.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const CLAIM_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const REPORT_ID = "33333333-3333-4333-8333-333333333333";

const CLAIM_ROW = {
  id: CLAIM_ID,
  text: "Inflation in 2022 was primarily driven by supply-chain disruption",
  claimType: "causal",
  state: "active",
  decompositionStatus: "decomposed",
  importance: 0.9,
  stewardState: "done",
  createdBy: "user",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z"),
};

const ASSESSMENT_ROW = {
  id: "33333333-3333-4333-8333-333333333333",
  status: "well_supported",
  confidence: 0.82,
  reasoningTrace: "Subclaims largely settled.",
  assessedAt: new Date("2026-01-03T00:00:00Z"),
};

const EMPTY_FORMALIZATION_RECORD = vi.hoisted(() => ({
  formalization: null,
  formalization_pending: null,
  formalization_history: [],
  verification: null,
  lean_checks: [],
  lean_checks_total: 0,
}));

const mocks = vi.hoisted(() => ({
  hybridSearch: vi.fn(),
  // The search signals (graph-read-service.ts) read contestation and
  // recency by the hit ids.
  rawQuery: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
  getClaimById: vi.fn(),
  getClaimInstances: vi.fn(async () => []),
  listClaims: vi.fn(async () => ({ results: [], next_cursor: null })),
  getCurrentAssessment: vi.fn(),
  getClaimTree: vi.fn(),
  getSubclaimCount: vi.fn(async () => 3),
  listClaimDependents: vi.fn(async () => ({ dependents: [], total: 0 })),
  getTransitiveDependents: vi.fn(async () => ({
    dependents: [],
    total: 0,
    truncated: false,
  })),
  getArgumentsForClaim: vi.fn(async () => []),
  getClaimFormalizationRecord: vi.fn(async () => ({ ...EMPTY_FORMALIZATION_RECORD }) as Record<string, unknown>),
  leanChecksByArgument: vi.fn(async () => new Map()),
  listLeanChecksForClaim: vi.fn(async () => [] as unknown[]),
  getBountyTerms: vi.fn(async () => null as unknown),
  matchClaim: vi.fn(),
  inferDomainPrior: vi.fn(async () => [] as string[]),
  extractClaims: vi.fn(),
  createContribution: vi.fn(),
  getContributionById: vi.fn(),
  getReviewForContribution: vi.fn(async () => null),
  getOrCreateContributor: vi.fn(),
  getContributorByExternalId: vi.fn(async () => null),
  enqueueContribution: vi.fn(async () => undefined),
  resolveApiKey: vi.fn(async () => null as unknown),
  resolveAccessToken: vi.fn(async () => null as unknown),
  checkSpend: vi.fn(),
  chargeOwls: vi.fn(async () => ({ charged: true, entryId: "entry-1" })),
  refundOwls: vi.fn(async () => {}),
  raiseIssue: vi.fn(),
  getQuantityDetail: vi.fn(async () => null as unknown),
  getThresholdOf: vi.fn(async () => null as unknown),
  getCurrentEstimate: vi.fn(async () => null as unknown),
  getQuestionDetail: vi.fn(async () => null as unknown),
  getCurrentStanding: vi.fn(async () => null as unknown),
  listRequests: vi.fn(async () => ({ items: [] as unknown[], total: 0 })),
  getRequest: vi.fn(async () => null as unknown),
  getSharedAnalysis: vi.fn(async () => null as unknown),
  getRecordedPage: vi.fn(async () => null as unknown),
  loadMatchedClaim: vi.fn(async (_id: string) => null as unknown),
  usageContexts: [] as unknown[],
}));

// No node in these tests is a merged alias (#884): ids resolve to themselves.
vi.mock("../../../src/services/claim-alias-service.js", async (importOriginal) =>
  (await import("../../../tests/unit/claim-alias-mock.js")).passthroughClaimAlias(importOriginal, async (id) => {
    const { getClaimById } = await import("../../../src/services/claim-service.js");
    return (await getClaimById(id)) != null;
  })
);
vi.mock("../../../src/db/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/db/client.js")>()),
  rawQuery: mocks.rawQuery,
}));
vi.mock("../../../src/services/search-service.js", () => ({
  hybridSearch: mocks.hybridSearch,
}));
vi.mock("../../../src/services/claim-service.js", () => ({
  getClaimById: mocks.getClaimById,
  getClaimInstances: mocks.getClaimInstances,
  listClaims: mocks.listClaims,
}));
vi.mock("../../../src/services/assessment-service.js", () => ({
  getCurrentAssessment: mocks.getCurrentAssessment,
}));
vi.mock("../../../src/services/tree-service.js", () => ({
  getClaimTree: mocks.getClaimTree,
  getSubclaimCount: mocks.getSubclaimCount,
  listClaimDependents: mocks.listClaimDependents,
  getTransitiveDependents: mocks.getTransitiveDependents,
  getQuantityCuts: vi.fn(async () => []),
}));
vi.mock("../../../src/services/argument-service.js", () => ({
  getArgumentsForClaim: mocks.getArgumentsForClaim,
  getEvaluationStateForClaim: vi.fn(async () => []),
  hasWrittenForm: (content: string | null) => !!content,
}));
// The rest of the view get_claim reads (#774): counts, the source map, related
// links and findings, each from its own service.
vi.mock("../../../src/services/claim-instance-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/claim-instance-service.js")>()),
  countClaimInstances: vi.fn(async () => 1),
}));
vi.mock("../../../src/services/source-map-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/source-map-service.js")>()),
  getSourceMapSummary: vi.fn(async () => null),
  getClaimSourceMap: vi.fn(async () => null),
}));
vi.mock("../../../src/services/claim-link-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/claim-link-service.js")>()),
  listRelatedClaims: vi.fn(async () => []),
}));
vi.mock("../../../src/services/finding-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/finding-service.js")>()),
  listFindings: vi.fn(async () => []),
}));
vi.mock("../../../src/services/formalization-service.js", () => ({
  getClaimFormalizationRecord: mocks.getClaimFormalizationRecord,
  leanChecksByArgument: mocks.leanChecksByArgument,
  listLeanChecksForClaim: mocks.listLeanChecksForClaim,
  getBountyTerms: mocks.getBountyTerms,
}));
vi.mock("../../../src/llm/agents/matcher.js", () => ({
  matchClaim: mocks.matchClaim,
}));
vi.mock("../../../src/llm/agents/extractor.js", () => ({
  extractClaims: mocks.extractClaims,
}));
vi.mock("../../../src/llm/agents/domain-prior.js", () => ({
  inferDomainPrior: mocks.inferDomainPrior,
}));
// The formatter and the answer_request check are the real ones.
vi.mock("../../../src/services/contribution-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/contribution-service.js")>()),
  createContribution: mocks.createContribution,
  getContributionById: mocks.getContributionById,
  getReviewForContribution: mocks.getReviewForContribution,
}));
vi.mock("../../../src/services/contributor-service.js", () => ({
  getOrCreateContributor: mocks.getOrCreateContributor,
  getContributorByExternalId: mocks.getContributorByExternalId,
}));
vi.mock("../../../src/services/queue-service.js", () => ({
  enqueueContribution: mocks.enqueueContribution,
}));
vi.mock("../../../src/services/quantity-service.js", () => ({
  getQuantityDetail: mocks.getQuantityDetail,
  getThresholdOf: mocks.getThresholdOf,
  getCurrentEstimate: mocks.getCurrentEstimate,
}));
vi.mock("../../../src/services/question-service.js", () => ({
  getQuestionDetail: mocks.getQuestionDetail,
  getCurrentStanding: mocks.getCurrentStanding,
}));
vi.mock("../../../src/services/request-service.js", () => ({
  listRequests: mocks.listRequests,
  getRequest: mocks.getRequest,
}));
vi.mock("../../../src/services/shared-analysis-service.js", () => ({
  getSharedAnalysis: mocks.getSharedAnalysis,
}));
vi.mock("../../../src/services/extension-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/extension-service.js")>()),
  loadMatchedClaim: mocks.loadMatchedClaim,
}));
vi.mock("../../../src/services/recorded-page-service.js", () => ({
  getRecordedPage: mocks.getRecordedPage,
}));
vi.mock("../../../src/services/api-key-service.js", () => ({
  resolveApiKey: mocks.resolveApiKey,
}));
vi.mock("../../../src/services/report-service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/services/report-service.js")
  >()),
  raiseIssue: mocks.raiseIssue,
}));
vi.mock("../../../src/services/oauth-service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/services/oauth-service.js")
  >()),
  resolveAccessToken: mocks.resolveAccessToken,
}));
vi.mock("../../../src/services/billing-service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/services/billing-service.js")
  >()),
  checkSpend: mocks.checkSpend,
  getEntitlement: vi.fn(),
  serializeOwlPacks: () => [],
}));
vi.mock("../../../src/services/owl-ledger-service.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/services/owl-ledger-service.js")
  >()),
  chargeOwls: mocks.chargeOwls,
  // The grants a charge lands first are the ledger's; this test's ledger is the mock above.
  ensureFreeGrants: async () => {},
  refundOwls: mocks.refundOwls,
}));

// Text analyses run in the background against the jobs table; here they
// run to completion in memory, so a tool's job_id reads back its result.
const analyses = vi.hoisted(() => new Map<string, { status: string; result?: unknown; error?: string; progress: unknown[] }>());
vi.mock("../../../src/services/text-analysis-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/services/text-analysis-service.js")>()),
  startTextAnalysis: vi.fn(
    async (
      _type: string,
      _params: unknown,
      _owner: unknown,
      work: (progress: (p: unknown) => Promise<void>) => Promise<unknown>
    ) => {
      const id = `00000000-0000-4000-8000-${String(analyses.size).padStart(12, "0")}`;
      const entry: { status: string; result?: unknown; error?: string; progress: unknown[] } = {
        status: "processing",
        progress: [],
      };
      analyses.set(id, entry);
      try {
        entry.result = await work(async (p) => {
          entry.progress.push(structuredClone(p));
        });
        entry.status = "complete";
      } catch (err) {
        entry.status = "failed";
        entry.error = (err as Error).message;
      }
      return { id };
    }
  ),
  getTextAnalysis: vi.fn(async (jobId: string) => {
    const entry = analyses.get(jobId);
    return entry
      ? { job_id: jobId, status: entry.status, result: entry.result ?? null, error: entry.error ?? null }
      : null;
  }),
}));

let app: FastifyInstance;
let baseUrl: string;

/** Start a background analysis tool and read its finished result. */
async function runAnalysis(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const started = parseText(await client.callTool({ name, arguments: args }));
  expect(started).toMatchObject({ status: "processing", job_id: expect.any(String) });
  const read = parseText(
    await client.callTool({ name: "get_text_analysis", arguments: { job_id: started.job_id } })
  );
  expect(read.status).toBe("complete");
  return read.result as Record<string, unknown>;
}

async function connect(headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers },
  });
  const client = new Client({ name: "mcp-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

function parseText(result: { content?: unknown }): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]!.text);
}

beforeAll(async () => {
  // Two env keys: "boundkey" is bound to a contributor identity, "freekey"
  // is not. DB-backed keys go through the resolveApiKey mock.
  process.env.API_KEYS = "freekey,boundkey:mcp:tester";
  process.env.ENVIRONMENT = "development";
  vi.resetModules();

  const { registerAuth } = await import("../../../src/server/plugins/auth.js");
  const { registerQuota } = await import("../../../src/server/plugins/quota.js");
  const { mcpRoutes } = await import("../../../src/routes/mcp.js");

  app = Fastify();
  await registerAuth(app);
  await registerQuota(app);
  await app.register(mcpRoutes, { prefix: "/mcp" });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (typeof address === "string" || !address) throw new Error("no address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  const { resetRateLimiter } = await import(
    "../../../src/server/plugins/quota.js"
  );
  resetRateLimiter();
  mocks.usageContexts.length = 0;
  mocks.hybridSearch.mockReset().mockResolvedValue({
    results: [
      {
        id: CLAIM_ID,
        text: CLAIM_ROW.text,
        claim_type: "causal",
        state: "active",
        similarity_score: 0.91,
        importance: 0.9,
        assessment_status: "well_supported",
        assessment_confidence: 0.82,
      },
    ],
    total: 1,
  });
  mocks.getClaimById
    .mockReset()
    .mockImplementation(async (id: string) =>
      id === CLAIM_ID ? CLAIM_ROW : null
    );
  mocks.resolveAccessToken.mockReset().mockResolvedValue(null);
  mocks.getCurrentAssessment.mockReset().mockResolvedValue(ASSESSMENT_ROW);
  mocks.getClaimTree.mockReset().mockResolvedValue({
    id: CLAIM_ID,
    text: CLAIM_ROW.text,
    children: [],
  });
  mocks.inferDomainPrior.mockReset().mockResolvedValue([]);
  mocks.matchClaim.mockReset().mockImplementation(async () => {
    const { getUsageContext } = await import(
      "../../../src/llm/usage-context.js"
    );
    mocks.usageContexts.push(getUsageContext());
    return {
      is_match: true,
      matched_claim_id: CLAIM_ID,
      new_canonical_form: null,
      instance_stance: "affirms",
      confidence: 0.88,
      reasoning: "Same proposition.",
      alternative_matches: [],
      relationship_notes: null,
    };
  });
  mocks.extractClaims.mockReset().mockResolvedValue([
    {
      verbatim_text: "Inflation was caused by supply chains",
      context: null,
      proposed_canonical_form: CLAIM_ROW.text,
      claim_type: "causal",
      confidence: 0.9,
      importance: 0.8,
      source_location: null,
    },
  ]);
  mocks.createContribution.mockReset().mockResolvedValue({
    id: OTHER_ID,
    claimId: CLAIM_ID,
    contributorId: "contrib-1",
    contributionType: "challenge",
    content: "This ignores monetary policy.",
    evidenceUrls: [],
    submittedAt: new Date("2026-02-01T00:00:00Z"),
    reviewStatus: "pending",
    mergeTargetClaimId: null,
    proposedCanonicalForm: null,
  });
  mocks.getOrCreateContributor.mockReset().mockResolvedValue({
    id: "contrib-1",
    externalId: "mcp:tester",
    displayName: "mcp:tester",
    isSuspended: false,
    suspensionReason: null,
    contributionStanding: "good",
    reputationScore: 100,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  });
  const { resetContributionRateLimiter } = await import(
    "../../../src/services/reputation-service.js"
  );
  resetContributionRateLimiter();
  const { resetReportRateLimiter } = await import(
    "../../../src/services/report-service.js"
  );
  resetReportRateLimiter();
  mocks.raiseIssue.mockReset().mockResolvedValue({
    acknowledged: true,
    reportId: OTHER_ID,
    occurrenceCount: 1,
    deduplicated: false,
  });
  mocks.enqueueContribution.mockReset().mockResolvedValue(undefined);
  mocks.resolveApiKey.mockReset().mockResolvedValue(null);
  mocks.checkSpend.mockReset().mockResolvedValue({
    allowed: true,
    capOwls: 0.1,
    entitlement: {
      owlBalance: 5,
      owlBalanceMicroUsd: 20_000_000,
      owlPriceMicroUsd: 4_000_000,
      capsOwls: { text_analysis: 0.1 },
      creditsEnabled: false,
      signupGrantOwls: 5,
      monthlyGrantOwls: 1,
    },
  });
  mocks.chargeOwls
    .mockReset()
    .mockResolvedValue({ charged: true, entryId: "entry-1" });
});

describe("MCP endpoint auth", () => {
  it("rejects unauthenticated clients", async () => {
    await expect(connect({})).rejects.toThrow(/Invalid or missing API key/);
  });

  it("accepts Authorization: Bearer <api-key>", async () => {
    const client = await connect({ Authorization: "Bearer boundkey" });
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    await client.close();
  });

  it("rejects GET (stateless: no SSE stream)", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      headers: { "x-api-key": "boundkey", accept: "text/event-stream" },
    });
    expect(res.status).toBe(405);
  });

  it("accepts an OAuth access token and resolves the consenting user", async () => {
    mocks.resolveAccessToken.mockResolvedValue({
      token: { id: "tok-1", userId: "contrib-1", scope: "mcp" },
      user: {
        id: "contrib-1",
        externalId: "github:42",
        displayName: "Consenting User",
        isSuspended: false,
      },
    });
    const client = await connect({ Authorization: "Bearer eoat_test-token" });
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(mocks.resolveAccessToken).toHaveBeenCalledWith("eoat_test-token");
    await client.close();
  });

  it("rejects unknown OAuth access tokens without falling back to api keys", async () => {
    mocks.resolveAccessToken.mockResolvedValue(null);
    await expect(
      connect({ Authorization: "Bearer eoat_bogus" })
    ).rejects.toThrow(/Invalid or expired access token/);
    expect(mocks.resolveApiKey).not.toHaveBeenCalledWith("eoat_bogus");
  });

  it("401s carry the RFC 9728 WWW-Authenticate challenge", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      '/.well-known/oauth-protected-resource/mcp"'
    );
  });
});

describe("MCP tools", () => {
  let client: Client;

  beforeEach(async () => {
    client = await connect({ "x-api-key": "boundkey" });
  });

  it("lists the expected tools, resources, and prompts", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "assess_text",
      "extract_claims",
      "get_argument",
      "get_bounty_terms",
      "get_claim",
      "get_contribution_status",
      "get_decomposition",
      "get_dependents",
      "get_page_analysis",
      "get_page_claims",
      "get_text_analysis",
      "list_graph_changes",
      "list_tags",
      "match_claim",
      "raise_issue",
      "search_claims",
      "submit_contribution",
    ]);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([
      "check_assertion",
      "fact_check_document",
    ]);
    await client.close();
  });

  it("search_claims returns ranked claims with page links", async () => {
    const result = await client.callTool({
      name: "search_claims",
      arguments: { query: "inflation" },
    });
    const payload = parseText(result) as {
      results: Array<Record<string, unknown>>;
    };
    expect(payload.results).toHaveLength(1);
    expect(payload.results[0]).toMatchObject({
      id: CLAIM_ID,
      canonical_form: CLAIM_ROW.text,
      assessment_status: "well_supported",
      page_url: `https://minerval.ai/claims/${CLAIM_ID}`,
    });
    await client.close();
  });

  it("get_claim returns assessment and provenance; 404s unknown ids", async () => {
    mocks.getClaimInstances.mockResolvedValueOnce([
      {
        id: "i-1",
        source_id: "s-1",
        verbatim_text: "quoted text",
        context: null,
        stance: "affirms",
        confidence: 0.9,
        source_title: "A paper",
        source_url: "https://example.org/paper",
      },
      {
        id: "i-2",
        source_id: "s-2",
        verbatim_text: "the claim, as debated",
        context: null,
        stance: "mentions",
        confidence: 1,
        source_title: "An explainer",
        source_url: "https://example.org/explainer",
      },
    ] as never);
    const result = await client.callTool({
      name: "get_claim",
      arguments: { claim_id: CLAIM_ID, include: ["provenance"] },
    });
    const payload = parseText(result);
    expect(payload.claim).toMatchObject({ id: CLAIM_ID, steward_state: "done" });
    expect(payload.instance_count).toBe(1);
    expect(payload.assessment).toMatchObject({
      status: "well_supported",
      confidence: 0.82,
    });
    // Each instance carries its stance, so a caller can tell a source that
    // only mentions the claim from the ones that take a side.
    expect(payload.instances).toHaveLength(2);
    expect(payload.instances.map((i: { stance: string }) => i.stance)).toEqual(["affirms", "mentions"]);

    const missing = await client.callTool({
      name: "get_claim",
      arguments: { claim_id: OTHER_ID },
    });
    expect(missing.isError).toBe(true);
    expect(parseText(missing).error).toMatchObject({ code: "NOT_FOUND" });
    await client.close();
  });

  it("get_decomposition returns the subclaim tree", async () => {
    const result = await client.callTool({
      name: "get_decomposition",
      arguments: { claim_id: CLAIM_ID, max_depth: 3 },
    });
    const payload = parseText(result);
    expect(payload.tree).toMatchObject({ id: CLAIM_ID });
    expect(mocks.getClaimTree).toHaveBeenCalledWith(CLAIM_ID, 3);
    await client.close();
  });

  it("get_decomposition walks three levels when no depth is asked for", async () => {
    await client.callTool({
      name: "get_decomposition",
      arguments: { claim_id: CLAIM_ID },
    });
    expect(mocks.getClaimTree).toHaveBeenCalledWith(CLAIM_ID, 3);
    await client.close();
  });

  it("get_dependents walks upward, three levels by default", async () => {
    mocks.getTransitiveDependents.mockResolvedValueOnce({
      dependents: [
        { id: OTHER_ID, text: "Rests on it", importance: 0.9, depth: 2 },
      ],
      total: 1,
      truncated: false,
    } as never);

    const result = await client.callTool({
      name: "get_dependents",
      arguments: { claim_id: CLAIM_ID },
    });

    const payload = parseText(result);
    expect(mocks.getTransitiveDependents).toHaveBeenCalledWith(CLAIM_ID, 3);
    // The depth tag is the point: it says how far up the weight sits.
    expect(payload.dependents).toEqual([
      { id: OTHER_ID, text: "Rests on it", importance: 0.9, depth: 2 },
    ]);
    expect(payload.truncated).toBe(false);
    await client.close();
  });

  it("get_dependents 404s an unknown claim and honours an explicit depth", async () => {
    await client.callTool({
      name: "get_dependents",
      arguments: { claim_id: CLAIM_ID, max_depth: 5 },
    });
    expect(mocks.getTransitiveDependents).toHaveBeenCalledWith(CLAIM_ID, 5);

    const missing = await client.callTool({
      name: "get_dependents",
      arguments: { claim_id: OTHER_ID },
    });
    expect(missing.isError).toBe(true);
    expect(parseText(missing).error).toMatchObject({ code: "NOT_FOUND" });
    await client.close();
  });

  it("get_claim pages dependents and reports the full count", async () => {
    // A hub claim: far more dependents than one page, which used to come back
    // in full because the tool called the unbounded query.
    mocks.listClaimDependents.mockResolvedValueOnce({
      dependents: [{ id: OTHER_ID, text: "A dependent", importance: 0.9 }],
      total: 240,
    } as never);

    const result = await client.callTool({
      name: "get_claim",
      arguments: { claim_id: CLAIM_ID, include: ["dependents"] },
    });

    const payload = parseText(result);
    // Still an array, so callers that iterate it are unaffected...
    expect(payload.dependents).toHaveLength(1);
    // ...but the count they used to take from its length is now explicit.
    expect(payload.dependents_total).toBe(240);
    expect(mocks.listClaimDependents).toHaveBeenCalledWith(CLAIM_ID, {
      limit: 25,
      offset: 0,
    });
    await client.close();
  });

  it("get_claim honours an explicit dependents page", async () => {
    await client.callTool({
      name: "get_claim",
      arguments: {
        claim_id: CLAIM_ID,
        include: ["dependents"],
        dependents_limit: 5,
        dependents_offset: 10,
      },
    });
    expect(mocks.listClaimDependents).toHaveBeenCalledWith(CLAIM_ID, {
      limit: 5,
      offset: 10,
    });
    await client.close();
  });

  it("match_claim runs the Matcher and returns the canonical claim + assessment", async () => {
    const result = await client.callTool({
      name: "match_claim",
      arguments: { assertion: "Supply chains caused 2022 inflation" },
    });
    const payload = parseText(result);
    expect(payload.matched).toBe(true);
    expect(payload.claim).toMatchObject({ id: CLAIM_ID });
    expect(payload.stance).toBe("affirms");
    expect(payload.assessment).toMatchObject({ status: "well_supported" });
    await client.close();
  });

  it("match_claim makes a domain prior for the bare assertion and hands it to the Matcher (#469)", async () => {
    mocks.inferDomainPrior.mockResolvedValueOnce(["mathematics"]);
    await client.callTool({
      name: "match_claim",
      arguments: {
        assertion: "Every polynomial map with nonzero constant Jacobian is invertible",
        context: "From a survey of the Jacobian conjecture",
      },
    });
    expect(mocks.inferDomainPrior).toHaveBeenCalledWith({
      text: "Every polynomial map with nonzero constant Jacobian is invertible",
      context: "From a survey of the Jacobian conjecture",
    });
    expect(mocks.matchClaim).toHaveBeenCalledWith(
      expect.objectContaining({ domains: ["mathematics"] })
    );
    await client.close();
  });

  it("match_claim reports a Matcher timeout as matched: null, not a no-match (#419)", async () => {
    mocks.matchClaim.mockImplementationOnce(async () => ({
      outcome: "undecided",
      is_match: false,
      matched_claim_id: null,
      new_canonical_form: null,
      instance_stance: "affirms",
      confidence: 0,
      reasoning: "No verdict.",
      alternative_matches: [],
      relationship_notes: null,
    }));
    const result = await client.callTool({
      name: "match_claim",
      arguments: { assertion: "Supply chains caused 2022 inflation" },
    });
    const payload = parseText(result);
    expect(payload.matched).toBeNull();
    expect(payload).not.toHaveProperty("proposed_canonical_form");
    await client.close();
  });

  it("assess_text composes extract → match → graph verdicts", async () => {
    mocks.extractClaims.mockResolvedValueOnce([
      {
        verbatim_text: "Inflation was caused by supply chains",
        context: null,
        proposed_canonical_form: CLAIM_ROW.text,
        claim_type: "causal",
        confidence: 0.9,
        importance: 0.8,
        source_location: null,
        domains: ["mathematics"],
      },
      {
        verbatim_text: "The moon is made of cheese",
        context: null,
        proposed_canonical_form: "The moon is made of cheese",
        claim_type: "empirical_verifiable",
        confidence: 0.9,
        importance: 0.1,
        source_location: null,
      },
    ]);
    mocks.matchClaim
      .mockImplementationOnce(async () => ({
        is_match: true,
        matched_claim_id: CLAIM_ID,
        new_canonical_form: null,
        instance_stance: "affirms",
        confidence: 0.88,
        reasoning: "Same proposition.",
        alternative_matches: [],
        relationship_notes: null,
      }))
      .mockImplementationOnce(async () => ({
        is_match: false,
        matched_claim_id: null,
        new_canonical_form: "The moon is made of cheese",
        instance_stance: "affirms",
        confidence: 0.7,
        reasoning: "No such claim.",
        alternative_matches: [],
        relationship_notes: null,
      }));

    const payload = (await runAnalysis(client, "assess_text", {
      text: "Some passage.",
      max_claims: 5,
    })) as { judgments: Array<Record<string, unknown>> };
    expect(payload.judgments).toHaveLength(2);
    // Each judgment was readable as soon as it was made.
    const progress = [...analyses.values()].at(-1)!.progress as Array<{ judgments: unknown[] }>;
    expect(progress.map((p) => p.judgments.length)).toEqual([0, 1, 2]);
    expect(payload.judgments[0]).toMatchObject({ verdict: "well_supported" });
    // Not "unknown", which is an assessed status (#752).
    expect(payload.judgments[1]).toMatchObject({ verdict: "not_in_graph", matched: false });
    expect(mocks.extractClaims).toHaveBeenCalledWith(
      expect.objectContaining({ maxClaims: 5 })
    );
    // Extracted claims carry the Extractor's own domain prior to the
    // Matcher; no second prior is made for them (#469).
    expect(mocks.inferDomainPrior).not.toHaveBeenCalled();
    expect(mocks.matchClaim).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ domains: ["mathematics"] })
    );
    expect(mocks.matchClaim).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ domains: [] })
    );
    await client.close();
  });

  it("submit_contribution routes through the contribution pipeline", async () => {
    const result = await client.callTool({
      name: "submit_contribution",
      arguments: {
        claim_id: CLAIM_ID,
        contribution_type: "challenge",
        content: "This ignores monetary policy.",
      },
    });
    const payload = parseText(result) as {
      contribution: Record<string, unknown>;
    };
    expect(payload.contribution).toMatchObject({
      id: OTHER_ID,
      review_status: "pending",
    });
    expect(mocks.getOrCreateContributor).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: "mcp:tester" })
    );
    expect(mocks.enqueueContribution).toHaveBeenCalledWith({
      contributionId: OTHER_ID,
    });
    await client.close();
  });

  it("submit_contribution blocks must-pay standing (bad-faith flag, #71)", async () => {
    mocks.getOrCreateContributor.mockResolvedValueOnce({
      id: "contrib-1",
      externalId: "mcp:tester",
      displayName: "mcp:tester",
      isSuspended: false,
      suspensionReason: null,
      contributionStanding: "must_pay",
      reputationScore: 40,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    const result = await client.callTool({
      name: "submit_contribution",
      arguments: {
        claim_id: CLAIM_ID,
        contribution_type: "challenge",
        content: "x",
      },
    });
    expect(result.isError).toBe(true);
    expect(parseText(result).error).toMatchObject({ code: "DEPOSIT_REQUIRED" });
    expect(mocks.createContribution).not.toHaveBeenCalled();
    await client.close();
  });

  it("submit_contribution sandboxes brand-new accounts (#71)", async () => {
    mocks.getOrCreateContributor.mockResolvedValue({
      id: "contrib-new",
      externalId: "mcp:tester",
      displayName: "mcp:tester",
      isSuspended: false,
      suspensionReason: null,
      contributionStanding: "good",
      reputationScore: 0,
      createdAt: new Date(), // brand-new → sandboxed cap (3/hour default)
    });
    const submit = () =>
      client.callTool({
        name: "submit_contribution",
        arguments: {
          claim_id: CLAIM_ID,
          contribution_type: "challenge",
          content: "x",
        },
      });
    for (let i = 0; i < 3; i++) {
      expect((await submit()).isError).toBeFalsy();
    }
    const limited = await submit();
    expect(limited.isError).toBe(true);
    expect(parseText(limited).error).toMatchObject({
      code: "CONTRIBUTION_RATE_LIMITED",
    });
    await client.close();
  });

  it("submit_contribution rejects suspended contributors", async () => {
    mocks.getOrCreateContributor.mockResolvedValueOnce({
      id: "contrib-1",
      externalId: "mcp:tester",
      displayName: "mcp:tester",
      isSuspended: true,
      suspensionReason: "bad faith",
      contributionStanding: "good",
      reputationScore: 40,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    const result = await client.callTool({
      name: "submit_contribution",
      arguments: {
        claim_id: CLAIM_ID,
        contribution_type: "challenge",
        content: "x",
      },
    });
    expect(result.isError).toBe(true);
    expect(parseText(result).error).toMatchObject({
      code: "CONTRIBUTOR_SUSPENDED",
    });
    expect(mocks.createContribution).not.toHaveBeenCalled();
    await client.close();
  });

  it("get_claim carries the formal statement and the badge beside the assessment, and proofs on request", async () => {
    const formalization = {
      id: "f1111111-1111-4111-8111-111111111111",
      version: 1,
      status: "published",
      pin_id: "mathlib-v4.33.0",
      namespace: "Minerval.S11111111_v1",
      statement_source: "import Mathlib\n",
      pp_type: "True",
      source_hash: "src",
      expr_hash: "expr",
      correspondence: "The statement is the claim as stated.",
      published_at: "2026-02-02T00:00:00.000Z",
      review_period_ends_at: "2026-02-16T00:00:00.000Z",
    };
    const verification = {
      kind: "proof",
      lean_check_id: "lc-1",
      checked_at: "2026-03-01T00:00:00.000Z",
      formalization_id: formalization.id,
      pin_id: "mathlib-v4.33.0",
    };
    mocks.getClaimFormalizationRecord.mockResolvedValueOnce({
      ...EMPTY_FORMALIZATION_RECORD,
      formalization,
      verification,
    });
    mocks.listLeanChecksForClaim.mockResolvedValueOnce([
      { id: "lc-1", kind: "proof", verdict: "accepted", mode: "steward", formalization_id: formalization.id },
    ]);
    const result = await client.callTool({
      name: "get_claim",
      arguments: { claim_id: CLAIM_ID, include: ["proofs"] },
    });
    const payload = parseText(result);
    expect(payload.assessment).toMatchObject({ status: "well_supported" });
    expect(payload.formalization).toEqual(formalization);
    expect(payload.verification).toEqual(verification);
    expect(payload.proofs).toEqual([
      { id: "lc-1", kind: "proof", verdict: "accepted", mode: "steward", formalization_id: formalization.id },
    ]);
    expect(payload.instances).toBeUndefined();

    // Without a statement the fields are null, never absent.
    const plain = parseText(
      await client.callTool({ name: "get_claim", arguments: { claim_id: CLAIM_ID } })
    );
    expect(plain.formalization).toBeNull();
    expect(plain.verification).toBeNull();
    expect(plain.proofs).toBeUndefined();
    await client.close();
  });

  it("search_claims carries prize_micro_usd and checked, and passes with_prizes and claim_type through", async () => {
    mocks.hybridSearch.mockResolvedValueOnce({
      results: [
        {
          id: CLAIM_ID,
          text: "There are infinitely many twin primes",
          claim_type: "mathematical",
          state: "active",
          similarity_score: 0.9,
          importance: 0.5,
          assessment_status: "doubtful",
          assessment_confidence: 0.9,
          prize_micro_usd: 2_500_000_000,
          checked: null,
        },
      ],
      total: 1,
    });
    const result = await client.callTool({
      name: "search_claims",
      arguments: { query: "twin primes", with_prizes: true, claim_type: "mathematical" },
    });
    const payload = parseText(result) as { results: Array<Record<string, unknown>> };
    expect(payload.results[0]).toMatchObject({
      id: CLAIM_ID,
      prize_micro_usd: 2_500_000_000,
      checked: null,
    });
    expect(mocks.hybridSearch).toHaveBeenLastCalledWith(
      "twin primes",
      expect.objectContaining({ withPrizes: true, claimType: "mathematical" })
    );
    // A result the service left unmarked still carries both fields as null.
    const plain = parseText(
      await client.callTool({ name: "search_claims", arguments: { query: "inflation" } })
    ) as { results: Array<Record<string, unknown>> };
    expect(plain.results[0]).toMatchObject({ prize_micro_usd: null, checked: null });
    await client.close();
  });

  // #726: callers get the signals the agents do, from the same builder.
  it("search_claims carries contestation and days_since_assessed, as the agents' search does", async () => {
    mocks.hybridSearch.mockResolvedValueOnce({
      results: [
        {
          id: CLAIM_ID,
          kind: "claim",
          text: "Inflation in 2022 was primarily driven by supply-chain disruption",
          claim_type: "causal",
          state: "active",
          similarity_score: 0.8,
          importance: 0.9,
          assessment_status: "supported",
          assessment_confidence: 0.7,
        },
      ],
      total: 1,
    });
    mocks.rawQuery.mockResolvedValueOnce([
      { id: CLAIM_ID, contestation: 0.4, steward_state: "done", days_since_assessed: 12 },
    ]);
    const payload = parseText(
      await client.callTool({ name: "search_claims", arguments: { query: "inflation", kind: "claim" } })
    ) as { results: Array<Record<string, unknown>> };
    expect(payload.results[0]).toMatchObject({
      id: CLAIM_ID,
      canonical_form: "Inflation in 2022 was primarily driven by supply-chain disruption",
      contestation: 0.4,
      days_since_assessed: 12,
    });
    expect(mocks.hybridSearch).toHaveBeenLastCalledWith(
      "inflation",
      expect.objectContaining({ kind: "claim", limit: 10 })
    );
    await client.close();
  });

  it("get_bounty_terms returns the live terms, or NO_BOUNTY", async () => {
    const terms = {
      claim_id: CLAIM_ID,
      bounty_id: "b-1",
      amount_micro_usd: 2_500_000_000,
      status: "open",
      allowed_axioms: ["propext", "Classical.choice", "Quot.sound"],
      window: { state: "open", accepting_claims: true },
    };
    mocks.getBountyTerms.mockResolvedValueOnce(terms);
    const result = await client.callTool({
      name: "get_bounty_terms",
      arguments: { claim_id: CLAIM_ID },
    });
    expect(parseText(result)).toMatchObject({
      ...terms,
      page_url: `https://minerval.ai/claims/${CLAIM_ID}`,
    });

    const none = await client.callTool({
      name: "get_bounty_terms",
      arguments: { claim_id: CLAIM_ID },
    });
    expect(none.isError).toBe(true);
    expect(parseText(none).error).toMatchObject({ code: "NO_BOUNTY" });

    const missing = await client.callTool({
      name: "get_bounty_terms",
      arguments: { claim_id: OTHER_ID },
    });
    expect(parseText(missing).error).toMatchObject({ code: "NOT_FOUND" });
    await client.close();
  });

  it("raise_issue records an attributed external report (#366)", async () => {
    const result = await client.callTool({
      name: "raise_issue",
      arguments: {
        kind: "tool_gap",
        severity: "degraded",
        title: "get_claim omits the assessment's reasoning",
        body: "Needed the reasoning to judge a contested verdict; only the label came back.",
        surface: "get_claim",
        context_refs: { claim_id: CLAIM_ID },
      },
    });
    expect(result.isError).toBeFalsy();
    expect(parseText(result).report).toMatchObject({
      id: OTHER_ID,
      status: "new",
      occurrence_count: 1,
    });
    expect(mocks.raiseIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "tool_gap",
        origin: "external",
        agent: "mcp",
        reporterContributorId: "contrib-1",
        surface: "get_claim",
        contextRefs: { claim_id: CLAIM_ID },
      })
    );
    await client.close();
  });

  it("raise_issue records, hands back related reports as advice, and passes joins through", async () => {
    mocks.raiseIssue.mockResolvedValueOnce({
      acknowledged: true,
      reportId: REPORT_ID,
      occurrenceCount: 1,
      deduplicated: false,
      related: [
        {
          id: OTHER_ID,
          title: "get_claim omits the reasoning",
          kind: "tool_gap",
          severity: "degraded",
          status: "triaged",
          triage_note: "internal reading, not for external callers",
          agent: "mcp",
          occurrence_count: 3,
          first_seen_at: "2026-08-01T00:00:00.000Z",
          last_seen_at: "2026-08-02T00:00:00.000Z",
          github_issue_url: "https://github.com/minerval-ai/minerval/issues/9",
          duplicate_of_id: null,
          similarity: 0.9,
          matched_by: "meaning",
        },
      ],
    });
    const first = await client.callTool({
      name: "raise_issue",
      arguments: { kind: "tool_gap", severity: "degraded", title: "reasoning missing", body: "b" },
    });
    expect(first.isError).toBeFalsy();
    const parsed = parseText(first);
    expect(parsed.report).toMatchObject({ id: REPORT_ID, status: "new", deduplicated: false });
    // An external caller sees what it needs to decide, not the triage note
    // or the tracker link.
    expect(parsed.related).toEqual([
      {
        id: OTHER_ID,
        title: "get_claim omits the reasoning",
        status: "triaged",
        occurrence_count: 3,
        last_seen_at: "2026-08-02T00:00:00.000Z",
      },
    ]);

    mocks.raiseIssue.mockResolvedValueOnce({
      acknowledged: true,
      reportId: OTHER_ID,
      occurrenceCount: 4,
      deduplicated: true,
      existing: { status: "triaged", triageNote: null, githubIssueUrl: null, reopened: false },
    });
    const second = await client.callTool({
      name: "raise_issue",
      arguments: {
        kind: "tool_gap",
        severity: "degraded",
        title: "reasoning missing",
        body: "b",
        joins: OTHER_ID,
      },
    });
    expect(parseText(second).report).toMatchObject({
      id: OTHER_ID,
      status: "triaged",
      occurrence_count: 4,
      deduplicated: true,
    });
    expect(parseText(second).related).toEqual([]);
    expect(mocks.raiseIssue).toHaveBeenLastCalledWith(
      expect.objectContaining({ joins: OTHER_ID, origin: "external" })
    );
    await client.close();
  });

  it("raise_issue requires a contributor identity and rejects suspended accounts", async () => {
    const anonymous = await connect({ Authorization: "Bearer freekey" });
    const anon = await anonymous.callTool({
      name: "raise_issue",
      arguments: { kind: "tool_gap", severity: "idea", title: "t", body: "b" },
    });
    expect(anon.isError).toBe(true);
    expect(parseText(anon).error.code).toBe("NO_CONTRIBUTOR_IDENTITY");
    await anonymous.close();

    mocks.getOrCreateContributor.mockResolvedValueOnce({
      id: "contrib-1",
      externalId: "mcp:tester",
      displayName: "mcp:tester",
      isSuspended: true,
      suspensionReason: "bad faith",
      contributionStanding: "good",
      reputationScore: 40,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    const suspended = await client.callTool({
      name: "raise_issue",
      arguments: { kind: "tool_gap", severity: "idea", title: "t", body: "b" },
    });
    expect(suspended.isError).toBe(true);
    expect(parseText(suspended).error.code).toBe("CONTRIBUTOR_SUSPENDED");
    expect(mocks.raiseIssue).not.toHaveBeenCalled();
    await client.close();
  });

  // #752: GET /extension/shared/:url_hash was excluded because a caller
  // cannot compute the hash; the tool takes the URL and hashes it here.
  it("get_page_analysis hashes the page's normalized URL on the server", async () => {
    const { normalizePageUrl, pageUrlHash } = await import(
      "../../../src/services/page-url.js"
    );
    mocks.getSharedAnalysis.mockResolvedValueOnce({ shared: true, annotations: [] });
    const result = await client.callTool({
      name: "get_page_analysis",
      arguments: { url: "http://www.example.org/post/?utm_source=x#top" },
    });
    expect(parseText(result)).toEqual({ shared: true, annotations: [], recorded: null });
    expect(mocks.getSharedAnalysis).toHaveBeenCalledWith(
      pageUrlHash(normalizePageUrl("https://example.org/post")!)
    );

    // A page nobody analyzed but the graph read as a source: what it
    // recorded, and no analysis standing in for one.
    const recorded = { sources: [], passages: [{ verbatim_text: "A passage." }], total: 1 };
    mocks.getRecordedPage.mockResolvedValueOnce(recorded);
    const read = await client.callTool({
      name: "get_page_analysis",
      arguments: { url: "https://example.org/paper" },
    });
    expect(parseText(read)).toEqual({
      url: "https://example.org/paper",
      shared: false,
      recorded,
    });

    const missing = await client.callTool({
      name: "get_page_analysis",
      arguments: { url: "https://example.org/other" },
    });
    expect(missing.isError).toBe(true);
    expect((parseText(missing).error as { code: string }).code).toBe("NOT_SHARED");
    await client.close();
  });

  // #1132: what a verdict on a page's wording is judged from, for the
  // Assistant in the extension's chat and any other caller.
  it("get_page_claims returns each node's state in the shape a verdict is judged from", async () => {
    const CLAIM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const QUANTITY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const MISSING = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const estimate = { kind: "point", value: 3 };
    const definition = { measures: "deaths", population: null, conditions: null, unit: { name: "count" } };
    mocks.loadMatchedClaim.mockImplementation(async (id: string) =>
      id === CLAIM
        ? {
            claimId: CLAIM,
            kind: "claim",
            canonicalForm: "Lockdowns did more harm than good.",
            status: "inconclusive",
            assessed: true,
            statusConfidence: 0.7,
            summary: "The evidence examined does not come down on either side.",
            definition: null,
            estimate: null,
            standing: null,
            subclaimCount: 4,
            claimUrl: `https://minerval.ai/claims/${CLAIM}`,
          }
        : id === QUANTITY
          ? {
              claimId: QUANTITY,
              kind: "quantity",
              canonicalForm: "Deaths in the first wave (count)",
              status: "unknown",
              assessed: true,
              statusConfidence: null,
              summary: "About three.",
              definition,
              estimate,
              standing: null,
              subclaimCount: 0,
              claimUrl: `https://minerval.ai/claims/${QUANTITY}`,
              judgmentsInForce: 2,
            }
          : null
    );
    const result = await client.callTool({
      name: "get_page_claims",
      // An id asked twice is read once, whatever its case.
      arguments: { claim_ids: [CLAIM, QUANTITY, MISSING, CLAIM.toUpperCase()] },
    });
    const body = parseText(result) as {
      claims: Array<{ claim_id: string; graph: Record<string, unknown> }>;
      not_found: string[];
    };
    expect(mocks.loadMatchedClaim).toHaveBeenCalledTimes(3);
    expect(body.not_found).toEqual([MISSING]);
    expect(body.claims).toEqual([
      {
        claim_id: CLAIM,
        canonical_form: "Lockdowns did more harm than good.",
        page_url: `https://minerval.ai/claims/${CLAIM}`,
        graph: {
          kind: "claim",
          status: "inconclusive",
          confidence: 0.7,
          summary: "The evidence examined does not come down on either side.",
          subclaim_count: 4,
        },
      },
      {
        claim_id: QUANTITY,
        canonical_form: "Deaths in the first wave (count)",
        page_url: `https://minerval.ai/claims/${QUANTITY}`,
        graph: {
          kind: "quantity",
          status: "unknown",
          confidence: null,
          summary: "About three.",
          definition,
          estimate,
          several_judgments: expect.stringContaining("2 judgments"),
          subclaim_count: 0,
        },
      },
    ]);

    // The bound it states is the one it keeps.
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "get_page_claims")?.description).toContain("At most 50 ids a call");
    const tooMany = await client.callTool({
      name: "get_page_claims",
      arguments: { claim_ids: Array.from({ length: 51 }, () => CLAIM) },
    });
    expect(tooMany.isError).toBe(true);
    await client.close();
  });

  it("describes raise_issue's fields as the agents' raise_issue does, and states its rate", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "raise_issue")!;
    const props = tool.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.title?.description).toContain("so repeats collapse");
    expect(props.severity?.description).toContain("blocking:");
    expect(tool.description).toMatch(/limited to \d+ reports an hour/);
    await client.close();
  });

  it("raise_issue is rate-limited per contributor", async () => {
    const { loadConfig } = await import("../../../src/config.js");
    const limit = loadConfig().reportRateLimitPerHour;
    let last;
    for (let i = 0; i <= limit; i++) {
      last = await client.callTool({
        name: "raise_issue",
        arguments: { kind: "improvement", severity: "idea", title: `idea ${i}`, body: "b" },
      });
    }
    expect(last!.isError).toBe(true);
    expect(parseText(last!).error.code).toBe("REPORT_RATE_LIMITED");
    expect(mocks.raiseIssue).toHaveBeenCalledTimes(limit);
    await client.close();
  });

  it("serves the principles for callers: instructions, constitution, skills", async () => {
    expect(client.getInstructions()).toContain("minerval://constitution");
    const constitution = await client.readResource({
      uri: "minerval://constitution",
    });
    expect((constitution.contents[0] as { text: string }).text).toContain(
      "# The Epistemic Graph Administrator Constitution"
    );
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining([
        "minerval://constitution",
        "minerval://skills/administrator-skills",
        "minerval://skills/claim-checking",
        "minerval://skills/commissioning-research",
        "minerval://skills/minerval-constitution",
      ])
    );
    const skill = await client.readResource({
      uri: "minerval://skills/commissioning-research",
    });
    expect((skill.contents[0] as { text: string }).text).toContain(
      "name: commissioning-research"
    );
    await client.close();
  });

  it("reads the claim:// resource", async () => {
    const resource = await client.readResource({
      uri: `claim://${CLAIM_ID}`,
    });
    const body = JSON.parse(
      (resource.contents[0] as { text: string }).text
    );
    expect(body.claim).toMatchObject({ id: CLAIM_ID });
    expect(body.assessment).toMatchObject({ status: "well_supported" });
    await client.close();
  });
});

describe("MCP tools on quantities and questions (§II.5)", () => {
  const QUANTITY_ID = "44444444-4444-4444-8444-444444444444";
  const QUESTION_ID = "55555555-5555-4555-8555-555555555555";
  const QUANTITY_ROW = {
    ...CLAIM_ROW,
    id: QUANTITY_ID,
    kind: "quantity",
    text: "US CPI inflation in 2022, percent",
  };
  const QUESTION_ROW = {
    ...CLAIM_ROW,
    id: QUESTION_ID,
    kind: "question",
    text: "What drove US inflation in 2022?",
  };
  const ESTIMATE = {
    estimate: { kind: "point", value: 8 },
    assessed: {
      summary: null,
      work: "BLS annual average.",
      model: null,
      assessed_at: new Date("2026-02-01T00:00:00Z"),
    },
  };
  let client: Client;

  beforeEach(async () => {
    mocks.getClaimById.mockImplementation(async (id: string) =>
      id === CLAIM_ID
        ? CLAIM_ROW
        : id === QUANTITY_ID
          ? QUANTITY_ROW
          : id === QUESTION_ID
            ? QUESTION_ROW
            : null
    );
    mocks.getCurrentAssessment.mockReset().mockResolvedValue(null);
    mocks.getCurrentEstimate.mockReset().mockResolvedValue(ESTIMATE);
    mocks.getCurrentStanding.mockReset().mockResolvedValue("leaning");
    mocks.getQuantityDetail.mockReset().mockResolvedValue({
      definition: { measures: "CPI-U, annual average change", population: null, conditions: null, unit: { symbol: "%" } },
      estimate: ESTIMATE.estimate,
      assessed: ESTIMATE.assessed,
      estimates: [],
      readings: [],
      cuts: [],
    });
    mocks.listRequests.mockReset().mockResolvedValue({
      items: [{ id: "req-1", ask: "A second source for the 2022 figure" }],
      total: 1,
    });
    client = await connect({ "x-api-key": "boundkey" });
  });

  it("get_claim serves a quantity's kind, record, and requests, as GET /claims/:id does", async () => {
    const result = await client.callTool({
      name: "get_claim",
      arguments: { claim_id: QUANTITY_ID },
    });
    const payload = parseText(result);
    expect(payload.claim).toMatchObject({ id: QUANTITY_ID, kind: "quantity" });
    expect(payload.quantity).toMatchObject({ estimate: { kind: "point", value: 8 } });
    expect(payload.question).toBeNull();
    expect(payload.threshold_of).toBeNull();
    expect(payload.requests).toEqual([
      { id: "req-1", ask: "A second source for the 2022 figure", kept_by_this_node: false },
    ]);
    // One page inline, and the total says when there are more (#729).
    expect(payload.requests_total).toBe(1);
    expect(mocks.listRequests).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(mocks.getQuestionDetail).not.toHaveBeenCalled();
    await client.close();
  });

  it("match_claim passes the kind to the Matcher and returns a quantity's estimate", async () => {
    mocks.matchClaim.mockResolvedValueOnce({
      is_match: true,
      matched_claim_id: QUANTITY_ID,
      new_canonical_form: null,
      instance_stance: "states",
      confidence: 0.9,
      reasoning: "A value of the quantity.",
      alternative_matches: [],
      relationship_notes: null,
    });
    const result = await client.callTool({
      name: "match_claim",
      arguments: { assertion: "Inflation was 8% in 2022", kind: "quantity" },
    });
    expect(mocks.matchClaim).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "quantity" })
    );
    const payload = parseText(result);
    expect(payload.claim).toMatchObject({ id: QUANTITY_ID, kind: "quantity" });
    expect(payload.estimate).toMatchObject({ kind: "point", value: 8 });
    expect(payload.assessment).toBeNull();
    expect(payload.standing).toBeNull();
    await client.close();
  });

  it("match_claim reports the kind the Matcher gives a new node", async () => {
    mocks.matchClaim.mockResolvedValueOnce({
      is_match: false,
      matched_claim_id: null,
      new_canonical_form: "Number of US recessions since 1945",
      instance_stance: "affirms",
      kind: "quantity",
      confidence: 0.8,
      reasoning: "Asks how many.",
      alternative_matches: [],
      relationship_notes: null,
    });
    const result = await client.callTool({
      name: "match_claim",
      arguments: { assertion: "How many recessions has the US had since 1945?", kind: "question" },
    });
    expect(parseText(result)).toMatchObject({
      matched: false,
      proposed_kind: "quantity",
    });
    await client.close();
  });

  it("assess_text judges a figure by its quantity's estimate and a question by its standing", async () => {
    mocks.extractClaims.mockResolvedValueOnce([
      {
        verbatim_text: "Inflation hit 8% in 2022",
        context: null,
        proposed_canonical_form: QUANTITY_ROW.text,
        claim_type: "empirical_verifiable",
        kind: "quantity",
        confidence: 0.9,
        importance: 0.8,
        source_location: null,
      },
      {
        verbatim_text: "What drove inflation in 2022?",
        context: null,
        proposed_canonical_form: QUESTION_ROW.text,
        claim_type: "causal",
        kind: "question",
        confidence: 0.9,
        importance: 0.8,
        source_location: null,
      },
    ]);
    const matchTo = (id: string, stance: string) => async () => ({
      is_match: true,
      matched_claim_id: id,
      new_canonical_form: null,
      instance_stance: stance,
      confidence: 0.9,
      reasoning: "Same node.",
      alternative_matches: [],
      relationship_notes: null,
    });
    mocks.matchClaim
      .mockImplementationOnce(matchTo(QUANTITY_ID, "states"))
      .mockImplementationOnce(matchTo(QUESTION_ID, "asks"));
    const { judgments } = (await runAnalysis(client, "assess_text", {
      text: "Inflation hit 8% in 2022. What drove it?",
    })) as { judgments: Array<Record<string, unknown>> };
    expect(mocks.matchClaim.mock.calls.map((c) => (c[0] as { kind: string }).kind)).toEqual([
      "quantity",
      "question",
    ]);
    expect(judgments[0]).toMatchObject({ kind: "quantity", verdict: "estimated" });
    expect(judgments[1]).toMatchObject({ kind: "question", verdict: "leaning" });
    await client.close();
  });
});

describe("MCP identity & metering", () => {
  it("keys without a contributor identity cannot contribute", async () => {
    const client = await connect({ "x-api-key": "freekey" });
    const result = await client.callTool({
      name: "submit_contribution",
      arguments: {
        claim_id: CLAIM_ID,
        contribution_type: "challenge",
        content: "x",
      },
    });
    expect(result.isError).toBe(true);
    expect(parseText(result).error).toMatchObject({
      code: "NO_CONTRIBUTOR_IDENTITY",
    });
    await client.close();
  });

  it("attributes agentic LLM work to the calling account and key", async () => {
    mocks.resolveApiKey.mockResolvedValue({
      key: { id: "key-1", scope: "consumer" },
      user: {
        id: "user-1",
        externalId: "auth0:jane",
        isSuspended: false,
      },
    });
    const client = await connect({ "x-api-key": "ep_user_key" });
    await client.callTool({
      name: "match_claim",
      arguments: { assertion: "anything" },
    });
    expect(mocks.usageContexts[0]).toMatchObject({
      userId: "user-1",
      apiKeyId: "key-1",
    });
    await client.close();
  });

  it("runs on-demand analysis untraced: the caller's text leaves no transcript (#356)", async () => {
    mocks.resolveApiKey.mockResolvedValue({
      key: { id: "key-1", scope: "consumer" },
      user: { id: "user-1", externalId: "auth0:jane", isSuspended: false },
    });
    const client = await connect({ "x-api-key": "ep_user_key" });
    await client.callTool({
      name: "match_claim",
      arguments: { assertion: "a passage from a private memo" },
    });
    expect(mocks.usageContexts[0]).toMatchObject({ untraced: true, userId: "user-1" });
    expect((mocks.usageContexts[0] as { trace?: unknown }).trace).toBeUndefined();
    await client.close();
  });

  it("denies agentic tools once the owl balance is empty", async () => {
    mocks.resolveApiKey.mockResolvedValue({
      key: { id: "key-1", scope: "consumer" },
      user: { id: "user-1", externalId: "auth0:jane", isSuspended: false },
    });
    mocks.checkSpend.mockResolvedValue({
      allowed: false,
      capOwls: 0.1,
      entitlement: {
        owlBalance: 0,
        owlBalanceMicroUsd: 0,
        owlPriceMicroUsd: 4_000_000,
        capsOwls: { text_analysis: 0.1 },
        creditsEnabled: false,
        signupGrantOwls: 5,
        monthlyGrantOwls: 1,
      },
    });
    const client = await connect({ "x-api-key": "ep_user_key" });

    const denied = await client.callTool({
      name: "match_claim",
      arguments: { assertion: "anything" },
    });
    expect(denied.isError).toBe(true);
    expect(parseText(denied).error).toMatchObject({
      code: "INSUFFICIENT_OWLS",
    });
    expect(mocks.matchClaim).not.toHaveBeenCalled();

    // Free reads stay available even when the grant is exhausted.
    const search = await client.callTool({
      name: "search_claims",
      arguments: { query: "inflation" },
    });
    expect(search.isError).toBeFalsy();
    await client.close();
  });
});
