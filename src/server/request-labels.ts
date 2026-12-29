/**
 * The label a request works at: one decision for every route that writes
 * (src/labels.ts, src/db/clearance.ts).
 *
 * The database lets a connection add a row only at its own label. A run has
 * a label, the label of the work that started it. A person's request has a
 * clearance, the labels they were granted to read, and until it is given a
 * label it can add nothing but `public` rows. Where a deployment holds
 * material at more than one label, each request that writes is therefore
 * given one label, and it comes from one of two places. A missing label is
 * never read as `public`.
 *
 *  - From what the request is about ("from"). A contribution, an appeal, an
 *    order, funding, a message in a conversation that already exists: each
 *    is about a row that already carries a label, and the work it starts
 *    carries that label. The row is read with the request's own clearance,
 *    so a person who may not read it is told it does not exist.
 *  - From the person, when they start something new ("chosen"). A new
 *    source, a proposed node, a new granting conversation, a new
 *    conversation with the Assistant: the person says which label it is
 *    for, in a `label` field, among the labels they may read. There is no
 *    preselected answer. A request that names none is refused and told
 *    which labels it may name.
 *
 * The Assistant in one conversation works the other way round. It works at
 * the conversation's label (RequestAuth.fixedLabel): it reads what that
 * label reads, within what the person may read, and writes at that label
 * alone. What it starts new is at that label with no parameter, and it
 * changes an existing row only where the row carries that same label. The
 * Assistant is the deployment's own agent, reading other people's text in
 * a conversation its person started at one label, and text it read there
 * must not be able to file material where more people can read it.
 *
 * An API key or an access token is its person's own agent and acts as they
 * do, within the label it was made at (RequestAuth.credentialLabel): its
 * request reads what that label reads, within what the person may read
 * (plugins/members-only.ts), and within that each request gets its label as
 * a signed-in person's does, from the row or by naming one. Where it may
 * name one and names none, it works at the label it was made at, which has
 * the fewest readers of the labels it reads, so that leaving the field out
 * files nothing where more people see it (docs/accounts.md, "API keys and
 * access tokens").
 *
 * Starting work on a node is not a change to the node. A node may carry a
 * judgment at each label, and work on it at one label has its own order,
 * its own ledger row and its own slot (src/labels.ts, "A judgment at each
 * label"), so the three routes that start work on an existing node (order,
 * fund, decompose) let the work be at the node's own label or at one that
 * reads it ("orReader"). A signed-in person, a key or a token may name such
 * a label. The Assistant names nothing: its work is at its conversation's
 * label, on any node that label reads.
 *
 * "none" is for a route that adds no row that carries a label: accounts,
 * keys, owls, the tables that say what a clearance is (written as the
 * database's owner once the route has checked the administrator), and the
 * routes the operator key guards, which act for no person.
 *
 * Every route that is not a read is listed below, and
 * tests/unit/server/request-labels.test.ts builds the app and fails for one
 * that is not, so a route that writes cannot be added without deciding.
 *
 * On a deployment whose only label is `public` none of this runs: nothing
 * is asked, and a `label` field is not in any route's schema.
 */

/** The rows a request can be about, by the table that holds them. */
export const CARRIERS = {
  claim: { table: "claims", noun: "node" },
  source: { table: "sources", noun: "source" },
  contribution: { table: "contributions", noun: "contribution" },
  order: { table: "assessment_orders", noun: "order" },
  budget_job: { table: "budget_jobs", noun: "funded job" },
  correspondent: { table: "correspondents", noun: "Correspondent" },
  correspondent_update: { table: "correspondent_updates", noun: "Correspondent's output" },
  email_subscription: { table: "email_subscriptions", noun: "email follow" },
  common_note: { table: "common_notes", noun: "note for Common Notes" },
  mandate: { table: "grants", noun: "mandate" },
  grant_conversation: { table: "grant_conversations", noun: "granting conversation" },
  assistant_conversation: { table: "assistant_conversations", noun: "conversation" },
  page: { table: "assistant_pages", noun: "page" },
  report: { table: "agent_reports", noun: "report" },
  finding: { table: "agent_findings", noun: "finding" },
  request: { table: "requests", noun: "request" },
  prize_claim: { table: "prize_claims", noun: "prize claim" },
  release_page: { table: "release_pages", noun: "page under a release" },
  proof_attempt: { table: "proof_attempts", noun: "proof attempt" },
  connection: { table: "connections", noun: "connection" },
  file_set: { table: "file_sets", noun: "file set" },
  eval_session: { table: "eval_sessions", noun: "eval session" },
  experiment_session: { table: "experiment_sessions", noun: "experiment session" },
} as const;

export type Carrier = keyof typeof CARRIERS;

export type RequestLabelRule =
  /** Starts something new: the person names the label; a credential uses its own. */
  | { rule: "chosen"; why: string }
  /**
   * About a row that carries a label. `otherwise: "chosen"` is for a route
   * where naming the row is optional and leaving it out starts something new.
   */
  | {
      rule: "from";
      carrier: Carrier;
      in: "params" | "body";
      field: string;
      otherwise?: "chosen";
      /**
       * The request starts work on the row, and the work may be at the
       * row's own label or at one that reads it: an internal assessment of
       * a public claim. A signed-in person may name such a label among
       * those they may read; left out, the work is at the row's own. A key or
       * a token may name one too, and left out works at the label it was
       * made at, which reads every row it sees; the Assistant works at its
       * conversation's.
       */
      orReader?: true;
      why: string;
    }
  /**
   * Many acts behind one address, each decided when it is made: the request
   * works at the label its key or token was made at, and a signed-in
   * session, which has none, is refused.
   */
  | { rule: "credential"; why: string }
  /** Adds no row that carries a label. */
  | { rule: "none"; why: string };

const from = (
  carrier: Carrier,
  field: string,
  why: string,
  where: "params" | "body" = "params"
): Extract<RequestLabelRule, { rule: "from" }> => ({ rule: "from", carrier, in: where, field, why });

const RELEASE =
  "Writes on both sides of a boundary, the label a page was written at and the label it is released to. The two may share no label, so the request cannot work at one. The route checks the person's permission, and the service writes each row on the database owner's connection, naming its label (services/release-service.ts).";

const OUTBOUND =
  "What a release outside has released is kept at the published label (src/labels.ts, publishedLabel), and so is the record of its " +
  "leaving: packages, proposals and sends. The route checks the person's permission and the service writes those rows there " +
  "as the tables' owner (services/outbound-service.ts). It reads nothing at the person's other labels.";
const OUTWARD =
  "An act on the public graph in the organization's name, or a record of one. The log of such acts is kept at " +
  "the published label and written as the tables' owner once the route has checked the person; a row that belongs at another label (an adopted " +
  "request, a request declined) is written by work at that label, which the service names after checking that the " +
  "person reads it (services/outward-acts-service.ts, services/report-sending-service.ts).";
const PASSED =
  "This deployment's own note that it passed on a public request, one for the whole deployment. The request is the mirror's row at `public`, " +
  "which every member reads, and the note is the deployment's own, kept at its base label where every member reads it: the route checks that " +
  "the person directs the graph and the service writes the row as the tables' owner (services/outward-acts-service.ts, passOnRequest). It " +
  "reads nothing at the person's other labels.";
const OPERATOR =
  "Guarded by the operator key, which names no person and carries no clearance: the request works at the deployment's base label " +
  "(`public`, or the members' own label where that is a label of its own), which the wrapper gives it once the key has been checked " +
  "(server/plugins/request-label.ts).";
const PRIVATE_GRAPH =
  "Makes a private graph, or changes its labels, what they read or who was granted reading in it. These rows carry no label: they are the wall itself, written on the owner's connection for an administrator of the graph (services/private-graph-service.ts).";
const GRAPH_GATE =
  "Sets a private graph's gate, saves its policy, or decides a proposal at it. The gate keeps rows on both sides of its boundary, written on the owner's connection for an administrator of the graph, each at the label of its side (services/graph-gate-service.ts).";
const GRAPH_UPKEEP =
  "Funds or paces the mandate at a private graph's own label. The request names the graph, not a row; the service checks that the caller is the graph's owner, or an admin of the organization that is, and writes the mandate, its job and its lookout at the graph's label (services/graph-upkeep-service.ts).";
const ADMINISTRATION =
  "Changes who may read or do what. The route checks the administrator and the change is written on the database owner's connection, to tables that carry no label.";
const SETTINGS =
  "A setting is the deployment's, not any row's. The route checks the administrator, and the setting and its entry in the administrators' log are written on the database owner's connection, to tables that carry no label (services/settings-service.ts).";
const ACCOUNT = "Writes only to the account's own tables, which carry no label.";
const OAUTH = "The OAuth server's own tables, which carry no label.";
const SUPPORT =
  "A supporter's act on an account: the account's own tables, the owl ledger and support_acts, which carry no label (services/support-service.ts).";
const SUPPORT_RELEASE =
  "Cancels an account's job or order whatever label it is at, as its owner could: the row's status and the refund, written on the owner's connection once the route has checked the supporter, and no new row at any label (services/support-service.ts).";
const HELP =
  "A request for help and its messages are the account's own, and carry no label. A request names an item by id, and a supporter reads its words only where the person shared them (services/help-request-service.ts).";
const ORGANIZATION =
  "Writes only to accounts, an organization's members, grants, invitations and log, and a converted account's keys and tokens, which carry no label.";

/** Every route that is not a read, with how its request gets a label. */
export const REQUEST_LABELS: Readonly<Record<string, RequestLabelRule>> = {
  // ---- nodes ----
  "POST /claims/propose": { rule: "chosen", why: "A proposed node is new." },
  "POST /claims/propose-artifact": { rule: "chosen", why: "A proposed artifact is a new node." },
  "POST /claims/:claim_id/order": {
    ...from("claim", "claim_id", "An order is for an assessment of this node, at the node's label or at one that reads it."),
    orReader: true,
  },
  "POST /claims/:claim_id/contribute": {
    ...from(
      "claim",
      "claim_id",
      "The money is for this node's next assessment, at the node's label or at one that reads it."
    ),
    orReader: true,
  },
  "POST /claims/:claim_id/fund": {
    ...from("claim", "claim_id", "The money stays with this node, for its Steward to spend, at the node's label or at one that reads it."),
    orReader: true,
  },
  "POST /claims/:claim_id/fund/withdraw": from("claim", "claim_id", "Takes back money given to this node's fund."),
  "POST /claims/:claim_id/decompose": {
    ...from(
      "claim",
      "claim_id",
      "The mandate this opens is scoped to this node and funds work on it, at the node's label or at one that reads it."
    ),
    orReader: true,
  },
  "POST /claims/:claim_id/stated-views": {
    ...from(
      "claim",
      "claim_id",
      "A view is stated on this node, at the node's label or at one that reads it: what an organization holds about a public node is its own material, and its review, its instance and its reasons to the Steward are work at the label it was stated at."
    ),
    orReader: true,
  },
  "PATCH /claims/:claim_id": from("claim", "claim_id", "An argument written onto this node."),
  "POST /claims/:claim_id/prize-claims": from("claim", "claim_id", "A prize claim is made on this node."),

  // ---- sources and contributions ----
  "POST /sources": { rule: "chosen", why: "A source is new material." },
  "POST /eval-sessions": {
    rule: "chosen",
    why: "An eval session is new work: the person names the label it works at, which its run, its graph key and the source its report is filed as are at.",
  },
  "POST /eval-sessions/:id/cancel": from("eval_session", "id", "Stops this eval session."),
  "POST /experiment-sessions": {
    rule: "chosen",
    why: "An experiment session is new work: the person names the label it works at, which its run, the calls to the models it tests and the source its report is filed as are at.",
  },
  "POST /experiment-sessions/:id/cancel": from("experiment_session", "id", "Stops this experiment session."),
  "POST /contributions": {
    rule: "from",
    carrier: "claim",
    in: "body",
    field: "claim_id",
    otherwise: "chosen",
    why: "A contribution is about the node it names. A proposed request that names no node is new.",
  },
  "POST /appeals": from("contribution", "contribution_id", "An appeal is against the review of this contribution.", "body"),

  // ---- orders and funded jobs ----
  "DELETE /orders/:id": from("order", "id", "Cancels this order."),
  "POST /budget-jobs/:id/topup": from("budget_job", "id", "Adds to this job's budget."),
  "POST /budget-jobs/:id/cancel": from("budget_job", "id", "Cancels this job."),
  "POST /requests/:request_id/contribute": from("request", "request_id", "The money is for work on this request."),
  "POST /requests/:request_id/take-up": from("request", "request_id", "A statement on this request's record."),
  "POST /requests/:request_id/take-up/decline": from("request", "request_id", "A statement on this request's record."),
  "POST /requests/:request_id/sent": from("request", "request_id", "A statement on this request's record."),

  // ---- mandates ----
  "POST /grants": { rule: "chosen", why: "A mandate created directly is new." },
  "POST /grants/:id/approve": from("mandate", "id", "Approves this mandate's plan."),
  "POST /grants/:id/topup": from("mandate", "id", "Adds to this mandate's budget."),
  "PUT /grants/:id/capability-note": from("mandate", "id", "Writes on this mandate's own row."),
  "POST /grants/:id/cancel": from("mandate", "id", "Stops this mandate."),
  "POST /mandates/text": {
    rule: "chosen",
    why: "The mandate on a passage is new, and the passage and the work it funds take its label.",
  },
  "POST /mandates/:id/contribute": from("mandate", "id", "Backs this mandate."),
  "POST /mandates/:id/withdraw": from("mandate", "id", "Takes a funder's share back from this mandate."),
  "POST /mandates/:id/raise": from("mandate", "id", "Puts a node in front of this mandate's officers."),
  "POST /grant-conversations": {
    rule: "chosen",
    why: "A granting conversation is new, and the mandate drafted in it takes its label.",
  },
  "POST /grant-conversations/:id/messages": from(
    "grant_conversation",
    "id",
    "A message in this conversation, answered by a Grantmaker's turn at its label."
  ),
  "POST /grant-conversations/:id/fund": from(
    "grant_conversation",
    "id",
    "Funds the mandate drafted in this conversation, which takes the conversation's label."
  ),
  "POST /correspondents/:id/poke": from("correspondent", "id", "A note to this Correspondent."),
  "POST /common-notes/:id/decision": from("common_note", "id", "The decision on this note, kept on its row."),
  "PUT /correspondents/:id/follow": from(
    "correspondent",
    "id",
    "The account's follow of this Correspondent, kept at its label: whoever follows reads it there."
  ),
  "DELETE /correspondents/:id/follow": from("correspondent", "id", "Ends a follow kept at this Correspondent's label."),
  "POST /correspondents/following/feed-key": { rule: "none", why: ACCOUNT },
  "POST /correspondents/:id/email-subscriptions": from(
    "correspondent",
    "id",
    "An email follow is kept at its Correspondent's label, which must be the published label: mail leaves the deployment (services/email-service.ts)."
  ),
  "PATCH /email/subscriptions/:id": from("email_subscription", "id", "Changes an email follow kept at its own label."),
  "DELETE /email/subscriptions/:id": from("email_subscription", "id", "Ends an email follow kept at its own label."),
  "POST /email/confirm/:token": {
    rule: "none",
    why: "A link from an email, carrying no credential. It changes an email follow, which is always at the published label, and the service works there (services/email-service.ts, confirmSubscription).",
  },
  "POST /email/unsubscribe/:token": {
    rule: "none",
    why: "As POST /email/confirm/:token: a link from an email, and the service ends the follow at the published label.",
  },
  "POST /email/sns": {
    rule: "none",
    why: "SES's bounces and complaints, from AWS. The suppression list carries no label, and the follows it ends are at the published label, where the service works (services/email-feedback-service.ts).",
  },
  "PUT /correspondent-updates/:id/save": from(
    "correspondent_update",
    "id",
    "The account's bookmark on this output, kept at the output's label."
  ),
  "DELETE /correspondent-updates/:id/save": from("correspondent_update", "id", "Removes a bookmark kept at this output's label."),

  // ---- the Assistant and pages ----
  "POST /assistant/conversations": {
    rule: "chosen",
    why: "A conversation with the Assistant is new, and every turn of it runs at its label.",
  },
  "POST /assistant/conversations/:id/messages": from(
    "assistant_conversation",
    "id",
    "A message in this conversation, answered by a turn at its label."
  ),
  "POST /assistant/conversations/:id/stop": from("assistant_conversation", "id", "Stops this conversation's turn."),
  "PATCH /assistant/conversations/:id": from("assistant_conversation", "id", "Changes this conversation's model."),
  "DELETE /assistant/conversations/:id": from("assistant_conversation", "id", "Deletes this conversation."),
  "POST /assistant/conversations/:id/held/:action_id": from(
    "assistant_conversation",
    "id",
    "Runs or declines an action the Assistant prepared in this conversation, at the conversation's label."
  ),
  "PUT /assistant/allowance": { rule: "none", why: ACCOUNT },
  "PUT /users/me/capability-note": { rule: "none", why: ACCOUNT },
  "POST /pages": {
    rule: "from",
    carrier: "page",
    in: "body",
    field: "id",
    otherwise: "chosen",
    why: "Replacing a page keeps the page's label. A page saved without an id is new.",
  },
  "DELETE /pages/:id": from("page", "id", "Deletes this page."),
  "POST /pages/:id/share": from(
    "page",
    "id",
    "Writes this page's link onto the page's own row. Only a page at `public` is shared (services/page-service.ts)."
  ),
  "DELETE /pages/:id/share": from("page", "id", "Takes this page's link off the page's own row."),

  // ---- reports and findings (service callers) ----
  "PATCH /reports/:id": from("report", "id", "Sets this report's triage status."),
  "PATCH /operate/reports/:id": from("report", "id", "Sets this report's triage status, from the operator's console."),
  "POST /reports": { rule: "chosen", why: "A report an account files is new." },
  "PATCH /findings/:id": from("finding", "id", "Withdraws or restores this finding."),

  // ---- mathematics and prizes ----
  "POST /admin/attempts/:id/cancel": from("proof_attempt", "id", "Cancels this proof attempt."),
  "POST /prize-claims/:id/attachments": from("prize_claim", "id", "A file added to this prize claim."),
  "POST /prize-claims/:id/code": from("prize_claim", "id", "A one-time code for this prize claim."),
  "POST /prize-claims/:id/withdraw": from("prize_claim", "id", "Withdraws this prize claim."),
  "POST /prize-claims/:id/payee": from("prize_claim", "id", "Records who is paid for this prize claim."),
  "POST /prize-claims/:id/challenge": from("prize_claim", "id", "A challenge to this prize claim."),
  "POST /bounties/:id/confirm": { rule: "none", why: OPERATOR },
  "POST /prize-claims/:id/sign-off": { rule: "none", why: OPERATOR },
  "POST /prize-claims/:id/void": { rule: "none", why: OPERATOR },
  "POST /prize-claims/:id/screening": { rule: "none", why: OPERATOR },
  "POST /prize-claims/:id/pay": { rule: "none", why: OPERATOR },
  "POST /prize-claims/:id/retry-check": { rule: "none", why: OPERATOR },

  // ---- the browser extension ----
  "POST /extension/analyze": {
    rule: "chosen",
    why: "An analysis of a page the reader has open is new, and what is kept of it carries a label.",
  },

  // ---- MCP ----
  "POST /mcp": {
    rule: "credential",
    why: "Each tool call is a request of its own with its own rule here, and the tools that are not routes write at the label the key or token that called was made at.",
  },
  "DELETE /mcp": { rule: "none", why: "Answers 405. The endpoint keeps no session to end." },

  // ---- read-only SQL ----
  "POST /sql": { rule: "none", why: "A read. The query runs on a role that can write nothing." },
  "POST /lean/search": { rule: "none", why: "A read of Mathlib on the Lean checker; it records nothing but the owls it is charged." },
  "POST /lean/elaborate": { rule: "none", why: "A type-check on the Lean checker; it records nothing but the owls it is charged." },

  // ---- events for outside clients (docs/events.md) ----
  "POST /events/poll": { rule: "none", why: "A read: events after a cursor, at the request's own clearance. Nothing is written." },
  "POST /events/subscriptions": {
    rule: "none",
    why: "A webhook subscription is the account's own record, as a key is, and carries no label. What it delivers is read at the published label each time, whatever the account may read (services/event-webhook-service.ts); its row for the router is written there for that reason.",
  },
  "DELETE /events/subscriptions/:id": { rule: "none", why: ACCOUNT },

  // ---- accounts, keys and money ----
  "POST /users/provision": { rule: "none", why: ACCOUNT },
  "POST /users/guest": { rule: "none", why: "Makes a guest account and its pass and grant: accounts and the owl ledger, which carry no label." },
  "POST /api-keys": {
    rule: "none",
    why: "A key is the account's own and carries no label of the kind a reader is held to. The label the key will work at is named in this request and checked by the route (routes/api-keys.ts).",
  },
  "DELETE /api-keys/:key_id": { rule: "none", why: ACCOUNT },
  // Support (docs/support.md): acts on accounts and money, and requests for help.
  "POST /support/accounts/:account_id/corrections": { rule: "none", why: SUPPORT },
  "POST /support/accounts/:account_id/jobs/:job_id/release": { rule: "none", why: SUPPORT_RELEASE },
  "POST /support/accounts/:account_id/orders/:order_id/release": { rule: "none", why: SUPPORT_RELEASE },
  "POST /support/accounts/:account_id/purchases/:session_id/fulfil": { rule: "none", why: SUPPORT },
  "POST /support/accounts/:account_id/api-keys/:key_id/revoke": { rule: "none", why: SUPPORT },
  "POST /support/accounts/:account_id/oauth-grants/:grant_id/revoke": { rule: "none", why: SUPPORT },
  "POST /support/accounts/:account_id/hold": { rule: "none", why: SUPPORT },
  "POST /support/accounts/:account_id/hold/lift": { rule: "none", why: SUPPORT },
  "POST /operator/supporters": { rule: "none", why: OPERATOR },
  "POST /operator/operators": { rule: "none", why: OPERATOR },
  "DELETE /operator/operators/:grant_id": { rule: "none", why: OPERATOR },
  "POST /operate/supporters": {
    rule: "none",
    why: "A grant of support is a row of permission_grants, which carries no label (services/supporter-grants.ts).",
  },
  "DELETE /operate/supporters/:grant_id": {
    rule: "none",
    why: "Marks a grant of support removed: permission_grants carries no label (services/supporter-grants.ts).",
  },
  "DELETE /operator/supporters/:grant_id": { rule: "none", why: OPERATOR },
  "POST /operator/support/accounts/:account_id/corrections": { rule: "none", why: OPERATOR },
  "POST /support/help-requests/:id/hand-over": { rule: "none", why: HELP },
  "POST /help-requests": { rule: "none", why: HELP },
  "POST /help-requests/:id/messages": { rule: "none", why: HELP },
  "POST /help-requests/:id/close": { rule: "none", why: HELP },
  "POST /billing/checkout": { rule: "none", why: "Starts a payment with the payment provider. Nothing is written to the graph." },
  "POST /billing/webhook": { rule: "none", why: "Credits a purchase to the owl ledger, which carries no label." },
  // Organizations (docs/organizations.md): accounts, their members, invitations and log.
  "POST /organizations": { rule: "none", why: ORGANIZATION },
  "PATCH /organizations/:id": { rule: "none", why: ORGANIZATION },
  "PUT /organizations/:id/members/:account_id": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/members/:account_id": { rule: "none", why: ORGANIZATION },
  "POST /organizations/:id/grants": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/grants/:grant_id": { rule: "none", why: ORGANIZATION },
  "PUT /organizations/:id/grants/:grant_id/allowance": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/credentials/:kind/:credential_id": { rule: "none", why: ORGANIZATION },
  "POST /organizations/:id/invitations": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/invitations/:invitation_id": { rule: "none", why: ORGANIZATION },
  "POST /organization-invitations/:token/accept": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/old-keys/:key_id": { rule: "none", why: ORGANIZATION },
  "POST /account-conversion": { rule: "none", why: ORGANIZATION },
  "DELETE /account-conversion": { rule: "none", why: ORGANIZATION },
  "POST /account-conversions/:id/accept": { rule: "none", why: ORGANIZATION },
  "POST /deployments/connect": { rule: "none", why: "A deployment's request to connect: a key and what it asks for, which carry no label." },
  "POST /deployments/me/retire": { rule: "none", why: ORGANIZATION },
  "POST /deployments/me/key": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/deployments/:deployment_id": { rule: "none", why: ORGANIZATION },
  "POST /organizations/:id/deployments/by-hand": { rule: "none", why: ORGANIZATION },
  "POST /organizations/:id/domains": { rule: "none", why: ORGANIZATION },
  "POST /organizations/:id/oidc-clients": { rule: "none", why: ORGANIZATION },
  "PUT /organizations/:id/naming": { rule: "none", why: ORGANIZATION },
  "PUT /organizations/:id/capability-note": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/oidc-clients/:client_id": { rule: "none", why: ORGANIZATION },
  "POST /oidc/token": { rule: "none", why: "The OpenID Connect provider's code exchange, on sign-in requests that carry no label." },
  "POST /oidc/requests/:request_id/approve": { rule: "none", why: "A person signing in to a deployment, on sign-in requests that carry no label." },
  "POST /oidc/requests/:request_id/deny": { rule: "none", why: "A person declining to sign in to a deployment, on sign-in requests that carry no label." },
  "POST /organizations/:id/domains/:domain_id/check": { rule: "none", why: ORGANIZATION },
  "DELETE /organizations/:id/domains/:domain_id": { rule: "none", why: ORGANIZATION },
  "POST /organizations/:id/usage-reports": { rule: "none", why: "A day's total of owls, recorded privately against the organization's account, in a table that carries no label." },
  "POST /connect-requests/:code/approve": { rule: "none", why: ORGANIZATION },
  "POST /connect-requests/:code/deny": { rule: "none", why: ORGANIZATION },
  "POST /operator/organizations/:id/admins": { rule: "none", why: "The operator key, which acts for no person, on an organization's members, which carry no label." },
  "POST /operator/hosted-deployment-tokens": { rule: "none", why: "The operator key, on the record of deployments Minerval provisions, which carries no label." },
  "DELETE /operator/hosted-deployment-tokens/:id": { rule: "none", why: "The operator key, on the record of deployments Minerval provisions, which carries no label." },
  "POST /oauth/register": { rule: "none", why: OAUTH },
  "POST /oauth/token": { rule: "none", why: OAUTH },
  "POST /oauth/requests/:request_id/approve": {
    rule: "none",
    why: `${OAUTH} The label the issued tokens will work at is named in this request and checked by the route (routes/oauth.ts).`,
  },
  "POST /oauth/requests/:request_id/deny": { rule: "none", why: OAUTH },

  // ---- administration: members-only deployments only ----
  "POST /permissions/grants": { rule: "none", why: ADMINISTRATION },
  "DELETE /permissions/grants/:grant_id": { rule: "none", why: ADMINISTRATION },
  "POST /parties": { rule: "none", why: ADMINISTRATION },
  "PUT /sources/:source_id/party": {
    rule: "none",
    why: "Says whose material a source is. It changes one column of a source that is already there and adds no row; the source keeps its label, and the change is made at that label (services/party-service.ts), since a row is changed only by work at its own.",
  },
  "POST /private-graphs": { rule: "none", why: PRIVATE_GRAPH },
  "POST /private-graphs/:graph_id/labels": { rule: "none", why: PRIVATE_GRAPH },
  "POST /private-graphs/:graph_id/labels/:label/reads": { rule: "none", why: PRIVATE_GRAPH },
  "DELETE /private-graphs/:graph_id/labels/:label/reads/:reads": { rule: "none", why: PRIVATE_GRAPH },
  "PUT /private-graphs/:graph_id/labels/:label/providers": { rule: "none", why: PRIVATE_GRAPH },
  "POST /private-graphs/:graph_id/grants": { rule: "none", why: PRIVATE_GRAPH },
  "DELETE /private-graphs/:graph_id/grants/:grant_id": { rule: "none", why: PRIVATE_GRAPH },
  "PUT /private-graphs/:graph_id/gate": { rule: "none", why: GRAPH_GATE },
  "PUT /private-graphs/:graph_id/gate/policy": { rule: "none", why: GRAPH_GATE },
  "PUT /private-graphs/:graph_id/gate/views/:view_id": { rule: "none", why: GRAPH_GATE },
  "POST /private-graphs/:graph_id/gate/views/:view_id/decisions": { rule: "none", why: GRAPH_GATE },
  "POST /private-graphs/:graph_id/gate/decisions": { rule: "none", why: GRAPH_GATE },
  "POST /private-graphs/:graph_id/upkeep/fund": { rule: "none", why: GRAPH_UPKEEP },
  "PUT /private-graphs/:graph_id/upkeep/pace": { rule: "none", why: GRAPH_UPKEEP },
  "POST /labels": { rule: "none", why: ADMINISTRATION },
  "POST /labels/:label/reads": { rule: "none", why: ADMINISTRATION },
  "PUT /labels/:label/face": {
    rule: "none",
    why:
      "A label's face is a row at the label it is shown at, which the administrator names. The route checks the administrator and the " +
      "service writes the row on the database owner's connection, naming its label (services/label-admin-service.ts).",
  },
  "DELETE /labels/:label/face/:at": { rule: "none", why: "Withdraws a face, as the route that shows one writes it (services/label-admin-service.ts)." },
  "DELETE /labels/:label/reads/:reads": { rule: "none", why: ADMINISTRATION },
  "PUT /labels/:label/providers": {
    rule: "none",
    why:
      "Says which model providers and outside services a label's work may be sent to. The route checks the person " +
      "holds the permission to clear providers, and the rows are written on the database owner's connection to a " +
      "table that carries no label (services/provider-clearance-service.ts).",
  },

  "PATCH /parties/:id": { rule: "none", why: ADMINISTRATION },
  "POST /setup/first-administrator": {
    rule: "none",
    why: "Grants the first administrator every permission, written on the database owner's connection to tables that carry no label (services/first-administrator-code.ts).",
  },
  // ---- Minerval's releases (routes/product-releases.ts) ----
  "POST /operator/releases": {
    rule: "none",
    why: "The operator key, on the list of Minerval's releases, which carries no label.",
  },
  "POST /setup/releases/upload": {
    rule: "none",
    why: "Keeps signed entries of the list of Minerval's releases, a table that carries no label, on the database owner's connection.",
  },
  "POST /setup/releases/steps": {
    rule: "none",
    why: "Records that a step of an upgrade was done, and its entry in the administrators' log: tables that carry no label.",
  },
  // ---- the deployment's settings (routes/settings.ts) ----
  "PUT /settings/:key": { rule: "none", why: SETTINGS },
  "DELETE /settings/:key": { rule: "none", why: SETTINGS },
  "POST /setup/restart": {
    rule: "none",
    why: "Ends the API's process to start it again. It writes one entry in the administrators' log, which carries no label.",
  },

  // ---- the gate: members-only deployments only ----
  "POST /releases": { rule: "none", why: RELEASE },
  "POST /releases/:release_id/end": { rule: "none", why: RELEASE },
  "POST /releases/:release_id/pages/:page_id/hold": { rule: "none", why: RELEASE },
  "POST /releases/:release_id/pages/:page_id/commission": from(
    "release_page",
    "page_id",
    "The money is for the redaction of this page, which runs at the page's label."
  ),
  "POST /gate/decisions": { rule: "none", why: RELEASE },
  "POST /gate/offers": { rule: "none", why: RELEASE },
  "PUT /gates/:gate_id": { rule: "none", why: RELEASE },
  "PUT /gates/:gate_id/settings": { rule: "none", why: RELEASE },
  "DELETE /gates/settings/:setting_id": { rule: "none", why: RELEASE },
  "PUT /redaction-policies": { rule: "none", why: RELEASE },
  "POST /gates/:gate_id/trials": {
    rule: "none",
    why:
      "Adds no row that carries a label on the request's own connection: the charge and its settlement are owls, and the Redactor's run is opened at the label the boundary's pages are written at by the service (runAtLabel in services/redactor-trial-service.ts), after the route has checked that the person reads it.",
  },

  // ---- connections to an organization's systems: members-only deployments only ----
  "POST /connections": {
    rule: "chosen",
    why: "A connection is new, and its label says which runs are offered it. The administrator names it among the labels they read: administering does not by that alone let a person read at a label, and the connection's tools and calls are read there.",
  },
  "PATCH /connections/:connection_id": from(
    "connection",
    "connection_id",
    "Changes the connection's own row, which is changed by work at its own label. An administrator who does not read that label is told the connection does not exist."
  ),
  "POST /connections/:connection_id/look": from(
    "connection",
    "connection_id",
    "Stores the tools the connection's server lists, which are the system describing itself and carry the connection's label."
  ),
  "PUT /connections/:connection_id/tools": from(
    "connection",
    "connection_id",
    "Changes which of the connection's tools are offered, and under what terms, a write grant among them: rows at the connection's label."
  ),
  "POST /connections/:connection_id/writes/:call_id/decision": from(
    "connection",
    "connection_id",
    "Decides a call that waited for an administrator, on the call's own row, and sends it. A write through a connection is a write at the connection's label: a tool granted to write is offered only to a run that works at that label (connectionsOfferedAt in services/connection-service.ts), so the call's row is at the connection's label and the request works there. An administrator who does not read it is told the connection does not exist."
  ),
  "PUT /connections/:connection_id/credential": from(
    "connection",
    "connection_id",
    "Keeps the credential, sealed, on the connection's own row, which is changed by work at its own label."
  ),
  "DELETE /connections/:connection_id/credential": from(
    "connection",
    "connection_id",
    "Removes the sealed credential from the connection's own row, which is changed by work at its own label."
  ),

  // ---- file sets: members-only deployments only ----
  "POST /file-sets": {
    rule: "chosen",
    why: "A set of files is new material. The person adding it names its label among the labels they read.",
  },
  "POST /file-sets/register": {
    rule: "chosen",
    why: "A directory registered as a set is new to the graph: the administrator names the label its files get, among the labels they read.",
  },
  "PUT /file-sets/:file_set_id/files/*": from(
    "file_set",
    "file_set_id",
    "A file uploaded into a set is a row of the set's manifest, which carries the set's label."
  ),
  "POST /file-sets/:file_set_id/close": from("file_set", "file_set_id", "Closing a set changes the set's own row."),
  "POST /file-sets/:file_set_id/rehash": from(
    "file_set",
    "file_set_id",
    "Walking a registered directory again rewrites the set's manifest, at the set's label."
  ),
  "PATCH /file-sets/:file_set_id": from("file_set", "file_set_id", "Switching a set off or on changes the set's own row."),

  // ---- the deployment's own mandates, owls and usage report ----
  "POST /standing-mandates/:name": {
    rule: "chosen",
    why: "A standing mandate is new, and its work runs at its label: the administrator names the label whose upkeep or audits it pays for, among the labels they read.",
  },
  "POST /owls/created": {
    rule: "from",
    carrier: "mandate",
    in: "body",
    field: "mandate_id",
    why: "Owls created into a mandate's budget change that mandate's own budget row, at the mandate's label. Created into an account's balance they add rows to the owl ledger and the administrators' log, which carry no label.",
  },
  "POST /usage-reports/outgoing/send": {
    rule: "none",
    why: "Writes usage reports, which carry no label: a day, a total and identifiers. The total is counted over every label by the service, under system clearance (services/usage-report-service.ts).",
  },
  "POST /usage-reports": {
    rule: "none",
    why: "Records a report another deployment sent, in a table that carries no label.",
  },

  // ---- a released page leaves the deployment: members-only deployments only ----
  "POST /outbound/send": { rule: "none", why: OUTBOUND },
  "POST /outbound/packages/:package_id/file": { rule: "none", why: OUTBOUND },
  "POST /outbound/proposals": { rule: "none", why: OUTBOUND },
  "POST /outbound/registration": { rule: "none", why: "Signs a statement with the deployment's key and writes nothing." },
  "POST /outbound/registration/send": { rule: "none", why: OUTWARD },
  "POST /outside/connection": { rule: "none", why: "This deployment's own connection to minerval.ai: a key and what minerval.ai said, in a table that carries no label." },
  "POST /mirror/follow": { rule: "none", why: "Whether this deployment follows the public graph, in a table that carries no label; the mirror writes only public rows." },
  "POST /mirror/pause": { rule: "none", why: "Whether this deployment follows the public graph, in a table that carries no label." },
  "POST /mirror/check": { rule: "none", why: "Asks the mirror to look at the feed now; the mirror writes only public rows." },
  "POST /mirror/feed-keys/read": { rule: "none", why: "The feed's public keys, read from minerval.ai into a table that carries no label." },
  "POST /mirror/feed-keys/:key_id/accept": { rule: "none", why: "Marks one of the feed's public keys accepted, in a table that carries no label." },
  "POST /outside/connection/check": { rule: "none", why: "Reads the connection's state from minerval.ai into a table that carries no label." },
  "DELETE /outside/connection": { rule: "none", why: "Forgets the connection's key, in a table that carries no label, and logs the act." },
  "POST /outside/connection/key": { rule: "none", why: "Replaces the connection's key, in a table that carries no label, and logs the act." },
  "PUT /outside/naming": { rule: "none", why: "One setting of this deployment's acts outside, in a table that carries no label." },
  "POST /outside/connection/by-hand": { rule: "none", why: "Makes the connection's key and a request to carry by hand, in a table that carries no label, and logs the act." },
  "POST /outside/requests/:public_request_id/adopt": { rule: "none", why: OUTWARD },
  "POST /outside/requests/:public_request_id/pass": { rule: "none", why: PASSED },
  "DELETE /outside/requests/:public_request_id/pass": { rule: "none", why: PASSED },
  "POST /requests/:request_id/adopt": {
    rule: "none",
    why:
      "The request taken up is at one label and the request it becomes is at another, which the person names. The service checks that the " +
      "person reads the label named and writes there as work at that label (services/outward-acts-service.ts, adoptRequestFromBelow).",
  },
  "POST /asks": {
    rule: "none",
    why:
      "The ask is recorded at the label its address is shown at and the work it pays for at the label asked, which the person does not " +
      "read. The route reads the address as the person, and the service writes each side as work at that side's label " +
      "(services/ask-above-service.ts).",
  },
  "POST /outside/requests/adopted/:adoption_id/take-up": { rule: "none", why: OUTWARD },
  "POST /outside/requests/adopted/:adoption_id/decline": { rule: "none", why: OUTWARD },
  "POST /outside/mandates": { rule: "none", why: OUTWARD },
  "POST /outside/mandates/conversations/:conversation_id/messages": { rule: "none", why: OUTWARD },
  "POST /outside/mandates/conversations/:conversation_id/fund": { rule: "none", why: OUTWARD },
  "POST /outside/mandates/:mandate_id/back": { rule: "none", why: OUTWARD },
  "POST /outside/assistant/conversations": { rule: "none", why: OUTWARD },
  "POST /outside/assistant/conversations/:conversation_id/messages": { rule: "none", why: OUTWARD },
  "POST /outside/assistant/conversations/:conversation_id/held/:action_id": { rule: "none", why: OUTWARD },
  "POST /outside/assistant/conversations/:conversation_id/stop": { rule: "none", why: OUTWARD },
  "POST /outside/nodes/:node_id/fund": { rule: "none", why: OUTWARD },
  "POST /outside/nodes/:node_id/raise": { rule: "none", why: OUTWARD },

  // ---- published pages ----
  "POST /publishers": { rule: "chosen", why: "A registration is new: the record that an account publishes for a deployment's key." },
  "POST /published-pages": { rule: "chosen", why: "A published page is new material, as a submitted source is." },
  "POST /published-mandates": { rule: "chosen", why: "A published mandate's package is new material on the publisher's record, as a published page is." },

  // ---- the operator key ----
  "POST /operator/administrators": { rule: "none", why: OPERATOR },
  "POST /operator/platform-mandates/fund": { rule: "none", why: OPERATOR },
  "POST /operator/platform-grantmaking-keys": { rule: "none", why: OPERATOR },
  "DELETE /operator/platform-grantmaking-keys/:id": { rule: "none", why: OPERATOR },
};

/** Whether the rule lets the person name a label in the request's body. */
export function takesChosenLabel(rule: RequestLabelRule | undefined): boolean {
  return rule !== undefined && (rule.rule === "chosen" || (rule.rule === "from" && rule.otherwise === "chosen"));
}
