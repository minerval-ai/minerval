/**
 * The deployment's graph, as an eval session's copy of Minerval starts from
 * it (docs/eval-sessions.md, "Its data"; #1404).
 *
 * Every table in the schema is on one of three lists, and
 * tests/unit/services/eval-data.test.ts fails on a table that is on none, so
 * a new table is decided when it is added:
 *
 *   COPIED     What the graph is made of, and what its agents and accounts
 *              do with it. Each row is read in the session's run, at its
 *              label, so the database's label rules give the copy what a
 *              reader at that label reads and nothing else. Accounts are
 *              copied as stubs (SCRUBBED): their balances, roles and kind
 *              stay, so the ledger and allocation add up, and nothing that
 *              names a person does.
 *   RUN_LOGS   The run log's steps and sessions: the bulk of a database, and
 *              needed only by an eval that replays past runs. Copied where
 *              the commission asks for them.
 *   LEFT_OUT   Credentials and secrets, personal records (a person's own
 *              conversations, email addresses, sign-ins, support), payments,
 *              and deliveries the copy would make again. Each with its
 *              reason.
 *
 * The rows go to the container as JSON lines, one row each, with the
 * deployment's own migrations, so the runner builds the copy's database at
 * the deployment's schema, loads the rows, and then applies the checkout's
 * newer migrations as an upgrade would.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withTransaction } from "../db/client.js";
import { migrationsFolder } from "../db/prepare-database.js";

export const LEFT_OUT: Readonly<Record<string, string>> = {
  api_keys: "API keys: a credential, of no use in the copy, which makes its own.",
  assistant_conversations: "A person's own conversations with the Assistant: personal.",
  assistant_held_actions: "Actions held in a person's own Assistant conversations.",
  assistant_pages: "A person's own pages, with their sharing tokens.",
  checkout_sessions: "Payments made through Stripe.",
  connection_calls: "Calls to outside systems through connections the copy does not have.",
  connection_tools: "The tools of connections the copy does not have.",
  connections: "Connections to outside systems, with their sealed credentials.",
  correspondent_feed_keys: "Keys that read correspondents' feeds: credentials.",
  deployment_connect_requests: "Deployments asking to connect, with their one-time codes.",
  deployment_request_nonces: "Single-use values of deployments' signed requests.",
  deployment_settings: "Settings and sealed keys. The copy is given the settings in its environment, never the keys.",
  email_sends: "Emails sent, to whom: personal.",
  email_subscriptions: "Email addresses and what they receive: personal.",
  email_suppressions: "Email addresses that bounced or complained: personal.",
  event_webhooks: "Webhooks with their signing secrets, which the copy would deliver to again.",
  first_administrator_codes: "One-time codes that make an administrator: a credential.",
  guest_passes: "Hashed addresses of guests who were given owls: personal.",
  help_request_messages: "Messages between a person and support: personal.",
  help_requests: "A person's requests to support: personal.",
  hosted_deployment_tokens: "Tokens a hosted deployment presents: credentials.",
  mirror_feed_keys: "Keys that read the mirror feed: credentials.",
  oauth_authorization_requests: "Sign-in in progress for an outside client: a credential.",
  oauth_clients: "Outside clients registered to sign in, with their secrets.",
  oauth_tokens: "Access and refresh tokens: credentials.",
  oidc_authorization_requests: "Single sign-on in progress: a credential.",
  organization_invitations: "Invitations to join, each a credential until used.",
  organization_oidc_clients: "The organization's single sign-on clients and their secrets.",
  outside_ref_salt: "The salt that hides ids in what goes outside: a secret.",
  prize_payouts: "Payments to prize winners, with their payee details.",
  public_graph_connection: "The deployment's connection to the public graph, with its private key.",
  publish_signing_key: "The key released pages are signed with: a secret.",
  sign_in_identities: "Who signs in, as whom, with their email addresses: personal.",
  subscriptions: "Subscriptions to events, which the copy would deliver again to their subscribers.",
  support_acts: "What supporters did on a person's account: personal.",
};

export const RUN_LOGS: readonly string[] = ["agent_sessions", "agent_steps"];

export const COPIED: readonly string[] = [
  "account_conversions",
  "account_email_domains",
  "account_groups",
  "action_allocations",
  "actions",
  "administrative_events",
  "adopted_requests",
  "agent_finding_sightings",
  "agent_findings",
  "agent_report_sightings",
  "agent_reports",
  "agent_runs",
  "answer_relations",
  "appeals",
  "arbitration_results",
  "argument_evaluations",
  "argument_evidence_backlog",
  "argument_instances",
  "argument_subclaims",
  "arguments",
  "arrived_judgments",
  "artifact_assessments",
  "artifact_documents",
  "artifact_specs",
  "assessment_orders",
  "assessments",
  "assistant_allowances",
  "attachments",
  "audit_findings",
  "audit_log",
  "audit_notes",
  "audit_runs",
  "bounties",
  "budget_jobs",
  "case_elements",
  "case_successions",
  "claim_formalizations",
  "claim_instance_reading_log",
  "claim_instance_readings",
  "claim_instances",
  "claim_links",
  "claim_predictions",
  "claim_provenance_edges",
  "claim_provenance_roots",
  "claim_relationships",
  "claim_source_maps",
  "claim_state_changes",
  "claims",
  "common_notes",
  "consent_rules",
  "consistency_flags",
  "consistency_sweeps",
  "contribution_reviews",
  "contributions",
  "contributors",
  "correspondent_events",
  "correspondent_follows",
  "correspondent_plan_items",
  "correspondent_runs",
  "correspondent_saved_updates",
  "correspondent_updates",
  "correspondents",
  "curation_requests",
  "deployment_faults",
  "deployment_requests",
  "deployments",
  "enqueue_events",
  "eval_runs",
  "eval_sessions",
  "event_router_state",
  "events",
  "examination_coverage",
  "examination_findings",
  "examinations",
  "experiment_sessions",
  "feed_contributions",
  "feed_request_targets",
  "feed_requests",
  "file_set_files",
  "file_set_keeps",
  "file_sets",
  "gate_arrivals",
  "gate_selections",
  "gate_settings",
  "gates",
  "given_addresses",
  "grant_conversations",
  "grant_sources",
  "grants",
  "graph_contributions",
  "graph_fundings",
  "graph_positions",
  "graph_proposals",
  "inbound_contributions",
  "ingest_focuses",
  "jobs",
  "judgment_inputs",
  "label_faces",
  "label_reads",
  "labels",
  "lean_checks",
  "list_entries",
  "llm_usage",
  "lookout_events",
  "lookout_feed_items",
  "lookout_feeds",
  "lookout_flags",
  "lookouts",
  "mandate_decisions",
  "mandate_events",
  "mandate_inbox",
  "mandate_policy_versions",
  "mandate_valuations",
  "mirror_applied_batches",
  "mirror_feed_batches",
  "mirror_feed_rows",
  "mirror_following",
  "mirror_refusals",
  "mirror_snapshot_rows",
  "model_relations",
  "node_changes",
  "node_message_reads",
  "node_messages",
  "organization_domains",
  "organization_grants",
  "organization_log",
  "organization_members",
  "organization_settings",
  "outbound_packages",
  "outbound_proposals",
  "outbound_sends",
  "outside_naming",
  "outward_acts",
  "overlays",
  "owl_ledger",
  "parties",
  "passed_public_requests",
  "permission_grants",
  "petitions",
  "platform_flags",
  "private_graphs",
  "prize_claims",
  "product_release_entries",
  "proof_attempts",
  "provider_clearances",
  "published_mandates",
  "published_page_packages",
  "published_pages",
  "publishers",
  "quantity_cuts",
  "quantity_definitions",
  "quantity_estimates",
  "quantity_readings",
  "question_assessments",
  "queue_depth_snapshots",
  "reading_citations",
  "received_nodes",
  "received_pages",
  "received_parts",
  "received_releases",
  "reconciliation_events",
  "redaction_policies",
  "regrants",
  "release_acts",
  "release_pages",
  "release_parts",
  "release_removals",
  "release_steps_done",
  "releases",
  "report_sendings",
  "reputation_events",
  "request_targets",
  "request_work",
  "requests",
  "research_runs",
  "sandbox_calls",
  "setup_parts",
  "shared_page_analyses",
  "source_events",
  "source_extractions",
  "source_interests",
  "source_relationships",
  "source_segments",
  "sources",
  "stated_views",
  "steward_slots",
  "taggings",
  "tags",
  "usage_reports",
  "usage_reports_received",
  "versions_run",
  "view_versions",
];

/**
 * Columns copied as something else: per table, the column and the SQL that
 * takes its place, over the row as `t`. A person's account keeps its id,
 * kind, balance, standing and roles, and loses its name, address, picture
 * and the identity it signs in with; an organization's or an agent's name
 * is not a person's and stays. An account that signs in is given an identity
 * of the copy's own in place of its real one, `eval:<its id>`, which says
 * nothing of the person and lets the session act as any account through the
 * copy's API (x-acting-user), as the deployment's people act as themselves.
 */
export const SCRUBBED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  contributors: {
    external_id: "CASE WHEN t.external_id IS NULL THEN NULL ELSE 'eval:' || t.id::text END",
    email: "NULL",
    avatar_url: "NULL",
    display_name: "CASE WHEN t.kind = 'person' THEN 'Person ' || left(t.id::text, 8) ELSE t.display_name END",
  },
  // The token proves the domain is the organization's: a credential.
  organization_domains: { token: "md5(t.token)" },
  // A past session's gateway token, hashed: nothing the copy needs.
  eval_sessions: { token_hash: "NULL" },
  experiment_sessions: { token_hash: "NULL" },
};

/**
 * About how much is read at a time, in characters of JSON: the export holds
 * one batch in memory, and a row can be large (a source's whole text is in
 * it). A fixed count of rows did not bound it: 2000 sources at once took the
 * eval worker past its heap on the private deployment. Each table starts at
 * FIRST_BATCH rows, and each next batch is sized from the rows read so far.
 */
const BATCH_CHARS = 8_000_000;
const FIRST_BATCH = 50;
const MAX_BATCH = 2000;

/** The expression a table's rows are read as: the row as JSON, with its scrubbed columns replaced. */
export function rowExpression(table: string): string {
  const scrub = SCRUBBED[table];
  if (!scrub) return "to_jsonb(t)";
  const pairs = Object.entries(scrub).map(([column, sql]) => `'${column}', ${sql}`);
  return `to_jsonb(t) || jsonb_build_object(${pairs.join(", ")})`;
}

/**
 * Write the deployment's graph as JSON lines (`{"t": table, "r": row}`),
 * read in the caller's run at its label. Returns the rows written per
 * table.
 */
export async function exportGraphData(
  write: (line: string) => Promise<void>,
  options: { runLogs: boolean }
): Promise<Record<string, number>> {
  const tables = options.runLogs ? [...COPIED, ...RUN_LOGS] : [...COPIED];
  const counts: Record<string, number> = {};
  // One snapshot for every table, so the rows that refer to each other
  // arrive together; read only, so a long export holds no lock a write waits on.
  await withTransaction(async (tx) => {
    await tx.query(`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    for (const table of tables) {
      let n = 0;
      // Each row as JSON text, which Postgres writes on one line: passed on as
      // it comes, never parsed into objects and serialised again.
      await tx.query(`DECLARE eval_rows NO SCROLL CURSOR FOR SELECT (${rowExpression(table)})::text AS r FROM "${table}" t`);
      const head = `{"t":${JSON.stringify(table)},"r":`;
      let batch = FIRST_BATCH;
      let chars = 0;
      for (;;) {
        const rows = await tx.query<{ r: string }>(`FETCH ${batch} FROM eval_rows`);
        if (rows.length === 0) break;
        const text = rows.map((row) => `${head}${row.r}}`).join("\n") + "\n";
        await write(text);
        n += rows.length;
        chars += text.length;
        batch = Math.max(1, Math.min(MAX_BATCH, Math.floor(BATCH_CHARS / (chars / n))));
      }
      await tx.query(`CLOSE eval_rows`);
      counts[table] = n;
    }
  });
  return counts;
}

/**
 * The deployment's own migrations: the SQL of each and drizzle's journal,
 * which is all its migrator reads (the snapshots beside them are
 * drizzle-kit's, for writing the next one). By path under the folder.
 */
export function deploymentMigrations(): Record<string, string> {
  const folder = migrationsFolder();
  const files: Record<string, string> = {};
  for (const name of readdirSync(folder)) {
    if (name.endsWith(".sql")) files[name] = readFileSync(join(folder, name), "utf8");
  }
  files["meta/_journal.json"] = readFileSync(join(folder, "meta", "_journal.json"), "utf8");
  return files;
}
