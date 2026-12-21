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
 *  - Nothing for a request that presents no credential, or one that is not
 *    the web tier saying who is signed in (x-acting-user). A key or an
 *    access token reads `public` here: neither was made at a label, and
 *    one made before its account had a graph must not come to read the
 *    graph by that alone.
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
 * The clearance is entered for reads only (GET and HEAD). A request that
 * writes has no label to write at here, so it would write at `public`; one
 * that could also read the person's graph could carry what it read there
 * into a row everyone reads. So a write on an open graph reads `public`
 * alone, as it always has, until its route is given a label to work at.
 * The private-graph routes need none of this: they find a graph by who
 * asks (services/private-graph-service.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { deploymentHoldsLabels } from "../../db/client.js";
import { runWithUsageContext } from "../../llm/usage-context.js";
import { membersOnly } from "../../permissions.js";
import { resolveStanding } from "../../services/permission-service.js";
import { graphsOfLabels } from "../../services/private-graph-service.js";
import { markAuthenticated } from "./auth.js";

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

  app.addHook("onRequest", async (request: FastifyRequest) => {
    if (request.method === "OPTIONS") return;
    if (typeof request.headers["x-acting-user"] !== "string" || !request.headers["x-api-key"]) return;
    if (!(await deploymentHoldsLabels())) return;

    const quiet = quietReply();
    await app.authenticate(request, quiet);
    const auth = request.auth;
    if (quiet.sent || !auth) {
      request.auth = null;
      return;
    }
    markAuthenticated(request);
    if (!auth.isSession || !auth.userId) return;
    const person = auth.actingMember?.accountId ?? auth.userId;
    const resolved = await resolveStanding(person);
    // Only what the person holds in private graphs is carried. A grant of
    // support or of operating the graph binds here too, and its own guard
    // asks the database for it (server/require-permission.ts); it makes
    // nobody a member of an open graph, where there are none.
    const inGraph = await graphsOfLabels(resolved.grants.flatMap((g) => (g.label ? [g.label] : [])));
    const grants = resolved.grants.filter((g) => g.label && inGraph.has(g.label));
    if (grants.length === 0) return;
    request.auth = { ...auth, standing: { ...resolved, member: false, grants } };
  });

  // As in the members-only hook: entered again once the body has been
  // read, which arrives outside any context entered earlier.
  const enterClearance = (request: FastifyRequest, _reply: FastifyReply, done: () => void) => {
    const standing = request.auth?.standing;
    if (!standing || (request.method !== "GET" && request.method !== "HEAD")) return done();
    runWithUsageContext({ clearance: standing.clearance }, done);
  };
  app.addHook("onRequest", enterClearance);
  app.addHook("preValidation", enterClearance);
}
