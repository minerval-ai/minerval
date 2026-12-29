/**
 * Read-only API keys (docs/accounts.md, "Read-only keys"; #1807).
 *
 * A key made read-only reads what its person reads, within the label it was
 * made at, and changes nothing and spends nothing. It may further be made
 * for one view (constitution §II.6): it then reads that view's content, its
 * schema and its changes, and nothing else its person reads. It is what a
 * site that shows a private view holds, in place of a key that can do
 * everything its person can.
 *
 * What it may call is decided here, by the route, wherever a request is
 * given its identity (plugins/auth.ts): a read is a GET, and the reads that
 * are POSTs because of what they take are listed. A route added later that
 * writes is refused without anyone remembering to refuse it.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface ReadOnly {
  /** The one view the key reads, or null where it reads everything its person does. */
  viewId: string | null;
}

/**
 * Requests a read-only key may make that are not GETs. `POST /mcp` carries
 * tool calls, each checked as the request it makes; the server built for a
 * read-only key offers its reading tools alone (mcp/server.ts). `POST /sql`
 * is not here: past a daily allowance a query is charged to the account.
 */
const POSTS_THAT_READ: ReadonlySet<string> = new Set(["POST /events/poll", "POST /mcp"]);

/** GETs that do more than read. */
const GETS_THAT_ACT: ReadonlySet<string> = new Set([
  // Opens a client's request for access.
  "GET /oauth/authorize",
]);

/** What a key made for one view may call; `:claim_id` is checked to be the view. */
const VIEW_ROUTES: ReadonlySet<string> = new Set(["GET /claims/:claim_id/view", "GET /claims/:claim_id/view/schema"]);
/** The one event type it may poll, for that view: checked once the body is read (registerReadOnlyKeys). */
const POLL = "POST /events/poll";
export const VIEW_EVENT = "view.changed";

export interface ReadOnlyRefusal {
  error: string;
  code: "KEY_READ_ONLY" | "KEY_READS_ONE_VIEW";
}

const oneView = (viewId: string): ReadOnlyRefusal => ({
  error:
    `This key was made for one view and reads nothing else: GET /claims/${viewId}/view, GET /claims/${viewId}/view/schema, ` +
    `and POST /events/poll for ${VIEW_EVENT} with that view_id.`,
  code: "KEY_READS_ONE_VIEW",
});

/**
 * Send a refusal as it is worded. A route whose schema describes its own 403
 * would drop the words and the code of one it did not write.
 */
export function refuseReadOnly(reply: FastifyReply, refusal: ReadOnlyRefusal): FastifyReply {
  return reply.code(403).type("application/json; charset=utf-8").serializer(JSON.stringify).send(refusal);
}

/** Why a read-only key may not make this request, or null where it may. `route` is "METHOD /pattern". */
export function readOnlyRefusal(readOnly: ReadOnly, route: string, params: unknown): ReadOnlyRefusal | null {
  const asGet = route.replace(/^HEAD /, "GET ").replace(/(.)\/$/, "$1");
  if (readOnly.viewId) {
    if (asGet === POLL) return null;
    const asked = (params as { claim_id?: unknown } | undefined)?.claim_id;
    const theView = typeof asked === "string" && asked.toLowerCase() === readOnly.viewId.toLowerCase();
    return VIEW_ROUTES.has(asGet) && theView ? null : oneView(readOnly.viewId);
  }
  if ((asGet.startsWith("GET ") && !GETS_THAT_ACT.has(asGet)) || POSTS_THAT_READ.has(asGet)) return null;
  return {
    error: "This key is read-only: it changes nothing and spends nothing. Its person can make one that acts for them on their account page.",
    code: "KEY_READ_ONLY",
  };
}

/** Whether the MCP server built for a read-only key offers a tool. */
export function readOnlyOffersTool(name: string, annotations: { readOnlyHint?: boolean } | undefined): boolean {
  return annotations?.readOnlyHint === true || name === "poll_events";
}

/** What a caller over MCP is told where its key is read-only: the limit it works under, with the reason. */
export const READ_ONLY_KEY_NOTE =
  "Your user made this key read-only: it reads what they read, changes nothing and spends nothing. You are offered the " +
  "tools that only read. A tool these instructions name that you do not see is one that writes, or that can charge an account.";

/**
 * A key made for one view polls for that view's changes and nothing else.
 * What is polled for is in the body, which is read after the request is
 * given its identity.
 */
export function registerReadOnlyKeys(app: FastifyInstance): void {
  app.addHook("preValidation", async (request: FastifyRequest, reply) => {
    const viewId = request.auth?.readOnly?.viewId;
    if (!viewId || request.method !== "POST") return;
    const body = request.body as { name?: unknown; arguments?: { view_id?: unknown } } | undefined;
    const asked = body?.arguments?.view_id;
    if (body?.name === VIEW_EVENT && typeof asked === "string" && asked.toLowerCase() === viewId.toLowerCase()) return;
    return refuseReadOnly(reply, oneView(viewId));
  });
}
