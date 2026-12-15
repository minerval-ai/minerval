/**
 * Published pages on the graph that receives them: the routes
 * (docs/published-pages.md, "On the public graph";
 * services/published-page-service.ts). Mounted on every graph, as every
 * route of the public graph is; the public graph is where they are used.
 *
 *   POST /publishers: register a deployment's signing key to the calling
 *     account. Any account may.
 *   GET  /publishers/:account_id: a publisher's public record.
 *   POST /published-pages: publish a signed package. Any account may, for
 *     a key it registered.
 *   GET  /published-pages[?node_id=|account_id=|on_a_node=]: published
 *     pages, newest first: every one, or those of a node or of a publisher.
 *   GET  /published-pages/:published_page_id: one published page in the
 *     shape of a node's page, with its record and history.
 *   GET  /published-pages/:published_page_id/package: one package exactly
 *     as signed, for anyone to check.
 *   GET  /published-layers: every publisher's layer, the published graph
 *     its pages make (services/published-layer-service.ts).
 *   GET  /published-layers/:account_id: one publisher's layer: its roots,
 *     its releases, and its judgments against the public graph's.
 *   GET  /published-layers/:account_id/nodes: the nodes of a layer.
 *   GET  /published-layers/:account_id/nodes/:node_id: a node of this graph
 *     read at a layer: its judgment there and its subclaims composed there.
 *   GET  /published-layers/:account_id/differences: where a layer's
 *     judgments and subclaims are not the public graph's.
 *
 * A publisher has no standing an account lacks. Its page is its own record
 * here, public as its own and in nobody else's voice. Where the page names
 * a node this graph holds it is also a source the publisher submits to
 * that node: the submission is a contribution on the node, reviewed as any
 * contribution is, and what the page is worth there is the node's
 * Steward's judgment.
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { loadConfig } from "../config.js";
import { PublishedMandateError, admitMandatePackage, mandatePackageAsSigned, publishedMandates } from "../services/published-mandate-service.js";
import { gateContributor } from "../server/contributor-gate.js";
import { chargeAgenticOp, refundAgenticOp } from "../server/plugins/quota.js";
import { attachChargeContribution } from "../services/owl-ledger-service.js";
import { HOSTING_WORDS } from "../published-page/verify.js";
import {
  COMPARED,
  listLayerNodes,
  listPublishedLayers,
  readLayerDifferences,
  readNodeAtLayer,
  readPublishedLayer,
  type Compared,
} from "../services/published-layer-service.js";
import {
  DECLARED_INTEREST_MAX_CHARS,
  PublishedPageError,
  admitPackage,
  examinePackage,
  listPublishedPages,
  packageAsSigned,
  publisherRecord,
  readPublishedPage,
  registerPublisher,
} from "../services/published-page-service.js";

const UUID = { type: "string", format: "uuid" } as const;


const MANDATE_STATUS: Record<string, number> = {
  MALFORMED: 422,
  DOES_NOT_VERIFY: 422,
  UNREGISTERED_KEY: 403,
  NOT_YOUR_KEY: 403,
  HOSTING_DIFFERS: 409,
  TOO_LONG: 413,
  OUT_OF_ORDER: 409,
  CHAIN_BROKEN: 409,
  REF_IN_USE: 409,
};

const STATUS: Record<string, number> = {
  UNREGISTERED_KEY: 403,
  NOT_YOUR_KEY: 403,
  KEY_REGISTERED: 409,
  NODE_NOT_FOUND: 404,
  NODE_NOT_ACTIVE: 409,
  OUT_OF_ORDER: 409,
  CHAIN_BROKEN: 409,
  NODE_CHANGED: 409,
  HOSTING_DIFFERS: 409,
  TOO_LARGE: 413,
  DOES_NOT_VERIFY: 422,
};

export async function publishedPageRoutes(app: FastifyInstance): Promise<void> {
  const refuse = (reply: FastifyReply, err: unknown) => {
    if (err instanceof PublishedPageError) {
      return reply.code(STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message, ...(err.details ?? {}) } });
    }
    throw err;
  };

  app.post<{
    Body: { public_key: string; hosting: string; signature: string; declared_interest?: string; deployment_id?: string; continues?: Array<{ public_key: string; signature: string }> };
  }>("/publishers", {
    schema: {
      tags: ["published pages"],
      summary: "Register a deployment's signing key to your account, so that pages it publishes can be submitted under it",
      description:
        "A publisher is an account that has registered the key its deployment signs packages with. The registration is a public record: your account, " +
        "the key, and where the deployment runs, as one of own_machines (the organization's own machines), minerval (Minerval's machines) or " +
        "third_party (a third party's machines). `signature` is the key's signature over a statement naming your account and that hosting, which the " +
        "deployment produces, so that nobody registers a key they do not hold. `declared_interest` is what you say of your own interest in what you " +
        "publish, in a sentence or two; it is shown with every page. Registering gives no standing: a page you publish is public on your record as your " +
        "graph's own, beside the public graph and not part of it, and where the public graph holds its node it is also submitted there, reviewed and weighed as any contribution is. Registering a key again retires the earlier registration, which stays on record. " +
        "`continues` carries, for a key that replaces one this account registered before, that key's signature over a statement naming your account, the old key and the new one, which the deployment produces where it still holds the old key: the new key's pages then continue the old key's record. Without it a new key's pages start a record of their own, shown as yours and not joined to the earlier one.",
      body: {
        type: "object",
        required: ["public_key", "hosting", "signature"],
        properties: {
          public_key: { type: "string", minLength: 40, maxLength: 200 },
          hosting: { type: "string", enum: Object.keys(HOSTING_WORDS) },
          signature: { type: "string", minLength: 40, maxLength: 200 },
          declared_interest: { type: "string", maxLength: DECLARED_INTEREST_MAX_CHARS },
          // An admin acting as the organization, registering the key of one of its deployments that the network does not join.
          deployment_id: UUID,
          continues: {
            type: "array",
            maxItems: 4,
            items: {
              type: "object",
              required: ["public_key", "signature"],
              properties: { public_key: { type: "string", minLength: 40, maxLength: 200 }, signature: { type: "string", minLength: 40, maxLength: 200 } },
            },
          },
        },
      },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const account = request.contributorExternalId;
      if (!account) return reply.code(403).send({ error: { code: "NO_CONTRIBUTOR_IDENTITY", message: "API key is not bound to a contributor identity" } });
      try {
        return reply.code(201).send(
          await registerPublisher({
            accountId: request.auth!.userId!,
            account,
            publicKey: request.body.public_key,
            hosting: request.body.hosting,
            signature: request.body.signature,
            declaredInterest: request.body.declared_interest,
            // Over a connection, the deployment that signed; by hand, the organization's deployment its admin names.
            deploymentId: request.auth?.deployment?.id ?? (request.auth?.actingMember ? (request.body.deployment_id ?? null) : null),
            statementNamesDeployment: Boolean(request.auth?.deployment),
            organizationId: request.auth?.actingMember ? request.auth.userId : null,
            continues: request.body.continues ?? null,
          })
        );
      } catch (err) {
        return refuse(reply, err);
      }
    },
  });

  app.get<{ Params: { account_id: string } }>("/publishers/:account_id", {
    schema: {
      tags: ["published pages"],
      summary: "A publisher's public record: the keys it registered, where each deployment was said to run, and the pages it has published with their states",
      params: { type: "object", required: ["account_id"], properties: { account_id: UUID } },
    },
    handler: async (request, reply) => {
      const record = await publisherRecord(request.params.account_id);
      if (!record) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "This account has registered no deployment's key." } });
      return reply.send(record);
    },
  });

  app.post<{ Body: { package: unknown } }>("/published-pages", {
    // A package is larger than an ordinary request body and is parsed whole before its signature can be checked.
    bodyLimit: loadConfig().publishedPageMaxBytes + 4096,
    schema: {
      tags: ["published pages"],
      summary: "Publish a page: a signed package from a deployment whose key your account registered",
      description:
        "A published page is another graph's page of a node, made there on evidence that is not public, as its Steward wrote it less what a policy " +
        "removed and what is held. The package is checked before anything is kept: its signature against your registered key, its released text " +
        "against the fingerprint recorded before anyone decided what to release, and its record's form. One that does not check out is refused with " +
        "what failed. One that checks out is kept, and the page is public here as your graph's own, on your publisher's record, whatever becomes of " +
        "it afterwards. A package whose node.public_id is null is a page of a node this graph does not hold: it is submitted to no node and costs " +
        "nothing. The first package of a page that names a node here files a contribution on that node, which is reviewed as any contribution is, " +
        "and is charged as a source submission, refunded if the review does not admit it. Admitted, the page is attached to the node as a source " +
        "and its Steward is told; the reassessment that takes it into the node's own assessment runs when someone funds it. Later packages are " +
        "kept in order whatever the review decided, and cost nothing. The same package may be sent again and changes nothing.",
      body: { type: "object", required: ["package"], properties: { package: { type: "object", additionalProperties: true } } },
    },
    preHandler: app.authenticate,
    handler: async (request, reply) => {
      // Priced: the owl charge on the package that submits a page to a node bounds submissions, so no hourly count.
      // A page submitted to no node files nothing for review and opens no work, so nothing a charge stands for is spent.
      const contributor = await gateContributor(request, reply, { priced: true });
      if (!contributor) return;
      let examined;
      try {
        examined = await examinePackage({ accountId: contributor.id, pkg: request.body.package });
      } catch (err) {
        return refuse(reply, err);
      }
      const first = examined.submits;
      // Charged like any source an account submits: the price buys the review the submission commands.
      const charge = first ? await chargeAgenticOp(request.auth, "source_ingest") : { allowed: true as const, entryId: null };
      if (!charge.allowed) return app.sendQuotaDenial(reply, charge);
      try {
        const admitted = await admitPackage(examined);
        if (first && charge.entryId && admitted.contribution_id) await attachChargeContribution(charge.entryId, admitted.contribution_id);
        return reply.code(admitted.status === "received" ? 201 : 200).send(admitted);
      } catch (err) {
        if (first) await refundAgenticOp(request.auth, "source_ingest").catch(() => {});
        return refuse(reply, err);
      }
    },
  });

  app.post<{ Body: { package: unknown } }>("/published-mandates", {
    bodyLimit: 256 * 1024,
    schema: {
      tags: ["published pages"],
      summary: "Submit a published mandate: a signed package from a deployment whose key your account registered, with the mandate's name, its terms and how your gate is set for its work",
      description:
        "A published mandate is a mandate of your own graph that you let through its gate to outside: that it exists, its name and its terms, " +
        "as your Redactor and the people at that gate left them. It stands on your publisher's record here, and a request on this graph can be " +
        "addressed to it. With it goes how your gate to outside is set for the mandate's work, stamped by your deployment in fixed words: for " +
        "the statement that a request was taken up, the statement that the work will not be done, and the page of a node a request bears on, " +
        "whether the gate is open, whether what your Redactor lets through goes with no person deciding after it, or whether a person decides " +
        "as well. Each package is kept as received with its date, so a changed term or setting shows as a change. The package is checked " +
        "before anything is kept: its hash, its signature against your registered key, and its place after the one before it. A package " +
        "that says the mandate is withdrawn ends it: nothing new can be asked of it. What a publisher says of its own mandate is its own " +
        "statement and is not reviewed as a contribution is. The same package may be sent again and changes nothing.",
      body: { type: "object", required: ["package"], properties: { package: { type: "object", additionalProperties: true } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      // Neither priced nor counted: a mandate's package files nothing for review and opens no work, so nothing that a
      // charge or an hourly count stands for is spent. The key the account registered bounds who may send one.
      if (!request.contributorExternalId) {
        return reply.code(403).send({ error: { code: "NO_CONTRIBUTOR_IDENTITY", message: "API key is not bound to a contributor identity" } });
      }
      try {
        const admitted = await admitMandatePackage({ accountId: request.auth!.userId!, pkg: request.body.package });
        return reply.code(admitted.status === "received" ? 201 : 200).send(admitted);
      } catch (err) {
        if (err instanceof PublishedMandateError) {
          return reply.code(MANDATE_STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message } });
        }
        throw err;
      }
    },
  });

  app.get<{ Querystring: { account_id?: string; include_withdrawn?: boolean } }>("/published-mandates", {
    schema: {
      tags: ["published pages"],
      summary: "The mandates other graphs have published here, which a request can be addressed to: each with its terms, how its publisher's gate is set for its work, and each change with its date",
      description:
        "An organization that runs a private graph can publish a mandate that takes requests made here. `terms` say what it takes up. `gate` " +
        "is what its publisher has said it will release, as its deployment's gate to outside is set: for each thing that answers a request, " +
        "`the_gate` is `open`, `redactor` (what its Redactor lets through under its published policy goes, with no person deciding after it) " +
        "or `person` (a person decides as well). `history` lists every package received with what changed in it. To address a request to " +
        "one, give its `face_id` as `addressed_to_mandate` on a propose_request (POST /contributions), or, where you file the request " +
        "yourself, as its `addressed_to`. The request stays an ordinary one: " +
        "anyone may fund or meet it, and its record shows whether the publisher took it up, declined it with a reason, published a page on " +
        "a node it bears on, or has done nothing yet, with how long. Work the publisher does on it is paid for inside its own graph; owls " +
        "here do not pay for it.",
      querystring: { type: "object", properties: { account_id: UUID, include_withdrawn: { type: "boolean" } } },
    },
    handler: async (request, reply) =>
      reply.send({ published_mandates: await publishedMandates({ accountId: request.query.account_id, live: request.query.include_withdrawn !== true }) }),
  });

  app.get<{ Params: { face_id: string }; Querystring: { package?: number } }>("/published-mandates/:face_id/package", {
    schema: {
      tags: ["published pages"],
      summary: "One package of a published mandate exactly as it was signed, with the publisher's key as this graph holds it, for anyone to check",
      params: { type: "object", required: ["face_id"], properties: { face_id: UUID } },
      querystring: { type: "object", properties: { package: { type: "integer", minimum: 1 } } },
    },
    handler: async (request, reply) => {
      const found = await mandatePackageAsSigned(request.params.face_id, request.query.package);
      if (!found) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No published mandate has that id, or it has no such package." } });
      return reply.send(found);
    },
  });

  app.get<{ Querystring: { node_id?: string; account_id?: string; on_a_node?: boolean; limit?: number; before?: string } }>("/published-pages", {
    schema: {
      tags: ["published pages"],
      summary: "Published pages, newest first: every one, or those of a node or of a publisher, each with its state now and where it stands on its node",
      description:
        "A published page is another graph's assessment of a node, published by that graph as its own. It is never this graph's judgment. " +
        "`on_a_public_node` says whether this graph holds the node: where it does not, `wording` is the node's wording as the publishing graph " +
        "assessed it, where the page releases it, and the page is submitted to no node. A page is in one of four states: not_yet_assessed, " +
        "released_whole, released_in_part (with how many parts are held and of which kinds) or held (with why and since when). `on_the_node` says " +
        "whether its submission to the node was admitted (`not submitted` where it names no node here), whether the page is on the node's page, " +
        "and which package of it the node's own assessment was made on, if any. With no filter, every published page; `on_a_node` narrows to " +
        "pages of nodes this graph holds (true) or does not (false). `before` takes the `first_received_at` of the last page read, for the next page.",
      querystring: {
        type: "object",
        properties: {
          node_id: UUID,
          account_id: UUID,
          on_a_node: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          before: { type: "string", format: "date-time" },
        },
      },
    },
    handler: async (request, reply) =>
      reply.send({
        published_pages: await listPublishedPages({
          nodeId: request.query.node_id,
          accountId: request.query.account_id,
          onANode: request.query.on_a_node,
          limit: request.query.limit ?? 50,
          before: request.query.before,
        }),
      }),
  });

  app.get<{ Params: { published_page_id: string }; Querystring: { package?: number } }>("/published-pages/:published_page_id", {
    schema: {
      tags: ["published pages"],
      summary: "One published page in the shape of a node's page, with removals marked and held parts in place, its record, its history and what was checked",
      description:
        "`page` is the page as its Steward wrote it: summary and reasoning by paragraph, arguments with their evaluations, readings of sources, " +
        "subclaims. A released part's text carries `[redacted: <category>]` where the publisher's policy removed a passage. A held part stands in its " +
        "place as what it was, who holds it and any reason given, which nobody checks. `record` is how the page was made, stamped by the publishing " +
        "deployment. `check` is what this graph confirmed when the package arrived and what such a check cannot show. Report the page as the " +
        "publisher's graph's assessment, apart from this graph's own assessment of the node.",
      params: { type: "object", required: ["published_page_id"], properties: { published_page_id: UUID } },
      querystring: { type: "object", properties: { package: { type: "integer", minimum: 1 } } },
    },
    handler: async (request, reply) => {
      const page = await readPublishedPage(request.params.published_page_id, { sequence: request.query.package });
      if (!page) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No published page has that id, or it has no such package." } });
      return reply.send(page);
    },
  });

  app.get<{ Params: { published_page_id: string }; Querystring: { package?: number } }>("/published-pages/:published_page_id/package", {
    schema: {
      tags: ["published pages"],
      summary: "One package of a published page exactly as it was signed, with the publisher's key as this graph holds it, for anyone to check",
      description:
        "`npx tsx scripts/published-page.ts verify <file>` checks a package with no database and no network, and says what it checked and what it could not.",
      params: { type: "object", required: ["published_page_id"], properties: { published_page_id: UUID } },
      querystring: { type: "object", properties: { package: { type: "integer", minimum: 1 } } },
    },
    handler: async (request, reply) => {
      const found = await packageAsSigned(request.params.published_page_id, request.query.package);
      if (!found) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No published page has that id, or it has no such package." } });
      return reply.send(found);
    },
  });

  app.get("/published-layers", {
    schema: {
      tags: ["published pages"],
      summary: "Published layers: one per publisher, the graph its published pages make, laid over this one",
      description:
        "What an organization publishes is a graph of its own: its judgments of nodes this graph holds, kept beside this graph's and never " +
        "replacing them, and nodes this graph does not hold. Each is a layer. `counts` says how many nodes it judges, how many this graph holds, " +
        "and how many it judges differently from this graph. `recent` is a few of its nodes, the newest. A layer's judgments are its publisher's, " +
        "never this graph's: report them as the publisher's.",
    },
    handler: async (_request, reply) => reply.send({ published_layers: await listPublishedLayers() }),
  });

  app.get<{ Params: { account_id: string } }>("/published-layers/:account_id", {
    schema: {
      tags: ["published pages"],
      summary: "One publisher's layer: who publishes it, its roots, its releases, and its judgments against the public graph's",
      description:
        "`table` crosses the judgment in the layer (`here`: a claim's status, a question's standing, `estimate`, or `held` where no page is shown) " +
        "with the public graph's (`on_public`: the same words, `not assessed`, or `not on the public graph`), one cell per pair that occurs. " +
        "`roots` are the layer's nodes no other node of it releases as a subclaim, those with most under them first, each with `under`, how many " +
        "nodes of the layer sit under it. Subclaims count where the page releases the public id of the node they cite; a subclaim held only in " +
        "the publisher's graph is not yet an edge here. Where a publisher has released one node under several releases, the newest package is " +
        "the layer's.",
      params: { type: "object", required: ["account_id"], properties: { account_id: UUID } },
    },
    handler: async (request, reply) => {
      const layer = await readPublishedLayer(request.params.account_id);
      if (!layer) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "That account has published no page." } });
      return reply.send(layer);
    },
  });

  app.get<{
    Params: { account_id: string };
    Querystring: { compared?: Compared; here?: string; on_public?: string; q?: string; node_id?: string[]; limit?: number; offset?: number };
  }>("/published-layers/:account_id/nodes", {
    schema: {
      tags: ["published pages"],
      summary: "The nodes of a publisher's layer, newest first, each with its judgment there and the public graph's",
      description:
        "Each node has `here`, the layer's judgment in a word, and `on_public`, the public graph's, as in the layer's table; `verdict` is the " +
        "judgment as the page carries it, and `public` the public graph's. `compared` is agrees, differs, not_assessed_on_the_public_graph, " +
        "not_on_the_public_graph, held_here (the layer shows no page), or not_compared (estimates of a quantity, which are read side by side). " +
        "`published_page_id` opens the node's page in the layer. Narrow by `compared`, by `here` and `on_public` (a cell of the table), by " +
        "words in the wording (`q`), or to given public nodes (`node_id`, repeated).",
      params: { type: "object", required: ["account_id"], properties: { account_id: UUID } },
      querystring: {
        type: "object",
        properties: {
          compared: { type: "string", enum: [...COMPARED] },
          here: { type: "string", maxLength: 64 },
          on_public: { type: "string", maxLength: 64 },
          q: { type: "string", maxLength: 200 },
          node_id: { type: "array", items: UUID, maxItems: 100 },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          offset: { type: "integer", minimum: 0 },
        },
      },
    },
    handler: async (request, reply) => {
      const q = request.query;
      const found = await listLayerNodes(request.params.account_id, {
        compared: q.compared,
        here: q.here,
        onPublic: q.on_public,
        q: q.q,
        nodeIds: q.node_id,
        limit: q.limit ?? 50,
        offset: q.offset,
      });
      if (!found) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "That account has published no page." } });
      return reply.send(found);
    },
  });

  app.get<{ Params: { account_id: string; node_id: string } }>("/published-layers/:account_id/nodes/:node_id", {
    schema: {
      tags: ["published pages"],
      summary: "A node of this graph read at a publisher's layer: the publisher's judgment of it, and its subclaims there",
      description:
        "`node` is the layer's own judgment of the node, as in the layer's nodes, or null where the publisher has published none. `subclaims` " +
        "are the node's direct subclaims read at the layer: the public graph's, each with `on_public_decomposition` true, and those the " +
        "publisher's page of the node releases that the public graph does not hold under it. Each says whose judgment it reads (`read_at`: " +
        "`layer` where the publisher judges the subclaim or cites a node of its graph whose page is not published, `public_graph` otherwise), the " +
        "judgment in a word, and `on_public`, the public graph's. A subclaim with a `ref` and no `published_page_id` is a node of the " +
        "publisher's graph whose page is not published here. `on_layer_page` says whether the publisher's page of the node releases it, and " +
        "`leaves_out` how many of the public graph's subclaims that page does not; both are null where the page does not release its " +
        "subclaims whole. Judgments read at the layer are the publisher's, never this graph's.",
      params: { type: "object", required: ["account_id", "node_id"], properties: { account_id: UUID, node_id: UUID } },
    },
    handler: async (request, reply) => {
      const found = await readNodeAtLayer(request.params.account_id, request.params.node_id);
      if (!found) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "That account has published no page, or this graph holds no such node." } });
      return reply.send(found);
    },
  });

  app.get<{ Params: { account_id: string } }>("/published-layers/:account_id/differences", {
    schema: {
      tags: ["published pages"],
      summary: "Where a publisher's layer differs from the public graph: judgments side by side, and subclaims it adds or leaves out",
      description:
        "`differs` are the public nodes both judge where the publisher's judgment is not the public graph's, each with both, a summary of " +
        "each where one is shown (`summary_held` where the publisher's is held), and when each was made. Neither is the other's correction. " +
        "`structure` are the public nodes whose page in the layer releases subclaims the public graph does not hold under them (`adds`, of " +
        "which `adds_unpublished` are nodes of the publisher's graph whose page is not published) or leaves out some it does (`leaves_out`, " +
        "null where the page does not release its subclaims whole). `counts.judged_on_both` is how many public nodes both have judged.",
      params: { type: "object", required: ["account_id"], properties: { account_id: UUID } },
    },
    handler: async (request, reply) => {
      const found = await readLayerDifferences(request.params.account_id);
      if (!found) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "That account has published no page." } });
      return reply.send(found);
    },
  });
}
