import "server-only";
import {
  accountFetch,
  pathSegment,
  type Entitlement,
  type GrantView,
  type OwlLedgerEntry,
  type OwlPack,
} from "./account-api";
import type { MemberPermission, OrganizationPermission } from "./organization-permissions";

// Organizations on minerval.ai (docs/organizations.md). Every call acts for
// the signed-in person; the few that read as the organization pass its id,
// which the API checks against its members and their permissions. Acting as
// the organization on the public graph is done on the public graph's own
// pages, through the switch (lib/acting-as.ts), not from here.

export type OrganizationRole = "admin" | "member";

export interface OrganizationView {
  id: string;
  name: string;
  external_id: string;
  created_at: string;
  role?: OrganizationRole;
  /** What the reader may do as it: every member permission for an admin. */
  permissions?: MemberPermission[];
  /** What is left of the reader's allowance on spend, where an admin set one. */
  allowance_left_micro_usd?: number;
  /** Its verified domain, where one is shown (read from GET /organizations/:id). */
  domain?: { domain: string; confirmed_at: string; unconfirmed_since: string | null } | null;
  /** Whether its public record names who acted for it. */
  names_people?: boolean;
}

export interface GrantRow {
  id: string;
  permission: OrganizationPermission;
  account_id: string | null;
  deployment_id: string | null;
  granted_at: string;
  granted_by: string | null;
  /** For spend: the owls (micro-USD) the grantee may spend in all, or null for the whole balance. */
  allowance_micro_usd: number | null;
  allowance_spent_micro_usd: number;
}

export interface MemberView {
  account_id: string;
  display_name: string;
  avatar_url: string | null;
  role: OrganizationRole;
  added_at: string;
  added_by: string | null;
  /** What they may do as the organization: every member permission for an admin. */
  permissions: MemberPermission[];
  /** Their live grants, for withdrawing. Empty for an admin. */
  grants: GrantRow[];
}

export interface InvitationView {
  id: string;
  role: OrganizationRole;
  made_at: string;
  made_by: string | null;
  expires_at: string;
  state: "open" | "accepted" | "cancelled" | "expired";
  accepted_by: string | null;
}

export interface LogEntry {
  id: string;
  at: string;
  kind: string;
  credential: "session" | "operator";
  actor: { id: string; display_name: string } | null;
  detail: Record<string, unknown>;
}

export interface OldKeyView {
  id: string;
  name: string;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
}

export interface ConversionView {
  id: string;
  account: { id: string; display_name: string };
  name: string;
  first_admin: { id: string; display_name: string };
  asked_at: string;
  keeps: { live_api_keys: number; publishers: number; published_pages: number };
}

export interface InvitationRead {
  organization: { id: string; name: string };
  role: OrganizationRole;
  state: InvitationView["state"];
  expires_at: string;
}

const org = (id: string) => `/organizations/${pathSegment(id)}`;

export async function listMyOrganizations(me: string): Promise<OrganizationView[]> {
  return (await accountFetch<{ organizations: OrganizationView[] }>("/organizations", { actingUser: me })).organizations;
}

export async function createOrganization(me: string, name: string): Promise<OrganizationView> {
  return (await accountFetch<{ organization: OrganizationView }>("/organizations", { method: "POST", body: { name }, actingUser: me })).organization;
}

export async function getOrganization(me: string, id: string): Promise<OrganizationView> {
  return (await accountFetch<{ organization: OrganizationView }>(org(id), { actingUser: me })).organization;
}

export async function renameOrganization(me: string, id: string, name: string): Promise<OrganizationView> {
  return (await accountFetch<{ organization: OrganizationView }>(org(id), { method: "PATCH", body: { name }, actingUser: me })).organization;
}

export async function listMembers(me: string, id: string): Promise<MemberView[]> {
  return (await accountFetch<{ members: MemberView[] }>(`${org(id)}/members`, { actingUser: me })).members;
}

export async function setRole(me: string, id: string, accountId: string, role: OrganizationRole): Promise<void> {
  await accountFetch(`${org(id)}/members/${pathSegment(accountId)}`, { method: "PUT", body: { role }, actingUser: me });
}

export async function removeMember(me: string, id: string, accountId: string): Promise<void> {
  await accountFetch(`${org(id)}/members/${pathSegment(accountId)}`, { method: "DELETE", actingUser: me });
}

export async function listInvitations(me: string, id: string): Promise<InvitationView[]> {
  return (await accountFetch<{ invitations: InvitationView[] }>(`${org(id)}/invitations`, { actingUser: me })).invitations;
}

export async function makeInvitation(me: string, id: string, role: OrganizationRole): Promise<{ invitation: InvitationView; token: string }> {
  return accountFetch(`${org(id)}/invitations`, { method: "POST", body: { role }, actingUser: me });
}

export async function cancelInvitation(me: string, id: string, invitationId: string): Promise<void> {
  await accountFetch(`${org(id)}/invitations/${pathSegment(invitationId)}`, { method: "DELETE", actingUser: me });
}

export async function readInvitation(me: string, token: string): Promise<InvitationRead> {
  return (await accountFetch<{ invitation: InvitationRead }>(`/organization-invitations/${pathSegment(token)}`, { actingUser: me })).invitation;
}

export async function acceptInvitation(me: string, token: string): Promise<OrganizationView> {
  return (await accountFetch<{ organization: OrganizationView }>(`/organization-invitations/${pathSegment(token)}/accept`, { method: "POST", actingUser: me })).organization;
}

export async function listLog(me: string, id: string, limit = 100): Promise<LogEntry[]> {
  return (await accountFetch<{ log: LogEntry[] }>(`${org(id)}/log?limit=${limit}`, { actingUser: me })).log;
}

export async function listOldKeys(me: string, id: string): Promise<OldKeyView[]> {
  return (await accountFetch<{ keys: OldKeyView[] }>(`${org(id)}/old-keys`, { actingUser: me })).keys;
}

export async function revokeOldKey(me: string, id: string, keyId: string): Promise<void> {
  await accountFetch(`${org(id)}/old-keys/${pathSegment(keyId)}`, { method: "DELETE", actingUser: me });
}

export async function getOpenConversion(me: string): Promise<ConversionView | null> {
  return (await accountFetch<{ conversion: ConversionView | null }>("/account-conversion", { actingUser: me })).conversion;
}

export async function askConversion(me: string, name: string, firstAdminId: string): Promise<ConversionView> {
  return (await accountFetch<{ conversion: ConversionView }>("/account-conversion", { method: "POST", body: { name, first_admin_id: firstAdminId }, actingUser: me })).conversion;
}

export async function cancelConversion(me: string): Promise<void> {
  await accountFetch("/account-conversion", { method: "DELETE", actingUser: me });
}

export async function listConversionsForMe(me: string): Promise<ConversionView[]> {
  return (await accountFetch<{ conversions: ConversionView[] }>("/account-conversions/for-me", { actingUser: me })).conversions;
}

export async function acceptConversion(me: string, conversionId: string): Promise<OrganizationView> {
  return (await accountFetch<{ organization: OrganizationView }>(`/account-conversions/${pathSegment(conversionId)}/accept`, { method: "POST", actingUser: me })).organization;
}

// ---- reading as the organization, for its own pages ----

export async function organizationAccount(me: string, id: string): Promise<{ entitlement: Entitlement; packs: OwlPack[] }> {
  return accountFetch(`/users/me`, { actingUser: me, actingOrganization: id });
}

export async function organizationLedger(me: string, id: string, limit = 50): Promise<OwlLedgerEntry[]> {
  return (await accountFetch<{ entries: OwlLedgerEntry[] }>(`/billing/ledger?limit=${limit}`, { actingUser: me, actingOrganization: id })).entries;
}

export async function organizationMandates(me: string, id: string): Promise<GrantView[]> {
  return (await accountFetch<{ grants: GrantView[] }>(`/grants`, { actingUser: me, actingOrganization: id })).grants;
}

export async function organizationCheckout(me: string, id: string, packId: string): Promise<string> {
  const r = await accountFetch<{ checkout_url: string }>("/billing/checkout", {
    method: "POST",
    body: { pack_id: packId, return_to: `/account/organizations/${id}?tab=billing` },
    actingUser: me,
    actingOrganization: id,
  });
  return r.checkout_url;
}

// ---- what each member and deployment may do as the organization ----

export async function listOrganizationGrants(me: string, id: string): Promise<GrantRow[]> {
  return (await accountFetch<{ grants: GrantRow[] }>(`${org(id)}/grants`, { actingUser: me })).grants;
}

export async function grantPermission(
  me: string,
  id: string,
  grant: { permission: OrganizationPermission; account_id?: string; deployment_id?: string }
): Promise<GrantRow[]> {
  return (await accountFetch<{ grants: GrantRow[] }>(`${org(id)}/grants`, { method: "POST", body: grant, actingUser: me })).grants;
}

/** A key or MCP client a member made to act as the organization (docs/organizations.md, "Other credentials"). */
export interface CredentialRow {
  kind: "api_key" | "mcp_client";
  id: string;
  name: string;
  account_id: string;
  made_at: string;
  last_used_at: string | null;
  /** The person's own client, which may act as the organization on the calls that name it. Revoking it ends that alone. */
  on_named_calls?: boolean;
}

export async function listOrganizationCredentials(me: string, id: string): Promise<CredentialRow[]> {
  return (await accountFetch<{ credentials: CredentialRow[] }>(`${org(id)}/credentials`, { actingUser: me })).credentials;
}

export async function revokeOrganizationCredential(me: string, id: string, kind: CredentialRow["kind"], credentialId: string): Promise<void> {
  await accountFetch(`${org(id)}/credentials/${kind === "api_key" ? "api_key" : "mcp_client"}/${pathSegment(credentialId)}`, {
    method: "DELETE",
    actingUser: me,
  });
}

export async function setGrantAllowance(me: string, id: string, grantId: string, allowanceOwls: number | null): Promise<GrantRow[]> {
  return (
    await accountFetch<{ grants: GrantRow[] }>(`${org(id)}/grants/${pathSegment(grantId)}/allowance`, {
      method: "PUT",
      body: { allowance_owls: allowanceOwls },
      actingUser: me,
    })
  ).grants;
}

export async function withdrawGrant(me: string, id: string, grantId: string): Promise<GrantRow[]> {
  return (await accountFetch<{ grants: GrantRow[] }>(`${org(id)}/grants/${pathSegment(grantId)}`, { method: "DELETE", actingUser: me })).grants;
}

// ---- connected deployments ----

export type { DeploymentGrant } from "./organization-permissions";
import type { DeploymentGrant } from "./organization-permissions";

export interface ConnectRequestView {
  code: string;
  suggested_name: string;
  hosting: string;
  hosting_words: string;
  key_id: string;
  asked_grants: DeploymentGrant[];
  /** The grants its settings need, each with why, where it said. */
  needs?: Array<{ grant: DeploymentGrant; why: string | null }>;
  /** Where its own site is, as it stated. */
  address?: string | null;
  expires_at: string;
  state: "waiting" | "approved" | "denied" | "expired";
  your_organizations: Array<{ id: string; name: string }>;
  /** Organizations the reader is only a member of, with the admins who can approve it there. */
  member_organizations?: Array<{ id: string; name: string; admins: string[] }>;
}

export interface DeploymentView {
  id: string;
  name: string;
  hosting: string;
  hosting_words: string;
  key_id: string;
  /** Where its own site is, as it stated when it connected. */
  address?: string | null;
  approved_at: string;
  approved_by: string | null;
  retired_at: string | null;
  grants: DeploymentGrant[];
  last_write_at: string | null;
  recent_writes: Array<{ method: string; route: string; status: number; at: string }>;
}

export async function readConnectRequest(me: string, code: string): Promise<ConnectRequestView> {
  return (await accountFetch<{ request: ConnectRequestView }>(`/connect-requests/${pathSegment(code)}`, { actingUser: me })).request;
}

export async function approveConnectRequest(
  me: string,
  code: string,
  organizationId: string,
  name: string,
  grants: DeploymentGrant[],
  allowanceOwls: number | null = null
): Promise<{ deployment_id: string; return_to?: string | null }> {
  return accountFetch(`/connect-requests/${pathSegment(code)}/approve`, {
    method: "POST",
    body: { organization_id: organizationId, grants, ...(name ? { name } : {}), ...(allowanceOwls !== null ? { allowance_owls: allowanceOwls } : {}) },
    actingUser: me,
  });
}

export async function denyConnectRequest(me: string, code: string): Promise<void> {
  await accountFetch(`/connect-requests/${pathSegment(code)}/deny`, { method: "POST", actingUser: me });
}

export async function approveByHand(
  me: string,
  id: string,
  request: string,
  name: string,
  grants: DeploymentGrant[],
  allowanceOwls: number | null
): Promise<{ deployment_id: string; key_id: string }> {
  return accountFetch(`${org(id)}/deployments/by-hand`, {
    method: "POST",
    body: { request, grants, ...(name ? { name } : {}), ...(allowanceOwls !== null ? { allowance_owls: allowanceOwls } : {}) },
    actingUser: me,
  });
}

export interface ReceivedReport {
  period: string;
  revision: number;
  owls_spent: string;
  deployment_identifier: string;
  deployment: { id: string; name: string } | null;
  via: "signed" | "uploaded" | "account_key";
  received_at: string;
  body: string;
}

/** What Minerval has recorded against the organization (admins only). */
export async function listReceivedReports(me: string, id: string): Promise<ReceivedReport[]> {
  return (await accountFetch<{ reports: ReceivedReport[] }>(`${org(id)}/usage-reports?limit=400`, { actingUser: me })).reports;
}

/** Upload a usage report a deployment wrote as a file, recorded against the organization as if sent. */
export async function uploadUsageReport(me: string, id: string, report: string): Promise<{ recorded: boolean; period: string; revision: number }> {
  return accountFetch(`${org(id)}/usage-reports`, { method: "POST", body: { report }, actingUser: me });
}

/**
 * Submit a page or mandate package a deployment of the organization wrote as
 * a file, acting as the organization: checked and admitted as if the
 * deployment had sent it.
 */
export async function submitCarriedPackage(me: string, id: string, kind: "page" | "mandate", pkg: unknown): Promise<Record<string, unknown>> {
  return accountFetch(kind === "page" ? "/published-pages" : "/published-mandates", {
    method: "POST",
    body: { package: pkg },
    actingUser: me,
    actingOrganization: id,
  });
}

// ---- a verified domain (docs/organizations.md, "A verified domain") ----

export interface DomainView {
  id: string;
  domain: string;
  record: { name: string; type: "TXT"; value: string };
  state: "waiting" | "looking" | "not_theirs" | "confirmed" | "unconfirmed" | "lapsed";
  added_at: string;
  verified_at: string | null;
  confirmed_at: string | null;
  unconfirmed_since: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  finding: string | null;
  in_words: string;
}

export async function listDomains(me: string, id: string): Promise<DomainView[]> {
  return (await accountFetch<{ domains: DomainView[] }>(`${org(id)}/domains`, { actingUser: me })).domains;
}
export async function addDomain(me: string, id: string, domain: string): Promise<DomainView> {
  return (await accountFetch<{ domain: DomainView }>(`${org(id)}/domains`, { method: "POST", body: { domain }, actingUser: me })).domain;
}
export async function checkDomain(me: string, id: string, domainId: string): Promise<DomainView> {
  return (await accountFetch<{ domain: DomainView }>(`${org(id)}/domains/${pathSegment(domainId)}/check`, { method: "POST", actingUser: me })).domain;
}
export async function removeDomain(me: string, id: string, domainId: string): Promise<void> {
  await accountFetch(`${org(id)}/domains/${pathSegment(domainId)}`, { method: "DELETE", actingUser: me });
}

// ---- signing in to its deployments with minerval.ai (docs/organizations.md, "Signing in") ----

export interface SignInClient {
  id: string;
  client_id: string;
  name: string;
  redirect_uris: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export async function listSignInClients(me: string, id: string): Promise<SignInClient[]> {
  return (await accountFetch<{ clients: SignInClient[] }>(`${org(id)}/oidc-clients`, { actingUser: me })).clients;
}
export async function makeSignInClient(me: string, id: string, name: string, redirectUris: string[]): Promise<SignInClient & { client_secret: string; issuer: string }> {
  return (await accountFetch<{ client: SignInClient & { client_secret: string; issuer: string } }>(`${org(id)}/oidc-clients`, {
    method: "POST",
    body: { name, redirect_uris: redirectUris },
    actingUser: me,
  })).client;
}
export async function revokeSignInClient(me: string, id: string, clientId: string): Promise<void> {
  await accountFetch(`${org(id)}/oidc-clients/${pathSegment(clientId)}`, { method: "DELETE", actingUser: me });
}

/** An admin chooses whether the organization's public record names who acted for it. */
export async function setOrganizationNaming(me: string, id: string, on: boolean): Promise<{ names_people: boolean }> {
  return accountFetch(`${org(id)}/naming`, { method: "PUT", body: { names_people: on }, actingUser: me });
}

export async function retireDeployment(me: string, id: string, deploymentId: string): Promise<void> {
  await accountFetch(`${org(id)}/deployments/${pathSegment(deploymentId)}`, { method: "DELETE", actingUser: me });
}

export async function listDeployments(me: string, id: string): Promise<DeploymentView[]> {
  return (await accountFetch<{ deployments: DeploymentView[] }>(`${org(id)}/deployments`, { actingUser: me })).deployments;
}
