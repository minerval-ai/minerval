/**
 * Private graphs on an open graph: a signed-in person reads their own.
 *
 * A members-only deployment authenticates every request before its route
 * and enters what the account may read into the async context
 * (plugins/members-only.ts). An open graph serves anyone, authenticates only
 * where a route lists a guard, and until now had one label, so there was
 * nothing to enter. Once an account there has a private graph
 * (docs/private-graphs.md) the database holds every connection to a
 * clearance, and a request with nothing in context reads `public` alone.
 * That is right for everyone but the people a graph belongs to, and this
 * hook is how their requests come to read it.
 *
 * What it does, on an open graph only:
 *
 *  - Nothing at all until some label besides `public` exists: one
 *    remembered question (deploymentHoldsLabels), and every request takes
 *    the path it always took.
 *  - Nothing for a request that presents no credential.
 *  - A key or an access token made at `public`, as every one was before
 *    its account had a graph, reads `public`: a credential must not come to
 *    read a graph by its person having made one.
 *  - A key or an access token made at a label of a private graph works at
 *    that label for the whole request, reads and writes alike: it reads
 *    what the label reads, within what its person reads now, and what it
 *    adds is at the label. One whose label its person no longer reads is
 *    refused.
 *  - For a signed-in session, the route's own authentication is run now
 *    and its result kept, so the route's guard does not run it twice. Where
 *    it refuses, nothing is answered here: the request goes on exactly as
 *    it would have, the route's guard refuses it in its own words, and a
 *    route with no guard serves it as it serves anyone.
 *  - Where the person reads a private graph's label, their standing is put
 *    on request.auth and its clearance entered into the async context for
 *    the rest of the request, as the members-only hook enters a member's.
 *    A person acting as an organization reads what they read as themselves.
 *
 * One tool call an MCP client made as an organization by naming it
 * (mcp/acting-as.ts) arrives with its standing resolved: what its person
 * reads in that organization's graph. It is treated as a session's request
 * is from there.
 *
 * For a session the clearance is entered for reads only (GET and HEAD, and
 * the few reads sent as POST, which write nothing: READS_SENT_AS_POST). A
 * session's request that writes is given its label by its route
 * (plugins/request-label.ts, decideOpenLabel), and until it has one it
 * reads `public` alone, so that nothing read from a graph is written where
 * everyone reads it. The private-graph routes need none of this: they find
 * a graph by who asks (services/private-graph-service.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deploymentHoldsLabels } from "../../db/client.js";
import { isOpenLabel } from "../../labels.js";
import { runWithUsageContext } from "../../llm/usage-context.js";
import { membersOnly, type Standing } from "../../permissions.js";
import { bearerToApiKey } from "../../routes/mcp.js";
import { labelsReadableFrom, resolveStanding } from "../../services/permission-service.js";
import { graphsOfLabels, labelsOfGraphOwnedBy } from "../../services/private-graph-service.js";
import { markAuthenticated, presentsCredentials, type RequestAuth } from "./auth.js";
import { LABEL_MESSAGES } from "./request-label.js";

/** The label a credential's request works at, entered with its clearance. */
const labelOfRequest = new WeakMap<FastifyRequest, string>();

/** Reads sent as POST for the size of what they are asked. They run at the reader's clearance and write nothing. */
const READS_SENT_AS_POST = new Set(["/sql", "/events/poll"]);

function onlyReads(request: FastifyRequest): boolean {
  if (request.method === "GET" || request.method === "HEAD") return true;
  return request.method === "POST" && READS_SENT_AS_POST.has((request.routeOptions.url ?? "").replace(/\/$/, ""));
}

/** What the person reads in private graphs: their standing with only the grants made in one. */
async function standingInGraphs(auth: RequestAuth) {
  const person = auth.actingMember?.accountId ?? auth.userId!;
  const resolved = await resolveStanding(person);
  // Only what the person holds in private graphs is carried. A grant of
  // support or of operating the graph binds here too, and its own guard
  // asks the database for it (server/require-permission.ts); it makes
  // nobody a member of an open graph, where there are none.
  const inGraph = await graphsOfLabels(resolved.grants.flatMap((g) => (g.label ? [g.label] : [])));
  return { ...resolved, member: false, grants: resolved.grants.filter((g) => g.label && inGraph.has(g.label)) };
}

/**
 * What a call made as an organization reads (mcp/acting-as.ts): the public
 * graph, and the labels of that organization's private graph its person
 * reads. Not the person's other graphs, which the call did not name.
 */
export async function standingAsOrganization(auth: RequestAuth): Promise<Standing> {
  const standing = await standingInGraphs(auth);
  const theirs = new Set(await labelsOfGraphOwnedBy(auth.userId!));
  const within = (labels: readonly string[]) => labels.filter((l) => isOpenLabel(l) || theirs.has(l));
  return {
    ...standing,
    clearance: within(standing.clearance),
    rawSourceLabels: within(standing.rawSourceLabels),
    grants: standing.grants.filter((g) => g.label && theirs.has(g.label)),
  };
}

/**
 * A reply that records that something was answered and answers nothing.
 * `authenticate` refuses by answering; run against this, a refusal leaves
 * the real reply untouched for the route's own guard to give.
 */
function quietReply(): FastifyReply {
  const state = { sent: false };
  const reply: unknown = new Proxy(state, {
    get(target, property) {
      if (property === "sent") return target.sent;
      if (property === "then") return undefined;
      return (..._args: unknown[]) => {
        if (property === "send") target.sent = true;
        return reply;
      };
    },
  });
  return reply as FastifyReply;
}

/** Register after registerAuth, whose `authenticate` it calls, and before any route. */
export async function registerGraphReach(app: FastifyInstance): Promise<void> {
  if (membersOnly()) return;

  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method === "OPTIONS") return;
    if (!presentsCredentials(request)) return;
    // One remembered question. Where it cannot be asked the request goes on
    // as it would have with no graph: it reads what anyone reads, which the
    // database holds it to, and its route answers for the rest.
    if (!(await deploymentHoldsLabels().catch(() => false))) return;
    // Hosted MCP clients send an API key as a Bearer token; the /mcp route
    // maps it in a preHandler, which runs after this.
    if ((request.routeOptions.url ?? "").startsWith("/mcp")) await bearerToApiKey(request);

    const quiet = quietReply();
    await app.authenticate(request, quiet);
    const auth = request.auth;
    if (quiet.sent || !auth) {
      request.auth = null;
      return;
    }
    markAuthenticated(request);
    if (!auth.userId) return;

    if (auth.isSession) {
      const standing = await standingInGraphs(auth);
      if (standing.grants.length === 0 && standing.clearance.every(isOpenLabel)) return;
      request.auth = { ...auth, standing };
      return;
    }

    const made = auth.credentialLabel;
    if (!made) return;
    // A tool call carried over from the MCP request was given its standing
    // when that request arrived; anything else gets it now.
    if (!auth.standing) {
      const standing = await standingInGraphs(auth);
      if (!standing.clearance.includes(made.label)) {
        return reply
          .code(403)
          .type("application/json; charset=utf-8")
          .send(JSON.stringify({ error: LABEL_MESSAGES.credentialNotReadable(made), code: "CREDENTIAL_LABEL_NOT_READABLE" }));
      }
      const reach = new Set(await labelsReadableFrom([made.label]));
      const within = (labels: readonly string[]) => labels.filter((l) => reach.has(l));
      request.auth = {
        ...auth,
        standing: { ...standing, clearance: within(standing.clearance), rawSourceLabels: within(standing.rawSourceLabels) },
      };
    }
    labelOfRequest.set(request, made.label);
  });

  // As in the members-only hook: entered again once the body has been
  // read, which arrives outside any context entered earlier.
  const enterClearance = (request: FastifyRequest, _reply: FastifyReply, done: () => void) => {
    const standing = request.auth?.standing;
    if (!standing) return done();
    const label = labelOfRequest.get(request);
    if (label !== undefined) return runWithUsageContext({ clearance: standing.clearance, label }, done);
    if (!onlyReads(request)) return done();
    runWithUsageContext({ clearance: standing.clearance }, done);
  };
  app.addHook("onRequest", enterClearance);
  app.addHook("preValidation", enterClearance);
}
