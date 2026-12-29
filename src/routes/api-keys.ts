/**
 * API-key management (#70). Users mint, name, and revoke keys from the
 * dashboard. The plaintext key is returned exactly once, at creation.
 *
 * Creation and revocation require dashboard-session trust (requireSession):
 * a leaked consumer key must never be able to mint fresh keys or revoke
 * others. Listing is allowed to any resolved user identity.
 */
import type { FastifyInstance } from "fastify";
import { deploymentHoldsLabels } from "../db/client.js";
import type { ApiKey } from "../db/schema.js";
import { baseLabel, isOpenLabel } from "../labels.js";
import { membersOnly } from "../permissions.js";
import { LABEL_FIELD, OPEN_CREDENTIAL_LABEL_FIELD, chooseLabel, chooseOpenCredentialLabel } from "../server/plugins/request-label.js";
import { graphsMayBeMade } from "../services/private-graph-service.js";
import {
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from "../services/api-key-service.js";
import { runAtLabel } from "../llm/usage-context.js";
import { isView } from "../services/view-service.js";
import { actingStandingOf } from "../services/organization-service.js";

/**
 * `showLabel` is set where the deployment holds material at more than one
 * label: a key then says which label it was made at (server/request-labels.ts).
 */
export function serializeKey(key: ApiKey, showLabel = false) {
  return {
    id: key.id,
    name: key.name,
    key_prefix: key.keyPrefix,
    scope: key.scope,
    // On an open graph a key says its label only where it was made at one
    // of a private graph (docs/private-graphs.md).
    ...(showLabel || !isOpenLabel(key.workLabel) ? { label: key.workLabel } : {}),
    // The organization the key acts as, or null for its person's own.
    acting_for: key.actingFor ?? null,
    // Whether the key only reads, and the one view it reads where it was
    // made for one (server/read-only-key.ts).
    read_only: key.readOnly,
    view_id: key.viewId ?? null,
    created_at: key.createdAt?.toISOString(),
    last_used_at: key.lastUsedAt?.toISOString() ?? null,
    revoked_at: key.revokedAt?.toISOString() ?? null,
  };
}

/** What the holder of keys is told where the deployment holds more than one label. */
export const KEY_LABEL_NOTE =
  "Each key is made at one label, fixed when the key was made: requests made with it read what " +
  "that label reads, act on what is already there at that thing's own label, and file what they start " +
  "at a label they name among those, or at the key's own when they name none. A key made before " +
  "this deployment had a second label was made at \"public\". To reach another label, make a new key for it.";

/** Whether keys say and take a label here: a members-only deployment with more than one. */
async function keysCarryLabels(): Promise<boolean> {
  return membersOnly() && (await deploymentHoldsLabels());
}

/**
 * The organization a new key or MCP client is to act as (docs/organizations.md,
 * "Other credentials"): one the person may act for now. The public graph's
 * alone: a members-only deployment is an organization's own.
 */
export const ACTING_FOR_FIELD = {
  type: "string",
  format: "uuid",
  description:
    "An organization you may act for, for the credential to act as it: under your permissions there as they stand " +
    "at each request, until you leave it. Left out, it acts as you.",
} as const;

/** Null where the person may make a credential to act as the organization, else the refusal. */
export async function mayMakeCredentialFor(organizationId: string, accountId: string): Promise<Record<string, string> | null> {
  const standing = await actingStandingOf(organizationId, accountId);
  if (standing && (standing.role === "admin" || standing.permissions.length > 0)) return null;
  return {
    error: "You may not act as that organization: you are not its member, or hold no permission there.",
    code: "CANNOT_ACT_AS",
  };
}

export async function apiKeyRoutes(app: FastifyInstance): Promise<void> {
  // GET /api-keys — list the acting user's keys (metadata only, never hashes).
  app.get("/", {
    schema: {
      tags: ["api-keys"],
      summary: "List the authenticated user's API keys",
    },
    preHandler: [app.authenticate, app.requireUser],
    handler: async (request, reply) => {
      const keys = await listApiKeys(request.auth!.userId!);
      const showLabel = await keysCarryLabels();
      return reply.send({
        keys: keys.map((k) => serializeKey(k, showLabel)),
        ...(showLabel ? { note: KEY_LABEL_NOTE } : {}),
      });
    },
  });

  // POST /api-keys — mint a key. Returns the plaintext ONCE.
  app.post("/", {
    schema: {
      tags: ["api-keys"],
      summary: "Create an API key (plaintext returned once)",
      body: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          read_only: {
            type: "boolean",
            description: "The key reads what you read, at its label where it has one, and changes nothing and spends nothing",
          },
          view_id: {
            type: "string",
            format: "uuid",
            description: "A view, for the key to read its content, its schema and its changes and nothing else. Makes the key read-only",
          },
          // The label the key will work at. Only a members-only deployment
          // has the field: the public graph has one label.
          ...(membersOnly()
            ? { label: LABEL_FIELD }
            : { acting_for: ACTING_FOR_FIELD, ...(graphsMayBeMade() ? { label: OPEN_CREDENTIAL_LABEL_FIELD } : {}) }),
        },
      },
    },
    preHandler: [app.authenticate, app.requireSession, app.requireUser],
    handler: async (request, reply) => {
      const { name, label, acting_for, read_only, view_id } = request.body as {
        name: string;
        label?: unknown;
        acting_for?: string;
        read_only?: boolean;
        view_id?: string;
      };
      const refused = acting_for ? await mayMakeCredentialFor(acting_for, request.auth!.userId!) : null;
      if (refused) return reply.code(403).send(refused);
      // The person minting says which label the key is made at, among the
      // labels they may read: how far whoever holds it reaches.
      let workLabel = baseLabel();
      const showLabel = await keysCarryLabels();
      if (membersOnly()) {
        const chosen = chooseLabel(request.auth, label, showLabel);
        if ("refusal" in chosen) {
          const { status, ...body } = chosen.refusal;
          return reply.code(status).send(body);
        }
        workLabel = chosen.label ?? baseLabel();
      } else {
        const chosen = chooseOpenCredentialLabel(request.auth, label);
        if ("refusal" in chosen) {
          const { status, ...body } = chosen.refusal;
          return reply.code(status).send(body);
        }
        workLabel = chosen.label ?? baseLabel();
      }
      // A key made for a view reads it at the label the key works at, so it is looked for there.
      if (view_id && !(await runAtLabel(workLabel, "looking for the view a key is made for", () => isView(view_id)))) {
        return reply.code(404).send({
          error: workLabel === baseLabel() ? "There is no view with that id that the key would read." : `There is no view with that id that a key made at ${workLabel} would read.`,
          code: "VIEW_NOT_FOUND",
        });
      }
      // Dashboard-minted keys are always consumer keys; service keys are
      // provisioned by operators out-of-band.
      const created = await createApiKey({
        userId: request.auth!.userId!,
        name,
        scope: "user",
        workLabel,
        ...(acting_for ? { actingFor: acting_for } : {}),
        ...(read_only || view_id ? { readOnly: { viewId: view_id ?? null } } : {}),
      });
      return reply.code(201).send({
        key: created.plaintext,
        ...serializeKey(created.key, showLabel),
        ...(showLabel ? { note: KEY_LABEL_NOTE } : {}),
      });
    },
  });

  // DELETE /api-keys/:key_id — revoke (soft; usage attribution is preserved).
  app.delete("/:key_id", {
    schema: {
      tags: ["api-keys"],
      summary: "Revoke an API key",
      params: {
        type: "object",
        required: ["key_id"],
        properties: { key_id: { type: "string", format: "uuid" } },
      },
    },
    preHandler: [app.authenticate, app.requireSession, app.requireUser],
    handler: async (request, reply) => {
      const { key_id } = request.params as { key_id: string };
      const revoked = await revokeApiKey(request.auth!.userId!, key_id);
      if (!revoked) {
        return reply
          .code(404)
          .send({ error: "Key not found or already revoked" });
      }
      return reply.send({ revoked: serializeKey(revoked, await keysCarryLabels()) });
    },
  });
}
