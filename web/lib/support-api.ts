import "server-only";
import { accountFetch, pathSegment } from "./account-api";

// Support (docs/support.md): a supporter's reads and acts on an account, a
// person's own requests for help, and the public record. Every call acts for
// the signed-in person through the service key, and the API checks that a
// supporter holds the permission to support accounts.

export interface FoundAccount {
  id: string;
  display_name: string;
  email: string | null;
  external_id: string | null;
  kind: string;
  created_at: string;
  spending_held: boolean;
  matched_by: string;
}

export interface SupportAccount {
  id: string;
  display_name: string;
  email: string | null;
  external_id: string | null;
  kind: string;
  created_at: string;
  last_active_at: string;
  owl_balance: number;
  owl_balance_micro_usd: number;
  escrow_held_micro_usd: number;
  spending_hold: { held_at: string; reason: string | null } | null;
  standing: {
    reputation_score: number;
    contribution_standing: string;
    bad_faith_flags: number;
    contributions_accepted: number;
    contributions_rejected: number;
    is_suspended: boolean;
    suspension_reason: string | null;
    owls_earned: number;
  };
  organizations: Array<{ id: string; display_name: string; role: string; added_at: string }>;
  open_help_requests: number;
}

export interface SupportLedgerEntry {
  id: string;
  amount_micro_usd: number;
  reason: string;
  op: string | null;
  claim_id: string | null;
  contribution_id: string | null;
  job_id: string | null;
  settles_entry_id: string | null;
  created_at: string;
  correctable_micro_usd: number | null;
}

export interface SupportPurchase {
  session_id: string | null;
  owls: number;
  price_cents: number | null;
  started_at: string | null;
  credited: boolean;
  ledger_entry_id: string | null;
  credited_at: string | null;
}

export interface SupportWork {
  orders: Array<{
    id: string;
    claim_id: string;
    status: string;
    price_micro_usd: number;
    charged: boolean;
    created_at: string;
    completed_at: string | null;
    label: string;
    run_ids: string[];
  }>;
  budget_jobs: Array<{
    id: string;
    kind: string;
    claim_id: string | null;
    status: string;
    budget_micro_usd: number;
    spent_micro_usd: number;
    remaining_micro_usd: number;
    created_at: string;
    mandate_id: string | null;
    label: string;
    run_ids: string[];
  }>;
  mandates: Array<{ id: string; name: string | null; status: string; budget_job_id: string; is_platform: boolean; created_at: string }>;
  source_submissions: Array<{ id: string; contribution_type: string; review_status: string; source_id: string | null; submitted_at: string }>;
}

export interface SupportCredentials {
  api_keys: Array<{
    id: string;
    name: string;
    key_prefix: string;
    scope: string;
    read_only?: boolean;
    view_id?: string | null;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
    cost_micro_usd: number;
  }>;
  oauth_grants: Array<{ grant_id: string; client_name: string; created_at: string; last_used_at: string | null; revoked: boolean }>;
}

export interface SupportContributions {
  contributions: Array<{ id: string; contribution_type: string; claim_id: string | null; review_status: string; submitted_at: string; decision: string | null }>;
  appeals: Array<{ id: string; contribution_id: string; status: string; submitted_at: string; outcome: string | null }>;
}

export interface SupportAct {
  id: string;
  act: string;
  what: string;
  reason: string;
  owls: number;
  owls_micro_usd: number;
  ledger_entry_id: string | null;
  corrects_entry_id: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  help_request_id: string | null;
  by: string;
  by_id: string | null;
  via: string;
  /** How a supporter's act was made: at the desk ("page") or by an agent with their credential; null for the operator's. */
  made_through: string | null;
  by_agent: boolean;
  /** Who made it, as the account is shown: "Rae Okafor (an agent, with an API key)". */
  by_label: string;
  created_at: string;
}

export interface SupportCeilings {
  act_max_owls: number;
  day_max_owls: number;
  returned_last_24h_owls: number;
  left_today_owls: number;
}

export interface HelpMessage {
  id: string;
  from_support: boolean;
  author: string | null;
  made_through: string;
  /** A message from support that an agent wrote with a supporter's credential. */
  by_agent: boolean;
  author_label: string | null;
  body: string;
  created_at: string;
}

export interface HelpRequest {
  id: string;
  account_id: string;
  account_name: string;
  subject_kind: string | null;
  subject_id: string | null;
  subject: string | null;
  shares_content: boolean;
  status: "open" | "closed";
  opened_at: string;
  closed_at: string | null;
  closed_by_support: boolean | null;
  last_message_at: string | null;
  last_from_support: boolean | null;
  waiting_on: "support" | "person" | null;
  /** Passed to a person on the support team, and why (for supporters; the person is not shown the note). */
  handed_over_at: string | null;
  handover_note: string | null;
  messages?: HelpMessage[];
}

export interface SupportRecordRow {
  month: string;
  act: string;
  what: string;
  count: number;
  owls: number;
}

const acct = (id: string) => `/support/accounts/${pathSegment(id)}`;

// ---- a supporter's ----

/** The caller's ceilings, or null when the caller does not support accounts. */
export async function fetchSupportCeilings(externalId: string): Promise<SupportCeilings | null> {
  try {
    return await accountFetch<SupportCeilings>("/support/ceilings", { actingUser: externalId });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 403 || status === 404) return null;
    throw err;
  }
}

export async function findSupportAccounts(externalId: string, q: string): Promise<FoundAccount[]> {
  const r = await accountFetch<{ accounts: FoundAccount[] }>(`/support/accounts?q=${encodeURIComponent(q)}`, { actingUser: externalId });
  return r.accounts;
}

export async function fetchSupportAccount(externalId: string, accountId: string) {
  const id = acct(accountId);
  const [account, ledger, purchases, work, credentials, contributions, acts, requests] = await Promise.all([
    accountFetch<{ account: SupportAccount }>(id, { actingUser: externalId }).then((r) => r.account),
    accountFetch<{ entries: SupportLedgerEntry[] }>(`${id}/ledger?limit=200`, { actingUser: externalId }).then((r) => r.entries),
    accountFetch<{ purchases: SupportPurchase[] }>(`${id}/purchases`, { actingUser: externalId }).then((r) => r.purchases),
    accountFetch<SupportWork>(`${id}/work`, { actingUser: externalId }),
    accountFetch<SupportCredentials>(`${id}/credentials`, { actingUser: externalId }),
    accountFetch<SupportContributions>(`${id}/contributions`, { actingUser: externalId }),
    accountFetch<{ acts: SupportAct[] }>(`${id}/acts`, { actingUser: externalId }).then((r) => r.acts),
    accountFetch<{ help_requests: HelpRequest[] }>(`/support/help-requests?account_id=${pathSegment(accountId)}`, {
      actingUser: externalId,
    }).then((r) => r.help_requests),
  ]);
  return { account, ledger, purchases, work, credentials, contributions, acts, requests };
}

/** The queue: every open request, the open ones an agent handed to a person, or the closed ones. */
export async function listSupportQueue(externalId: string, queue: "open" | "handed" | "closed"): Promise<HelpRequest[]> {
  const query = queue === "handed" ? "status=open&handed_over=true" : `status=${queue}`;
  const r = await accountFetch<{ help_requests: HelpRequest[] }>(`/support/help-requests?${query}`, { actingUser: externalId });
  return r.help_requests;
}

export async function readSharedConversation(externalId: string, requestId: string) {
  const r = await accountFetch<{ shared: { kind: string; id: string; title: string | null; messages: unknown } }>(
    `/support/help-requests/${pathSegment(requestId)}/shared`,
    { actingUser: externalId }
  );
  return r.shared;
}

type ActBody = { reason: string; help_request_id?: string };

export async function supportAct(externalId: string, path: string, body: Record<string, unknown> & ActBody): Promise<SupportAct> {
  const r = await accountFetch<{ act: SupportAct }>(path, { method: "POST", body, actingUser: externalId });
  return r.act;
}

export const supportPaths = {
  correction: (accountId: string) => `${acct(accountId)}/corrections`,
  releaseJob: (accountId: string, jobId: string) => `${acct(accountId)}/jobs/${pathSegment(jobId)}/release`,
  releaseOrder: (accountId: string, orderId: string) => `${acct(accountId)}/orders/${pathSegment(orderId)}/release`,
  fulfil: (accountId: string, sessionId: string) => `${acct(accountId)}/purchases/${pathSegment(sessionId)}/fulfil`,
  revokeKey: (accountId: string, keyId: string) => `${acct(accountId)}/api-keys/${pathSegment(keyId)}/revoke`,
  revokeApp: (accountId: string, grantId: string) => `${acct(accountId)}/oauth-grants/${pathSegment(grantId)}/revoke`,
  hold: (accountId: string) => `${acct(accountId)}/hold`,
  lift: (accountId: string) => `${acct(accountId)}/hold/lift`,
};

// ---- a person's own, and a supporter's in the same thread ----

export async function listMyHelpRequests(externalId: string): Promise<HelpRequest[]> {
  const r = await accountFetch<{ help_requests: HelpRequest[] }>("/help-requests", { actingUser: externalId });
  return r.help_requests;
}

export async function fetchHelpRequest(externalId: string, id: string): Promise<HelpRequest | null> {
  try {
    const r = await accountFetch<{ help_request: HelpRequest }>(`/help-requests/${pathSegment(id)}`, { actingUser: externalId });
    return r.help_request;
  } catch (err) {
    if ((err as { status?: number }).status === 404) return null;
    throw err;
  }
}

export async function openHelpRequest(
  externalId: string,
  body: { message: string; subject_kind?: string; subject_id?: string; share_content?: boolean }
): Promise<HelpRequest> {
  const r = await accountFetch<{ help_request: HelpRequest }>("/help-requests", { method: "POST", body, actingUser: externalId });
  return r.help_request;
}

export async function addHelpMessage(externalId: string, id: string, body: string): Promise<HelpRequest> {
  const r = await accountFetch<{ help_request: HelpRequest }>(`/help-requests/${pathSegment(id)}/messages`, {
    method: "POST",
    body: { body },
    actingUser: externalId,
  });
  return r.help_request;
}

export async function closeHelpRequest(externalId: string, id: string): Promise<HelpRequest> {
  const r = await accountFetch<{ help_request: HelpRequest }>(`/help-requests/${pathSegment(id)}/close`, {
    method: "POST",
    actingUser: externalId,
  });
  return r.help_request;
}

export async function listMySupportActs(externalId: string): Promise<SupportAct[]> {
  const r = await accountFetch<{ acts: SupportAct[] }>("/users/me/support-acts", { actingUser: externalId });
  return r.acts;
}

export async function fetchSupportRecord(): Promise<SupportRecordRow[]> {
  const r = await accountFetch<{ record: SupportRecordRow[] }>("/support/record");
  return r.record;
}

/** What a request for help may be about, in the words the forms use. */
export const HELP_SUBJECT_WORDS: Record<string, string> = {
  ledger_entry: "An owl entry",
  order: "An assessment order",
  budget_job: "A funded job",
  mandate: "A mandate",
  purchase: "A purchase",
  api_key: "An API key",
  contribution: "A contribution",
  appeal: "An appeal",
  run: "A run",
  assistant_conversation: "A conversation with the Assistant",
  grant_conversation: "A conversation with a Grantmaker",
};

/** The kinds whose rows quote what the person wrote, which a supporter reads only by leave. */
export const HELP_CONTENT_KINDS = new Set(["assistant_conversation", "grant_conversation"]);
