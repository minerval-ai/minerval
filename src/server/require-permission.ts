/**
 * The route guard for a permission (src/permissions.ts).
 *
 * A route whose act a permission covers lists `requirePermission("fund")`
 * among its preHandlers, after `app.authenticate`. What it does depends on
 * the one setting that says who a deployment serves:
 *
 *  - Open (the public graph): nothing, for every permission but the ones
 *    that bind in both modes (support, src/permissions.ts), whose grants are
 *    read from the database. Otherwise the act keeps exactly the rules its
 *    route already carries.
 *  - Members-only: the request's standing, resolved when it arrived
 *    (server/plugins/members-only.ts), must hold the permission, or the
 *    answer is a 403 that names it and says who grants it.
 *
 * Each guard remembers which permission it asks for, so the route catalog
 * can record it against the route (server/plugins/route-catalog.ts) and the
 * MCP server can leave out a tool its caller may not use
 * (mcp/route-tools.ts). A route is given its permission in one place, here
 * in its preHandler list.
 *
 * It is a plain function and not a decorator on the app, so a route file
 * needs nothing registered to use it.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  anyPermissionRefusal,
  bindsInBothModes,
  holdsPermission,
  membersOnly,
  permissionRefusal,
  standingOf,
  type PermissionName,
} from "../permissions.js";
import { accountHoldsPermission } from "../services/supporter-grants.js";

type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/**
 * Send a refusal as written. Some routes declare a response schema for 401
 * or 403 in their own error shape, and a body sent as an object would be
 * serialized through it and lose its fields. A string is sent as it is, so
 * a refusal reads the same on every route.
 */
export function refuse(
  reply: FastifyReply,
  status: 401 | 403,
  body: { error: string; code: string } & Record<string, unknown>
): FastifyReply {
  return reply.code(status).type("application/json; charset=utf-8").send(JSON.stringify(body));
}

const permissionOfGuard = new WeakMap<object, PermissionName>();
const graphAdministratorGuards = new WeakSet<object>();
const anyOfGuard = new WeakMap<object, readonly PermissionName[]>();

/**
 * `because` is one sentence added to the refusal, for a route where which
 * permission it asks for needs saying why (registering a directory as a
 * file set, routes/file-sets.ts).
 */
export function requirePermission(permission: PermissionName, because?: string): Guard {
  const guard: Guard = async (request, reply) => {
    if (!membersOnly()) {
      // Most permissions bind only on a members-only deployment. One that
      // binds in both modes (support, operate) is asked of the database
      // here, where no standing is resolved.
      if (!bindsInBothModes(permission)) return;
      const userId = request.auth?.userId;
      if (userId && (await accountHoldsPermission(userId, permission))) return;
    } else if (holdsPermission(standingOf(request.auth), permission)) return;
    return refuse(reply, 403, {
      error: because ? `${permissionRefusal(permission)} ${because}` : permissionRefusal(permission),
      code: "PERMISSION_REQUIRED",
      permission,
    });
  };
  permissionOfGuard.set(guard, permission);
  return guard;
}

/**
 * The guard of a route that serves a deployment's gates and a private
 * graph's alike (routes/releases.ts): it passes whoever holds the
 * permission, and whoever administers a private graph, whose gate is theirs
 * with no grant (docs/private-graphs.md). The service then answers only for
 * the gates that are the caller's. On an open graph, where the permission
 * binds nobody, it passes the administrators of a graph and refuses anyone
 * else, who has no gate there.
 */
export function requirePermissionOrAGraph(permission: PermissionName, administersAGraph: (request: FastifyRequest) => Promise<boolean>): Guard {
  const guard: Guard = async (request, reply) => {
    if (membersOnly() && holdsPermission(standingOf(request.auth), permission)) return;
    if (await administersAGraph(request)) return;
    if (!membersOnly()) {
      return refuse(reply, 403, { error: "This is for the administrators of a private graph: you administer none.", code: "NO_GRAPH_OF_YOURS" });
    }
    return refuse(reply, 403, { error: permissionRefusal(permission), code: "PERMISSION_REQUIRED", permission });
  };
  permissionOfGuard.set(guard, permission);
  graphAdministratorGuards.add(guard);
  return guard;
}

/** Whether a route's preHandlers pass the administrators of a private graph in place of a permission. */
export function passesGraphAdministrators(preHandler: unknown): boolean {
  const hooks = preHandler === undefined || preHandler === null ? [] : Array.isArray(preHandler) ? preHandler : [preHandler];
  return hooks.some((hook) => typeof hook === "function" && graphAdministratorGuards.has(hook));
}

/**
 * A guard that any one of several permissions passes: for a read that more
 * than one kind of holder has a reason to make. The file sets are the case
 * (routes/file-sets.ts): a person who directs adds a set by upload, and an
 * administrator registers a directory as one, so either may read the sets
 * and watch one being hashed. Which sets either is shown is still the
 * database's, by their clearance.
 */
export function requireAnyPermission(permissions: readonly PermissionName[], because?: string): Guard {
  const guard: Guard = async (request, reply) => {
    if (!membersOnly()) return;
    const standing = standingOf(request.auth);
    if (permissions.some((permission) => holdsPermission(standing, permission))) return;
    const said = anyPermissionRefusal(permissions);
    return refuse(reply, 403, {
      error: because ? `${said} ${because}` : said,
      code: "PERMISSION_REQUIRED",
      permission: permissions[0]!,
      any_of: [...permissions],
    });
  };
  anyOfGuard.set(guard, [...permissions]);
  return guard;
}

/**
 * The groups of permissions of which a route's preHandlers ask for any one,
 * in the order they are listed. Empty for a route with no such guard.
 */
export function anyPermissionsRequiredBy(preHandler: unknown): PermissionName[][] {
  const hooks = preHandler === undefined || preHandler === null ? [] : Array.isArray(preHandler) ? preHandler : [preHandler];
  const found: PermissionName[][] = [];
  for (const hook of hooks) {
    if (typeof hook !== "function") continue;
    const group = anyOfGuard.get(hook);
    if (group) found.push([...group]);
  }
  return found;
}

/**
 * The permissions a route's preHandlers ask for, each once, in the order
 * they are listed. Empty for a route no permission guards.
 */
export function permissionsRequiredBy(preHandler: unknown): PermissionName[] {
  const hooks = preHandler === undefined || preHandler === null
    ? []
    : Array.isArray(preHandler)
      ? preHandler
      : [preHandler];
  const found: PermissionName[] = [];
  for (const hook of hooks) {
    if (typeof hook !== "function") continue;
    const permission = permissionOfGuard.get(hook);
    if (permission && !found.includes(permission)) found.push(permission);
  }
  return found;
}
