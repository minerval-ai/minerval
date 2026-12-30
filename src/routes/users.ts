/**
 * Account routes (#70). One identity: these operate on the `contributors`
 * table, which is both the API consumer and the graph contributor.
 */
import { CAPABILITY_NOTE_MAX_CHARS, setAccountCapabilityNote } from "../services/request-matching-service.js";
import type { FastifyInstance } from "fastify";
import type { Contributor } from "../db/schema.js";
import { provisionSignIn, getContributorById, listSignIns } from "../services/contributor-service.js";
import { isOrganizationExternalId } from "../services/organization-service.js";
import {
  getEntitlement,
  serializeEntitlement,
  serializeOwlPacks,
} from "../services/billing-service.js";
import { microUsdToOwls } from "../services/owl.js";
import { listOpenPrizeClaimsFor } from "../services/prize-account-service.js";
import { trustLevelFor } from "../services/reputation-service.js";
import { membersOnly, standingOf } from "../permissions.js";
import { yourGraph } from "../services/your-graph-service.js";
import { graphReaderOf } from "../services/private-graph-service.js";
import {
  GUEST_EXTERNAL_ID_PREFIX,
  carryGuestToAccount,
  guestTerms,
  guestsOffered,
  isGuestExternalId,
  makeGuestPass,
} from "../services/guest-service.js";
import { assistantModels } from "../services/assistant-service.js";
import {
  establishFirstAdministrator,
  recordSignInGroups,
  recordSignInEmailDomain,
} from "../services/permission-service.js";

export function serializeUser(user: Contributor) {
  return {
    id: user.id,
    external_id: user.externalId,
    kind: user.kind,
    display_name: user.displayName,
    email: user.email,
    avatar_url: user.avatarUrl,
    reputation_score: user.reputationScore,
    trust_level: trustLevelFor(user.reputationScore, user.isSuspended),
    owls_earned: microUsdToOwls(user.owlsEarnedMicroUsd),
    // Prize owls (docs/mathematics.md §8.7) beside, not inside, owls earned:
    // the leaderboard sum excludes them.
    owls_prized: microUsdToOwls(user.owlsPrizedMicroUsd ?? 0),
    contribution_standing: user.contributionStanding,
    bad_faith_flags: user.badFaithFlags,
    contributions_accepted: user.contributionsAccepted,
    contributions_rejected: user.contributionsRejected,
    contributions_escalated: user.contributionsEscalated,
    is_verified: user.isVerified,
    is_suspended: user.isSuspended,
    // A supporter's hold on spending and contributing (docs/support.md,
    // "Suspending an account"), with the reason the account reads.
    spending_hold: user.spendingHeldAt
      ? { held_at: user.spendingHeldAt.toISOString(), reason: user.spendingHoldReason ?? null }
      : null,
    // What the account says it holds or can do (request-matching-service.ts); public on its page.
    capability_note: user.capabilityNote ?? null,
    created_at: user.createdAt?.toISOString(),
    last_active_at: user.lastActiveAt?.toISOString(),
  };
}

export async function userRoutes(app: FastifyInstance): Promise<void> {
  // POST /users/provision — upsert an account after the auth provider has
  // verified the human. Service-only: the web BFF calls this from its sign-in
  // callback; end users never hit it directly.
  app.post("/provision", {
    schema: {
      tags: ["users"],
      summary: "Provision (upsert) an account from a verified sign-in",
      body: {
        type: "object",
        required: ["external_id", "display_name"],
        properties: {
          external_id: { type: "string", minLength: 1 },
          display_name: { type: "string", minLength: 1 },
          email: { type: "string" },
          // Whether the provider vouched, at this sign-in, that the address is
          // the person's. A sign-in reaches an account another provider made
          // only on an address both have vouched for (docs/accounts.md,
          // "Signing in more than one way"). Absent is false.
          email_verified: { type: "boolean" },
          avatar_url: { type: "string" },
          // The group names the identity provider put in this sign-in's
          // claims. A field of a members-only deployment alone, where a
          // grant can be made to a group (src/permissions.ts). When present
          // it is the whole list: a group left out is one the person is no
          // longer in.
          ...(membersOnly() ? { groups: { type: "array", items: { type: "string" } } } : {}),
          // The email domain the identity provider vouched for at this
          // sign-in, or null for none: the web tier sends it only where the
          // provider marked the address verified (and, for Google, where it
          // is the Workspace domain, `hd`). Members-only alone, where a grant
          // can be made to an email domain. When present it replaces the
          // last sign-in's.
          ...(membersOnly() ? { email_domain: { type: ["string", "null"], maxLength: 254 } } : {}),
          // The guest this person was on /ask before signing in, from the
          // web tier's cookie: their conversations with the Assistant are
          // carried to the account (docs/accounts.md, "Guests").
          guest_external_id: { type: "string", maxLength: 200 },
        },
      },
    },
    preHandler: [app.authenticate, app.requireService],
    handler: async (request, reply) => {
      const body = request.body as {
        external_id: string;
        display_name: string;
        email?: string;
        email_verified?: boolean;
        avatar_url?: string;
        groups?: string[];
        email_domain?: string | null;
        guest_external_id?: string;
      };
      // No sign-in makes an organization's or the platform's identity:
      // nobody signs in as either (docs/organizations.md).
      if (
        isOrganizationExternalId(body.external_id) ||
        body.external_id.startsWith("platform:") ||
        isGuestExternalId(body.external_id)
      ) {
        return reply.code(422).send({
          error: "That identity is an organization's or the platform's, and no sign-in makes one.",
          code: "NOT_A_SIGN_IN_IDENTITY",
        });
      }
      const signedIn = await provisionSignIn({
        externalId: body.external_id,
        displayName: body.display_name,
        email: body.email ?? null,
        emailVerified: body.email_verified === true,
        avatarUrl: body.avatar_url ?? null,
        mayLink: !membersOnly(),
      });
      if (!signedIn.ok) {
        return reply.code(409).send({
          error:
            "This email address belongs to an account that signs in another way, and this sign-in cannot be joined to it.",
          code: signedIn.code,
          providers: signedIn.providers,
        });
      }
      const user = signedIn.user;
      if (membersOnly()) {
        if (body.groups !== undefined) await recordSignInGroups(user.id, body.groups);
        if (body.email_domain !== undefined) await recordSignInEmailDomain(user.id, body.email_domain);
        // The person the FIRST_ADMINISTRATOR setting names is granted every
        // permission the first time they sign in, once (permission-service).
        await establishFirstAdministrator({ id: user.id, externalId: user.externalId });
      }
      let carried = 0;
      if (body.guest_external_id) {
        carried = await carryGuestToAccount({ guestExternalId: body.guest_external_id, accountId: user.id }).catch(
          (err) => {
            // The sign-in stands whether or not the guest's conversations came with it.
            console.error("[users] carrying a guest's conversations failed:", err instanceof Error ? err.message : err);
            return 0;
          }
        );
      }
      return reply.send({
        user: serializeUser(user),
        ...(signedIn.linked ? { linked: true } : {}),
        ...(carried > 0 ? { carried_conversations: carried } : {}),
      });
    },
  });

  // GET /users/guest — whether this deployment offers guests on /ask, and
  // on what terms, for the page a signed-out visitor sees before their first
  // message (every bound is stated before it is met).
  app.get("/guest", {
    schema: {
      tags: ["users"],
      summary: "Whether visitors without an account may use the Assistant here, and on what terms",
    },
    preHandler: [app.authenticate, app.requireService],
    handler: async (_request, reply) =>
      reply.send({ offered: guestsOffered(), terms: guestTerms(), models: assistantModels(GUEST_EXTERNAL_ID_PREFIX) }),
  });

  // POST /users/guest — a guest account for a visitor on /ask with no
  // account (docs/accounts.md, "Guests"; src/services/guest-service.ts).
  // Service-only: the web tier calls it, naming the visitor's address,
  // which counts against the per-address bound and is not stored.
  app.post("/guest", {
    schema: {
      tags: ["users"],
      summary: "Make a guest account for a visitor on /ask, given the platform's guest owls",
      body: {
        type: "object",
        required: ["address"],
        properties: {
          address: { type: "string", minLength: 1, maxLength: 100 },
        },
      },
    },
    preHandler: [app.authenticate, app.requireService],
    handler: async (request, reply) => {
      const { address } = request.body as { address: string };
      const result = await makeGuestPass({ address });
      if (!result.ok) {
        return reply.code(result.code === "GUESTS_OFF" ? 403 : 429).send({ error: result.message, code: result.code });
      }
      return reply.code(201).send({
        guest: { id: result.account.id, external_id: result.account.externalId, granted_owls: result.grantedOwls },
      });
    },
  });

  // GET /users/me/graph — what the signed-in home on the site is drawn from
  // (services/your-graph-service.ts).
  app.get<{ Querystring: { since?: string } }>("/me/graph", {
    schema: {
      tags: ["users"],
      summary:
        "Your graph: what you have added, the private graphs you belong to and what each label holds, what the graph " +
        "has since concluded about the nodes your additions touch, and the keys and apps you have connected",
      description:
        "`changes` are those under the nodes your contributions are on and the nodes read out of sources you filed " +
        "(the hundred most recently touched), newest first, after `since` (thirty days back when absent). " +
        "`graphs` is empty for an account with no private graph. A row at a label is counted or returned only " +
        "where the caller reads that label.",
      querystring: {
        type: "object",
        properties: { since: { type: "string", format: "date-time", description: "Changes after this time" } },
      },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) =>
      reply.send(
        await yourGraph({
          accountId: request.auth!.userId!,
          graphsReadAs: graphReaderOf(request.auth!),
          clearance: standingOf(request.auth).clearance,
          since: request.query.since ? new Date(request.query.since) : undefined,
        })
      ),
  });

  // GET /users/me — the acting account plus its current entitlement and,
  // for a claimant, its prize claims with where the winner's steps stand
  // (docs/mathematics.md §8.7). A failure in the prize query is logged and
  // must not hide the account.
  app.put<{ Body: { note: string | null } }>("/me/capability-note", {
    schema: {
      tags: ["users"],
      summary:
        "Write what you hold or can do that a request might need: data, access, methods, an instrument, standing to ask. " +
        "Shown on your public profile and read by the request matcher, which may then match requests with you; they are " +
        `listed for you at GET /requests?for=me. At most ${CAPABILITY_NOTE_MAX_CHARS} characters; null or empty clears it`,
      body: { type: "object", required: ["note"], properties: { note: { type: "string", nullable: true, maxLength: CAPABILITY_NOTE_MAX_CHARS } } },
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => reply.send(await setAccountCapabilityNote(request.auth!.userId!, request.body.note)),
  });

  app.get("/me", {
    schema: {
      tags: ["users"],
      summary: "Get the authenticated account, its plan/entitlement, and its prize claims",
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const userId = request.auth!.userId!;
      const [user, entitlement, openPrizeClaims] = await Promise.all([
        getContributorById(userId),
        getEntitlement(userId),
        listOpenPrizeClaimsFor(userId).catch((err) => {
          console.error("[users] prize claims for /users/me failed:", err instanceof Error ? err.message : err);
          return [];
        }),
      ]);
      if (!user) {
        return reply.code(404).send({ error: "Account not found" });
      }
      // The ways this account signs in (docs/accounts.md, "Signing in more
      // than one way"). A failure here must not hide the account.
      const signIns = await listSignIns(user).catch((err) => {
        console.error("[users] sign-ins for /users/me failed:", err instanceof Error ? err.message : err);
        return null;
      });
      return reply.send({
        user: serializeUser(user),
        ...(signIns ? { sign_ins: signIns } : {}),
        entitlement: serializeEntitlement(entitlement),
        packs: serializeOwlPacks(),
        open_prize_claims: openPrizeClaims,
      });
    },
  });
}
