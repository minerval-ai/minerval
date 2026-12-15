/**
 * Browser-extension endpoints (issues #72, #93).
 *
 * Analyze is asynchronous (#93): a real page's pipeline can run for minutes,
 * longer than any load-balancer timeout, so POST starts (or joins) the run
 * and answers within a short grace window — 200 with the result when it
 * finishes in time or was cached, 202 with the content hash otherwise — and
 * the extension polls GET /extension/analysis/:content_hash.
 *
 * POST endpoints are agentic (Extractor, Matcher, and the Assistant's
 * markup call, llm/agents/page-markup.ts): they
 * authenticate with an API key and pass the owl quota gate, charged at their
 * flat price (extension_analysis — src/services/owl.ts) when the work
 * starts, with LLM work inside runWithUsageContext so every
 * token is attributed to the calling user/key — including work that
 * continues after a 202 is returned. A cache hit refunds the charge (no
 * model work happened). The poll endpoint authenticates but is free.
 *
 * The shared page cache: an analyze request with share=true, once its run
 * finishes, stores the result for other readers of the page if the server
 * confirms the page is public (services/shared-analysis-service.ts). The two
 * GET /extension/shared endpoints read it. They are free and need no key: a
 * lookup sends only a short hash prefix, and identifying the reader would
 * undo the point of sending so little.
 *
 * Pages the graph read: the same prefix lookup also lists the pages the
 * graph holds as sources, and GET /extension/recorded/:url_hash serves the
 * passages it recorded from one (services/recorded-page-service.ts), so a
 * reader of a page the graph ingested sees them without anyone analyzing
 * it. Free and keyless for the same reason, and all of it is already public
 * on the source's page.
 */
import type { FastifyInstance } from "fastify";
import {
  extensionAnalyzeBody,
  extensionAnalysisParams,
  sharedHashParams,
  sharedPrefixQuery,
} from "../schemas/extension.js";
import {
  startAnalysis,
  getAnalysisByHash,
  whenAnalysisSettles,
  type AnalysisState,
} from "../services/extension-service.js";
import {
  getSharedAnalysis,
  listSharedHashes,
  shareIfPublic,
} from "../services/shared-analysis-service.js";
import { getRecordedPage, listRecordedHashes } from "../services/recorded-page-service.js";
import { runWithUsageContext } from "../llm/usage-context.js";
import { withAgenticCharge } from "../server/plugins/quota.js";
import type { FastifyReply } from "fastify";

function sendAnalysisState(reply: FastifyReply, state: AnalysisState) {
  switch (state.state) {
    case "ready":
      return reply.send({ ...state.analysis, cached: state.cached });
    case "running":
      return reply
        .code(202)
        .send({ content_hash: state.content_hash, status: "running" });
    case "failed":
      return reply.code(502).send({
        error: `Analysis failed: ${state.error}`,
        code: "ANALYSIS_FAILED",
        content_hash: state.content_hash,
      });
    case "unknown":
      return reply.code(404).send({
        error:
          "No analysis known for this content hash (expired, or never started); POST /extension/analyze again",
        code: "UNKNOWN_ANALYSIS",
      });
  }
}

export async function extensionRoutes(app: FastifyInstance): Promise<void> {
  // POST /extension/analyze
  app.post("/analyze", {
    schema: {
      tags: ["extension"],
      summary:
        "Start (or join) analysis of a web page: extract claims, match them " +
        "to the graph, and return markup annotations decided by the " +
        "Assistant. Returns 202 + content_hash when the pipeline " +
        "outlasts the grace window; poll GET /extension/analysis/:hash.",
      body: {
        type: "object",
        required: ["url", "content"],
        properties: {
          url: { type: "string", format: "uri" },
          title: { type: "string" },
          content: {
            type: "string",
            description: "Readable page text (not raw HTML)",
          },
          share: {
            type: "boolean",
            description:
              "Share the result with other readers of this page, if the " +
              "server confirms the page is public (default false)",
          },
        },
      },
      response: {
        200: {
          type: "object",
          properties: {
            url: { type: "string" },
            content_hash: { type: "string" },
            cached: { type: "boolean" },
            annotations: { type: "array" },
            stats: { type: "object", additionalProperties: true },
            analyzed_at: { type: "string" },
          },
        },
        202: {
          type: "object",
          properties: {
            content_hash: { type: "string" },
            status: { type: "string", enum: ["running"] },
          },
        },
      },
    },
    preHandler: [
      app.authenticate,
      app.requireAgenticQuota("extension_analysis"),
    ],
    handler: async (request, reply) => {
      const body = extensionAnalyzeBody.parse(request.body);

      const run = await withAgenticCharge(
        request.auth,
        "extension_analysis",
        {},
        () =>
          runWithUsageContext(
            {
              userId: request.auth?.userId ?? null,
              apiKeyId: request.auth?.apiKeyId ?? null,
              requestId: request.id,
            },
            () => startAnalysis(body)
          )
      );
      if (!run.ok) return app.sendQuotaDenial(reply, run.denied);

      // A cache hit did no model work, so the meter saw nothing and
      // withAgenticCharge's settlement has already returned the whole cap.
      // Refunding here as well credited the cap twice: each repeated
      // request minted an owl.

      if (body.share) {
        // Detached: verifying the page is public outlives this response,
        // like the run itself after a 202. A failure only means no sharing.
        const state = run.value;
        const settled =
          state.state === "ready"
            ? Promise.resolve(state.analysis)
            : state.state === "running"
              ? whenAnalysisSettles(state.content_hash)
              : Promise.resolve(null);
        void settled
          .then((analysis) => (analysis ? shareIfPublic(body.url, analysis) : null))
          .catch((err) => request.log.warn({ err }, "sharing a page analysis failed"));
      }

      return sendAnalysisState(reply, run.value);
    },
  });

  // GET /extension/analysis/:content_hash — poll a started run. Free of LLM
  // work, so authenticated but not quota-gated.
  app.get<{ Params: { content_hash: string } }>("/analysis/:content_hash", {
    schema: {
      tags: ["extension"],
      summary: "Poll a page analysis started via POST /extension/analyze",
      params: {
        type: "object",
        properties: {
          content_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
        },
      },
    },
    preHandler: [app.authenticate],
    handler: async (request, reply) => {
      const params = extensionAnalysisParams.parse(request.params);
      // The poll answers only an account that sent the page, and the service
      // reads who is asking from the usage context, as on POST. Without it
      // every poll after a 202 read as nobody and got 404.
      const state = runWithUsageContext(
        {
          userId: request.auth?.userId ?? null,
          apiKeyId: request.auth?.apiKeyId ?? null,
          requestId: request.id,
        },
        () => getAnalysisByHash(params.content_hash)
      );
      return sendAnalysisState(reply, state);
    },
  });

  // GET /extension/shared?prefix=abcd — every shared page's URL hash in a
  // prefix bucket, and every page the graph holds as a source in it. The
  // client checks for its own page's full hash locally.
  app.get("/shared", {
    schema: {
      tags: ["extension"],
      summary:
        "List the URL hashes of shared page analyses, and of pages the " +
        "graph holds passages from, that start with a 4-hex-character " +
        "prefix (private lookup: send the prefix of your page's hash, " +
        "match locally)",
      querystring: {
        type: "object",
        required: ["prefix"],
        properties: { prefix: { type: "string", pattern: "^[0-9a-f]{4}$" } },
      },
      response: {
        200: {
          type: "object",
          properties: {
            hashes: { type: "array", items: { type: "string" } },
            recorded: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    handler: async (request, reply) => {
      const { prefix } = sharedPrefixQuery.parse(request.query);
      const [hashes, recorded] = await Promise.all([
        listSharedHashes(prefix),
        listRecordedHashes(prefix),
      ]);
      return reply.send({ hashes, recorded });
    },
  });

  // GET /extension/shared/:url_hash — one shared analysis, claim statuses live.
  app.get<{ Params: { url_hash: string } }>("/shared/:url_hash", {
    schema: {
      tags: ["extension"],
      summary:
        "A shared analysis of a public page, by the SHA-256 of its " +
        "normalized URL, with each claim's current graph status",
      params: {
        type: "object",
        properties: { url_hash: { type: "string", pattern: "^[0-9a-f]{64}$" } },
      },
    },
    handler: async (request, reply) => {
      const { url_hash } = sharedHashParams.parse(request.params);
      const analysis = await getSharedAnalysis(url_hash);
      if (!analysis) {
        return reply.code(404).send({
          error: "No shared analysis for this page",
          code: "NOT_SHARED",
        });
      }
      return reply.send(analysis);
    },
  });

  // GET /extension/recorded/:url_hash — what the graph itself recorded from
  // a page it holds as a source, node states live.
  app.get<{ Params: { url_hash: string } }>("/recorded/:url_hash", {
    schema: {
      tags: ["extension"],
      summary:
        "The passages the graph recorded from a web page it holds as a " +
        "source, by the SHA-256 of the page's normalized URL, each with " +
        "its claim, quantity or question as the graph holds it now",
      params: {
        type: "object",
        properties: { url_hash: { type: "string", pattern: "^[0-9a-f]{64}$" } },
      },
    },
    handler: async (request, reply) => {
      const { url_hash } = sharedHashParams.parse(request.params);
      const page = await getRecordedPage(url_hash);
      if (!page) {
        return reply.code(404).send({
          error: "The graph holds nothing recorded from this page",
          code: "NOT_RECORDED",
        });
      }
      return reply.send(page);
    },
  });
}
