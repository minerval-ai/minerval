/**
 * Contributor service -- DB operations for contributors.
 */
import { eq } from "drizzle-orm";
import { getDb, rawQuery } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { contributors } from "../db/schema.js";

export async function getContributorById(id: string) {
  const db = getDb();
  const [contributor] = await db
    .select()
    .from(contributors)
    .where(eq(contributors.id, id))
    .limit(1);
  return contributor ?? null;
}

export async function getContributorByExternalId(externalId: string) {
  const db = getDb();
  const [contributor] = await db
    .select()
    .from(contributors)
    .where(eq(contributors.externalId, externalId))
    .limit(1);
  return contributor ?? null;
}

export async function getOrCreateContributor(input: {
  externalId: string;
  displayName: string;
}) {
  const existing = await getContributorByExternalId(input.externalId);
  if (existing) return existing;

  const db = getDb();
  const [contributor] = await db
    .insert(contributors)
    .values({
      externalId: input.externalId,
      displayName: input.displayName,
    })
    .returning();

  return contributor!;
}

/**
 * Upsert an account from a sign-in (#70). Called by the web app (service
 * context) after the auth provider verifies the user. Keyed on externalId
 * ("<provider>:<subject>"); refreshes profile fields on every sign-in so a
 * changed display name or avatar propagates. Concurrent first sign-ins are
 * handled by the unique index + ON CONFLICT.
 */
export async function provisionUser(input: {
  externalId: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
}) {
  const db = getDb();
  const [user] = await db
    .insert(contributors)
    .values({
      externalId: input.externalId,
      displayName: input.displayName,
      email: input.email ?? null,
      avatarUrl: input.avatarUrl ?? null,
    })
    .onConflictDoUpdate({
      target: contributors.externalId,
      set: {
        displayName: input.displayName,
        // Preserve an existing email/avatar if the provider stops sending one.
        ...(input.email ? { email: input.email } : {}),
        ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
        lastActiveAt: new Date(),
      },
    })
    .returning();
  return user!;
}

// ---------------------------------------------------------------------------
// Signing in more than one way (docs/accounts.md, "Signing in more than one
// way"). sign_in_identities holds each sign-in that reaches an account.
// ---------------------------------------------------------------------------

const IDENTITY_REASON =
  "Which account a sign-in reaches is as good as the account itself, so it is written on the owner's connection.";

/** The provider half of a sign-in's subject: "github" of "github:123". */
export function providerOf(externalId: string): string {
  const colon = externalId.indexOf(":");
  return colon > 0 ? externalId.slice(0, colon) : externalId;
}

export type SignInResult =
  | { ok: true; user: NonNullable<Awaited<ReturnType<typeof getContributorById>>>; linked: boolean }
  | { ok: false; code: "EMAIL_HELD_BY_ANOTHER_SIGN_IN"; providers: string[] };

/**
 * A sign-in, from the web tier once the provider has verified the person.
 *
 * The account is the one this sign-in already reaches, else the one it
 * made, else a new one. A sign-in never seen before whose email address
 * an account already holds reaches that account only when both vouch for
 * the address: this sign-in's provider marked it verified (`emailVerified`),
 * and so did a sign-in of the account's own, recorded here. Otherwise it is
 * refused, naming the providers that do reach the account, because the
 * address can be held once and making a second account without it would
 * split one person's work in two without their knowing.
 *
 * `mayLink` false refuses every such sign-in. A members-only deployment
 * passes false: there a sign-in through the organization's own provider
 * carries the person's groups, and a second provider that carries none
 * would keep the groups of the last single sign-on for as long as it is used.
 */
export async function provisionSignIn(input: {
  externalId: string;
  displayName: string;
  email?: string | null;
  emailVerified: boolean;
  avatarUrl?: string | null;
  mayLink: boolean;
}): Promise<SignInResult> {
  const email = input.email?.trim() || null;
  let linkedTo: string | null = null;

  // Only a person's account is signed in to. A sign-in kept for an account
  // that has since become an organization's reaches nothing (the conversion
  // removes such rows; this holds where one was left).
  const [known] = await rawQuery<{ account_id: string }>(
    `SELECT i.account_id FROM sign_in_identities i JOIN contributors c ON c.id = i.account_id
      WHERE i.external_id = $1 AND c.kind = 'person'`,
    [input.externalId]
  );
  let accountId: string;
  if (known) {
    accountId = known.account_id;
    const account = await getContributorById(accountId);
    if (account?.externalId === input.externalId) {
      // The account's own sign-in refreshes what it shows.
      await provisionUser(input);
    } else {
      await getDb().update(contributors).set({ lastActiveAt: new Date() }).where(eq(contributors.id, accountId));
    }
  } else if (await getContributorByExternalId(input.externalId)) {
    accountId = (await provisionUser(input)).id;
  } else {
    const [holder] = email
      ? await rawQuery<{ id: string; external_id: string | null; kind: string }>(
          `SELECT id, external_id, kind FROM contributors WHERE lower(email) = lower($1) LIMIT 1`,
          [email]
        )
      : [];
    if (holder) {
      const vouched = await rawQuery<{ n: number }>(
        `SELECT 1 AS n FROM sign_in_identities
          WHERE account_id = $1 AND lower(email) = lower($2) AND email_verified_at IS NOT NULL
          LIMIT 1`,
        [holder.id, email]
      );
      // Only a person's account is signed in to; an organization's is acted for.
      if (!(input.mayLink && input.emailVerified && holder.kind === "person" && vouched.length > 0)) {
        return { ok: false, code: "EMAIL_HELD_BY_ANOTHER_SIGN_IN", providers: await providersOf(holder.id, holder.external_id) };
      }
      accountId = holder.id;
      linkedTo = holder.id;
      await getDb().update(contributors).set({ lastActiveAt: new Date() }).where(eq(contributors.id, accountId));
    } else {
      accountId = (await provisionUser(input)).id;
    }
  }

  await withSystemClearance(IDENTITY_REASON, () =>
    rawQuery(
      `INSERT INTO sign_in_identities (external_id, account_id, email, email_verified_at)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean AND $3::text IS NOT NULL THEN now() END)
       ON CONFLICT (external_id) DO UPDATE
         SET account_id = EXCLUDED.account_id,
             email = EXCLUDED.email,
             email_verified_at = EXCLUDED.email_verified_at,
             last_sign_in_at = now()`,
      [input.externalId, accountId, email, input.emailVerified]
    )
  );

  const user = await getContributorById(accountId);
  if (!user) throw new Error(`The account ${accountId} a sign-in reached is gone`);
  return { ok: true, user, linked: linkedTo !== null };
}

/** The providers that sign in to an account, each once, sorted. */
async function providersOf(accountId: string, ownExternalId: string | null): Promise<string[]> {
  const rows = await rawQuery<{ external_id: string }>(
    `SELECT external_id FROM sign_in_identities WHERE account_id = $1`,
    [accountId]
  );
  const all = rows.map((r) => r.external_id);
  if (ownExternalId) all.push(ownExternalId);
  return [...new Set(all.map(providerOf))].sort();
}

/**
 * The ways an account signs in, for the account's own page. The account's
 * own sign-in is listed whether or not it has signed in since identities
 * were kept.
 */
export async function listSignIns(account: { id: string; externalId: string | null; email: string | null; createdAt: Date }) {
  const rows = await rawQuery<{
    external_id: string;
    email: string | null;
    email_verified_at: Date | null;
    linked_at: Date;
    last_sign_in_at: Date;
  }>(
    `SELECT external_id, email, email_verified_at, linked_at, last_sign_in_at
       FROM sign_in_identities WHERE account_id = $1 ORDER BY linked_at, external_id`,
    [account.id]
  );
  const list: Array<{
    provider: string;
    email: string | null;
    email_verified: boolean;
    linked_at: string;
    last_sign_in_at: string | null;
  }> = rows.map((r) => ({
    provider: providerOf(r.external_id),
    email: r.email,
    email_verified: r.email_verified_at !== null,
    linked_at: new Date(r.linked_at).toISOString(),
    last_sign_in_at: new Date(r.last_sign_in_at).toISOString(),
  }));
  if (account.externalId && !rows.some((r) => r.external_id === account.externalId)) {
    list.unshift({
      provider: providerOf(account.externalId),
      email: account.email,
      email_verified: false,
      linked_at: account.createdAt.toISOString(),
      last_sign_in_at: null,
    });
  }
  return list;
}
