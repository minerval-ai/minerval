import { sourceLabel } from "../services/judgment-version-service.js";
import { sourceMirrorFacts } from "../services/mirrored-node-service.js";
import { sourceHeldAtALabelBelow } from "../services/layer-service.js";
import { rawQuery } from "../db/client.js";
import type { FastifyInstance } from "fastify";
import { sourceSubmitBody } from "../schemas/source.js";
import { submitSource } from "../services/source-service.js";
import { createSourceProposal } from "../services/intake-service.js";
import { getSourceProgress, MAX_ASSESS_CLAIMS, SOURCE_PROGRESS_DESCRIPTION } from "../services/source-follow-service.js";
import { capMicroUsd } from "../services/owl.js";
import { loadConfig } from "../config.js";
import { gateContributor } from "../server/contributor-gate.js";
import { isDirectService } from "../server/plugins/auth.js";
import { chargeAgenticOp, refundAgenticOp } from "../server/plugins/quota.js";
import { attachChargeContribution } from "../services/owl-ledger-service.js";
import { getSourceFacts } from "../services/source-facts-service.js";
import { getSourceDocument } from "../services/source-segment-service.js";
import { listExaminations } from "../services/examination-service.js";
import { getSourceContext } from "../services/source-context-service.js";
import {
  DEFAULT_SOURCE_NODES_PAGE,
  MAX_SOURCE_NODES_PAGE,
  SOURCE_NODES_DESCRIPTION,
  getSourceNodes,
} from "../services/source-nodes-service.js";
import { requireAnyPermission, requirePermission } from "../server/require-permission.js";
import { standingOf } from "../permissions.js";
import { SOURCE_LIST_MAX_LIMIT, SOURCE_LIST_STATUSES, listSources } from "../services/source-list-service.js";
import { rawSourceLabelsOf } from "../raw-sources.js";

// Contributor-gate errors ({error: {code, message}}), shared with
// POST /contributions.
const errorEnvelopeSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
      },
    },
  },
} as const;

export async function sourceRoutes(app: FastifyInstance): Promise<void> {
  // GET /sources — the sources the caller may read, newest first, each with
  // where its admission and reading stand, whose material it is and who
  // added it (services/source-list-service.ts). The list the people who
  // bring material in work from. In a members-only deployment it is theirs:
  // the holders of direct, who add sources, and of administer, who say whose
  // material each is; it is held to the caller's clearance, so a source at a
  // label they may not read is neither listed nor counted. No document text
  // is returned.
  app.get<{ Querystring: { limit?: number; offset?: number; at_label?: string; party?: string } }>("/", {
    schema: {
      tags: ["sources"],
      summary: "List the sources you may read, newest first, with where each stands (holders of direct or of administer)",
      description:
        "Each source with its title, address, kind, label, party (whose material it is; null until an " +
        "administrator says), status, the submission the status is read from, who added it and when. " +
        "status is one of: pending_review (its submission waits for review), not_admitted (rejected; " +
        "nothing was read), queued (admitted, its reading waits), reading, extracted, failed (its reading " +
        "stopped with an error), recorded (no submission: an agent kept it, or the system wrote it). " +
        "`counts` is over every source you may read; `total` is how many match at_label and party, for paging " +
        "with limit and offset. party=none lists the sources no party is recorded for.",
      querystring: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: SOURCE_LIST_MAX_LIMIT, default: 50 },
          offset: { type: "integer", minimum: 0, default: 0 },
          at_label: { type: "string", description: "Only sources at this label." },
          party: {
            type: "string",
            pattern: "^(none|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$",
            description: "Only this party's sources, by its id, or `none` for those no party is recorded for.",
          },
        },
      },
      response: {
        200: {
          type: "object",
          properties: {
            sources: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  title: { type: "string" },
                  url: { type: "string", nullable: true },
                  kind: { type: "string" },
                  label: { type: "string" },
                  party: {
                    type: "object",
                    nullable: true,
                    properties: { id: { type: "string", format: "uuid" }, name: { type: "string" } },
                  },
                  status: { type: "string", enum: [...SOURCE_LIST_STATUSES] },
                  contribution_id: { type: "string", format: "uuid", nullable: true },
                  added_by: { type: "string", nullable: true },
                  added_at: { type: "string", format: "date-time" },
                },
              },
            },
            counts: {
              type: "object",
              properties: {
                sources: { type: "integer" },
                with_no_party: { type: "integer" },
                pending_review: { type: "integer" },
              },
            },
            total: { type: "integer" },
          },
        },
      },
    },
    // A list of every document with who added it is for an account, on the
    // public graph too, where the permission guard lets every account through.
    preHandler: [app.authenticate, requireAnyPermission(["direct", "administer"])],
    handler: async (request, reply) => {
      const q = request.query;
      return reply.send(
        await listSources(standingOf(request.auth).clearance, {
          limit: q.limit,
          offset: q.offset,
          ...(q.at_label ? { label: q.at_label } : {}),
          ...(q.party ? { party: q.party.toLowerCase() } : {}),
        })
      );
    },
  });

  // GET /sources/:source_id/context — the document across the whole graph
  // (#507): its lineage (what it draws on and what draws on it, by relation
  // and fidelity, on how many claims), its prominence (reach, where it stands
  // in claims' stories, what Stewards found reading it), its reviews (the
  // reviews of it for its own sake and what each covered, the examinations
  // commissioned for a claim, the requests bearing on it, #865), and a dated
  // history of what has been done to and about it.
  app.get<{ Params: { source_id: string } }>("/:source_id/context", {
    schema: {
      tags: ["sources"],
      summary: "A source across the graph: lineage, prominence, reviews and requests, and history",
      params: {
        type: "object",
        properties: { source_id: { type: "string", format: "uuid" } },
      },
    },
    handler: async (request, reply) => {
      const context = await getSourceContext(request.params.source_id);
      if (!context) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Source not found", request_id: request.id },
        });
      }
      return reply.send(context);
    },
  });

  // GET /sources/:source_id/nodes — what the graph holds from the document
  // (services/source-nodes-service.ts): the nodes it states, with the
  // passages recorded from it and each node's judgment, and the nodes it is
  // drawn on for. The agents read the same as get_source_nodes.
  app.get<{ Params: { source_id: string }; Querystring: { limit?: number; offset?: number } }>(
    "/:source_id/nodes",
    {
      schema: {
        tags: ["sources"],
        summary: "What the graph holds from a source: the nodes it states, with passages and judgments",
        description: SOURCE_NODES_DESCRIPTION,
        params: {
          type: "object",
          properties: { source_id: { type: "string", format: "uuid" } },
        },
        querystring: {
          type: "object",
          properties: {
            limit: { type: "integer", minimum: 1, maximum: MAX_SOURCE_NODES_PAGE, default: DEFAULT_SOURCE_NODES_PAGE },
            offset: { type: "integer", minimum: 0, default: 0 },
          },
        },
      },
      handler: async (request, reply) => {
        const nodes = await getSourceNodes(request.params.source_id, {
          limit: request.query.limit,
          offset: request.query.offset,
        });
        if (!nodes) {
          return reply.code(404).send({
            error: { code: "NOT_FOUND", message: "Source not found", request_id: request.id },
          });
        }
        return reply.send(nodes);
      },
    }
  );

  // GET /sources/:source_id/progress — where the source stands, from its
  // submission to the assessment of the nodes it brought in
  // (services/source-follow-service.ts). The source page polls it.
  app.get<{ Params: { source_id: string } }>("/:source_id/progress", {
    schema: {
      tags: ["sources"],
      summary: "Where a source stands: its reading, and the assessment of each node it states",
      description: SOURCE_PROGRESS_DESCRIPTION,
      params: {
        type: "object",
        properties: { source_id: { type: "string", format: "uuid" } },
      },
    },
    handler: async (request, reply) => {
      const progress = await getSourceProgress(request.params.source_id);
      if (!progress) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Source not found", request_id: request.id },
        });
      }
      return reply.send(progress);
    },
  });

  // GET /sources/:source_id/examinations — the in-depth checks of a
  // document (#507): each with its brief and who commissioned it (while
  // assessing a claim, or as a review of the document), the facets it
  // checked, what it covered segment by segment, and its findings anchored
  // to passages, with the Audit agent's notes and the claims whose Stewards
  // cite each one. No verdict on the source and no status on a finding.
  app.get<{ Params: { source_id: string } }>("/:source_id/examinations", {
    schema: {
      tags: ["sources"],
      summary: "Examinations of a source: scope, coverage, and findings anchored to passages",
      params: {
        type: "object",
        properties: { source_id: { type: "string", format: "uuid" } },
      },
    },
    handler: async (request, reply) => {
      // A finding's heading is the document's own text: withheld like the
      // document from a reader who may not open it (src/raw-sources.ts).
      return reply.send({
        examinations: await listExaminations([request.params.source_id], {
          rawSourceLabels: rawSourceLabelsOf(request.auth),
        }),
      });
    },
  });

  // GET /sources/:source_id/document — the document as annotated text
  // (#507): its segments in its own order (sections, passages, tables,
  // notes, references), each passage with the claims that assert it and
  // each claim Steward's reading, in that claim's voice. The source page's
  // body. Instances whose text is not in the stored document are listed
  // apart rather than placed by guess.
  app.get<{
    Params: { source_id: string };
    Querystring: { detail?: "summary" | "full"; offset?: number; limit?: number; with_text?: boolean };
  }>("/:source_id/document", {
    schema: {
      tags: ["sources"],
      summary: "A source as annotated text: its structure, and the claims anchored to each passage",
      description:
        "A document can run to hundreds of passages, so by default its segments come a page at a " +
        "time (offset, limit; `segment_count` is how many there are) with their text, and " +
        "with_text=false leaves the text out for a map of the structure and its claims. " +
        "detail=full is the whole document, as the source page renders it.",
      params: {
        type: "object",
        properties: { source_id: { type: "string", format: "uuid" } },
      },
      querystring: {
        type: "object",
        properties: {
          detail: { type: "string", enum: ["summary", "full"], default: "summary" },
          offset: { type: "integer", minimum: 0, default: 0, description: "The segment to start from (by order)." },
          limit: { type: "integer", minimum: 1, maximum: 500, default: 60, description: "How many segments." },
          with_text: { type: "boolean", default: true, description: "false to leave each passage's text out." },
        },
      },
    },
    handler: async (request, reply) => {
      // Opening a source's own text is a permission of its own in a
      // members-only deployment (src/raw-sources.ts).
      const q = request.query;
      const doc = await getSourceDocument(request.params.source_id, {
        rawSourceLabels: rawSourceLabelsOf(request.auth),
        ...(q.detail === "full" ? {} : { offset: q.offset ?? 0, limit: q.limit ?? 60, withText: q.with_text ?? true }),
      });
      if (!doc) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Source not found", request_id: request.id },
        });
      }
      return reply.send(doc);
    },
  });

  // GET /sources/:source_id — the facts about a document that need no
  // judgment (#507): identity (authors, publisher, date, kind, DOI, an
  // archived copy), its other versions and republished copies, and what has
  // happened to it since publication, and any interest recorded for it (§IV.1).
  // The first section of the source page.
  // Public and read-only, like a claim page. No response schema: the shape
  // is the read model's.
  app.get<{ Params: { source_id: string } }>("/:source_id", {
    schema: {
      tags: ["sources"],
      summary:
        "Facts about a source: identity, versions, copies, corrections and retractions, and any recorded interest",
      params: {
        type: "object",
        properties: { source_id: { type: "string", format: "uuid" } },
      },
    },
    handler: async (request, reply) => {
      const facts = await getSourceFacts(request.params.source_id);
      if (!facts) {
        return reply.code(404).send({
          error: { code: "NOT_FOUND", message: "Source not found", request_id: request.id },
        });
      }
      // Who may read the source, on a deployment with more than one label.
      const label = await sourceLabel(request.params.source_id);
      // On a deployment that mirrors: that the source is the public
      // graph's and as of when, or, for one of the deployment's own, the
      // public graph's row for the same address (mirrored-node-service.ts).
      const mirror = await sourceMirrorFacts(request.params.source_id);
      // Where a label below the source's own holds the same address: that
      // row, so the two are read as one document recorded twice
      // (layer-service.ts).
      const below = await sourceHeldAtALabelBelow(rawQuery, request.params.source_id);
      return reply.send({ ...facts, ...(label ? { label } : {}), ...(mirror ?? {}), ...(below ?? {}) });
    },
  });

  // POST /sources
  app.post("/", {
    schema: {
      tags: ["sources"],
      summary:
        "Submit a source URL for claim extraction (user submissions enter the review queue)",
      description:
        "Reading a source extracts the claims it states and matches each to the graph; it assesses none of " +
        "them. The nodes it brings in stay unassessed until a pass is ordered on each (POST " +
        "/claims/:claim_id/order) or a mandate funds one. `assess_claims` asks for both in one submission: " +
        "once the document is read, an assessment order is placed in your name on each node it states that " +
        `has no judgment, the most important first, up to the number given (at most ${MAX_ASSESS_CLAIMS}). ` +
        "Each order is charged as its pass starts, at most the assessment cap, and is yours to cancel free " +
        "while it is pending (GET /orders, DELETE /orders/:id). The reply's `price` states both ceilings. " +
        "GET /sources/:source_id/progress follows the source from review through reading to each node's " +
        "assessment.",
      body: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", format: "uri" },
          title: { type: "string" },
          content: { type: "string" },
          assess_claims: {
            type: "integer",
            minimum: 0,
            maximum: MAX_ASSESS_CLAIMS,
            description:
              "The most of the nodes the reading brings in to assess, on your orders, once the document is " +
              "read. 0 or absent: the source is read and nothing is assessed.",
          },
        },
      },
      response: {
        202: {
          type: "object",
          properties: {
            source_id: { type: "string", format: "uuid" },
            source_page_url: { type: "string" },
            assess_claims: { type: "integer" },
            price: {
              type: "object",
              properties: {
                reading_ceiling_owls: { type: "number" },
                assessment_ceiling_owls_each: { type: "number" },
                assessments_asked: { type: "integer" },
                total_ceiling_owls: { type: "number" },
              },
            },
            job_id: { type: "string", format: "uuid" },
            contribution_id: { type: "string", format: "uuid" },
            status: { type: "string", enum: ["queued", "pending_review"] },
          },
        },
        402: errorEnvelopeSchema,
        403: errorEnvelopeSchema,
        429: errorEnvelopeSchema,
      },
    },
    // Source ingestion drives the extractor + matcher (LLM work), so it is a
    // flat-priced agentic surface (source_ingest owls — src/services/owl.ts).
    preHandler: [app.authenticate, requirePermission("direct"), app.requireAgenticQuota("source_ingest")],
    handler: async (request, reply) => {
      const body = sourceSubmitBody.parse(request.body);
      const auth = request.auth;

      // Internal seeding fast path (#157): a direct service caller (corpus,
      // FLF case studies) goes straight to extraction. Everything else —
      // including the web BFF acting for a signed-in user — takes the intake
      // path below.
      if (isDirectService(auth)) {
        const result = await submitSource(body, {
          userId: auth.userId ?? null,
          apiKeyId: auth.apiKeyId ?? null,
        });

        return reply.code(202).send({
          source_id: result.sourceId,
          job_id: result.jobId,
          status: "queued" as const,
        });
      }

      // Governed intake (#157): the source is stored verbatim but nothing is
      // extracted — no claims, no instances — until the Contribution Reviewer
      // accepts the submission.
      // Priced: the owl charge below bounds submissions, so no hourly count.
      const contributor = await gateContributor(request, reply, { priced: true });
      if (!contributor) return;

      // Charge at start: the price buys the extraction work that follows
      // acceptance. The charge is linked to the contribution so an intake
      // rejection refunds it automatically (good-faith submission is free).
      const charge = await chargeAgenticOp(auth, "source_ingest");
      if (!charge.allowed) return app.sendQuotaDenial(reply, charge);

      let contribution, sourceId;
      try {
        ({ contribution, sourceId } = await createSourceProposal({
          url: body.url,
          title: body.title,
          content: body.content,
          contributorId: contributor.id,
          assessClaims: body.assess_claims,
        }));
        if (charge.entryId) {
          await attachChargeContribution(charge.entryId, contribution.id);
        }
      } catch (err) {
        // The proposal never materialized: the user must not pay for a 500.
        await refundAgenticOp(auth, "source_ingest").catch(() => {});
        throw err;
      }

      const asked = body.assess_claims ?? 0;
      const readingCeiling = capMicroUsd("source_ingest") / 1_000_000;
      const each = capMicroUsd("assessment") / 1_000_000;
      return reply.code(202).send({
        source_id: sourceId,
        source_page_url: `${loadConfig().publicWebBaseUrl.replace(/\/$/, "")}/sources/${sourceId}`,
        contribution_id: contribution.id,
        status: "pending_review" as const,
        assess_claims: asked,
        // What this submission can come to cost: the reading's hold, taken
        // now, and each assessment's, taken as its pass starts.
        price: {
          reading_ceiling_owls: readingCeiling,
          assessment_ceiling_owls_each: each,
          assessments_asked: asked,
          total_ceiling_owls: readingCeiling + asked * each,
        },
      });
    },
  });
}
