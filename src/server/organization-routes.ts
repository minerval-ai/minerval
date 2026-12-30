/**
 * What may be done in an organization's name, by route (docs/organizations.md,
 * "What an organization grants" and "Acting as the organization").
 *
 * Two kinds of caller act as an organization on the public graph:
 *
 * - a person acting as it (`x-acting-organization`), who is a live member and
 *   holds the permission the route names, or is an admin, who holds every
 *   member permission;
 * - a connected deployment signing with its own key, which holds the grant the
 *   route names.
 *
 * Each route says what it needs from each, separately. A side the route does
 * not name is closed to that kind of caller. So a route added later is closed
 * to both until someone decides, and tests/unit/server/organization-routes.test.ts
 * fails on a route that writes and is neither here nor in PERSON_ROUTES with
 * its reason.
 *
 * Reads a person makes while acting as an organization are open to any live
 * member unless PERSON_ROUTES names them: a person can read the public graph
 * either way, and the organization's own state (its balance, its mandates) is
 * every member's to read. A deployment's reads are only those named here,
 * because the public graph keeps no record of what a deployment looks at and
 * so should answer it as little as it needs (docs/mirror.md).
 */
import type { DeploymentGrant, MemberPermission } from "../db/schema.js";

export interface OrganizationRouteRule {
  /**
   * What a person acting as the organization needs: a permission, "member"
   * (any live member), or "admin" (an admin only).
   */
  member?: MemberPermission | "member" | "admin";
  /**
   * What a deployment needs: any one of these grants, "any" (any live
   * grant: the deployment reading its own organization's state), or "self"
   * (nothing: a live deployment's own standing, which it reads and changes
   * whatever it holds, so one whose every grant was withdrawn can still see
   * that, replace its key, or retire).
   */
  deployment?: readonly DeploymentGrant[] | "any" | "self";
}

const spend: OrganizationRouteRule = { member: "spend", deployment: ["spend"] };
const speak: OrganizationRouteRule = { member: "speak", deployment: ["speak"] };
const propose: OrganizationRouteRule = { member: "propose", deployment: ["propose"] };
const takeUp: OrganizationRouteRule = { member: "take_up", deployment: ["take_up"] };

export const ORGANIZATION_ROUTES: Readonly<Record<string, OrganizationRouteRule>> = {
  // ---- spend: spending or escrowing the organization's owls ----
  "POST /grant-conversations": spend,
  "POST /grant-conversations/:id/messages": spend,
  "POST /grant-conversations/:id/fund": spend,
  // An eval session spends the organization's owls on its brief; a member
  // who may spend commissions and stops one. A deployment does not: it has
  // its own eval sessions, run by its own worker.
  "POST /eval-sessions": { member: "spend" },
  "POST /eval-sessions/:id/cancel": { member: "spend" },
  "POST /experiment-sessions": { member: "spend" },
  "POST /experiment-sessions/:id/cancel": { member: "spend" },
  "POST /grants/:id/approve": spend,
  "POST /grants/:id/topup": spend,
  // What a mandate the organization funds is placed to take up: said publicly in its name.
  "PUT /grants/:id/capability-note": speak,
  "POST /grants/:id/cancel": spend,
  "POST /mandates/text": spend,
  "POST /mandates/:id/contribute": spend,
  "POST /mandates/:id/raise": spend,
  "POST /mandates/:id/withdraw": spend,
  "POST /claims/:claim_id/contribute": spend,
  "POST /requests/:request_id/contribute": spend,
  "POST /claims/:claim_id/order": spend,
  "DELETE /orders/:id": spend,
  "POST /claims/:claim_id/decompose": spend,
  "POST /claims/:claim_id/fund": spend,
  "POST /claims/:claim_id/fund/withdraw": spend,
  "POST /budget-jobs/:id/topup": spend,
  "POST /budget-jobs/:id/cancel": spend,
  "POST /correspondents/:id/poke": spend,
  // Letting a note through to Common Notes is a person's decision, made as
  // the mandate's manager: never a deployment's, which would take the person
  // out of the one step that puts words up under the graph's name.
  "POST /common-notes/:id/decision": { member: "speak" },

  // ---- buy: owls for the organization, paid by the person ----
  "POST /billing/checkout": { member: "buy" },

  // ---- speak: words on the public record in the organization's name ----
  "POST /contributions": speak,
  "POST /claims/:claim_id/stated-views": speak,
  "POST /appeals": speak,
  "POST /reports": speak,
  "POST /prize-claims/:id/challenge": speak,

  // ---- propose: new claims, artifacts and sources ----
  // A deployment also proposes the nodes the pages it publishes cite.
  "POST /claims/propose": { member: "propose", deployment: ["propose", "publish"] },
  "POST /claims/propose-artifact": propose,
  "POST /sources": propose,

  // ---- take_up: committing the organization to a request's work ----
  "POST /requests/:request_id/take-up": takeUp,
  "POST /requests/:request_id/take-up/decline": takeUp,
  // Saying the organization sent a request to a party outside Minerval is a statement in its name.
  "POST /requests/:request_id/sent": speak,

  // ---- publish, read_feed, report_usage: a deployment's own work ----
  // A deployment the network does not join sends its packages as files: a
  // member carries them and submits them acting as the organization, and an
  // admin registers its key the same way (docs/organizations.md, "Connecting by
  // hand"). Each is checked as if the deployment had sent it. A package's
  // first version is charged to the organization's owls, so the member needs spend.
  "POST /publishers": { member: "admin", deployment: ["publish"] },
  "POST /published-pages": { member: "spend", deployment: ["publish"] },
  "POST /published-mandates": { member: "spend", deployment: ["publish"] },
  "GET /mirror/feed/:sequence": { deployment: ["read_feed"] },
  "POST /usage-reports": { deployment: ["report_usage"] },

  // ---- the Assistant, working for the organization (its model calls are the organization's spend) ----
  // A connected deployment holds a conversation for a person there, who wrote
  // and pressed from its own Ask page (docs/outward-acts.md, "Asking the public
  // Assistant"); the deployment checked that person, so here it needs spend to
  // start or continue one and any live grant to read, stop or press.
  "POST /assistant/conversations": spend,
  "POST /assistant/conversations/:id/messages": spend,
  // Each tool call a held action makes is checked on its own, as the Assistant's are.
  "POST /assistant/conversations/:id/held/:action_id": { member: "member", deployment: "any" },
  "POST /assistant/conversations/:id/stop": { member: "member", deployment: "any" },
  "GET /assistant/conversations": { member: "member", deployment: "any" },
  "GET /assistant/conversations/:id": { member: "member", deployment: "any" },
  "PATCH /assistant/conversations/:id": { member: "member" },
  "DELETE /assistant/conversations/:id": { member: "member" },

  // ---- reads that write nothing, sent as POST ----
  "POST /sql": { member: "member" },
  // Reads on the Lean checker, metered and charged to the account's owls.
  "POST /lean/search": spend,
  "POST /lean/elaborate": spend,
  "POST /events/poll": { member: "member" },

  // ---- webhook subscriptions held by the organization's account ----
  // Where the organization's deliveries go is an administrator's to set.
  "POST /events/subscriptions": { member: "admin" },
  "GET /events/subscriptions": { member: "admin" },
  "DELETE /events/subscriptions/:id": { member: "admin" },

  // ---- following Correspondents as the organization's account (#1281) ----
  // Following and saving are free, private and undone in one step: any live
  // member may. The combined feed's address is where its reading goes, and
  // a new one ends the old, so it is an administrator's, as webhooks are.
  "PUT /correspondents/:id/follow": { member: "member" },
  "DELETE /correspondents/:id/follow": { member: "member" },
  "PUT /correspondent-updates/:id/save": { member: "member" },
  "DELETE /correspondent-updates/:id/save": { member: "member" },
  "POST /correspondents/following/feed-key": { member: "admin" },
  "POST /correspondents/:id/email-subscriptions": { member: "member" },
  "PATCH /email/subscriptions/:id": { member: "member" },
  "DELETE /email/subscriptions/:id": { member: "member" },

  // ---- the organization's own state ----
  "GET /billing/ledger": { member: "admin" },
  "GET /organizations/me": { deployment: "self" },
  "POST /deployments/me/retire": { deployment: "self" },
  "POST /deployments/me/key": { deployment: "self" },
  "GET /users/me": { member: "member", deployment: "any" },
  "GET /users/me/graph": { member: "member", deployment: "any" },
  "GET /grants": { member: "member", deployment: "any" },
  "GET /reports/mine/:id": { member: "member", deployment: "any" },
  "GET /contributions/:id": { member: "member", deployment: "any" },
  "GET /grant-conversations": { member: "member", deployment: "any" },
  // Its organization's publisher record, which Overview reads to say whether its signing key is registered.
  "GET /publishers/:account_id": { member: "member", deployment: "any" },
  "GET /grant-conversations/:id": { member: "member", deployment: "any" },
};

const PERSONAL = "A person's own credentials and settings: they are the person's, whoever they are acting as.";
const MANAGING =
  "Running the organization, not acting on the public graph in its name: an admin does it as themselves, on the organization's pages.";
const SERVICE = "Not a caller's route: the service, the operator key or a provider's callback calls it, for no organization.";
const SUPPORTING =
  "A supporter acts on another account as themselves, with a reason the account reads, and the log names them (docs/support.md); never in an organization's name.";
const OPERATING =
  "Operating the deployment's support and reports is a person's own trust from the operator (docs/operating.md), done as themselves; never in an organization's name.";
const HELP =
  "A request for help is the person's own conversation with a supporter about their account (docs/support.md, \"Asking for help\").";
const PRIZES =
  "The prize rules name natural persons (docs/prizes.md, \"What a winner must do\"). An organization files under claim_prizes once a version of the rules allows it.";

const GRAPH_ADMINISTRATOR =
  "A private graph is made, and its labels, who reads them and its gate are changed, by a person signed in as themselves: for an organization's graph, one of its admins (docs/private-graphs.md).";

const GRAPH_UPKEEP =
  "A private graph's upkeep is funded and paced by a person signed in as themselves: the person whose graph it is, from their own balance, or an admin of the organization whose it is, from the organization's (docs/private-graphs.md, \"Keeping a graph assessed\").";

/**
 * Routes that write and that nobody calls as an organization, with the reason.
 * The header that says someone is acting as one is refused on them, so a page
 * that sends it everywhere cannot do one of these in the organization's name.
 */
export const PERSON_ROUTES: Readonly<Record<string, string>> = {
  "POST /api-keys": PERSONAL,
  "POST /private-graphs": GRAPH_ADMINISTRATOR,
  "POST /private-graphs/:graph_id/labels": GRAPH_ADMINISTRATOR,
  "POST /private-graphs/:graph_id/labels/:label/reads": GRAPH_ADMINISTRATOR,
  "DELETE /private-graphs/:graph_id/labels/:label/reads/:reads": GRAPH_ADMINISTRATOR,
  "PUT /private-graphs/:graph_id/labels/:label/providers": GRAPH_ADMINISTRATOR,
  "POST /private-graphs/:graph_id/grants": GRAPH_ADMINISTRATOR,
  "DELETE /private-graphs/:graph_id/grants/:grant_id": GRAPH_ADMINISTRATOR,
  "PUT /private-graphs/:graph_id/gate": GRAPH_ADMINISTRATOR,
  "PUT /private-graphs/:graph_id/gate/policy": GRAPH_ADMINISTRATOR,
  "PUT /private-graphs/:graph_id/gate/views/:view_id": GRAPH_ADMINISTRATOR,
  "POST /private-graphs/:graph_id/gate/views/:view_id/decisions": GRAPH_ADMINISTRATOR,
  "POST /private-graphs/:graph_id/gate/decisions": GRAPH_ADMINISTRATOR,
  // The gate's own routes, which on an open graph serve private graphs' gates and nothing else (routes/releases.ts).
  "PUT /gates/:gate_id": GRAPH_ADMINISTRATOR,
  "PUT /gates/:gate_id/settings": GRAPH_ADMINISTRATOR,
  "DELETE /gates/settings/:setting_id": GRAPH_ADMINISTRATOR,
  "POST /gate/decisions": GRAPH_ADMINISTRATOR,
  "PUT /redaction-policies": GRAPH_ADMINISTRATOR,
  "POST /gates/:gate_id/trials": GRAPH_ADMINISTRATOR,
  "POST /private-graphs/:graph_id/upkeep/fund": GRAPH_UPKEEP,
  "PUT /private-graphs/:graph_id/upkeep/pace": GRAPH_UPKEEP,
  "DELETE /api-keys/:key_id": PERSONAL,
  "POST /oauth/register": PERSONAL,
  "POST /oauth/token": PERSONAL,
  "POST /oauth/requests/:request_id/approve": PERSONAL,
  "POST /oauth/requests/:request_id/deny": PERSONAL,
  "POST /oidc/token": SERVICE,
  "POST /oidc/requests/:request_id/approve": PERSONAL,
  "POST /oidc/requests/:request_id/deny": PERSONAL,
  "POST /mcp": "The MCP transport: a client acts as the identity its credential was made for, or as the organization a call names among those it was approved for (docs/organizations.md, \"Naming an organization on a call\").",
  "DELETE /mcp": "The MCP transport: a client acts as the identity its credential was made for, or as the organization a call names among those it was approved for (docs/organizations.md, \"Naming an organization on a call\").",
  "POST /users/provision": SERVICE,
  "POST /users/guest": SERVICE,
  "POST /pages": "A saved page is its person's notebook, not an act on the public graph.",
  "DELETE /pages/:id": "A saved page is its person's notebook, not an act on the public graph.",
  "POST /pages/:id/share": "A saved page is its person's notebook, not an act on the public graph.",
  "DELETE /pages/:id/share": "A saved page is its person's notebook, not an act on the public graph.",
  "POST /extension/analyze": "The browser extension acts as the person whose key it holds.",

  "POST /support/accounts/:account_id/corrections": SUPPORTING,
  "POST /support/accounts/:account_id/jobs/:job_id/release": SUPPORTING,
  "POST /support/accounts/:account_id/orders/:order_id/release": SUPPORTING,
  "POST /support/accounts/:account_id/purchases/:session_id/fulfil": SUPPORTING,
  "POST /support/accounts/:account_id/api-keys/:key_id/revoke": SUPPORTING,
  "POST /support/accounts/:account_id/oauth-grants/:grant_id/revoke": SUPPORTING,
  "POST /support/accounts/:account_id/hold": SUPPORTING,
  "POST /support/accounts/:account_id/hold/lift": SUPPORTING,
  "POST /operator/supporters": SERVICE,
  "DELETE /operator/supporters/:grant_id": SERVICE,
  "POST /operator/operators": SERVICE,
  "DELETE /operator/operators/:grant_id": SERVICE,
  "PATCH /operate/reports/:id": OPERATING,
  "POST /operate/supporters": OPERATING,
  "DELETE /operate/supporters/:grant_id": OPERATING,
  "POST /operator/support/accounts/:account_id/corrections": SERVICE,
  "POST /support/help-requests/:id/hand-over": SUPPORTING,
  "POST /help-requests": HELP,
  "POST /help-requests/:id/messages": HELP,
  "POST /help-requests/:id/close": HELP,

  "PUT /assistant/allowance": "What the Assistant may do without asking is the person's own choice, wherever they are acting.",
  "PUT /users/me/capability-note":
    "An organization's capability note is written by its admins at PUT /organizations/:id/capability-note, not by a person acting as it.",

  "POST /claims/:claim_id/prize-claims": PRIZES,
  "POST /prize-claims/:id/attachments": PRIZES,
  "POST /prize-claims/:id/code": PRIZES,
  "POST /prize-claims/:id/withdraw": PRIZES,
  "POST /prize-claims/:id/payee": PRIZES,

  "POST /organizations": "An organization does not make organizations: a person does, and becomes its first admin.",
  "PATCH /organizations/:id": MANAGING,
  "PUT /organizations/:id/members/:account_id": MANAGING,
  "DELETE /organizations/:id/members/:account_id": MANAGING,
  "POST /organizations/:id/grants": MANAGING,
  "DELETE /organizations/:id/grants/:grant_id": MANAGING,
  "DELETE /organizations/:id/deployments/:deployment_id": MANAGING,
  "POST /organizations/:id/deployments/by-hand": MANAGING,
  "POST /organizations/:id/domains": MANAGING,
  "POST /organizations/:id/oidc-clients": MANAGING,
  "PUT /organizations/:id/naming": MANAGING,
  "PUT /organizations/:id/capability-note": MANAGING,
  "DELETE /organizations/:id/oidc-clients/:client_id": MANAGING,
  "POST /organizations/:id/domains/:domain_id/check": MANAGING,
  "DELETE /organizations/:id/domains/:domain_id": MANAGING,
  "POST /organizations/:id/usage-reports": MANAGING,
  "PUT /organizations/:id/grants/:grant_id/allowance": MANAGING,
  "DELETE /organizations/:id/credentials/:kind/:credential_id": MANAGING,
  "POST /organizations/:id/invitations": MANAGING,
  "DELETE /organizations/:id/invitations/:invitation_id": MANAGING,
  "DELETE /organizations/:id/old-keys/:key_id": MANAGING,
  "POST /organization-invitations/:token/accept": "Accepting an invitation is the person joining, as themselves.",
  "POST /account-conversion": "Converting a shared login is done signed in as that login.",
  "DELETE /account-conversion": "Converting a shared login is done signed in as that login.",
  "POST /account-conversions/:id/accept": "Accepting a conversion makes the person its first admin, as themselves.",
  "POST /connect-requests/:code/approve": MANAGING,
  "POST /connect-requests/:code/deny": MANAGING,
  "POST /deployments/connect": "A deployment asks to connect with its own key, before it belongs to any organization.",

  "POST /operator/organizations/:id/admins": SERVICE,
  "POST /operator/releases": SERVICE,
  "POST /operator/hosted-deployment-tokens": SERVICE,
  "DELETE /operator/hosted-deployment-tokens/:id": SERVICE,
  "POST /operator/platform-grantmaking-keys": SERVICE,
  "DELETE /operator/platform-grantmaking-keys/:id": SERVICE,
  "POST /operator/platform-mandates/fund": SERVICE,
  "POST /bounties/:id/confirm": SERVICE,
  "POST /prize-claims/:id/sign-off": SERVICE,
  "POST /prize-claims/:id/void": SERVICE,
  "POST /prize-claims/:id/screening": SERVICE,
  "POST /prize-claims/:id/pay": SERVICE,
  "POST /prize-claims/:id/retry-check": SERVICE,
  "POST /billing/webhook": SERVICE,
  "POST /email/sns": SERVICE,
  "POST /email/confirm/:token": "A link mailed to an address, followed by whoever reads that mail: the token is the credential, and no account acts.",
  "POST /email/unsubscribe/:token": "A link in each email, followed by whoever reads that mail or by their mail client: the token is the credential, and no account acts.",
  "POST /grants": SERVICE,
  "PATCH /claims/:claim_id": SERVICE,
  "PATCH /findings/:id": SERVICE,
  "PATCH /reports/:id": SERVICE,
  "POST /admin/attempts/:id/cancel": SERVICE,
};

/** Reads that are a person's own and are refused while acting as an organization. */
export const PERSON_READS: Readonly<Record<string, string>> = {
  "GET /api-keys": PERSONAL,
  "GET /assistant/allowance": "What the Assistant may do without asking is the person's own choice, wherever they are acting.",
};

/**
 * MCP tools that stand for no route of their own and are not reads
 * (src/mcp/server.ts), with what a person acting as an organization needs to
 * be offered them. A tool that stands for a route (mcp/route-tools.ts,
 * ROUTE_TOOLS and NATIVE_TOOL_ROUTES) takes that route's rule instead.
 * tests/unit/server/organization-routes.test.ts fails on a native tool that
 * writes or spends and is in neither.
 */
export const NATIVE_TOOL_PERMISSIONS: Readonly<Record<string, MemberPermission>> = {
  // Paid analyses: each runs a model, charged to whoever the call is for.
  match_claim: "spend",
  extract_claims: "spend",
};

export type MemberCheck =
  | { ok: true }
  | { ok: false; code: "NOT_AN_ORGANIZATION_ACT" | "PERMISSION_NOT_HELD" | "ADMIN_REQUIRED"; reason: string; permission?: MemberPermission };

/**
 * Whether a person may call a route as an organization, given their role and
 * live permissions there. The caller has checked they are a live member.
 */
export function memberMayCall(
  route: string,
  method: string,
  standing: { role: "admin" | "member"; permissions: readonly MemberPermission[] }
): MemberCheck {
  const personal = PERSON_ROUTES[route] ?? PERSON_READS[route];
  if (personal) return { ok: false, code: "NOT_AN_ORGANIZATION_ACT", reason: personal };
  const rule = ORGANIZATION_ROUTES[route]?.member;
  if (!rule) {
    if (method === "GET") return { ok: true };
    return {
      ok: false,
      code: "NOT_AN_ORGANIZATION_ACT",
      reason: ORGANIZATION_ROUTES[route]
        ? "This is a connected deployment's work, done with its own keys."
        : "Nobody has decided whether this may be done in an organization's name, so it may not yet.",
    };
  }
  if (rule === "member") return { ok: true };
  if (standing.role === "admin") return { ok: true };
  if (rule === "admin") return { ok: false, code: "ADMIN_REQUIRED", reason: "Only the organization's admins do this." };
  if (standing.permissions.includes(rule)) return { ok: true };
  return { ok: false, code: "PERMISSION_NOT_HELD", reason: `This needs ${rule}.`, permission: rule };
}

/** What a deployment needs to call a route: null where it may not call it at all. */
export function deploymentNeeds(route: string): readonly DeploymentGrant[] | "any" | "self" | null {
  return ORGANIZATION_ROUTES[route]?.deployment ?? null;
}
