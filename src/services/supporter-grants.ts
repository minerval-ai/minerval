/**
 * Who holds the permissions that bind on the public graph too
 * (src/permissions.ts, BINDS_IN_BOTH_MODES): support, and operate, which
 * oversees it (docs/support.md, docs/operating.md).
 *
 * On a members-only deployment a request's standing already says, and this
 * module reads it. On the public graph no standing is resolved, so the
 * database is asked: a live grant made to the account itself. Groups and
 * email domains are a members-only deployment's, and a grant to one is not
 * read here.
 */
import { rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import {
  BINDS_IN_BOTH_MODES,
  holdsPermission,
  membersOnly,
  standingOf,
  type PermissionName,
  type Standing,
} from "../permissions.js";
import type { GrantRow } from "./permission-service.js";

type Result<T, C extends string> = { ok: true; value: T } | { ok: false; code: C; message: string };

/** Whether the account holds a live grant of `permission` made to it. */
export async function accountHoldsPermission(accountId: string, permission: PermissionName): Promise<boolean> {
  const rows = await rawQuery(
    `SELECT 1 FROM permission_grants
      WHERE permission = $2 AND account_id = $1 AND removed_at IS NULL
      LIMIT 1`,
    [accountId, permission]
  );
  return rows.length > 0;
}

/** Whether the account holds a live grant of support made to it. */
export function accountHoldsSupport(accountId: string): Promise<boolean> {
  return accountHoldsPermission(accountId, "support");
}

/** Whether a request's caller holds `permission` now, in either mode. */
export async function callerHolds(
  auth: { userId?: string | null; standing?: Standing } | null | undefined,
  permission: PermissionName
): Promise<boolean> {
  if (!auth?.userId) return false;
  if (membersOnly()) return holdsPermission(standingOf(auth), permission);
  return accountHoldsPermission(auth.userId, permission);
}

/** Whether a request's caller may support accounts now. */
export function isSupporter(auth: { userId?: string | null; standing?: Standing } | null | undefined): Promise<boolean> {
  return callerHolds(auth, "support");
}

/**
 * The auth with `publicPermissions` resolved, for deciding which tools an
 * agent is offered on the public graph. Unchanged on a members-only
 * deployment, where the standing says.
 */
export async function withPublicPermissions<A extends { userId?: string | null; publicPermissions?: readonly PermissionName[] }>(
  auth: A
): Promise<A> {
  if (membersOnly() || !auth.userId || auth.publicPermissions !== undefined) return auth;
  // A grant that cannot be read offers none of its tools: the closed side.
  // The routes ask again on every call.
  const rows = await rawQuery<{ permission: PermissionName }>(
    `SELECT DISTINCT permission FROM permission_grants
      WHERE account_id = $1 AND removed_at IS NULL AND permission = ANY($2::text[])`,
    [auth.userId, [...BINDS_IN_BOTH_MODES]]
  ).catch(() => []);
  return { ...auth, publicPermissions: rows.map((r) => r.permission) };
}

export interface SupporterView {
  grant_id: string;
  account_id: string;
  display_name: string;
  granted_via: string;
  granted_at: Date;
}

/** The live grants of `permission` (support, unless named) to accounts, oldest first. */
export async function listSupporters(permission: "support" | "operate" = "support"): Promise<SupporterView[]> {
  return rawQuery<SupporterView>(
    `SELECT g.id AS grant_id, g.account_id, c.display_name, g.granted_via, g.granted_at
       FROM permission_grants g JOIN contributors c ON c.id = g.account_id
      WHERE g.permission = $1 AND g.removed_at IS NULL
      ORDER BY g.granted_at, g.id`,
    [permission]
  );
}

/**
 * Grant support, or operate, to an account named by its sign-in identity:
 * with the operator key (`by` absent), or support by a holder of operate
 * (`by` their account), whom the grant names.
 */
export async function grantSupportByOperator(
  externalId: string,
  opts: { permission?: "support" | "operate"; by?: string } = {}
): Promise<Result<GrantRow, "UNKNOWN_ACCOUNT" | "ALREADY_HELD" | "NOT_A_PERSON">> {
  const permission = opts.permission ?? "support";
  const [account] = await rawQuery<{ id: string; kind: string }>(
    `SELECT id, kind FROM contributors WHERE external_id = $1`,
    [externalId.trim()]
  );
  if (!account) {
    return {
      ok: false,
      code: "UNKNOWN_ACCOUNT",
      message: "No account has that sign-in identity. The person signs in once first, which creates the account.",
    };
  }
  if (account.kind !== "person") {
    return { ok: false, code: "NOT_A_PERSON", message: "This is granted to a person, not an organization or the platform." };
  }
  const { grantPermission } = await import("./permission-service.js");
  const granted = await grantPermission({
    permission,
    accountId: account.id,
    grantedBy: opts.by ?? null,
    via: opts.by ? "administrator" : "operator",
  });
  if (!granted.ok) {
    return { ok: false, code: "ALREADY_HELD", message: `That account already holds the permission to ${permission === "support" ? "support accounts" : "operate"}.` };
  }
  return granted;
}

/** The operator key removes a grant of support. The row stays, marked removed. */
/**
 * Remove a grant of support, or of operate: with the operator key (`by`
 * absent), or a grant of support by a holder of operate (`by`). The row
 * stays, marked removed.
 */
export async function removeSupportByOperator(
  grantId: string,
  opts: { permission?: "support" | "operate"; by?: string } = {}
): Promise<Result<GrantRow, "NOT_FOUND" | "ALREADY_REMOVED">> {
  const permission = opts.permission ?? "support";
  const none = `No grant of ${permission} has that id.`;
  if (!/^[0-9a-f-]{36}$/i.test(grantId)) return { ok: false, code: "NOT_FOUND", message: none };
  return withSystemClearance(
    "Removing a grant is written on the owner's connection. The route has checked the operator key, or the permission to operate.",
    async () => {
      const [grant] = await rawQuery<GrantRow>(
        `SELECT * FROM permission_grants WHERE id = $1 AND permission = $2`,
        [grantId, permission]
      );
      if (!grant) return { ok: false as const, code: "NOT_FOUND" as const, message: none };
      if (grant.removed_at) return { ok: false as const, code: "ALREADY_REMOVED" as const, message: "That grant was already removed." };
      const [removed] = await rawQuery<GrantRow>(
        `UPDATE permission_grants SET removed_at = now(), removed_by = $2 WHERE id = $1 AND removed_at IS NULL RETURNING *`,
        [grantId, opts.by ?? null]
      );
      return { ok: true as const, value: removed! };
    }
  );
}
