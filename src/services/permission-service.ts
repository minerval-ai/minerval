/**
 * Permission grants, and the standing they add up to (src/permissions.ts).
 *
 * `permission_grants` is state and log in one: a row is a grant, the same
 * row later records its removal, and no row is ever deleted or rewritten.
 * Everything here is used only by a members-only deployment. On the public
 * graph the tables are empty and nothing calls this.
 */
import { rawQuery, withTransaction, type TxQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { loadConfig } from "../config.js";
import { PUBLIC_LABEL, baseLabel, openLabels, memberLabels } from "../labels.js";
import { microUsdToOwls } from "./owl.js";
import {
  PERMISSION_DEFINITIONS,
  PERMISSIONS,
  PUBLIC_STANDING,
  isPermissionName,
  membersOnly,
  type HeldGrant,
  type PermissionName,
  type Standing,
} from "../permissions.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = "23505";

/**
 * Serializes the two decisions that count administrators: establishing the
 * first one, and removing one. Both read "how many are there" and then
 * write, so they take this lock for their transaction.
 */
const ADMINISTRATOR_LOCK = `SELECT pg_advisory_xact_lock(hashtext('minerval:administrators'))`;

function sqlState(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code ?? e?.cause?.code;
}

// ---- standing ---------------------------------------------------------------

/**
 * Every label readable from `labels`: the labels themselves, and each label
 * one of them reads, followed through label_reads to the end. What anyone
 * may read (openLabels) is always in the answer. Sorted.
 *
 * The answer is the database's (minerval_labels_readable_from), which is
 * also what a run's label is turned into a clearance with
 * (db/clearance.ts): one definition of what a label reads, for people and
 * for runs.
 */
export async function labelsReadableFrom(labels: readonly string[]): Promise<string[]> {
  const start = [...new Set([...openLabels(), ...labels])];
  if (start.length === 1) return start;
  const [row] = await rawQuery<{ labels: string[] }>(
    `SELECT minerval_labels_readable_from($1::text[]) AS labels`,
    [start]
  );
  return [...new Set(row?.labels ?? start)].sort();
}

/**
 * What an account may do and read now: the live grants made to it, the live
 * grants made to a group its latest sign-in carried or to the verified email
 * domain it carried (while that sign-in still vouches for them), and the
 * clearance the reading grants add up to. An account with no live grant gets
 * the public standing.
 */
export async function resolveStanding(accountId: string): Promise<Standing> {
  const validHours = loadConfig().signInValidHours ?? 12;
  const groups = (
    await rawQuery<{ group_name: string }>(
      `SELECT group_name FROM account_groups
        WHERE account_id = $1
          AND asserted_at > now() - ($2::double precision * interval '1 hour')
        ORDER BY group_name`,
      [accountId, validHours]
    )
  ).map((r) => r.group_name);
  const [domainRow] = await rawQuery<{ email_domain: string }>(
    `SELECT email_domain FROM account_email_domains
      WHERE account_id = $1
        AND asserted_at > now() - ($2::double precision * interval '1 hour')`,
    [accountId, validHours]
  );
  const emailDomain = domainRow?.email_domain ?? null;

  const rows = await rawQuery<{
    permission: string;
    label: string | null;
    party_id: string | null;
    group_name: string | null;
    email_domain: string | null;
  }>(
    `SELECT permission, label, party_id, group_name, email_domain
       FROM permission_grants
      WHERE removed_at IS NULL
        AND (account_id = $1 OR group_name = ANY($2::text[]) OR email_domain = $3)
      ORDER BY granted_at, id`,
    [accountId, groups, emailDomain]
  );
  const held: HeldGrant[] = rows
    .filter((r) => isPermissionName(r.permission))
    .map((r) => ({
      permission: r.permission as PermissionName,
      label: r.label,
      partyId: r.party_id,
      group: r.group_name,
      emailDomain: r.email_domain,
    }));
  // What the account reads in private graphs with no grant: its own graph,
  // and the base label of each organization's graph it is a member of
  // (private-graph-service.ts). Held as grants at those labels, so every
  // check of a reading permission at a label answers for them as well.
  const { graphsOf, graphsOfLabels, labelsReadWithoutAGrant } = await import("./private-graph-service.js");
  const ownGraphLabels = await labelsReadWithoutAGrant(accountId);
  const inGraph = await graphsOfLabels(held.filter((g) => g.label).map((g) => g.label!));
  // A member of the deployment is someone its administrators granted
  // something: a grant at a private graph's label is its administrator's,
  // and makes nobody a member of the deployment.
  const member = held.some((g) => !g.label || !inGraph.has(g.label));
  const grants: HeldGrant[] = [
    ...held,
    ...ownGraphLabels.flatMap((label) =>
      (["read", "read_sources"] as const)
        .filter((permission) => !held.some((g) => g.permission === permission && g.label === label))
        .map((permission) => ({ permission, label, partyId: null, group: null, emailDomain: null }))
    ),
  ];
  const graphs = (await graphsOf(accountId)).map((g) => ({ id: g.id, administers: g.administers }));
  if (grants.length === 0) return { ...PUBLIC_STANDING, groups, emailDomain };

  const readAt = grants.filter((g) => g.permission === "read" && g.label).map((g) => g.label!);
  const rawAt = grants
    .filter((g) => g.permission === "read_sources" && g.label)
    .map((g) => g.label!);
  return {
    member,
    grants,
    graphs,
    // Every member reads the base label and opens its sources with no
    // grant; an account that is not one reads what any account here does.
    clearance: await labelsReadableFrom([...(member ? [baseLabel()] : memberLabels()), ...readAt]),
    rawSourceLabels: [...new Set([...memberLabels(), ...rawAt])].sort(),
    groups,
    emailDomain,
  };
}

// ---- sign-in ----------------------------------------------------------------

/** Group names as stored: trimmed, non-empty, each once. */
export function cleanGroupNames(groups: readonly unknown[]): string[] {
  const names = groups
    .filter((g): g is string => typeof g === "string")
    .map((g) => g.trim())
    .filter((g) => g.length > 0);
  return [...new Set(names)];
}

/**
 * Replace the groups an account's sign-in carried. Called at each sign-in
 * that names groups, with all of them: a group the sign-in no longer
 * carries is gone, and each one it does carry is vouched for as of now.
 */
export async function recordSignInGroups(accountId: string, groups: readonly unknown[]): Promise<string[]> {
  const names = cleanGroupNames(groups);
  // The tables that say what a clearance is (the grants, these groups, the
  // labels) can be read on a connection held to a clearance and written
  // only on the owner's (db/clearance.ts): a connection that reads `public`
  // alone must not be able to widen what anyone reads.
  await withSystemClearance(
    "The groups a verified sign-in carried decide what the account may read, so they are written on the owner's connection.",
    () =>
      withTransaction(async (tx) => {
        await tx.query(`DELETE FROM account_groups WHERE account_id = $1`, [accountId]);
        if (names.length > 0) {
          await tx.query(
            `INSERT INTO account_groups (account_id, group_name)
             SELECT $1, unnest($2::text[])`,
            [accountId, names]
          );
        }
      })
  );
  return names;
}

/**
 * An email domain as stored and matched: trimmed, lower case, with no
 * leading "@". Null for anything that is not a plain DNS name of at least
 * two labels: a domain grant is matched exactly, so a typo must be refused
 * where it is made rather than match nobody in silence.
 */
export function cleanEmailDomain(domain: unknown): string | null {
  if (typeof domain !== "string") return null;
  const d = domain.trim().toLowerCase().replace(/^@/, "");
  if (d.length > 253) return null;
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(d) ? d : null;
}

/**
 * Replace the verified email domain an account's sign-in carried. Called at
 * each sign-in the web tier reports a domain for, with the domain or null:
 * a sign-in that vouched for none removes the last one's.
 */
export async function recordSignInEmailDomain(accountId: string, domain: string | null): Promise<string | null> {
  const clean = cleanEmailDomain(domain);
  await withSystemClearance(
    "The email domain a verified sign-in carried decides what the account may read, so it is written on the owner's connection.",
    () =>
      withTransaction(async (tx) => {
        await tx.query(`DELETE FROM account_email_domains WHERE account_id = $1`, [accountId]);
        if (clean !== null) {
          await tx.query(
            `INSERT INTO account_email_domains (account_id, email_domain) VALUES ($1, $2)`,
            [accountId, clean]
          );
        }
      })
  );
  return clean;
}

/** The email domains a live grant is made to, each once, sorted. */
export async function grantedEmailDomains(): Promise<string[]> {
  const rows = await rawQuery<{ email_domain: string }>(
    `SELECT DISTINCT email_domain FROM permission_grants
      WHERE removed_at IS NULL AND email_domain IS NOT NULL
      ORDER BY email_domain`
  );
  return rows.map((r) => r.email_domain);
}

/**
 * Establish the deployment's first administrator, if this sign-in is the one
 * the FIRST_ADMINISTRATOR setting names and the deployment has never had an
 * administrator.
 *
 * The setting is used once. "Never had" counts removed grants too, so once
 * any administrator has existed the setting does nothing, whatever it says:
 * a person the administrators later removed cannot come back by signing in
 * again, and a stale setting grants no one anything. The way back in for a
 * deployment that has lost its administrators is the operator key
 * (grantAdministratorByOperator).
 *
 * The plan's rule is that the person who sets a deployment up holds every
 * permission and hands them out, so the grant is all of them: the three
 * with no scope, the two reading permissions at each label that exists
 * besides `public`, and release for each party that exists. Each is a row
 * marked as granted by the setting. Returns whether it granted.
 *
 * The organization itself is a party from this moment: the row is made here
 * if the deployment has none, under a placeholder name an administrator
 * replaces (party-service.ts, addParty). A part of a page that rests on no
 * outside party's material is the organization's to release
 * (services/release-service.ts), so without this row and the grant for it
 * nobody could release anything until an administrator had thought to add
 * both.
 */
export const OWN_ORGANIZATION_SETUP_NAME = "This organization";

export async function establishFirstAdministrator(account: {
  id: string;
  externalId: string | null;
}): Promise<boolean> {
  const config = loadConfig();
  if (!membersOnly(config)) return false;
  const named = config.firstAdministrator ?? "";
  if (!named || !account.externalId || named !== account.externalId) return false;

  return withSystemClearance(
    "The first administrator's grants say what that account may read, so they are written on the owner's connection.",
    () => establish(account)
  );
}

function establish(account: { id: string; externalId: string | null }): Promise<boolean> {
  return withTransaction((tx) => establishAsFirstAdministrator(tx, account));
}

/**
 * Grant the account every permission, inside the caller's transaction, if
 * the deployment has never had an administrator. Returns whether it
 * granted. The caller has decided that this account is the one: the
 * FIRST_ADMINISTRATOR setting named it, or it gave the code the API printed
 * (services/first-administrator-code.ts). Either way the grants are marked
 * as made for the first administrator, and the caller is on the owner's
 * connection.
 */
export async function establishAsFirstAdministrator(
  tx: TxQuery,
  account: { id: string; externalId: string | null }
): Promise<boolean> {
  {
    await tx.query(ADMINISTRATOR_LOCK);
    const ever = await tx.query(
      `SELECT 1 FROM permission_grants WHERE permission = 'administer' LIMIT 1`
    );
    if (ever.length > 0) return false;

    const insert = (permission: PermissionName, label: string | null, partyId: string | null) =>
      tx.query(
        `INSERT INTO permission_grants (permission, account_id, label, party_id, granted_via)
         VALUES ($1, $2, $3, $4, 'first_administrator')`,
        [permission, account.id, label, partyId]
      );
    for (const permission of PERMISSIONS) {
      if (PERMISSION_DEFINITIONS[permission].scope === "none") await insert(permission, null, null);
    }
    const labels = await tx.query<{ name: string }>(
      `SELECT name FROM labels WHERE name <> $1 AND graph_id IS NULL ORDER BY name`,
      [PUBLIC_LABEL]
    );
    for (const { name } of labels) {
      await insert("read", name, null);
      await insert("read_sources", name, null);
    }
    const [own] = await tx.query<{ id: string }>(`SELECT id FROM parties WHERE is_own_organization`);
    if (!own) {
      const [made] = await tx.query<{ id: string }>(
        `INSERT INTO parties (name, is_own_organization) VALUES ($1, true) RETURNING id`,
        [OWN_ORGANIZATION_SETUP_NAME]
      );
      await logAdministrativeEvent(tx, "party_added", account.id, { party_id: made!.id });
    }
    const parties = await tx.query<{ id: string }>(`SELECT id FROM parties ORDER BY created_at, id`);
    for (const { id } of parties) await insert("consent", null, id);
    return true;
  }
}

// ---- granting and removing --------------------------------------------------

export type GrantFailure =
  | "INVALID_PERMISSION"
  | "INVALID_SUBJECT"
  | "INVALID_EMAIL_DOMAIN"
  | "UNKNOWN_ACCOUNT"
  | "INVALID_SCOPE"
  | "UNKNOWN_LABEL"
  | "UNKNOWN_PARTY"
  | "ALREADY_HELD";

export interface GrantInput {
  permission: string;
  /** Exactly one of accountId, groupName and emailDomain. */
  accountId?: string | null;
  groupName?: string | null;
  emailDomain?: string | null;
  label?: string | null;
  partyId?: string | null;
  /** The administrator granting; null when the operator key grants. */
  grantedBy: string | null;
  via: "administrator" | "operator" | "graph_administrator";
  /**
   * The private graph the grant is made in, by one of its administrators
   * (via "graph_administrator"); absent for a grant in the deployment
   * itself. A graph's administrator grants reading at the graph's labels,
   * to an account; a deployment's administrator grants at the deployment's.
   */
  graphId?: string | null;
}

export interface GrantRow {
  id: string;
  permission: PermissionName;
  account_id: string | null;
  group_name: string | null;
  email_domain: string | null;
  label: string | null;
  party_id: string | null;
  granted_by: string | null;
  granted_via: string;
  granted_at: Date;
  removed_by: string | null;
  removed_at: Date | null;
}

type Result<T, C extends string> = { ok: true; value: T } | { ok: false; code: C; message: string };

function fail<C extends string>(code: C, message: string): { ok: false; code: C; message: string } {
  return { ok: false, code, message };
}

/**
 * Grant one permission to one account, one group or one email domain. Granting what the
 * subject already holds at that scope is refused: a grant is one row, and a
 * second would have to be removed twice.
 */
export async function grantPermission(input: GrantInput): Promise<Result<GrantRow, GrantFailure>> {
  if (!isPermissionName(input.permission)) {
    return fail(
      "INVALID_PERMISSION",
      `"${input.permission}" is not a permission. The permissions are: ${PERMISSIONS.join(", ")}.`
    );
  }
  const permission = input.permission;
  const accountId = input.accountId?.trim() || null;
  const groupName = input.groupName?.trim() || null;
  const rawDomain = input.emailDomain?.trim() || null;
  if ([accountId, groupName, rawDomain].filter((x) => x !== null).length !== 1) {
    return fail(
      "INVALID_SUBJECT",
      "A grant is made to one account (account_id), one group (group) or one email domain (email_domain), and to only one of them."
    );
  }
  const emailDomain = rawDomain === null ? null : cleanEmailDomain(rawDomain);
  if (rawDomain !== null && emailDomain === null) {
    return fail(
      "INVALID_EMAIL_DOMAIN",
      `"${rawDomain}" is not an email domain. Give the part after the @, such as example.com; it is matched exactly, so it does not cover its subdomains.`
    );
  }
  if (accountId !== null) {
    if (!UUID_RE.test(accountId)) return fail("UNKNOWN_ACCOUNT", "No account has that id.");
    const found = await rawQuery(`SELECT 1 FROM contributors WHERE id = $1`, [accountId]);
    if (found.length === 0) {
      return fail(
        "UNKNOWN_ACCOUNT",
        "No account has that id. An account exists once its person has signed in; a group can be granted before anyone in it has."
      );
    }
  }

  const graphId = input.graphId ?? null;
  if ((graphId !== null) !== (input.via === "graph_administrator")) {
    return fail("INVALID_SCOPE", "A grant in a private graph is made by one of its administrators, and no other grant is.");
  }
  const scope = PERMISSION_DEFINITIONS[permission].scope;
  if (graphId !== null && (scope !== "label" || accountId === null)) {
    return fail(
      "INVALID_SCOPE",
      "In a private graph the permissions granted are to read a label (read) and to open its sources (read_sources), and each is granted to one account."
    );
  }
  let label = input.label?.trim() || null;
  const partyId = input.partyId?.trim() || null;
  if (scope === "label") {
    if (!label || partyId) {
      return fail("INVALID_SCOPE", `The permission to ${PERMISSION_DEFINITIONS[permission].phrase} is granted at one label (label), and for no party.`);
    }
    // A label of another graph is no label here: a deployment's
    // administrator is told the same of a private graph's label as of a
    // name nobody defined.
    const found = await rawQuery<{ name: string }>(
      graphId === null
        ? `SELECT name FROM labels WHERE name = $1 AND graph_id IS NULL`
        : `SELECT name FROM labels WHERE graph_id = $2 AND (name = $1 OR local_name = $1)`,
      graphId === null ? [label] : [label, graphId]
    );
    if (found.length === 0) {
      return fail("UNKNOWN_LABEL", `${graphId === null ? "This deployment defines" : "This graph has"} no label named "${label}".`);
    }
    label = found[0]!.name;
  } else if (scope === "party") {
    if (!partyId || label) {
      return fail("INVALID_SCOPE", `The permission to ${PERMISSION_DEFINITIONS[permission].phrase} is granted for one party (party_id), and at no label.`);
    }
    const found = UUID_RE.test(partyId)
      ? // A private graph's own party is no party here: who consents for it is who administers the graph.
        await rawQuery(`SELECT 1 FROM parties WHERE id = $1 AND graph_id IS NULL`, [partyId])
      : [];
    if (found.length === 0) return fail("UNKNOWN_PARTY", "No party has that id.");
  } else if (label || partyId) {
    return fail("INVALID_SCOPE", `The permission to ${PERMISSION_DEFINITIONS[permission].phrase} has no scope: it takes no label and no party.`);
  }

  try {
    const [row] = await withSystemClearance(
      "A grant says who may read a label, so it is written on the owner's connection. The caller has checked that the actor may administer.",
      () =>
        rawQuery<GrantRow>(
          `INSERT INTO permission_grants
             (permission, account_id, group_name, email_domain, label, party_id, granted_by, granted_via)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [permission, accountId, groupName, emailDomain, label, partyId, input.grantedBy, input.via]
        )
    );
    return { ok: true, value: row! };
  } catch (err) {
    if (sqlState(err) === UNIQUE_VIOLATION) {
      return fail("ALREADY_HELD", "That subject already holds this permission at this scope.");
    }
    throw err;
  }
}

export type RemoveFailure = "NOT_FOUND" | "ALREADY_REMOVED" | "LAST_ADMINISTRATOR";

/**
 * Remove a grant: the row stays, marked with who removed it and when. The
 * last live grant of the permission to administer cannot be removed, since
 * nobody could then grant anything, that one included.
 */
export async function removeGrant(input: {
  grantId: string;
  removedBy: string;
  /** The private graph whose administrator removes it; absent for the deployment's own grants. */
  graphId?: string | null;
}): Promise<Result<GrantRow, RemoveFailure>> {
  if (!UUID_RE.test(input.grantId)) return fail("NOT_FOUND", "No grant has that id.");
  return withSystemClearance(
    "Removing a grant changes who may read a label, so it is written on the owner's connection. The caller has checked that the actor may administer.",
    () => remove(input)
  );
}

function remove(input: { grantId: string; removedBy: string; graphId?: string | null }): Promise<Result<GrantRow, RemoveFailure>> {
  return withTransaction(async (tx): Promise<Result<GrantRow, RemoveFailure>> => {
    await tx.query(ADMINISTRATOR_LOCK);
    const [grant] = await tx.query<GrantRow>(
      `SELECT * FROM permission_grants WHERE id = $1 FOR UPDATE`,
      [input.grantId]
    );
    if (!grant) return fail("NOT_FOUND", "No grant has that id.");
    // A grant is removed by the administrators of what it was made in.
    const [scope] = grant.label
      ? await tx.query<{ graph_id: string | null }>(`SELECT graph_id FROM labels WHERE name = $1`, [grant.label])
      : [];
    if ((scope?.graph_id ?? null) !== (input.graphId ?? null)) return fail("NOT_FOUND", "No grant has that id.");
    if (grant.removed_at) return fail("ALREADY_REMOVED", "That grant was already removed.");
    if (grant.permission === "administer") {
      const [{ live } = { live: 0 }] = await tx.query<{ live: number }>(
        `SELECT count(*)::int AS live FROM permission_grants
          WHERE permission = 'administer' AND removed_at IS NULL`
      );
      if (live <= 1) {
        return fail(
          "LAST_ADMINISTRATOR",
          "This is the deployment's only grant of the permission to administer. Grant it to " +
            "another account or group first: with none left, nobody could grant anything."
        );
      }
    }
    const [removed] = await tx.query<GrantRow>(
      `UPDATE permission_grants SET removed_by = $2, removed_at = now()
        WHERE id = $1 RETURNING *`,
      [input.grantId, input.removedBy]
    );
    return { ok: true, value: removed! };
  });
}

/**
 * The operator key's way back in: grant the permission to administer to an
 * account, named by its sign-in identity. For a deployment whose
 * administrators can no longer sign in, or whose only grant went to a group
 * nobody is in. The grant is a row like any other, marked as made with the
 * operator key.
 */
export async function grantAdministratorByOperator(
  externalId: string
): Promise<Result<GrantRow, GrantFailure>> {
  const [account] = await rawQuery<{ id: string }>(
    `SELECT id FROM contributors WHERE external_id = $1`,
    [externalId.trim()]
  );
  if (!account) {
    return fail(
      "UNKNOWN_ACCOUNT",
      "No account has that sign-in identity. The person signs in once first, which creates the account."
    );
  }
  return grantPermission({
    permission: "administer",
    accountId: account.id,
    grantedBy: null,
    via: "operator",
  });
}

// ---- reading ----------------------------------------------------------------

/** A grant as the routes serve it, with the names an administrator needs to read it. */
export interface GrantView {
  id: string;
  permission: PermissionName;
  account: { id: string; display_name: string; external_id: string | null; email: string | null } | null;
  group: string | null;
  email_domain: string | null;
  label: string | null;
  party: { id: string; name: string } | null;
  granted_by: { id: string; display_name: string } | null;
  granted_via: string;
  granted_at: string;
  removed_by: { id: string; display_name: string } | null;
  removed_at: string | null;
}

interface GrantJoinRow extends GrantRow {
  account_name: string | null;
  account_external_id: string | null;
  account_email: string | null;
  party_name: string | null;
  granted_by_name: string | null;
  removed_by_name: string | null;
}

const GRANT_JOIN = `
  SELECT g.*, a.display_name AS account_name, a.external_id AS account_external_id,
         a.email AS account_email, p.name AS party_name,
         gb.display_name AS granted_by_name, rb.display_name AS removed_by_name
    FROM permission_grants g
    LEFT JOIN contributors a ON a.id = g.account_id
    LEFT JOIN parties p ON p.id = g.party_id
    LEFT JOIN contributors gb ON gb.id = g.granted_by
    LEFT JOIN contributors rb ON rb.id = g.removed_by
    LEFT JOIN labels gl ON gl.name = g.label`;

function grantView(r: GrantJoinRow): GrantView {
  return {
    id: r.id,
    permission: r.permission,
    account: r.account_id
      ? {
          id: r.account_id,
          display_name: r.account_name ?? "",
          external_id: r.account_external_id,
          email: r.account_email,
        }
      : null,
    group: r.group_name,
    email_domain: r.email_domain,
    label: r.label,
    party: r.party_id ? { id: r.party_id, name: r.party_name ?? "" } : null,
    granted_by: r.granted_by ? { id: r.granted_by, display_name: r.granted_by_name ?? "" } : null,
    granted_via: r.granted_via,
    granted_at: r.granted_at.toISOString(),
    removed_by: r.removed_by ? { id: r.removed_by, display_name: r.removed_by_name ?? "" } : null,
    removed_at: r.removed_at ? r.removed_at.toISOString() : null,
  };
}

/**
 * One grant in full, for the answer to a grant or a removal: one of the
 * deployment's own, or with `graphId` one made in that private graph.
 */
export async function getGrant(id: string, graphId: string | null = null): Promise<GrantView | null> {
  const [row] = await rawQuery<GrantJoinRow>(`${GRANT_JOIN} WHERE g.id = $1 AND gl.graph_id IS NOT DISTINCT FROM $2::uuid`, [id, graphId]);
  return row ? grantView(row) : null;
}

/**
 * Every live grant, oldest first: who holds what now. The deployment's own,
 * or with `graphId` those made in that private graph, which are its
 * administrators' to read and no one else's.
 */
export async function listLiveGrants(graphId: string | null = null): Promise<GrantView[]> {
  const rows = await rawQuery<GrantJoinRow>(
    `${GRANT_JOIN} WHERE g.removed_at IS NULL AND gl.graph_id IS NOT DISTINCT FROM $1::uuid ORDER BY g.granted_at, g.id`,
    [graphId]
  );
  return rows.map(grantView);
}

/** An account as an administrator sees it: who it is, its groups, and what was granted to it directly. */
export interface AccountView {
  id: string;
  display_name: string;
  external_id: string | null;
  email: string | null;
  last_active_at: string;
  /** Each group the latest sign-in carried, and whether that sign-in still vouches for it. */
  groups: Array<{ name: string; asserted_at: string; current: boolean }>;
  /** The verified email domain the latest sign-in carried, if any, and whether that sign-in still vouches for it. */
  email_domain: { name: string; asserted_at: string; current: boolean } | null;
  grants: Array<{ id: string; permission: PermissionName; label: string | null; party_id: string | null }>;
}

export async function listAccounts(input: { q?: string; limit?: number } = {}): Promise<AccountView[]> {
  const validHours = loadConfig().signInValidHours ?? 12;
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 200)), 1000);
  const q = input.q?.trim() ?? "";
  const rows = await rawQuery<{
    id: string;
    display_name: string;
    external_id: string | null;
    email: string | null;
    last_active_at: Date;
    groups: Array<{ name: string; asserted_at: string; current: boolean }> | null;
    email_domain: { name: string; asserted_at: string; current: boolean } | null;
    grants: AccountView["grants"] | null;
  }>(
    `SELECT c.id, c.display_name, c.external_id, c.email, c.last_active_at,
            (SELECT json_agg(json_build_object(
                      'name', ag.group_name,
                      'asserted_at', ag.asserted_at,
                      'current', ag.asserted_at > now() - ($3::double precision * interval '1 hour'))
                    ORDER BY ag.group_name)
               FROM account_groups ag WHERE ag.account_id = c.id) AS groups,
            (SELECT json_build_object(
                      'name', ad.email_domain,
                      'asserted_at', ad.asserted_at,
                      'current', ad.asserted_at > now() - ($3::double precision * interval '1 hour'))
               FROM account_email_domains ad WHERE ad.account_id = c.id) AS email_domain,
            (SELECT json_agg(json_build_object(
                      'id', g.id, 'permission', g.permission,
                      'label', g.label, 'party_id', g.party_id)
                    ORDER BY g.granted_at, g.id)
               FROM permission_grants g
               LEFT JOIN labels gl ON gl.name = g.label
              WHERE g.account_id = c.id AND g.removed_at IS NULL AND gl.graph_id IS NULL) AS grants
       FROM contributors c
      WHERE $1 = ''
         OR c.display_name ILIKE '%' || $1 || '%'
         OR c.email ILIKE '%' || $1 || '%'
         OR c.external_id ILIKE '%' || $1 || '%'
      ORDER BY c.last_active_at DESC, c.id
      LIMIT $2`,
    [q, limit, validHours]
  );
  return rows.map((r) => ({
    id: r.id,
    display_name: r.display_name,
    external_id: r.external_id,
    email: r.email,
    last_active_at: r.last_active_at.toISOString(),
    groups: (r.groups ?? []).map((g) => ({
      name: g.name,
      asserted_at: new Date(g.asserted_at).toISOString(),
      current: g.current,
    })),
    email_domain: r.email_domain
      ? {
          name: r.email_domain.name,
          asserted_at: new Date(r.email_domain.asserted_at).toISOString(),
          current: r.email_domain.current,
        }
      : null,
    grants: r.grants ?? [],
  }));
}

// ---- the log ----------------------------------------------------------------

/**
 * One entry of the log every member may read: a grant, a removal, or
 * another administrative act. People appear by display name only.
 *
 * A scope's name is withheld from a reader who is not entitled to it, and
 * the entry says so: a label the reader is not cleared for, and a party
 * that is neither the organization itself nor one the reader holds consent
 * for. A deployment may hold material from parties who are not to learn of
 * each other, and label and party names can say who they are. A connection
 * is named, with its tools, only to a reader cleared for its label, for the
 * same reason, and so is a file set. That an act happened, who did it, to
 * whom, and when, is never withheld.
 */
/** The administrative acts logged besides grants (administrative_events.action). */
export type AdministrativeAction =
  // A standing choice about what leaves the deployment with nobody acting
  // was set or changed. Those choices are now settings of the gate to
  // outside (gate-settings-service.ts); the value stays for the rows that
  // were logged under it.
  | "standing_choice_set"
  | "label_defined"
  | "label_read_added"
  | "label_read_removed"
  | "label_face_shown"
  | "label_face_withdrawn"
  // A members-only deployment's `public` was split into the public graph's
  // label, the published label and the base label (services/label-split.ts).
  // It happens once, at start, and no person does it.
  | "labels_split"
  // Which model providers and outside services may be sent a label's text
  // was chosen (provider-clearance-service.ts).
  | "provider_clearance_set"
  | "party_added"
  // The organization's own party, made at setup under a placeholder name, was given its name.
  | "own_organization_named"
  | "source_party_set"
  // Connections (src/connections.ts, services/connection-service.ts).
  | "connection_added"
  | "connection_changed"
  | "connection_tools_offered"
  | "connection_tool_withdrawn"
  // A tool was granted to write, with the administrator's reason; a write
  // grant was revoked; whether a granted tool's calls wait for an
  // administrator, or what a tool's call costs a run, was changed.
  | "connection_tool_write_granted"
  | "connection_tool_write_revoked"
  | "connection_tool_terms_changed"
  // File sets (src/file-sets.ts, services/file-set-service.ts). These are
  // acts of a person who directs the graph, logged with the administrative
  // ones because they change what agents may read.
  | "file_set_added"
  | "file_set_closed"
  | "file_set_changed"
  // In a deployment that creates its own owls: an administrator created
  // owls into an account's balance or a mandate's budget
  // (owl-creation-service.ts).
  | "owls_created"
  // An administrator set up the General mandate
  // (standing-mandates.ts).
  | "standing_mandate_created"
  // Following the public graph from the app (services/mirror-following.ts):
  // started, paused, checked now, and a feed key accepted.
  | "mirror_followed"
  | "mirror_paused"
  | "mirror_check_requested"
  | "mirror_feed_key_accepted"
  // The deployment's settings (services/settings-service.ts; docs/settings.md):
  // one was set or returned to its default, and the API was asked to start again.
  | "setting_changed"
  | "setting_reset"
  | "restart_requested"
  // A party was given another name (party-service.ts).
  | "party_renamed"
  // An operator step of a release was marked done (services/product-release-service.ts).
  | "release_step_done";

/**
 * The kinds of act the log is filtered by (`type` on GET /permissions/log),
 * each entry's own `type`. One place says which event is which kind: the
 * Activity log page shows the API's word, and a new event is given a kind
 * here or the compiler says so.
 */
export const LOG_TYPES = ["access", "labels", "parties", "connections", "owls", "providers", "mandates", "file_sets", "mirror", "settings", "other"] as const;
export type LogType = (typeof LOG_TYPES)[number];

export const LOG_TYPE_OF: Record<"granted" | "removed" | AdministrativeAction, LogType> = {
  granted: "access",
  removed: "access",
  // Now a setting of the gate to outside; the rows logged under it stay.
  standing_choice_set: "other",
  label_defined: "labels",
  label_read_added: "labels",
  label_read_removed: "labels",
  label_face_shown: "labels",
  label_face_withdrawn: "labels",
  labels_split: "labels",
  provider_clearance_set: "providers",
  party_added: "parties",
  own_organization_named: "parties",
  source_party_set: "parties",
  connection_added: "connections",
  connection_changed: "connections",
  connection_tools_offered: "connections",
  connection_tool_withdrawn: "connections",
  connection_tool_write_granted: "connections",
  connection_tool_write_revoked: "connections",
  connection_tool_terms_changed: "connections",
  file_set_added: "file_sets",
  file_set_closed: "file_sets",
  file_set_changed: "file_sets",
  owls_created: "owls",
  standing_mandate_created: "mandates",
  mirror_followed: "mirror",
  mirror_paused: "mirror",
  mirror_check_requested: "mirror",
  mirror_feed_key_accepted: "mirror",
  setting_changed: "settings",
  setting_reset: "settings",
  restart_requested: "settings",
  party_renamed: "parties",
  release_step_done: "settings",
};

/** The kind of act an event is; "other" for one this build does not know. */
export const logTypeOf = (event: string): LogType =>
  (LOG_TYPE_OF as Record<string, LogType | undefined>)[event] ?? "other";

/** The events of the kinds asked for. "other" also covers any event this build does not know. */
function eventsOfTypes(types: readonly LogType[]): { events: string[]; unknown: boolean } {
  return {
    events: Object.entries(LOG_TYPE_OF).filter(([, t]) => types.includes(t)).map(([e]) => e),
    unknown: types.includes("other"),
  };
}

/** Whose acts the log is kept to (`by`): an account's id, or what acts where no person does. */
export const LOG_ACTORS_WITHOUT_A_PERSON = ["operator", "first_administrator", "deployment"] as const;

export interface LogEntry {
  event: "granted" | "removed" | AdministrativeAction;
  /** The kind of act (LOG_TYPES), as the log is filtered by. */
  type: LogType;
  at: string;
  /** Who did it; null for a grant no administrator made (see `via`). */
  by: string | null;
  /** The account of who did it, by id, as `by` on the log takes it; null where no person did it. */
  by_id: string | null;
  /** How a grant was made: administrator, first_administrator, or operator. */
  via?: string;
  permission?: PermissionName;
  /** Who a grant is to: an account's display name, a group's name, or an email domain. */
  account?: string;
  group?: string;
  email_domain?: string;
  label?: string | { withheld: true };
  reads?: string | { withheld: true };
  party?: string | { withheld: true };
  previous_party?: string | { withheld: true } | null;
  source_id?: string;
  /** For source_party_set: the source's title, withheld from a reader not cleared for the source's label. */
  source_title?: string | { withheld: true };
  /** The connection an act was about, by name. */
  connection?: string | { withheld: true };
  previous_label?: string | { withheld: true };
  /** Which of a connection's settings a change touched, as the route names them. */
  changed?: string[];
  /** The tools an administrator picked for agents, and those no longer picked. */
  offered?: string[];
  no_longer_offered?: string[];
  /** A tool withdrawn from agents, and why: changed, missing or address_changed. */
  tool?: string;
  reason?: string;
  /** On a write grant: the administrator's reason for it. */
  write_reason?: string;
  /** On a write grant or a change of a tool's terms: whether its write calls wait for an administrator. */
  held?: boolean;
  /** On a change of a tool's terms: what one call is charged to the run's budget, in owls. */
  owls_per_call?: number;
  /** The providers a label was cleared for, and those it no longer is (provider_clearance_set). */
  cleared?: string[];
  no_longer_cleared?: string[];
  /** The file set an act was about, by name. */
  file_set?: string | { withheld: true };
  /** On a set's closing: how many files it holds, and the hash that fixes them. */
  files?: number;
  manifest_sha256?: string;
  /** On a set switched off or on. */
  enabled?: boolean;
  /** Owls an administrator created, for owls_created and a standing mandate created with a budget. */
  amount_owls?: number;
  /** The mandate owls were created into, or the standing mandate that was set up. */
  mandate?: { id: string; title: string; withheld?: true };
  /** What the administrator wrote when creating owls. */
  note?: string;
  /** The feed key an administrator accepted (mirror_feed_key_accepted), by its id. */
  key_id?: string;
  /** The feed the mirror started following (mirror_followed). */
  feed?: string;
  /**
   * For setting_changed and setting_reset: the setting by its name, its
   * value before and after as the environment would hold it (for a key, only
   * "set" or "not set"), and the reason the administrator gave.
   */
  setting?: string;
  before?: string | null;
  after?: string | null;
  secret?: boolean;
  why?: string;
  /** For party_renamed: the name the party had. */
  previous_name?: string;
  /** For release_step_done: the release and the step. */
  version?: string;
  step?: string;
  /**
   * For labels_split: the label that took what the organization released
   * outside. `label` is the one that took the members' own material. Anyone
   * may read the first and every member the second, so neither is withheld.
   */
  published?: string;
}

const WITHHELD = { withheld: true } as const;

export interface LogFilter {
  limit?: number;
  before?: string;
  /** Only entries of these kinds. */
  types?: readonly LogType[];
  /** Only acts by this account (its id), or by what acts where no person does (LOG_ACTORS_WITHOUT_A_PERSON). */
  by?: string;
  /** Only entries whose words, as this reader is shown them, hold this text. */
  q?: string;
}

/** The most entries one read of the log with a text looks through (see permissionLog). */
export const LOG_TEXT_SCAN = 20_000;

/** The words of an entry a text search looks in: every name and word the reader is shown, and none withheld. */
function entryWords(entry: LogEntry): string {
  const words: string[] = [entry.event.replace(/_/g, " "), entry.type.replace(/_/g, " ")];
  const collect = (value: unknown): void => {
    if (typeof value === "string") words.push(value.replace(/_/g, " "));
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object" && !("withheld" in value)) Object.values(value).forEach(collect);
  };
  for (const [key, value] of Object.entries(entry)) {
    // An id or a hash is not words; the time is matched by `before`.
    if (key === "event" || key === "type" || key === "at" || key === "by_id" || key === "source_id" || key === "manifest_sha256") continue;
    if (key === "mandate" && value && typeof value === "object") {
      collect((value as { title?: string }).title);
      continue;
    }
    collect(value);
  }
  return words.join("\n").toLowerCase();
}

/**
 * The log, newest first, as one reader is shown it. Kept to the kinds, the
 * actor and the text asked for before the limit is taken, so that a page of
 * the log filtered holds `limit` entries where as many match. The text is
 * matched against the entry as this reader is given it, so a withheld name
 * is never found by searching for it.
 */
export async function permissionLog(
  reader: Standing,
  input: LogFilter = {}
): Promise<{ entries: LogEntry[]; next_before: string | null }> {
  const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 100)), 500);
  const startBefore = input.before && !Number.isNaN(Date.parse(input.before)) ? input.before : null;
  const q = (input.q ?? "").trim().toLowerCase();
  const kinds = input.types && input.types.length > 0 ? eventsOfTypes(input.types) : null;
  const by = input.by?.trim() || null;
  const byAccount = by !== null && UUID_RE.test(by) ? by : null;
  const byNoPerson = by !== null && (LOG_ACTORS_WITHOUT_A_PERSON as readonly string[]).includes(by) ? by : null;
  // An actor named by neither an id nor a word the log knows matches nothing.
  if (by !== null && byAccount === null && byNoPerson === null) return { entries: [], next_before: null };

  const administers = reader.grants.some((g) => g.permission === "administer");
  const cleared = new Set(reader.clearance);
  const releasesFor = new Set(
    reader.grants.filter((g) => g.permission === "consent" && g.partyId).map((g) => g.partyId!)
  );
  const parties = new Map(
    (
      await rawQuery<{ id: string; name: string; is_own_organization: boolean }>(
        `SELECT id, name, is_own_organization FROM parties`
      )
    ).map((p) => [p.id, p])
  );
  // A connection's name can say whose system it is, so it is shown to a
  // reader cleared for the connection's label and withheld from the rest.
  const connections = new Map(
    (
      await rawQuery<{ id: string; name: string; sensitivity_label: string }>(
        `SELECT id, name, sensitivity_label FROM connections`
      )
    ).map((c) => [c.id, c])
  );
  const connectionName = (id: string) => {
    const connection = connections.get(id);
    if (!connection) return WITHHELD;
    return administers || cleared.has(connection.sensitivity_label) ? connection.name : WITHHELD;
  };
  // A file set's name can say as much, and is shown on the same terms.
  const fileSets = new Map(
    (
      await rawQuery<{ id: string; name: string; sensitivity_label: string }>(
        `SELECT id, name, sensitivity_label FROM file_sets`
      )
    ).map((f) => [f.id, f])
  );
  const fileSetName = (id: string) => {
    const set = fileSets.get(id);
    if (!set) return WITHHELD;
    return administers || cleared.has(set.sensitivity_label) ? set.name : WITHHELD;
  };
  const labelName = (name: string) => (administers || cleared.has(name) ? name : WITHHELD);
  const partyName = (id: string) => {
    const party = parties.get(id);
    if (!party) return WITHHELD;
    return administers || party.is_own_organization || releasesFor.has(id) ? party.name : WITHHELD;
  };

  type LogRow = {
    event: LogEntry["event"];
    at: Date;
    by_name: string | null;
    by_id: string | null;
    via: string | null;
    permission: PermissionName | null;
    account_name: string | null;
    group_name: string | null;
    email_domain: string | null;
    label: string | null;
    party_id: string | null;
    detail: Record<string, string | null> | null;
  };
  // One read of the log: the filters on kind and actor are the query's, the
  // text is matched below on what this reader is shown, so a page is read
  // in batches until `limit` entries match or the log is exhausted.
  const readBatch = (before: string | null, size: number) =>
    rawQuery<LogRow & { at_text: string }>(
      `SELECT log.*, to_char(log.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_text FROM (
         SELECT 'granted' AS event, g.granted_at AS at, gb.display_name AS by_name, g.granted_by AS by_id, g.granted_via AS via,
                g.permission, a.display_name AS account_name, g.group_name, g.email_domain, g.label, g.party_id,
                NULL::jsonb AS detail, g.id::text AS tiebreak
           FROM permission_grants g
           LEFT JOIN contributors a ON a.id = g.account_id
           LEFT JOIN contributors gb ON gb.id = g.granted_by
           LEFT JOIN labels gl ON gl.name = g.label
          WHERE gl.graph_id IS NULL
         UNION ALL
         SELECT 'removed', g.removed_at, rb.display_name, g.removed_by, NULL,
                g.permission, a.display_name, g.group_name, g.email_domain, g.label, g.party_id,
                NULL::jsonb, g.id::text
           FROM permission_grants g
           LEFT JOIN contributors a ON a.id = g.account_id
           LEFT JOIN contributors rb ON rb.id = g.removed_by
           LEFT JOIN labels gl ON gl.name = g.label
          WHERE g.removed_at IS NOT NULL AND gl.graph_id IS NULL
         UNION ALL
         SELECT e.action, e.created_at, actor.display_name, e.actor_id, NULL,
                NULL, NULL, NULL, NULL, NULL, NULL,
                e.detail, e.id::text
           FROM administrative_events e
           LEFT JOIN contributors actor ON actor.id = e.actor_id
          WHERE e.graph_id IS NULL
       ) log
       WHERE ($2::timestamptz IS NULL OR log.at < $2::timestamptz)
         AND ($3::text[] IS NULL OR log.event = ANY($3::text[]) OR ($4 AND NOT (log.event = ANY($5::text[]))))
         AND ($6::uuid IS NULL OR log.by_id = $6::uuid)
         AND ($7::text IS NULL
              OR ($7 = 'operator' AND log.by_id IS NULL AND log.via = 'operator')
              OR ($7 = 'first_administrator' AND log.by_id IS NULL AND log.via = 'first_administrator')
              OR ($7 = 'deployment' AND log.by_id IS NULL AND log.via IS DISTINCT FROM 'operator' AND log.via IS DISTINCT FROM 'first_administrator'))
       ORDER BY log.at DESC, log.tiebreak DESC
       LIMIT $1`,
      [size, before, kinds?.events ?? null, kinds?.unknown ?? false, Object.keys(LOG_TYPE_OF), byAccount, byNoPerson]
    );

  const out: LogEntry[] = [];
  let cursor = startBefore;
  let exhausted = false;
  // Unfiltered by text, one read is the page. With a text, the log is read
  // a thousand entries at a time, up to LOG_TEXT_SCAN entries for one
  // request: a person or an agent waits on the answer, and a text that
  // matches nothing would otherwise read the whole log of a large
  // deployment. Where the bound stops a read, `next_before` says where to
  // read on from, as it does at the end of any full page.
  const batch = q ? 1000 : limit;
  for (let scanned = 0; ; scanned += batch) {
    if (scanned >= (q ? LOG_TEXT_SCAN : batch)) break;
    const rows = await readBatch(cursor, batch);
    const entries = await renderLogRows(rows);
    let used = 0;
    for (const entry of entries) {
      if (out.length >= limit) break;
      used++;
      if (!q || entryWords(entry).includes(q)) out.push(entry);
    }
    if (rows.length < batch && used === rows.length) {
      exhausted = true;
      break;
    }
    if (out.length >= limit) break;
    cursor = rows[rows.length - 1]!.at_text;
  }
  const next_before = exhausted ? null : out.length >= limit ? out[out.length - 1]!.at : cursor;
  return { entries: out, next_before };

  async function renderLogRows(rows: LogRow[]): Promise<LogEntry[]> {
    // The accounts and mandates the owl entries name, by id.
    const namedIds = (key: string) => [
      ...new Set(
        rows
          .map((r) => r.detail?.[key])
          .filter((id): id is string => typeof id === "string" && UUID_RE.test(id))
      ),
    ];
    const accountIds = namedIds("account_id");
    const grantIds = namedIds("grant_id");
    const accountNames = new Map(
      accountIds.length === 0
        ? []
        : (
            await rawQuery<{ id: string; display_name: string }>(
              `SELECT id, display_name FROM contributors WHERE id = ANY($1::uuid[])`,
              [accountIds]
            )
          ).map((a) => [a.id, a.display_name])
    );
    const mandateTitles = new Map(
      grantIds.length === 0
        ? []
        : (
            await rawQuery<{ id: string; title: string }>(
              `SELECT id, COALESCE(mandate->>'title', name) AS title FROM grants WHERE id = ANY($1::uuid[])`,
              [grantIds]
            )
          ).map((g) => [g.id, g.title])
    );
    // A source's title is its material's, and is shown only to a reader
    // cleared for the source's label: holding `administer` is no clearance.
    const sourceIds = [
      ...new Set(
        rows
          .filter((r) => r.event === "source_party_set")
          .map((r) => r.detail?.source_id)
          .filter((id): id is string => typeof id === "string" && UUID_RE.test(id))
      ),
    ];
    const sources = new Map(
      sourceIds.length === 0
        ? []
        : (
            await withSystemClearance(
              "The log names a source by its title to a reader cleared for the source's label, and withholds it from the rest.",
              () =>
                rawQuery<{ id: string; title: string; sensitivity_label: string }>(
                  `SELECT id, title, sensitivity_label FROM sources WHERE id = ANY($1::uuid[])`,
                  [sourceIds]
                )
            )
          ).map((r) => [r.id, r])
    );
    const sourceTitle = (id: string) => {
      const source = sources.get(id);
      return source && cleared.has(source.sensitivity_label) ? source.title : WITHHELD;
    };

    return rows.map((r): LogEntry => {
      const entry: LogEntry = { event: r.event, type: logTypeOf(r.event), at: r.at.toISOString(), by: r.by_name, by_id: r.by_id };
      if (r.event === "granted" || r.event === "removed") {
        if (r.event === "granted" && r.via) entry.via = r.via;
        if (r.permission) entry.permission = r.permission;
        if (r.account_name !== null) entry.account = r.account_name;
        if (r.group_name !== null) entry.group = r.group_name;
        if (r.email_domain !== null) entry.email_domain = r.email_domain;
        if (r.label !== null) entry.label = labelName(r.label);
        if (r.party_id !== null) entry.party = partyName(r.party_id);
        return entry;
      }
      const d = r.detail ?? {};
      if (typeof d.label === "string") entry.label = labelName(d.label);
      if (typeof d.reads === "string") entry.reads = labelName(d.reads);
      if (typeof d.party_id === "string") entry.party = partyName(d.party_id);
      if (r.event === "source_party_set") {
        if (typeof d.source_id === "string") {
          entry.source_id = d.source_id;
          entry.source_title = sourceTitle(d.source_id);
        }
        entry.previous_party =
          typeof d.previous_party_id === "string" ? partyName(d.previous_party_id) : null;
      }
      if (r.event === "setting_changed" || r.event === "setting_reset") {
        if (typeof d.setting === "string") entry.setting = d.setting;
        entry.before = typeof d.before === "string" ? d.before : null;
        if (r.event === "setting_changed") entry.after = typeof d.after === "string" ? d.after : null;
        if (d.secret === "true") entry.secret = true;
      }
      if (
        (r.event === "setting_changed" || r.event === "setting_reset" || r.event === "restart_requested") &&
        typeof d.reason === "string" &&
        d.reason.length > 0
      ) {
        entry.why = d.reason;
      }
      if (r.event === "party_renamed" && typeof d.previous_name === "string") entry.previous_name = d.previous_name;
      if (r.event === "release_step_done") {
        if (typeof d.version === "string") entry.version = d.version;
        if (typeof d.step === "string") entry.step = d.step;
      }
      if (r.event === "provider_clearance_set") {
        const list = (value: string | null | undefined) =>
          typeof value === "string" && value.length > 0 ? value.split("\n") : [];
        entry.cleared = list(d.cleared);
        entry.no_longer_cleared = list(d.no_longer_cleared);
      }
      if (r.event === "owls_created" || r.event === "standing_mandate_created") {
        const micro = Number(d.amount_micro_usd);
        if (Number.isFinite(micro) && micro > 0) entry.amount_owls = microUsdToOwls(micro);
        if (typeof d.account_id === "string") entry.account = accountNames.get(d.account_id) ?? "";
        if (typeof d.grant_id === "string") {
          // A mandate at a label the reader does not read is named by its id alone.
          const title = mandateTitles.get(d.grant_id);
          entry.mandate = title === undefined ? { id: d.grant_id, title: "", withheld: true } : { id: d.grant_id, title };
        }
        if (typeof d.note === "string" && d.note) entry.note = d.note;
      }
      if (r.event === "labels_split") {
        if (typeof d.label === "string") entry.label = d.label;
        if (typeof d.published === "string") entry.published = d.published;
      }
      if (typeof d.key_id === "string") entry.key_id = d.key_id;
      if (r.event === "mirror_followed" && typeof d.feed === "string") entry.feed = d.feed;
      if (typeof d.connection_id === "string") {
        entry.connection = connectionName(d.connection_id);
        if (typeof d.previous_label === "string") entry.previous_label = labelName(d.previous_label);
        if (typeof d.previous_party_id === "string") entry.previous_party = partyName(d.previous_party_id);
        // Lists are stored as one string, a name to a line: a tool's name may
        // hold a comma.
        const list = (value: string | null | undefined) =>
          typeof value === "string" && value.length > 0 ? value.split("\n") : undefined;
        const changed = list(d.changed);
        if (changed) entry.changed = changed;
        if (typeof d.reason === "string") entry.reason = d.reason;
        // A tool's name can say as much about the system as the connection's
        // own, so the two are shown or withheld together.
        if (typeof entry.connection === "string") {
          const offered = list(d.offered);
          if (offered) entry.offered = offered;
          const dropped = list(d.no_longer_offered);
          if (dropped) entry.no_longer_offered = dropped;
          if (typeof d.tool === "string") entry.tool = d.tool;
          // The reason is an administrator's words about the system.
          if (typeof d.write_reason === "string") entry.write_reason = d.write_reason;
        }
        if (typeof d.held === "string") entry.held = d.held === "true";
        if (typeof d.price_micro_usd === "string") entry.owls_per_call = microUsdToOwls(Number(d.price_micro_usd));
      }
      if (typeof d.file_set_id === "string") {
        entry.file_set = fileSetName(d.file_set_id);
        if (typeof d.files === "string") entry.files = Number(d.files);
        if (typeof d.manifest_sha256 === "string") entry.manifest_sha256 = d.manifest_sha256;
        if (typeof d.changed === "string" && d.changed.length > 0) entry.changed = d.changed.split("\n");
        if (typeof d.enabled === "string") entry.enabled = d.enabled === "true";
      }
      return entry;
    });
  }
}

/** Write one administrative event inside the transaction that makes the change. */
export async function logAdministrativeEvent(
  tx: TxQuery,
  action: AdministrativeAction,
  // Null for a change no person made: a connection's tool withdrawn because
  // it changed at its server.
  actorId: string | null,
  detail: Record<string, string | null>
): Promise<void> {
  await tx.query(
    `INSERT INTO administrative_events (action, actor_id, detail) VALUES ($1, $2, $3::jsonb)`,
    [action, actorId, JSON.stringify(detail)]
  );
}
