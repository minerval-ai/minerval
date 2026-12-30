/**
 * One tool call made as an organization (docs/organizations.md, "Naming an
 * organization on a call").
 *
 * On the site a person switches to an organization and everything they do
 * from then on is done as it. A connection has no such switch, because it is
 * not one conversation: a client keeps one token and uses it for every chat
 * its person has open, so a switch thrown in one would change who the others
 * are acting as, and whose owls they spend. So the organization is named on
 * the call, in `acting_as`, and holds for that call alone.
 *
 * The person chose which organizations a connection may name when they
 * approved it (oauth_tokens.may_act_for). A call that names one is the
 * organization's from here on, exactly as a request from the site is while
 * its person acts as it: their standing there is read now, each route checks
 * the permission it needs, its owls pay, and its log names the person.
 *
 * What it reads and where it files are the site's too
 * (server/plugins/graph-reach.ts): a read reads the organization's private
 * graph beside the public one, and a write is public unless it names a label
 * of that graph or is about a row already at one.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { membersOnly } from "../permissions.js";
import { deploymentHoldsLabels, rawQuery } from "../db/client.js";
import { asCredentialFor, type RequestAuth } from "../server/plugins/auth.js";
import { standingAsOrganization } from "../server/plugins/graph-reach.js";
import { actingStandingOf } from "../services/organization-service.js";
import { labelsOfGraphOwnedBy } from "../services/private-graph-service.js";

export const ACTING_AS = "acting_as";

/** The input's description, on every tool that may be used as an organization. Short, because it is on all of them. */
export const ACTING_AS_DESCRIPTION =
  "Optional. The id or name of one of your user's organizations, to make this call as it (this server's instructions " +
  "list them, and what that means). Left out, the call is your user's own.";

/** An organization a connection's calls may name, as its person stands there now. */
export interface ActableOrganization {
  id: string;
  name: string;
  standing: NonNullable<RequestAuth["actingStanding"]>;
  /** The labels of its private graph, its base label first; none where it has no graph. */
  labels: string[];
}

/** The organizations this connection's calls may name now: those approved, where its person may still act. */
export async function actableOrganizations(auth: RequestAuth): Promise<ActableOrganization[]> {
  if (membersOnly() || !auth.userId || !auth.mayActFor?.length) return [];
  const found = await Promise.all(
    auth.mayActFor.map(async (id): Promise<ActableOrganization | null> => {
      const standing = await actingStandingOf(id, auth.userId!);
      if (!standing || (standing.role !== "admin" && standing.permissions.length === 0)) return null;
      const reads = new Set((await standingAsOrganization(actingAuth(auth, id))).clearance);
      return { id, name: standing.organizationName, standing, labels: (await labelsOfGraphOwnedBy(id)).filter((l) => reads.has(l)) };
    })
  );
  return found.filter((o) => o !== null).sort((a, b) => a.name.localeCompare(b.name));
}

function actingAuth(auth: RequestAuth, organizationId: string): RequestAuth {
  return { ...auth, userId: organizationId, actingMember: { accountId: auth.userId!, externalId: auth.contributorExternalId } };
}

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };

/** Whether a request body asks for the tools or the instructions, which say who a call may be made as. */
export function describesTools(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some((m: Message | null) => m?.method === "initialize" || m?.method === "tools/list");
}

export type NamedCall =
  /** The request as it goes on: `acting_as` taken off, and the identity it is made as. */
  | { ok: true; auth: RequestAuth; body: unknown }
  | { ok: false; id: string | number | null; result: CallToolResult };

/**
 * Who a request to /mcp is made as: the organization its tool call names, or
 * the connection's own identity where it names none.
 */
export async function resolveNamedCall(auth: RequestAuth, body: unknown): Promise<NamedCall> {
  const names = (m: Message | null | undefined): unknown =>
    m?.method === "tools/call" ? m.params?.arguments?.[ACTING_AS] : undefined;
  const refuse = (m: Message, code: string, message: string, extra: object = {}): NamedCall => ({
    ok: false,
    id: m.id ?? null,
    result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code, message, ...extra } }) }] },
  });

  if (Array.isArray(body)) {
    const naming = (body as Message[]).find((m) => names(m) !== undefined && names(m) !== null && names(m) !== "");
    if (!naming) return { ok: true, auth, body };
    return refuse(naming, "ONE_CALL_AT_A_TIME", `A call that names ${ACTING_AS} is sent on its own, not in a batch.`);
  }
  const message = body as Message | null;
  const named = names(message);
  if (!message || named === undefined) return { ok: true, auth, body };

  const { [ACTING_AS]: _named, ...args } = message.params!.arguments!;
  const rest = { ...message, params: { ...message.params, arguments: args } };
  if (named === null || named === "") return { ok: true, auth, body: rest };
  if (typeof named !== "string") return refuse(message, "VALIDATION_ERROR", `${ACTING_AS} is an organization's id or name.`);

  // A connection made for one organization acts as it already.
  if (auth.actingMember && auth.actingStanding) {
    if (sameAs(named, { id: auth.userId!, name: auth.actingStanding.organizationName })) return { ok: true, auth, body: rest };
    return refuse(
      message,
      "ACTING_AS_FIXED",
      `This connection was made to act as ${auth.actingStanding.organizationName} and acts as nothing else. Leave ${ACTING_AS} out. ` +
        "To act as another organization your user connects this server again and says so where they approve it."
    );
  }

  // Never ignored: a call its sender believes is the organization's must not go on as the person's.
  const id = await organizationNamed(auth.mayActFor ?? [], named);
  if (!id || membersOnly()) {
    return refuse(
      message,
      "CANNOT_ACT_AS",
      `This connection may not act as "${named}"` +
        (auth.mayActFor?.length ? ", which is not one your user approved for it, or shares its name with another of them (name it by id). " : ". ") +
        "Nothing was done. Your user chooses the organizations a connection may act as where they approve it: they connect this " +
        "server again and tick them there."
    );
  }
  const acted = await asCredentialFor(auth, id, "POST /mcp", "POST");
  if ("status" in acted) {
    return refuse(message, "CANNOT_ACT_AS", "Your user may no longer act as that organization: they left it, or hold no permission there. Nothing was done.");
  }
  const { mayActFor: _theirs, ...asIt } = acted.auth;
  const organization: RequestAuth = { ...asIt, namedOnCall: true };
  if (await deploymentHoldsLabels()) organization.standing = await standingAsOrganization(organization);
  return { ok: true, auth: organization, body: rest };
}

function sameAs(named: string, organization: { id: string; name: string }): boolean {
  const said = named.trim().toLowerCase();
  return said === organization.id.toLowerCase() || said === organization.name.trim().toLowerCase();
}

async function organizationNamed(approved: readonly string[], named: string): Promise<string | null> {
  if (approved.length === 0) return null;
  const rows = await rawQuery<{ id: string; name: string }>(
    `SELECT id, display_name AS name FROM contributors WHERE id = ANY($1::uuid[]) AND kind = 'organization'`,
    [[...approved]]
  );
  const found = rows.filter((o) => sameAs(named, o));
  return found.length === 1 ? found[0]!.id : null;
}

/** What a client is told of the organizations its calls may name: the affordance, its limits, and where things go. */
export function actingAsNote(organizations: readonly ActableOrganization[]): string {
  if (organizations.length === 0) return "";
  const lines = organizations.map((o) => {
    const may = o.standing.role === "admin" ? "your user is an admin and may do anything a member can" : `your user may ${o.standing.permissions.join(", ")}`;
    const left = o.standing.allowanceLeftMicroUsd;
    return (
      `- ${o.name} (${o.id}): ${may}` +
      (left !== undefined ? `; ${(left / 1_000_000).toFixed(2)} owls are left of the allowance an admin set on what they spend` : "") +
      (o.labels.length > 0
        ? `. Its private graph's label${o.labels.length > 1 ? "s" : ""}: ${o.labels.map((l) => `\`${l}\``).join(", ")}.`
        : ". It has no private graph your user reads.")
    );
  });
  return [
    "## Acting as an organization",
    "Your user let this connection act as these organizations, on the calls that say so:",
    lines.join("\n"),
    `A tool that takes \`${ACTING_AS}\` is used as one of them by giving its id or name there. It holds for that call alone; ` +
      "every other call is your user's own. A call made as an organization is in its name, spends its owls, needs your user's permission " +
      "for that kind of act there, and is on its log under your user.",
    "A read made as an organization reads its private graph beside the public one, and each node says its `label`: " +
      "search_claims, list_claims (with `at_label`, its graph's own nodes), get_claim, get_graph_layout, list_sources and query_sql " +
      "all do. Without it a read is of the public graph alone. get_my_graph and get_account made as it give its own additions and balance.",
    "What a call files is public, whoever it is made as, unless it names a `label` of the organization's graph or is about " +
      "something already filed at one. What you read in the private graph is for its members (the constitution, §VIII.3, §VIII.6), and " +
      "nothing checks the words of a public call for it.",
  ].join("\n\n");
}
