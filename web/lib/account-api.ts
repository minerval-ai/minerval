import "server-only";
import { WEB_VERSION, WEB_VERSION_HEADER } from "./version";
import type { LabelLayers } from "./label-layers";
import type { OrderProgress } from "./types";
import type {
  AttemptSummary, BountyStatus, OpenPrizeClaim, PrizeClaimStatus, RequestFacets, RequestItem,
} from "./types";
import { viewerExternalId } from "./viewer";

// Server-only client for the account/keys/usage half of the API (#70).
// Authenticates with the frontend's service key and acts on behalf of the
// signed-in user via x-acting-user. Nothing here ever reaches the browser.
//
// Account data must never be cached across users — every call is no-store
// (unlike the public claim reads in api.ts, which revalidate on a window).

const BASE = process.env.MINERVAL_API_URL?.replace(/\/$/, "");
const KEY = process.env.MINERVAL_API_KEY;

export function accountApiConfigured(): boolean {
  return Boolean(BASE);
}

class AccountApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** The parsed error body, for routes that return state with a failure. */
    readonly payload?: Record<string, unknown>
  ) {
    super(message);
  }
}
export { AccountApiError };

// An id as exactly one segment of a backend path. Ids arrive from route
// params, which Next has already percent-decoded, and from form fields, and
// every request here carries the service key, so a raw "/", "?" or "#" in an
// id would rewrite the path or query of a privileged request. Encoding keeps
// those inside the segment; "." and ".." are refused because URL parsing
// resolves them as dot segments even when encoded. The API's ids are UUIDs,
// which encoding leaves unchanged; a refused id reads as unknown (404), as a
// missing one does.
export function pathSegment(id: string): string {
  if (id === "." || id === "..") {
    throw new AccountApiError(
      `Minerval API: no resource has id ${JSON.stringify(id)}`,
      404
    );
  }
  return encodeURIComponent(id);
}

// Who a call acts for. A call that names its user acts for them. One that
// names nobody is for anybody on the public graph; in a members-only
// deployment the API serves no such call, so it is made for the signed-in
// reader (lib/viewer.ts, which answers null everywhere else). `noViewer` is
// for the one call that is made before there is a session to read: the
// account's own provisioning at sign-in.
async function actingFor(options: { actingUser?: string; noViewer?: true }): Promise<string | null> {
  if (options.actingUser) return options.actingUser;
  if (options.noViewer) return null;
  return viewerExternalId();
}

// Who an act on the public graph is made as (docs/organizations.md, "Acting
// as the organization"). "switch" is what the person chose in the header:
// themselves, or an organization they may act for (lib/acting-as.ts). "self"
// is for a page that is the person's own, such as their account, which shows
// what is theirs whoever they are acting as. A helper that takes no `as`
// always acts as the person.
export type ActAs = "switch" | "self";

async function actingAs(as: ActAs): Promise<{ actingOrganization?: string }> {
  if (as === "self") return {};
  // Loaded when first asked, not at the top: it reads the request's cookies
  // (next/headers), which the root unit suite, importing this module without
  // the web app's packages, cannot load. Where it cannot be loaded this is
  // not running in the web app, and acting as the person is the safe answer.
  let acting: typeof import("./acting-as") | null = null;
  try {
    acting = await import("./acting-as");
  } catch {
    return {};
  }
  const org = await acting.actingOrganization();
  return org ? { actingOrganization: org.id } : {};
}

export async function accountFetch<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    actingUser?: string;
    noViewer?: true;
    /**
     * An organization the signed-in person acts as (docs/organizations.md,
     * "Acting as the organization"). The API checks that they are a live
     * member and hold the permission the route needs.
     */
    actingOrganization?: string;
  } = {}
): Promise<T> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const acting = await actingFor(options);
  const res = await fetch(`${BASE}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(KEY ? { "x-api-key": KEY } : {}),
      [WEB_VERSION_HEADER]: WEB_VERSION,
      ...(acting ? { "x-acting-user": acting } : {}),
      ...(options.actingOrganization ? { "x-acting-organization": options.actingOrganization } : {}),
      ...(options.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    cache: "no-store",
  });
  if (!res.ok) {
    let code: string | undefined;
    let message = `Minerval API ${res.status} for ${path}`;
    let body: Record<string, unknown> | undefined;
    try {
      // Two error shapes exist: flat { error, code } on the account routes and
      // an { error: { code, message } } envelope on the governed write routes.
      const payload = (await res.json()) as {
        error?: string | { code?: string; message?: string };
        code?: string;
      };
      body = payload as Record<string, unknown>;
      if (typeof payload.error === "string") {
        code = payload.code;
        message = payload.error;
      } else if (payload.error) {
        code = payload.error.code ?? payload.code;
        if (payload.error.message) message = payload.error.message;
      }
    } catch {
      // non-JSON error body; keep the generic message
    }
    throw new AccountApiError(message, res.status, code, body);
  }
  return (await res.json()) as T;
}

// A response passed on as the API sends it, for a file too large to hold:
// the body is not read here. The caller checks `ok`.
export async function accountFetchRaw(path: string, actingUser: string): Promise<Response> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  return fetch(`${BASE}${path}`, {
    headers: {
      ...(KEY ? { "x-api-key": KEY } : {}),
      [WEB_VERSION_HEADER]: WEB_VERSION,
      "x-acting-user": actingUser,
    },
    cache: "no-store",
  });
}

// The multipart sibling of accountFetch (docs/mathematics.md §8.4): a
// FormData body is forwarded as received, files included, with the same
// service key and acting-user header. No content-type is set by hand; fetch
// writes the multipart boundary itself. The API validates independently of
// the BFF.
async function accountFetchForm<T>(
  path: string,
  form: FormData,
  options: { method?: string; actingUser?: string } = {}
): Promise<T> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const acting = await actingFor(options);
  const res = await fetch(`${BASE}${path}`, {
    method: options.method ?? "POST",
    headers: {
      ...(KEY ? { "x-api-key": KEY } : {}),
      ...(acting ? { "x-acting-user": acting } : {}),
    },
    body: form,
    cache: "no-store",
  });
  if (!res.ok) {
    let code: string | undefined;
    let message = `Minerval API ${res.status} for ${path}`;
    try {
      const payload = (await res.json()) as {
        error?: string | { code?: string; message?: string };
        code?: string;
      };
      if (typeof payload.error === "string") {
        code = payload.code;
        message = payload.error;
      } else if (payload.error) {
        code = payload.error.code ?? payload.code;
        if (payload.error.message) message = payload.error.message;
      }
    } catch {
      // non-JSON error body; keep the generic message
    }
    throw new AccountApiError(message, res.status, code);
  }
  return (await res.json()) as T;
}
export { accountFetchForm };

// --- shapes (the API speaks snake_case) -------------------------------------

export interface AccountUser {
  id: string;
  external_id: string | null;
  display_name: string;
  email: string | null;
  avatar_url: string | null;
  reputation_score: number;
  trust_level: string;
  owls_earned: number;
  contribution_standing: string;
  bad_faith_flags: number;
  contributions_accepted: number;
  contributions_rejected: number;
  contributions_escalated: number;
  is_verified: boolean;
  is_suspended: boolean;
  /** A supporter's hold on spending and contributing (docs/support.md); absent from an older API. */
  spending_hold?: { held_at: string; reason: string | null } | null;
  /** What the account says it holds or can do, shown on its public profile; absent from an older API. */
  capability_note?: string | null;
  created_at: string;
  last_active_at: string;
  // Owls granted as prizes (docs/mathematics.md §8.7), kept apart from
  // owls_earned so the leaderboard keeps its meaning. Absent before the
  // mathematics API ships.
  owls_prized?: number;
  open_prize_claims?: OpenPrizeClaim[];
}

export interface Entitlement {
  owl_balance: number;
  owl_balance_micro_usd: number;
  owl_price_micro_usd: number;
  /** What one owl of spend covers, in micro-USD of metered cost ($1). */
  owl_cost_micro_usd: number;
  /** Per-operation ceilings in owls. The charge is metered cost, never more. */
  caps_owls: Record<string, number>;
  credits_enabled: boolean;
  /**
   * True where the deployment creates its own owls and sells none, with what
   * an owl is there in the API's own words. Absent everywhere else.
   */
  owls_created_here?: boolean;
  owls_statement?: string;
  signup_grant_owls: number;
  monthly_grant_owls: number;
}

export interface OwlPack {
  id: string;
  owls: number;
  name: string | null;
  price_cents: number;
  discount_percent: number;
}

export interface OwlLedgerEntry {
  id: string;
  amount_micro_usd: number;
  reason: string;
  op: string | null;
  claim_id: string | null;
  contribution_id: string | null;
  job_id: string | null;
  /** On a return: the id of the charge it returns part of, when known. */
  settles_entry_id: string | null;
  created_at: string;
}

export interface ApiKeyMeta {
  id: string;
  name: string;
  key_prefix: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  /** The label the key works at, where the deployment holds more than one (fixed when made). */
  label?: string;
  /** The organization the key acts as (docs/organizations.md, "Other credentials"), or null for the person's own. */
  acting_for?: string | null;
  /** Whether the key only reads, and the one view it reads where it was made for one. */
  read_only?: boolean;
  view_id?: string | null;
}

export interface UsageBucket {
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_micro_usd: number;
}

export interface UsageSummary {
  days: number;
  totals: UsageBucket;
  by_day: Array<{ date: string } & UsageBucket>;
  by_key: Array<
    { api_key_id: string | null; key_name: string | null } & UsageBucket
  >;
  by_agent: Array<{ agent: string } & UsageBucket>;
  entitlement: Entitlement;
}

// --- calls -------------------------------------------------------------------

export async function provisionUser(input: {
  externalId: string;
  displayName: string;
  email?: string | null;
  // Whether the provider vouched that the address is the person's.
  emailVerified?: boolean;
  avatarUrl?: string | null;
  // The groups a single sign-on's claims carried: all of them, or absent
  // for a sign-in that names no groups at all.
  groups?: string[];
  // The email domain the provider vouched for at this sign-in, or null for
  // none (lib/members.ts, verifiedEmailDomain). Absent leaves the last one.
  emailDomain?: string | null;
  // The guest this person was on /ask, whose conversations go with them.
  guestExternalId?: string | null;
}): Promise<AccountUser> {
  const r = await accountFetch<{ user: AccountUser }>("/users/provision", {
    method: "POST",
    // Called from the sign-in itself, before the session exists.
    noViewer: true,
    body: {
      external_id: input.externalId,
      display_name: input.displayName,
      ...(input.email ? { email: input.email } : {}),
      ...(input.emailVerified ? { email_verified: true } : {}),
      ...(input.avatarUrl ? { avatar_url: input.avatarUrl } : {}),
      ...(input.groups ? { groups: input.groups } : {}),
      ...(input.emailDomain !== undefined ? { email_domain: input.emailDomain } : {}),
      ...(input.guestExternalId ? { guest_external_id: input.guestExternalId } : {}),
    },
  });
  return r.user;
}

// What the signed-in account holds in a members-only deployment (the API's
// GET /permissions/mine, a route only such a deployment has). `member` is
// false for an account no administrator has granted anything, which the
// gate tells the person (components/MembersGate.tsx).
export interface MyPermissions {
  account: { id: string; display_name: string | null; external_id: string | null };
  member: boolean;
  /** The permissions held, each once, whatever label or party it is held at. */
  permissions: string[];
  /** Each live grant that reaches the account, directly or through a group or an email domain. */
  grants: Array<{
    permission: string;
    label?: string;
    party?: { id: string; name: string };
    through_group?: string;
    through_email_domain?: string;
  }>;
  /** The labels the account may read. */
  clearance: string[];
  /** How many private graphs the person administers. Absent from an API that predates it. */
  graphs_administered?: number;
  raw_source_labels: string[];
  groups: string[];
  /** The verified email domain this sign-in carried, if any. Absent from an API that predates domain grants. */
  email_domain?: string | null;
  /** For a person who holds nothing: the email domains a grant lets in. */
  email_domains_let_in?: string[];
  /**
   * Whether a person who holds nothing can become the first administrator by
   * giving the code the API printed (docs/accounts.md, "The first administrator").
   */
  awaiting_first_administrator?: boolean;
  /** Which labels are the bottom layers here (lib/label-layers.ts). Absent from an API that predates them. */
  label_layers?: LabelLayers;
}

export async function fetchMyPermissions(externalId: string): Promise<MyPermissions> {
  return accountFetch<MyPermissions>("/permissions/mine", { actingUser: externalId });
}

// One way an account signs in (docs/accounts.md, "Signing in more than one
// way"). last_sign_in_at is null for the account's own sign-in where it has
// not signed in since sign-ins were kept.
export interface AccountSignIn {
  provider: string;
  email: string | null;
  email_verified: boolean;
  linked_at: string;
  last_sign_in_at: string | null;
}

export async function fetchAccount(externalId: string): Promise<{
  user: AccountUser;
  sign_ins?: AccountSignIn[];
  entitlement: Entitlement;
  packs: OwlPack[];
  // The signed-in claimant's prize claims (§8.7), live and settled; empty
  // until the mathematics API serves them, at either level of the payload.
  open_prize_claims: OpenPrizeClaim[];
}> {
  const r = await accountFetch<{
    user: AccountUser;
    sign_ins?: AccountSignIn[];
    entitlement: Entitlement;
    packs: OwlPack[];
    open_prize_claims?: OpenPrizeClaim[];
  }>("/users/me", { actingUser: externalId });
  const claims = r.open_prize_claims ?? r.user?.open_prize_claims ?? [];
  return { ...r, open_prize_claims: Array.isArray(claims) ? claims : [] };
}

export async function fetchUsage(
  externalId: string,
  days = 30
): Promise<UsageSummary> {
  return accountFetch(`/usage?days=${days}`, { actingUser: externalId });
}

export async function listApiKeys(externalId: string): Promise<ApiKeyMeta[]> {
  const r = await accountFetch<{ keys: ApiKeyMeta[] }>("/api-keys", {
    actingUser: externalId,
  });
  return r.keys;
}

export async function createApiKey(
  externalId: string,
  name: string,
  label?: string,
  actingFor?: string,
  /** The key only reads, and reads one view alone where it is named (docs/accounts.md, "Read-only keys"). */
  readOnly?: { viewId?: string }
): Promise<ApiKeyMeta & { key: string }> {
  return accountFetch("/api-keys", {
    method: "POST",
    // Where the deployment holds material at more than one label, the key
    // works at the one named here, fixed for its life (docs/accounts.md).
    // On minerval.ai it may be made to act as an organization the person may
    // act for (docs/organizations.md, "Other credentials").
    body: {
      name,
      ...(label ? { label } : {}),
      ...(actingFor ? { acting_for: actingFor } : {}),
      ...(readOnly ? { read_only: true, ...(readOnly.viewId ? { view_id: readOnly.viewId } : {}) } : {}),
    },
    actingUser: externalId,
  });
}

// --- Owls --------------------------------------------------------------------

/** Start a Stripe Checkout session for an owl pack; returns the payment URL. */
export async function createOwlPackCheckout(
  externalId: string,
  packId: string,
  returnTo?: string | null
): Promise<string> {
  const r = await accountFetch<{ checkout_url: string }>("/billing/checkout", {
    method: "POST",
    body: { pack_id: packId, ...(returnTo ? { return_to: returnTo } : {}) },
    actingUser: externalId,
  });
  return r.checkout_url;
}

export async function fetchOwlLedger(
  externalId: string,
  limit = 50
): Promise<OwlLedgerEntry[]> {
  const r = await accountFetch<{ entries: OwlLedgerEntry[] }>(
    `/billing/ledger?limit=${limit}`,
    { actingUser: externalId }
  );
  return r.entries;
}

export async function revokeApiKey(
  externalId: string,
  keyId: string
): Promise<void> {
  await accountFetch(`/api-keys/${pathSegment(keyId)}`, {
    method: "DELETE",
    actingUser: externalId,
  });
}

// --- Assessment orders & budget jobs (owl economy, demand side) --------------

export interface AssessmentOrderView {
  id: string;
  claim_id: string;
  contribution_id: string | null;
  status: string;
  /** The quoted ceiling for this order; the settled charge can be less. */
  price_cap_owls: number;
  charged: boolean;
  /** What a finished order cost once its unused part was returned. */
  cost_owls: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

/** Order a (re)assessment of a claim. Charged when the run starts. */
export async function createAssessmentOrder(
  externalId: string,
  claimId: string,
  /**
   * A label the person holds that reads the node's label: the assessment is
   * made and read there, beside the node's own judgment (docs/accounts.md,
   * "The label a request works at"). Left out, the node's own label.
   */
  label?: string,
  as: ActAs = "switch"
): Promise<AssessmentOrderView> {
  const r = await accountFetch<{ order: AssessmentOrderView }>(
    `/claims/${pathSegment(claimId)}/order`,
    { method: "POST", actingUser: externalId, ...(await actingAs(as)), ...(label ? { body: { label } } : {}) }
  );
  return r.order;
}

/** The user's open order for one claim (the claim-page poll), or null. */
export async function getOpenOrderForClaim(
  externalId: string,
  claimId: string,
  as: ActAs = "switch"
): Promise<AssessmentOrderView | null> {
  const r = await accountFetch<{ orders: AssessmentOrderView[] }>(
    `/orders?claim_id=${encodeURIComponent(claimId)}`,
    { actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.orders[0] ?? null;
}

export async function listAssessmentOrders(
  externalId: string,
  as: ActAs = "switch"
): Promise<AssessmentOrderView[]> {
  const r = await accountFetch<{ orders: AssessmentOrderView[] }>("/orders", {
    actingUser: externalId, ...(await actingAs(as)),
  });
  return r.orders;
}

/** One of the account's orders with its progress: the node's card and what the Steward's run is doing. */
export async function getAssessmentOrderProgress(
  externalId: string,
  orderId: string,
  as: ActAs = "switch"
): Promise<{ order: AssessmentOrderView; progress?: OrderProgress }> {
  return accountFetch(`/orders/${pathSegment(orderId)}?progress=true`, {
    actingUser: externalId, ...(await actingAs(as)),
  });
}

/** Cancel a pending order (free — pending orders are uncharged). */
export async function cancelAssessmentOrder(
  externalId: string,
  orderId: string,
  as: ActAs = "switch"
): Promise<{ cancelled: boolean; refunded: boolean }> {
  return accountFetch(`/orders/${pathSegment(orderId)}`, {
    method: "DELETE",
    actingUser: externalId, ...(await actingAs(as)),
  });
}

export interface BudgetJobView {
  id: string;
  kind: string;
  claim_id: string | null;
  status: string;
  budget_owls: number;
  spent_owls: number;
  checkpoint: {
    assessed?: number;
    subtree?: { pending: number; deferred: number; done: number };
    note?: string;
    last_claim_id?: string;
    /** Passes by what they concluded (#1027): recorded, stood, waiting, unconcluded, ... */
    outcomes?: Record<string, number>;
    /** What the most recent pass concluded, in a reader's words. */
    last_outcome?: string;
    /** The nodes whose pass ended without a conclusion, newest first. */
    unconcluded?: Array<{ claim_id: string; outcome: string }>;
  } | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface DecompositionFunded {
  mandate_id: string;
  budget_owls: number;
  grantmaker_share_owls: number;
}

/** Fund a decomposition of a claim: a mandate on it, with an owl budget. */
export async function createDecomposition(
  externalId: string,
  claimId: string,
  budgetOwls: number,
  as: ActAs = "switch"
): Promise<DecompositionFunded> {
  return accountFetch<DecompositionFunded>(`/claims/${pathSegment(claimId)}/decompose`, {
    method: "POST",
    body: { budget_owls: budgetOwls },
    actingUser: externalId, ...(await actingAs(as)),
  });
}

export async function listBudgetJobs(
  externalId: string,
  as: ActAs = "switch"
): Promise<BudgetJobView[]> {
  const r = await accountFetch<{ jobs: BudgetJobView[] }>("/budget-jobs", {
    actingUser: externalId, ...(await actingAs(as)),
  });
  return r.jobs;
}

export async function getBudgetJob(
  externalId: string,
  jobId: string,
  as: ActAs = "switch"
): Promise<BudgetJobView> {
  const r = await accountFetch<{ job: BudgetJobView }>(
    `/budget-jobs/${pathSegment(jobId)}`,
    { actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.job;
}

export async function topUpBudgetJob(
  externalId: string,
  jobId: string,
  owls: number,
  as: ActAs = "switch"
): Promise<BudgetJobView> {
  const r = await accountFetch<{ job: BudgetJobView }>(
    `/budget-jobs/${pathSegment(jobId)}/topup`,
    { method: "POST", body: { owls }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.job;
}

export async function cancelBudgetJob(
  externalId: string,
  jobId: string,
  as: ActAs = "switch"
): Promise<{ cancelled: boolean; refunded_owls: number }> {
  return accountFetch(`/budget-jobs/${pathSegment(jobId)}/cancel`, {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
  });
}

// --- Grants (grantmakers) ----------------------------------------------------

export interface GrantView {
  id: string;
  name: string;
  policy: string;
  status: string;
  scope_claim_id: string | null;
  scope_query: string | null;
  budget_owls: number;
  spent_owls: number;
  budget_status: string | null;
  budget_job_id: string;
  plan: {
    strategy?: string;
    // claim_id for assess/reassess/deepen items; url for ingest items.
    items?: Array<{
      claim_id?: string;
      url?: string;
      // A propose item's wording (#656).
      text?: string;
      action: string;
      rationale: string;
    }>;
  } | null;
  plan_cursor: number;
  funded_assessments: Array<{
    claim_id: string;
    text: string;
    status: string;
    assessed_at: string;
  }>;
  created_at: string;
  updated_at: string;
}

export async function createGrant(
  externalId: string,
  input: {
    name: string;
    policy: string;
    budgetOwls: number;
    scopeClaimId?: string | null;
    scopeQuery?: string | null;
  }
): Promise<GrantView> {
  const r = await accountFetch<{ grant: GrantView }>("/grants", {
    method: "POST",
    actingUser: externalId,
    body: {
      name: input.name,
      policy: input.policy,
      budget_owls: input.budgetOwls,
      ...(input.scopeClaimId ? { scope_claim_id: input.scopeClaimId } : {}),
      ...(input.scopeQuery ? { scope_query: input.scopeQuery } : {}),
    },
  });
  return r.grant;
}

export async function listGrants(externalId: string, as: ActAs = "switch"): Promise<GrantView[]> {
  const r = await accountFetch<{ grants: GrantView[] }>("/grants", {
    actingUser: externalId, ...(await actingAs(as)),
  });
  return r.grants;
}

export async function getGrant(
  externalId: string,
  grantId: string,
  as: ActAs = "switch"
): Promise<GrantView> {
  const r = await accountFetch<{ grant: GrantView }>(`/grants/${pathSegment(grantId)}`, {
    actingUser: externalId, ...(await actingAs(as)),
  });
  return r.grant;
}

/** Write or clear the account's own capability note (always as the person: an organization's is its admins'). */
export async function setCapabilityNote(externalId: string, note: string | null): Promise<{ capability_note: string | null }> {
  return accountFetch<{ capability_note: string | null }>(`/users/me/capability-note`, {
    method: "PUT",
    body: { note },
    actingUser: externalId,
  });
}

export async function approveGrant(
  externalId: string,
  grantId: string,
  as: ActAs = "switch"
): Promise<GrantView> {
  const r = await accountFetch<{ grant: GrantView }>(
    `/grants/${pathSegment(grantId)}/approve`,
    { method: "POST", actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.grant;
}

export async function topUpGrant(
  externalId: string,
  grantId: string,
  owls: number,
  as: ActAs = "switch"
): Promise<GrantView> {
  const r = await accountFetch<{ grant: GrantView }>(
    `/grants/${pathSegment(grantId)}/topup`,
    { method: "POST", body: { owls }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.grant;
}

export async function cancelGrant(
  externalId: string,
  grantId: string,
  as: ActAs = "switch"
): Promise<{ cancelled: boolean; refunded_owls: number }> {
  return accountFetch(`/grants/${pathSegment(grantId)}/cancel`, {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
  });
}

// --- Contributions (#174) ----------------------------------------------------

export interface SubmittedContribution {
  id: string;
  claim_id: string | null;
  contribution_type: string;
  content: string;
  evidence_urls: string[];
  submitted_at: string;
  review_status: string;
  /** Set for a type that asks for a fresh pass on its node: whether that pass was paid for now. */
  assess_on_accept?: boolean;
  /** What happens to that pass on acceptance, in the API's words. */
  pass_message?: string;
}

export async function submitContribution(
  externalId: string,
  input: {
    /** Empty for a challenge made through a published page of a node the public graph does not hold. */
    claimId: string;
    contributionType: string;
    content: string;
    evidenceUrls?: string[];
    mergeTargetClaimId?: string;
    proposedCanonicalForm?: string;
    /** A published page, when the contribution is made through it. */
    aboutPublishedPageId?: string;
    /** With propose_request: the published mandate the request is put to. */
    addressedToMandate?: string;
    displayName?: string;
    /** false: never pay for the pass it asks for. Left out: pay when the balance covers it. */
    assess?: boolean;
  },
  as: ActAs = "switch"
): Promise<SubmittedContribution> {
  const r = await accountFetch<{ contribution: SubmittedContribution; assess_on_accept?: boolean; message?: string }>(
    "/contributions",
    {
      method: "POST",
      actingUser: externalId, ...(await actingAs(as)),
      body: {
        ...(input.claimId ? { claim_id: input.claimId } : {}),
        contribution_type: input.contributionType,
        content: input.content,
        ...(input.evidenceUrls?.length
          ? { evidence_urls: input.evidenceUrls }
          : {}),
        ...(input.mergeTargetClaimId
          ? { merge_target_claim_id: input.mergeTargetClaimId }
          : {}),
        ...(input.proposedCanonicalForm
          ? { proposed_canonical_form: input.proposedCanonicalForm }
          : {}),
        ...(input.aboutPublishedPageId
          ? { about_published_page_id: input.aboutPublishedPageId }
          : {}),
        ...(input.addressedToMandate
          ? { addressed_to_mandate: input.addressedToMandate }
          : {}),
        ...(input.displayName
          ? { contributor_display_name: input.displayName }
          : {}),
        ...(input.assess === false ? { assess: false } : {}),
      },
    }
  );
  return {
    ...r.contribution,
    ...(r.assess_on_accept !== undefined ? { assess_on_accept: r.assess_on_accept } : {}),
    ...(r.message ? { pass_message: r.message } : {}),
  };
}

/** Intake (#157): propose a claim not yet in the graph; reviewed before it materializes. */
export async function proposeClaimIntake(
  externalId: string,
  input: { claim: string; label?: string; assess?: boolean },
  as: ActAs = "switch"
): Promise<{ id: string; review_status: string }> {
  const r = await accountFetch<{
    contribution: { id: string; review_status: string };
  }>("/claims/propose", {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
    body: {
      claim: input.claim,
      ...(input.label ? { label: input.label } : {}),
      ...(input.assess === false ? { assess: false } : {}),
    },
  });
  return r.contribution;
}

/**
 * Propose an artifact (constitution §II.6): here, a model or an artifact of
 * another kind, sending the text of one of the user's saved pages with
 * it as material for its Steward (#1324). Reviewed before anything is minted,
 * like any proposal.
 */
export async function proposeArtifactIntake(
  externalId: string,
  input: { subtype: "model" | "other"; specification: string; pageId: string; label?: string; assess?: boolean },
  as: ActAs = "switch"
): Promise<{ id: string; review_status: string }> {
  const r = await accountFetch<{ contribution: { id: string; review_status: string } }>("/claims/propose-artifact", {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
    body: {
      subtype: input.subtype,
      specification: input.specification,
      page_id: input.pageId,
      ...(input.label ? { label: input.label } : {}),
      ...(input.assess === false ? { assess: false } : {}),
    },
  });
  return r.contribution;
}

/**
 * Propose an artifact (constitution §II.6) of any kind by its specification
 * or title, optionally with the proposer's own material for its Steward, on
 * the public graph or at a label the person reads. Reviewed before anything
 * is minted, like any proposal.
 */
export async function proposeArtifact(
  externalId: string,
  input: { subtype: "list" | "timeline" | "view" | "model" | "other"; specification: string; parts?: unknown; material?: string; label?: string },
  as: ActAs = "switch"
): Promise<{ id: string; review_status: string }> {
  const r = await accountFetch<{ contribution: { id: string; review_status: string } }>("/claims/propose-artifact", {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
    body: {
      subtype: input.subtype,
      specification: input.specification,
      ...(input.parts !== undefined ? { parts: input.parts } : {}),
      ...(input.material ? { material: input.material } : {}),
      ...(input.label ? { label: input.label } : {}),
    },
  });
  return r.contribution;
}

// --- OAuth consent (remote MCP connectors) -----------------------------------

export interface OAuthRequestView {
  id: string;
  status: string;
  expired: boolean;
  scope: string | null;
  client: {
    name: string;
    uri: string | null;
    logo_uri: string | null;
    redirect_host: string;
  };
}

export async function fetchOAuthRequest(
  requestId: string
): Promise<OAuthRequestView> {
  return accountFetch(`/oauth/requests/${pathSegment(requestId)}`);
}

/**
 * Approve as the signed-in user; returns the client redirect URL. On a
 * members-only deployment that holds more than one label, `label` names the
 * one the client's tokens work at, and the API refuses an approval without it
 * (LABEL_REQUIRED). `actingFor` is for the public graph, and so is `mayActFor`:
 * the organizations a client that acts as the person may act as on the calls
 * that name one.
 */
export async function approveOAuthRequest(
  externalId: string,
  requestId: string,
  { actingFor, mayActFor, label }: { actingFor?: string; mayActFor?: string[]; label?: string } = {}
): Promise<string> {
  const body = {
    ...(actingFor ? { acting_for: actingFor } : {}),
    ...(mayActFor?.length ? { may_act_for: mayActFor } : {}),
    ...(label ? { label } : {}),
  };
  const r = await accountFetch<{ redirect_to: string }>(
    `/oauth/requests/${pathSegment(requestId)}/approve`,
    { method: "POST", actingUser: externalId, ...(Object.keys(body).length > 0 ? { body } : {}) }
  );
  return r.redirect_to;
}

export async function denyOAuthRequest(requestId: string): Promise<string> {
  const r = await accountFetch<{ redirect_to: string }>(
    `/oauth/requests/${pathSegment(requestId)}/deny`,
    { method: "POST" }
  );
  return r.redirect_to;
}

// --- granting conversations (the way grants are created) ---------------------

export interface GrantConversationMessage {
  role: "user" | "assistant";
  content: string;
  at: string;
  /** Set on a message the funder's Assistant wrote for them. */
  via?: "assistant";
}

export interface GrantMandateView {
  title: string;
  objective: string;
  scope_claim_id: string | null;
  scope_query: string | null;
  plan: {
    strategy: string;
    items: Array<{
      action: "propose" | "assess" | "reassess" | "deepen" | "ingest";
      claim_id?: string;
      claim_ref?: string;
      ref?: string;
      kind?: string;
      text?: string;
      url?: string;
      rationale: string;
    }>;
  };
  expected_cost_owls: number;
  expected_cost_usd: number;
  notes: string | null;
  /** What the funder must read before funding; funding is refused until they are acknowledged. */
  warnings?: MandateWarningView[];
}

export interface MandateWarningView {
  id: string;
  about: string;
  text: string;
  raised_by: "grantmaker" | "platform";
}

export interface GrantConversationView {
  id: string;
  status: "active" | "proposed" | "funded" | "declined" | "abandoned";
  /** The draft's title, or before there is a draft the conversation's own. */
  title: string | null;
  messages: GrantConversationMessage[];
  message_count?: number;
  mandate: GrantMandateView | null;
  mandate_sha256?: string | null;
  grant_id: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * What sending a message returns (#905): its place in the conversation and
 * the turn it started, not the transcript. The BFF routes read the
 * conversation once after a send, since the chat components render whole
 * conversations.
 */
export interface GrantSentMessageView {
  id: string;
  status: GrantConversationView["status"];
  title: string | null;
  message: { index: number; role: "user" | "assistant"; at: string } | null;
  message_count: number;
  mandate_sha256: string | null;
  turn: { state: "replying" | "idle" | "failed"; error: string | null };
  grant_id: string | null;
}

export async function startGrantConversation(
  externalId: string,
  message: string,
  /** The label the conversation and its mandate work at, where the deployment holds more than one. */
  label?: string,
  as: ActAs = "switch"
): Promise<GrantSentMessageView> {
  const r = await accountFetch<{ conversation: GrantSentMessageView }>(
    "/grant-conversations",
    { method: "POST", body: { message, ...(label ? { label } : {}) }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

export async function continueGrantConversation(
  externalId: string,
  conversationId: string,
  message: string,
  as: ActAs = "switch"
): Promise<GrantSentMessageView> {
  const r = await accountFetch<{ conversation: GrantSentMessageView }>(
    `/grant-conversations/${pathSegment(conversationId)}/messages`,
    { method: "POST", body: { message }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

export async function fundGrantConversation(
  externalId: string,
  conversationId: string,
  budgetOwls: number,
  acknowledgeWarnings?: boolean | string[],
  as: ActAs = "switch"
): Promise<{ grant_id: string; conversation: { id: string; status: string } }> {
  return accountFetch(`/grant-conversations/${pathSegment(conversationId)}/fund`, {
    method: "POST",
    body: {
      budget_owls: budgetOwls,
      ...(acknowledgeWarnings !== undefined ? { acknowledge_warnings: acknowledgeWarnings } : {}),
    },
    actingUser: externalId, ...(await actingAs(as)),
  });
}

/** A granting conversation as a list shows it: no messages, its draft's title. */
export interface GrantConversationSummary {
  id: string;
  status: GrantConversationView["status"];
  title: string | null;
  message_count: number;
  turn: { state: "replying" | "idle" | "failed" };
  grant_id: string | null;
  updated_at: string;
}

/** The user's conversations with Grantmakers, newest first. */
export async function listGrantConversations(externalId: string, as: ActAs = "switch"): Promise<GrantConversationSummary[]> {
  const r = await accountFetch<{ conversations: GrantConversationSummary[] }>("/grant-conversations", {
    actingUser: externalId, ...(await actingAs(as)),
  });
  return r.conversations;
}

export async function getGrantConversation(
  externalId: string,
  conversationId: string,
  as: ActAs = "switch"
): Promise<GrantConversationView> {
  const r = await accountFetch<{ conversation: GrantConversationView }>(
    `/grant-conversations/${pathSegment(conversationId)}`,
    { actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

// --- public mandates ---------------------------------------------------------

export interface MandateSummaryView {
  id: string;
  title: string;
  objective: string | null;
  is_platform: boolean;
  /** A private graph's own mandate, funded by the graph's owner. */
  owners_own?: true;
  status: string;
  manager: string;
  // The funder's disclosure: shown as, named or not, and the stake they
  // declared in its subject. `declared` is false for a mandate funded
  // before funders were asked. Absent from an older API.
  funder?: { shown_as: string; named: boolean; declared: boolean; stake: string | null };
  budget_owls: number;
  spent_owls: number;
  contributor_count: number;
  action_mix: Record<string, number>;
  created_at: string | null;
  /**
   * Its label: who may read it. A deployment holds a General mandate at each
   * label, all with one title, so a list naming mandates names each by its
   * label as well. The API lists only mandates at labels the reader reads.
   * Absent from an older API.
   */
  label?: string;
}

export interface MandatePipelineRow {
  source_id: string;
  url: string;
  title: string | null;
  ingested_at: string | null;
  extraction_status: string | null;
  /** queued (waiting its turn), extracting, done or failed; null with no extraction. */
  extraction_stage?: "queued" | "extracting" | "done" | "failed" | null;
  extraction_started_at?: string | null;
  /** For a queued extraction, about how many are waiting ahead of it. */
  extraction_queued_ahead?: number | null;
  claims_linked: number;
  claims_assessed: number;
  avg_importance: number | null;
  max_importance: number | null;
  contested_claims: number;
  importance_histogram: number[];
}

export interface MandateRegrantEdge {
  grant_id: string;
  title: string;
  owls: number;
  note: string | null;
}

/** The mandate page's longer sections; each null when the mandate has none. */
export interface MandateTextView {
  scope: string | null;
  prize_policy: string | null;
  attempt_policy: string | null;
  refusals: string | null;
  disclosure: string | null;
}

/** A Correspondent the mandate funds (#563): a reader for an audience. */
export interface MandateCorrespondentView {
  id: string;
  title: string;
  brief: string;
  audience: string;
  status: "active" | "paused" | "retired";
  heartbeat_hours: number;
  triggers: string[];
  min_wake_hours: number;
  runs: number;
  updates: number;
  last_run_at: string | null;
  last_note: string | null;
  feed_path: string;
}

export interface MandateLookoutView {
  id: string;
  title: string;
  brief: string;
  status: "active" | "paused" | "retired";
  /** Paused because its budget cannot pay for a run; it resumes once its poster gives it one. Absent from an older API. */
  paused_for_fund?: boolean;
  heartbeat_hours: number;
  triggers: string[];
  model: string | null;
  /** The budget in its charge: held, out with runs, and its poster's guidance; absent from an older API. */
  budget?: { held_owls: number; out_owls: number; guidance: string | null };
  territory: { claim_ids: string[]; tag_ids: string[] };
  runs: number;
  flags: number;
  last_run_at: string | null;
  next_due_at: string | null;
  last_note: string | null;
  pending_events: number;
  precision: { flagged: number; ran: number; moved: number; ingests: number; notes: number };
  /** The feeds it follows (#305); absent from an older API. */
  feeds?: Array<{
    feed_id: string;
    title: string | null;
    url: string;
    status: string;
    wake: string;
    waiting: number;
    deferred: number;
  }>;
  created_by: string | null;
  created_at: string;
}

export interface MandateDetailView extends MandateSummaryView {
  /** What the mandate is placed to take up, in its funder's words; absent from an older API. */
  capability_note?: string | null;
  strategy: string | null;
  text?: MandateTextView;
  notes: string | null;
  scope_claim_id: string | null;
  scope_query: string | null;
  budget_status: string;
  // The public approval behind a platform-funded mandate (#529): the merged
  // pull request, who merged it, and the platform's granting conversation.
  platform_approval?: {
    approval_url: string;
    approved_by: string;
    mandate_sha256: string;
    budget_owls: number;
    conversation_id: string;
    funded_at: string;
  } | null;
  /** grant_id is null for a private graph, which is shown as its owner chose; `stake` is what that owner declared (§VIII.5). */
  funded_by_mandates: Array<Omit<MandateRegrantEdge, "grant_id"> & { grant_id: string | null; stake?: string }>;
  regrants_out: MandateRegrantEdge[];
  last_review: { at: string; note: string } | null;
  // The standing watches the mandate funds (docs/allocation.md, "Lookouts").
  lookouts?: MandateLookoutView[];
  // The readers the mandate funds for an audience (#563); absent from an older API.
  correspondents?: MandateCorrespondentView[];
  plan_items: Array<{
    action: "propose" | "assess" | "reassess" | "deepen" | "ingest" | "formalize" | "attempt_proof" | "sweep";
    claim_id?: string;
    /** In place of claim_id until the proposal it names is a node (#656). */
    claim_ref?: string;
    /** propose items: the label, kind and wording proposed, and the contribution filed. */
    ref?: string;
    kind?: string;
    text?: string;
    contribution_id?: string;
    url?: string;
    /** sweep items: a topic tag's slug, or "residual". */
    partition?: string;
    rationale: string;
    /** A standing order's tier and budget, when its author named them. */
    variant?: "standard" | "strong" | "max";
    budget_owls?: number;
    state: "done" | "current" | "queued" | "waiting" | "blocked" | "cancelled";
    /** The item's ledger standing; null before its first materialization. */
    ledger: {
      status: "open" | "running" | "done" | "cancelled" | "waiting" | "blocked";
      reason?: string;
      action_id?: string;
      exclusion_group?: string;
      checked_at: string;
      /** The commission a standing order placed, once it has. */
      order?: { budget_owls: number; tier: "standard" | "strong"; placed_at: string };
    } | null;
  }>;
  contributors: Array<{ name: string; owls: number; is_manager: boolean }>;
  // Every kind of work the mandate has paid for, counted whole; absent from
  // an older API, as are the five fields after it.
  work_counts?: MandateWorkCounts | null;
  findings?: Array<{ id: string; headline: string; importance: number; first_noted_at: string | null }>;
  grantmaker?: GrantmakerStanding | null;
  /** Its Grantmaker's latest sittings on the run log, newest first. */
  sittings?: Array<{
    run_id: string;
    started_at: string;
    finished_at: string | null;
    outcome: string | null;
    steps: number;
    public: boolean;
  }>;
  updates_total?: number;
  direction?: { text: string; at: string | null } | null;
  platform_faults?: Array<{ reason: string; since: string; waiting_rows: number }>;
  /**
   * What its Grantmaker has asked of the funder, newest first: for the
   * manager, and for anyone on a mandate directed in public.
   */
  funder_notes?: Array<{ at: string; note: string }>;
  /**
   * Set on a mandate directed in public: its conversation, funder notes,
   * working notes and the runs that direct it are public. Absent on a
   * mandate made before that rule, whose funder was promised privacy.
   */
  directed_in_public?: true;
  /** The Grantmaker's working notes, on a mandate directed in public. */
  workspace?: string | null;
  funded_assessments: Array<{
    claim_id: string;
    text: string;
    status: string;
    assessed_at: string | null;
  }>;
  pipeline: MandatePipelineRow[];
  // The domain skills the mandate's Grantmaker carries (skill names). The
  // Record block (docs/mathematics.md §7.10) renders only for a mandate
  // carrying the mathematics skill. Absent until the API serves it.
  skills?: string[];
  conversation_id?: string;
  is_manager?: boolean;
  // Mathematics (docs/mathematics.md §8.1, §8.3): the mandate's prize
  // numbers (a bounty holds against this mandate's own escrow), and the
  // house solver's attempts under it. Null and empty for every other
  // mandate, and until the API serves them.
  prizes: MandatePrizesView | null;
  attempts: AttemptSummary[];
}

/** A mandate's completed work, counted whole by kind. */
export interface MandateWorkCounts {
  assessments: { nodes: number; claims: number; questions: number; quantities: number; passes: number };
  sources: number;
  requests: number;
  research: number;
  proposals: number;
  findings: number;
}

/** Whether a mandate's Grantmaker is at work or waiting, and on what. */
export interface GrantmakerStanding {
  state: "working" | "waiting" | "none";
  check_in_at: string | null;
  runs_awaited: number;
  nodes_watched: number;
  spend_threshold: boolean;
}

export type MandateWorkKind = "assessments" | "sources" | "requests" | "research" | "proposals";

export interface MandateAssessedNode {
  claim_id: string;
  node_kind: "claim" | "question" | "quantity";
  text: string;
  verdict: string | null;
  confidence: number | null;
  importance: number | null;
  assessed_at: string | null;
  passes: number;
  /** The node's judgment in force now, which a later pass, paid for by anyone, may have written. */
  current_verdict?: string | null;
  current_assessed_at?: string | null;
}
export interface MandateRequestWork {
  request_id: string;
  ask: string;
  state: string;
  by: string;
  outcome: string | null;
  summary: string;
  budget_owls: number | null;
  at: string | null;
  runs: number;
}
export interface MandateResearchRun {
  id: string;
  run_id: string | null;
  claim_id: string | null;
  request_id: string | null;
  task: string;
  status: string;
  spent_owls: number | null;
  started_at: string | null;
  finished_at: string | null;
}
export interface MandateProposalRow {
  contribution_id: string;
  claim_id: string | null;
  type: string;
  text: string;
  review_status: string;
  submitted_at: string | null;
}
export interface MandateWorkPage<T = unknown> {
  kind: MandateWorkKind;
  total: number;
  items: T[];
}

/** One page of one kind of a mandate's completed work; null when it cannot be read. */
export async function fetchMandateWork<T = unknown>(
  mandateId: string,
  opts: { kind: MandateWorkKind; node?: string; order?: string; offset?: number; limit?: number },
  externalId?: string | null
): Promise<MandateWorkPage<T> | null> {
  const params = new URLSearchParams({ kind: opts.kind });
  if (opts.node) params.set("node", opts.node);
  if (opts.order) params.set("order", opts.order);
  if (opts.offset) params.set("offset", String(opts.offset));
  if (opts.limit) params.set("limit", String(opts.limit));
  try {
    return await accountFetch<MandateWorkPage<T>>(
      `/mandates/${pathSegment(mandateId)}/work?${params}`,
      externalId ? { actingUser: externalId } : {}
    );
  } catch {
    return null;
  }
}

/** A mandate's Grantmaker's kept updates, newest first. */
export async function fetchMandateUpdates(
  mandateId: string,
  opts: { offset?: number; limit?: number } = {},
  externalId?: string | null
): Promise<{ total: number; updates: Array<{ at: string; note: string }> }> {
  const params = new URLSearchParams();
  if (opts.offset) params.set("offset", String(opts.offset));
  if (opts.limit) params.set("limit", String(opts.limit));
  try {
    return await accountFetch(
      `/mandates/${pathSegment(mandateId)}/updates${params.size > 0 ? `?${params}` : ""}`,
      externalId ? { actingUser: externalId } : {}
    );
  } catch {
    return { total: 0, updates: [] };
  }
}

// All derived and none stored (§8.1), in owls at cost: the escrow, what is
// held in open bounties, what was paid, the prize-review reserve, and the
// headroom that remains after every hold and every other commitment.
export interface MandatePrizesView {
  escrow_micro_usd: number;
  held_micro_usd: number;
  paid_micro_usd: number;
  review_reserve_micro_usd: number;
  headroom_micro_usd: number;
  bounties_posted: number;
  bounties_total_micro_usd: number;
  prizes_paid: number;
  owls_paid: number;
  bounties: Array<{
    claim_id: string;
    text: string;
    amount_micro_usd: number;
    status: BountyStatus;
    opened_at: string | null;
    submissions: number;
    outcome: string | null;
  }>;
}

export async function listMandates(): Promise<MandateSummaryView[]> {
  // Every field of each row: the API answers a short row by default.
  const r = await accountFetch<{ mandates: MandateSummaryView[] }>("/mandates?detail=full");
  return r.mandates;
}

export type MandateScope = "all" | "platform" | "mine";
export type MandateListState = "live" | "any" | "active" | "paused" | "finished" | "needs_you";
export type MandateOrder = "budget" | "recent" | "newest" | "backers" | "needs_you";

export interface MandateListRow extends MandateSummaryView {
  budget_status: string;
  updated_at: string | null;
  assessments: number;
  needs_you?: boolean;
}

export interface MandateListPage {
  mandates: MandateListRow[];
  total: number;
  states: Record<MandateListState, number>;
  scopes: { all: number; platform: number; mine: number | null };
}

/** One page of the list of mandates, with the counts its tabs and filters show. */
export async function fetchMandatesPage(
  opts: { scope?: MandateScope; state?: MandateListState; q?: string; order?: MandateOrder; offset?: number; limit?: number },
  externalId?: string | null
): Promise<MandateListPage> {
  const params = new URLSearchParams();
  if (opts.scope) params.set("scope", opts.scope);
  if (opts.state) params.set("state", opts.state);
  if (opts.q) params.set("q", opts.q);
  if (opts.order) params.set("order", opts.order);
  if (opts.offset) params.set("offset", String(opts.offset));
  if (opts.limit) params.set("limit", String(opts.limit));
  // Every field of each row: the API answers a short row by default.
  params.set("detail", "full");
  return accountFetch<MandateListPage>(
    `/mandates${params.size > 0 ? `?${params}` : ""}`,
    externalId ? { actingUser: externalId } : {}
  );
}

export async function fetchMandateView(
  mandateId: string,
  externalId?: string | null
): Promise<MandateDetailView> {
  // The whole mandate, as the page renders it: the API answers a summary by
  // default (the plan a page at a time, other lists cut short).
  const r = await accountFetch<{ mandate: MandateDetailView }>(
    `/mandates/${pathSegment(mandateId)}?detail=full`,
    externalId ? { actingUser: externalId } : {}
  );
  return {
    ...r.mandate,
    prizes: r.mandate.prizes ?? null,
    attempts: Array.isArray(r.mandate.attempts) ? r.mandate.attempts : [],
  };
}

export async function contributeToMandateApi(
  externalId: string,
  mandateId: string,
  owls: number,
  as: ActAs = "switch"
): Promise<MandateDetailView> {
  const r = await accountFetch<{ mandate: MandateDetailView }>(
    `/mandates/${pathSegment(mandateId)}/contribute`,
    { method: "POST", body: { owls }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.mandate;
}

// --- claim allocations (chip in toward one assessment) -----------------------

export interface ClaimAllocationResult {
  allocated_owls: number;
  unspent_owls: number;
  covered: boolean;
}

export async function allocateToClaim(
  externalId: string,
  claimId: string,
  owls: number,
  as: ActAs = "switch"
): Promise<ClaimAllocationResult> {
  return accountFetch(`/claims/${pathSegment(claimId)}/contribute`, {
    method: "POST",
    body: { owls },
    actingUser: externalId, ...(await actingAs(as)),
  });
}

// --- request allocations (chip in toward the work on a request) -------------

export interface RequestAllocationResult {
  allocated_owls: number;
  backing_owls: number;
  variant: "scope" | "full";
  covered: boolean;
}

export async function allocateToRequest(
  externalId: string,
  requestId: string,
  owls: number,
  as: ActAs = "switch"
): Promise<RequestAllocationResult> {
  return accountFetch(`/requests/${pathSegment(requestId)}/contribute`, {
    method: "POST",
    body: { owls },
    actingUser: externalId, ...(await actingAs(as)),
  });
}

// Say on a request's record, under the account's name, that it is taking the
// request up (POST /requests/:id/take-up). `already` when it said so before.
export async function takeUpRequest(
  externalId: string,
  requestId: string,
  as: ActAs = "switch"
): Promise<{ work_id: string; already: boolean; in_words: string }> {
  return accountFetch(`/requests/${pathSegment(requestId)}/take-up`, {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
  });
}

// Say on a request's record that you sent it to the party it is asked of, who is not on Minerval.
export async function sayRequestSent(
  externalId: string,
  requestId: string,
  channel: string
): Promise<{ already: boolean; in_words: string }> {
  return accountFetch(`/requests/${pathSegment(requestId)}/sent`, {
    method: "POST",
    body: { channel },
    actingUser: externalId,
  });
}

// The requests index as the signed-in reader sees it: the same as anyone's,
// plus what is asked of them (asked=me, facets.asked.mine).
export async function fetchRequestsPageAs(
  externalId: string,
  query: URLSearchParams
): Promise<{ requests: RequestItem[]; total: number; facets: RequestFacets | null }> {
  const res = await accountFetch<{ requests: RequestItem[]; total?: number; facets?: RequestFacets }>(
    `/requests?${query.toString()}`,
    { actingUser: externalId }
  );
  return { requests: res.requests, total: res.total ?? res.requests.length, facets: res.facets ?? null };
}

// --- prize claims (docs/mathematics.md §8.4, §8.7) ---------------------------

// What the filing returns (201): the new prize claim's id, the contribution
// it is filed as, its queued state, the time of receipt (the claimant's
// priority), and its tie group when another submission arrived within the
// tie window.
export interface FiledPrizeClaim {
  prize_claim_id: string;
  contribution_id: string;
  status: PrizeClaimStatus;
  submitted_at: string;
  tie_group: string | null;
}

export interface SubmittedPrizeClaim {
  prize_claim: FiledPrizeClaim;
  contribution: { id: string; review_status: string } | null;
}

/**
 * File a prize claim: multipart under the API's field names
 * (lib/prize-forms.ts), forwarded with the session. No owl charge.
 */
export async function submitPrizeClaim(
  externalId: string,
  claimId: string,
  form: FormData
): Promise<SubmittedPrizeClaim> {
  const r = await accountFetchForm<{ prize_claim: FiledPrizeClaim }>(
    `/claims/${pathSegment(claimId)}/prize-claims`,
    form,
    { actingUser: externalId }
  );
  const filed = r.prize_claim;
  return {
    prize_claim: filed,
    contribution: filed?.contribution_id
      ? { id: filed.contribution_id, review_status: "pending" }
      : null,
  };
}

export interface PrizePayeeInput {
  legal_name: string;
  // ISO 3166-1 alpha-2.
  country: string;
  us_person: boolean;
  // A U.S. person who will give a valid taxpayer identification number on
  // the W-9 is paid without backup withholding; the API defaults this to
  // false, which withholds 24 percent, so it is always sent explicitly.
  has_tin: boolean;
  // A non-U.S. person claiming a treaty or foreign-source position on the
  // W-8BEN; the API defaults this to false, which withholds 30 percent.
  treaty_position: boolean;
  // The one-time code issued to this session for the payee steps: a leaked
  // consumer key must not redirect a prize.
  code: string;
}

/** The winner's identity and residency step (POST /prize-claims/:id/payee). */
export async function submitPrizePayee(
  externalId: string,
  prizeClaimId: string,
  input: PrizePayeeInput
): Promise<{
  prize_claim_id: string;
  payee: { country: string; us_person: boolean; identity_recorded_at: string };
}> {
  return accountFetch(`/prize-claims/${pathSegment(prizeClaimId)}/payee`, {
    method: "POST",
    body: input,
    actingUser: externalId,
  });
}

/**
 * The tax form (W-9 or W-8BEN), stored as a restricted attachment
 * (POST /prize-claims/:id/attachments: the file part `tax_form`, `kind`,
 * and the payee-step `code`).
 */
export async function uploadPrizeTaxForm(
  externalId: string,
  prizeClaimId: string,
  form: FormData
): Promise<{ attachment_id: string }> {
  return accountFetchForm(`/prize-claims/${pathSegment(prizeClaimId)}/attachments`, form, {
    actingUser: externalId,
  });
}

export type PrizeCodePurpose = "payee" | "withdraw";

export interface IssuedPrizeCode {
  code: string;
  expires_at: string;
  purpose: PrizeCodePurpose;
  // The API's own note on how the code reaches the claimant; in this
  // version it is returned to the session and nothing is sent.
  delivery: string;
}

/**
 * Issue a one-time code for the payee steps or a withdrawal
 * (POST /prize-claims/:id/code). Returned to the claimant's session only.
 */
export async function requestPrizeClaimCode(
  externalId: string,
  prizeClaimId: string,
  purpose: PrizeCodePurpose
): Promise<IssuedPrizeCode> {
  return accountFetch(`/prize-claims/${pathSegment(prizeClaimId)}/code`, {
    method: "POST",
    body: { purpose },
    actingUser: externalId,
  });
}

// --- the Assistant (#646) ----------------------------------------------------

export interface AssistantCitationView {
  id: string;
  kind: string;
  text: string;
  status: string | null;
  standing: string | null;
  contestation: number | null;
  confidence?: number | null;
  assessed_at?: string | null;
  url: string;
}

export type AssistantCardView =
  | { type: "held"; id: string }
  | { type: "grant_conversation"; id: string }
  | { type: "page"; id: string };

export interface AssistantMessageView {
  role: "user" | "assistant";
  content: string;
  at: string;
  citations?: AssistantCitationView[];
  worked?: Array<{ tool: string; count: number }>;
  cost_micro_usd?: number;
  cards?: AssistantCardView[];
  stopped?: "user" | "balance";
}

export interface AssistantHeldActionView {
  id: string;
  tool: string;
  /** What the tool does, in a few words. */
  label: string;
  kind: string;
  kind_label: string;
  input: Record<string, unknown>;
  status: "held" | "running" | "done" | "declined" | "failed";
  ran_without_asking: boolean;
  result: { ok?: boolean; text?: string } | null;
  created_at: string;
  decided_at: string | null;
}

export interface AssistantModelView {
  id: string;
  name: string;
  default: boolean;
}

export interface AssistantSummaryView {
  id: string;
  title: string;
  spent_micro_usd: number;
  turn_state: "replying" | "idle" | "failed";
  created_at: string;
  updated_at: string;
}

export interface AssistantConversationView extends AssistantSummaryView {
  model: string;
  models: AssistantModelView[];
  messages: AssistantMessageView[];
  held_actions: AssistantHeldActionView[];
  allowed_kinds: {
    conversation: string[];
    always: string[];
    labels: Record<string, string>;
  };
  turn: {
    state: "replying" | "idle" | "failed";
    error: string | null;
    partial: string | null;
    note: string | null;
    /** What the running turn has done so far, newest last. */
    activity: Array<{ tool: string; about: string | null }>;
    cost_micro_usd: number;
    stopping: boolean;
  };
  balance_micro_usd: number;
  /** Set for a guest's conversation (docs/accounts.md, "Guests"). */
  guest?: GuestView;
}

export interface AssistantHome {
  conversations: AssistantSummaryView[];
  models: AssistantModelView[];
  balance_micro_usd: number;
  allowed_kinds: { always: string[]; labels: Record<string, string> };
  /** Set for a guest (docs/accounts.md, "Guests"). */
  guest?: GuestView;
}

/** The terms visitors without an account use the Assistant on. */
export interface GuestTermsView {
  owls: number;
  daily_owls: number;
  per_address_per_day: number;
  signup_owls: number;
}

export interface GuestView extends GuestTermsView {
  granted_owls: number;
}

/** Whether this deployment offers guests on /ask, and on what terms. */
export async function fetchGuestTerms(): Promise<{
  offered: boolean;
  terms: GuestTermsView;
  models: AssistantModelView[];
}> {
  return accountFetch("/users/guest", { noViewer: true });
}

/** A guest account for a visitor at `address` (lib/guest.ts). */
export async function makeGuest(address: string): Promise<{ external_id: string; granted_owls: number }> {
  const r = await accountFetch<{ guest: { external_id: string; granted_owls: number } }>("/users/guest", {
    method: "POST",
    noViewer: true,
    body: { address },
  });
  return r.guest;
}

export async function getAssistantHome(externalId: string, as: ActAs = "switch"): Promise<AssistantHome> {
  return accountFetch("/assistant/conversations", { actingUser: externalId, ...(await actingAs(as)) });
}

type AssistantConvo = { conversation: AssistantConversationView };

export async function startAssistantConversation(
  externalId: string,
  input: { message: string; model?: string; node_id?: string; label?: string },
  as: ActAs = "switch"
): Promise<AssistantConversationView> {
  const r = await accountFetch<AssistantConvo>("/assistant/conversations", {
    method: "POST",
    body: input,
    actingUser: externalId, ...(await actingAs(as)),
  });
  return r.conversation;
}

export async function getAssistantConversation(
  externalId: string,
  id: string,
  as: ActAs = "switch"
): Promise<AssistantConversationView> {
  const r = await accountFetch<AssistantConvo>(
    `/assistant/conversations/${pathSegment(id)}`,
    { actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

export async function sendAssistantMessage(
  externalId: string,
  id: string,
  message: string,
  as: ActAs = "switch"
): Promise<AssistantConversationView> {
  const r = await accountFetch<AssistantConvo>(
    `/assistant/conversations/${pathSegment(id)}/messages`,
    { method: "POST", body: { message }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

export async function stopAssistantTurn(
  externalId: string,
  id: string,
  as: ActAs = "switch"
): Promise<{ stopping: boolean }> {
  return accountFetch(`/assistant/conversations/${pathSegment(id)}/stop`, {
    method: "POST",
    body: {},
    actingUser: externalId, ...(await actingAs(as)),
  });
}

export async function setAssistantModel(
  externalId: string,
  id: string,
  model: string,
  as: ActAs = "switch"
): Promise<AssistantConversationView> {
  const r = await accountFetch<AssistantConvo>(
    `/assistant/conversations/${pathSegment(id)}`,
    { method: "PATCH", body: { model }, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

export async function deleteAssistantConversation(
  externalId: string,
  id: string,
  as: ActAs = "switch"
): Promise<{ deleted: boolean }> {
  return accountFetch(`/assistant/conversations/${pathSegment(id)}`, {
    method: "DELETE",
    actingUser: externalId, ...(await actingAs(as)),
  });
}

export async function decideAssistantHeldAction(
  externalId: string,
  id: string,
  actionId: string,
  body: {
    decision: "run" | "decline";
    allow?: { scope: "conversation" | "always" };
  },
  as: ActAs = "switch"
): Promise<AssistantConversationView> {
  const r = await accountFetch<AssistantConvo>(
    `/assistant/conversations/${pathSegment(id)}/held/${pathSegment(actionId)}`,
    { method: "POST", body, actingUser: externalId, ...(await actingAs(as)) }
  );
  return r.conversation;
}

export function setAssistantAllowance(
  externalId: string,
  kinds: string[]
): Promise<{ kinds: string[]; labels: Record<string, string> }> {
  return accountFetch("/assistant/allowance", {
    method: "PUT",
    body: { kinds },
    actingUser: externalId,
  });
}

// --- pages (#646): what an agent saved for the user to keep ------------------

export interface PageSummaryView {
  id: string;
  title: string;
  saved_at: string;
  created_at: string;
  page_url: string;
  /** The link anyone can read the page by, while it is shared. */
  shared_url: string | null;
}

/** What the graph held for a node when its page was saved. */
export interface PageHeld {
  status: string | null;
  standing: string | null;
  estimate: unknown | null;
}

export interface PageNodeView {
  id: string;
  kind: string;
  text: string;
  state: string;
  assessment_status: string | null;
  assessment_confidence: number | null;
  standing: string | null;
  estimate: unknown | null;
  unit: unknown | null;
  contestation: number | null;
  assessed_at: string | null;
  page_url: string;
  /** Present when the node has moved since the page was saved. */
  saved?: PageHeld;
}

export interface PageView extends PageSummaryView {
  body: string;
  nodes: Record<string, PageNodeView>;
  decompositions: Record<
    string,
    Array<{ id: string; relation: string | null; argument: string | null; stance: string | null }>
  >;
  unresolved: string[];
  versions: Array<{ title: string; saved_at: string }>;
}

export async function listPages(externalId: string): Promise<PageSummaryView[]> {
  const r = await accountFetch<{ pages: PageSummaryView[] }>("/pages", { actingUser: externalId });
  return r.pages;
}

export async function getPage(externalId: string, id: string): Promise<PageView> {
  const r = await accountFetch<{ page: PageView }>(`/pages/${pathSegment(id)}`, {
    actingUser: externalId,
  });
  return r.page;
}

export function savePage(
  externalId: string,
  input: { id: string; title: string; body: string }
): Promise<{ page: { id: string; unresolved: string[] } }> {
  return accountFetch("/pages", { method: "POST", body: input, actingUser: externalId });
}

export function deletePage(externalId: string, id: string): Promise<{ deleted: boolean }> {
  return accountFetch(`/pages/${pathSegment(id)}`, { method: "DELETE", actingUser: externalId });
}

// --- sharing a page by link, and watching a turn as it runs ------------------

export async function sharePage(externalId: string, id: string): Promise<PageSummaryView> {
  const r = await accountFetch<{ page: PageSummaryView }>(`/pages/${pathSegment(id)}/share`, {
    method: "POST",
    body: {},
    actingUser: externalId,
  });
  return r.page;
}

export function unsharePage(externalId: string, id: string): Promise<{ shared: boolean }> {
  return accountFetch(`/pages/${pathSegment(id)}/share`, {
    method: "DELETE",
    actingUser: externalId,
  });
}

/** What a holder of a shared link reads. */
export type SharedPageView = Pick<
  PageView,
  "title" | "saved_at" | "body" | "nodes" | "decompositions" | "unresolved"
>;

/** A page read by its shared link; null when nothing is shared there. */
export async function getSharedPage(token: string): Promise<SharedPageView | null> {
  try {
    const r = await accountFetch<{ page: SharedPageView }>(`/shared-pages/${pathSegment(token)}`);
    return r.page;
  } catch (err) {
    if (err instanceof AccountApiError && (err.status === 404 || err.status === 400)) return null;
    throw err;
  }
}

/**
 * The API's event stream of a conversation's running turn, to be passed on
 * to the browser as it arrives.
 */
export async function assistantTurnStream(
  externalId: string,
  id: string,
  signal: AbortSignal,
  as: ActAs = "switch"
): Promise<Response> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const acting = await actingAs(as);
  return fetch(`${BASE}/assistant/conversations/${pathSegment(id)}/stream`, {
    headers: {
      ...(KEY ? { "x-api-key": KEY } : {}),
      "x-acting-user": externalId,
      ...(acting.actingOrganization ? { "x-acting-organization": acting.actingOrganization } : {}),
      accept: "text/event-stream",
    },
    cache: "no-store",
    signal,
  });
}

// --- a view stated to the graph directly (constitution §II.7) -------------------

export interface SubmittedStatedView {
  stated_view: { id: string };
  contribution: { id: string; review_status: string; record_url?: string };
  message?: string;
}

/** State the signed-in account's own view on a node; reviewed before it shows. */
export async function submitStatedView(
  externalId: string,
  claimId: string,
  input: {
    statement: string;
    stance: string;
    probability?: number;
    figure?: Record<string, unknown>;
    reasons?: string;
    evidenceUrls?: string[];
    stake?: string;
    noStake?: boolean;
    displayName?: string;
  },
  as: ActAs = "switch"
): Promise<SubmittedStatedView> {
  return accountFetch<SubmittedStatedView>(`/claims/${pathSegment(claimId)}/stated-views`, {
    method: "POST",
    actingUser: externalId, ...(await actingAs(as)),
    body: {
      statement: input.statement,
      stance: input.stance,
      ...(input.probability !== undefined ? { probability: input.probability } : {}),
      ...(input.figure ? { figure: input.figure } : {}),
      ...(input.reasons ? { reasons: input.reasons } : {}),
      ...(input.evidenceUrls?.length ? { evidence_urls: input.evidenceUrls } : {}),
      ...(input.noStake ? { no_stake: true } : { stake: input.stake }),
      ...(input.displayName ? { contributor_display_name: input.displayName } : {}),
    },
  });
}

// --- following correspondents (#1281) -----------------------------------------
// An account's own follows and saved outputs. They are the person's, never an
// organization's they act for (the follow is a reader's choice), so each acts
// as the person.

import type { Follow, ListedOutput } from "./correspondents";

export async function listFollowedCorrespondents(externalId: string): Promise<Follow[]> {
  return (await accountFetch<{ following: Follow[] }>(`/correspondents/following`, { actingUser: externalId })).following;
}

export async function followCorrespondent(
  externalId: string,
  correspondentId: string,
  opts: { paused?: boolean } = {}
): Promise<{ follow: Follow }> {
  return accountFetch(`/correspondents/${pathSegment(correspondentId)}/follow`, {
    method: "PUT",
    body: opts,
    actingUser: externalId,
  });
}

export async function unfollowCorrespondent(externalId: string, correspondentId: string): Promise<{ unfollowed: boolean }> {
  return accountFetch(`/correspondents/${pathSegment(correspondentId)}/follow`, {
    method: "DELETE",
    actingUser: externalId,
  });
}

/** Outputs from what the account follows (paused ones left out), or that it saved. */
export async function listMyOutputs(
  externalId: string,
  which: "following" | "saved",
  opts: { before?: string; limit?: number } = {}
): Promise<{ updates: ListedOutput[]; next: string | null }> {
  const p = new URLSearchParams({ [which]: "true", limit: String(opts.limit ?? 20) });
  if (opts.before) p.set("before", opts.before);
  return accountFetch(`/correspondent-updates?${p}`, { actingUser: externalId });
}

export async function saveOutput(externalId: string, updateId: string, saved: boolean): Promise<{ saved: boolean }> {
  return accountFetch(`/correspondent-updates/${pathSegment(updateId)}/save`, {
    method: saved ? "PUT" : "DELETE",
    actingUser: externalId,
  });
}

/** A new address for the account's combined feed; the old one stops working. Shown once. */
export async function resetFollowingFeedKey(externalId: string): Promise<{ key: string; feed_url: string }> {
  return accountFetch(`/correspondents/following/feed-key`, { method: "POST", actingUser: externalId });
}

/** The OPML list of the account's follows, for importing into a feed reader. */
export async function followsOpml(externalId: string): Promise<string> {
  if (!BASE) throw new Error("MINERVAL_API_URL is not set");
  const res = await fetch(`${BASE}/correspondents/following/opml`, {
    headers: {
      ...(KEY ? { "x-api-key": KEY } : {}),
      [WEB_VERSION_HEADER]: WEB_VERSION,
      "x-acting-user": externalId,
    },
    cache: "no-store",
  });
  if (!res.ok) throw new AccountApiError(`Minerval API ${res.status} for the follows list`, res.status);
  return res.text();
}

// --- following correspondents by email (#1281) --------------------------------
// Signed in, the act is the person's and the API uses their verified address.
// Signed out, it goes as nobody (the web's own key, no acting user), and the
// address must be confirmed through the link mailed to it.

export interface EmailFollow {
  id: string;
  address: string;
  correspondent_id: string;
  title: string;
  name: string | null;
  cadence: "each" | "weekly";
  confirmed: boolean;
  created_at: string;
}

export async function followByEmail(
  externalId: string | null,
  correspondentId: string,
  body: { cadence: "each" | "weekly"; address?: string }
): Promise<{ outcome: "subscribed" | "confirmation_sent"; in_words?: string }> {
  return accountFetch(`/correspondents/${pathSegment(correspondentId)}/email-subscriptions`, {
    method: "POST",
    body,
    ...(externalId ? { actingUser: externalId } : { noViewer: true as const }),
  });
}

export async function listEmailFollows(externalId: string): Promise<EmailFollow[]> {
  return (await accountFetch<{ subscriptions: EmailFollow[] }>(`/email/subscriptions`, { actingUser: externalId }))
    .subscriptions;
}

export async function setEmailFollowCadence(
  externalId: string,
  id: string,
  cadence: "each" | "weekly"
): Promise<{ cadence: string }> {
  return accountFetch(`/email/subscriptions/${pathSegment(id)}`, { method: "PATCH", body: { cadence }, actingUser: externalId });
}

export async function stopEmailFollow(externalId: string, id: string): Promise<{ unsubscribed: boolean }> {
  return accountFetch(`/email/subscriptions/${pathSegment(id)}`, { method: "DELETE", actingUser: externalId });
}

/** Follow a confirmation link. Nobody need be signed in: the token is the proof. */
export async function confirmEmailFollow(
  token: string
): Promise<{ confirmed: boolean; correspondent: { id: string; name: string }; cadence: string }> {
  return accountFetch(`/email/confirm/${pathSegment(token)}`, { method: "POST", noViewer: true });
}

/** Follow an unsubscribe link. Nobody need be signed in: the token is the proof. */
export async function unsubscribeEmailFollow(
  token: string,
  scope: "one" | "weekly" = "one"
): Promise<{ unsubscribed: boolean; correspondent: { id: string; name: string } }> {
  const q = scope === "weekly" ? "?scope=weekly" : "";
  return accountFetch(`/email/unsubscribe/${pathSegment(token)}${q}`, { method: "POST", noViewer: true });
}
