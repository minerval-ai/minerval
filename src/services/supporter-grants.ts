/**
 * Who holds the permission to support accounts (src/permissions.ts), on the
 * public graph as well as a members-only deployment (docs/support.md).
 *
 * On a members-only deployment a request's standing already says, and this
 * module reads it. On the public graph no standing is resolved, so the
 * database is asked: a live grant of `support` made to the account itself.
 * Groups and email domains are a members-only deployment's, and a grant to
 * one is not read here.
 */
import { rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { holdsPermission, membersOnly, standingOf, type Standing } from "../permissions.js";
import type { GrantRow } from "./permission-service.js";

type Result<T, C extends string> = { ok: true; value: T } | { ok: false; code: C; message: string };

/** Whether the account holds a live grant of support made to it. */
export async function accountHoldsSupport(accountId: string): Promise<boolean> {
  const rows = await rawQuery(
    `SELECT 1 FROM permission_grants
      WHERE permission = 'support' AND account_id = $1 AND removed_at IS NULL
      LIMIT 1`,
    [accountId]
  );
  return rows.length > 0;
}

/** Whether a request's caller may support accounts now. */
export async function isSupporter(auth: { userId?: string | null; standing?: Standing } | null | undefined): Promise<boolean> {
  if (!auth?.userId) return false;
  if (membersOnly()) return holdsPermission(standingOf(auth), "support");
  return accountHoldsSupport(auth.userId);
}

/**
 * The auth with `supporter` resolved, for deciding which tools an agent is
 * offered on the public graph. Unchanged on a members-only deployment, where
 * the standing says.
 */
export async function withSupport<A extends { userId?: string | null; supporter?: boolean }>(auth: A): Promise<A> {
  if (membersOnly() || !auth.userId || auth.supporter !== undefined) return auth;
  // A grant that cannot be read offers no support tools: the closed side. The
  // routes ask again on every call.
  const supporter = await accountHoldsSupport(auth.userId).catch(() => false);
  return { ...auth, supporter };
}

export interface SupporterView {
  grant_id: string;
  account_id: string;
  display_name: string;
  granted_via: string;
  granted_at: Date;
}

/** The live grants of support to accounts, oldest first. */
export async function listSupporters(): Promise<SupporterView[]> {
  return rawQuery<SupporterView>(
    `SELECT g.id AS grant_id, g.account_id, c.display_name, g.granted_via, g.granted_at
       FROM permission_grants g JOIN contributors c ON c.id = g.account_id
      WHERE g.permission = 'support' AND g.removed_at IS NULL
      ORDER BY g.granted_at, g.id`
  );
}

/** The operator key grants support to an account named by its sign-in identity. */
export async function grantSupportByOperator(
  externalId: string
): Promise<Result<GrantRow, "UNKNOWN_ACCOUNT" | "ALREADY_HELD" | "NOT_A_PERSON">> {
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
    return { ok: false, code: "NOT_A_PERSON", message: "Support is granted to a person, not an organization or the platform." };
  }
  const { grantPermission } = await import("./permission-service.js");
  const granted = await grantPermission({ permission: "support", accountId: account.id, grantedBy: null, via: "operator" });
  if (!granted.ok) {
    return { ok: false, code: "ALREADY_HELD", message: "That account already holds the permission to support accounts." };
  }
  return granted;
}

/** The operator key removes a grant of support. The row stays, marked removed. */
export async function removeSupportByOperator(
  grantId: string
): Promise<Result<GrantRow, "NOT_FOUND" | "ALREADY_REMOVED">> {
  if (!/^[0-9a-f-]{36}$/i.test(grantId)) return { ok: false, code: "NOT_FOUND", message: "No grant of support has that id." };
  return withSystemClearance(
    "Removing a grant is written on the owner's connection. The route has checked the operator key.",
    async () => {
      const [grant] = await rawQuery<GrantRow>(
        `SELECT * FROM permission_grants WHERE id = $1 AND permission = 'support'`,
        [grantId]
      );
      if (!grant) return { ok: false as const, code: "NOT_FOUND" as const, message: "No grant of support has that id." };
      if (grant.removed_at) return { ok: false as const, code: "ALREADY_REMOVED" as const, message: "That grant was already removed." };
      const [removed] = await rawQuery<GrantRow>(
        `UPDATE permission_grants SET removed_at = now() WHERE id = $1 AND removed_at IS NULL RETURNING *`,
        [grantId]
      );
      return { ok: true as const, value: removed! };
    }
  );
}
