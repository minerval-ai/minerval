import {
  pgTable,
  pgView,
  uuid,
  text,
  real,
  integer,
  bigint,
  numeric,
  boolean,
  date,
  timestamp,
  jsonb,
  uniqueIndex,
  unique,
  index,
  check,
  customType,
  primaryKey,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { and, eq, getTableColumns, sql, type SQL } from "drizzle-orm";

// Custom pgvector type
const vector = customType<{ data: number[]; driverParam: string }>({
  dataType() {
    return "vector(1536)";
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
  fromDriver(value: unknown): number[] {
    // Postgres returns vectors as '[0.1,0.2,...]'
    const str = String(value);
    return str
      .slice(1, -1)
      .split(",")
      .map(Number);
  },
});

// Custom tsvector type. The column is GENERATED ALWAYS from claims.text in
// the database (so it can never drift or be forgotten on insert) and is
// therefore read-only from the ORM.
const tsvector = customType<{ data: string; driverParam: string }>({
  dataType() {
    return "tsvector";
  },
});

// Raw bytes (attachment bodies). Postgres bytea round-trips as a Buffer
// through node-postgres; Drizzle ships no bytea column, so this is the type.
const bytea = customType<{ data: Buffer; driverParam: Buffer }>({
  dataType() {
    return "bytea";
  },
});

// ---------------------------------------------------------------------------
// labels: who may read a row (src/labels.ts)
//
// A label is a row here, never a value in an enum or a CHECK, because each
// deployment defines its own and may define several restricted ones that are
// unrelated to each other. Labels are not ranked. Which labels a holder of
// one may also read is the pairs in label_reads: whoever is cleared for
// `label` may also read rows labelled `reads`. A label always reads itself,
// which needs no pair.
//
// The public graph has one label, 'public' (seeded by the migration that
// created the table), and no pairs. The rows that carry a label hold it in
// sensitivity_label, stamped from the run or request that writes them
// (currentLabel in llm/usage-context.ts). Two kinds of row carry one:
// what a run writes (the graph's content: nodes, edges, arguments, tags,
// definitions and formal statements; judgments and what each rested on;
// sources and what is read from them: instances, readings, provenance,
// examinations; the run itself and what it writes about itself: its
// steps, its usage rows, the parts of its setup, the investigations,
// reports, findings and audits it opens; and the rows work is asked for
// and governed with: requests, messages, petitions, mandates and their
// decisions, lookouts, correspondents, reviews, rulings, the audit trail),
// and work waiting to be done or resumed (a job, a ledger action, an
// order, a paused session), which hands its label to the run that later
// takes it up (runAtLabel). A claim and a source are both: work that
// starts from the claim or the source itself, with no row of its own to
// wait in, runs at that row's label. So are a mandate, a lookout, a
// correspondent and a request: the work that is theirs is opened at their
// label, whichever sweep starts it. The tables with no label are the
// accounts and keys, the owl ledger and payouts, the platform's own
// switches and counters, and the two tables here. One kind of row takes
// its label from neither a run nor a request: what is derived mechanically
// from a document (its segments, the notices against it) carries the
// document's label. Where a second label exists, every read and write is
// held to a clearance by row-level security on these tables (db/clearance.ts).
// ---------------------------------------------------------------------------
export const labels = pgTable(
  "labels",
  {
    name: text("name").primaryKey(),
    description: text("description").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Which of the three bottom layers this label is (src/labels.ts, "The
    // layers at the bottom"), or null for a label the deployment defines
    // above them:
    //   public_graph  the public graph's own rows, which is `public`;
    //   published     what the organization released outside;
    //   base          the organization's own material that every member
    //                 reads, and where work that names no label is done.
    // On the public graph, and on any deployment that has not been split,
    // no row says: `public` is all three. The split (services/label-split.ts)
    // writes them, once, on a members-only deployment. It is data and not a
    // setting because the database's own functions read it
    // (minerval_base_label, minerval_published_label).
    layer: text("layer"),
    // The private graph the label belongs to (private_graphs below), or
    // null for a label of the deployment itself, which `public` and the
    // three layers always are. A graph's label is named `<key>-<hex>`: the
    // graph's key and a number. `local_name` is what the graph's people
    // call it, so two graphs may each have a label called `board`, and
    // rows carry a name that says nothing to anyone shown it.
    graphId: uuid("graph_id").references((): AnyPgColumn => privateGraphs.id),
    localName: text("local_name"),
  },
  (table) => [
    check("ck_labels_graph_local_name", sql`(${table.graphId} IS NULL) = (${table.localName} IS NULL)`),
    // The layers are the deployment's own.
    check("ck_labels_graph_no_layer", sql`${table.graphId} IS NULL OR ${table.layer} IS NULL`),
    uniqueIndex("uq_labels_graph_local_name").on(table.graphId, table.localName).where(sql`${table.graphId} IS NOT NULL`),
    index("idx_labels_graph").on(table.graphId),
    check("ck_labels_layer", sql`${table.layer} IN ('public_graph', 'published', 'base')`),
    // One label for each layer.
    uniqueIndex("uq_labels_layer").on(table.layer).where(sql`${table.layer} IS NOT NULL`),
    // The public graph's label is `public` and nothing else is.
    check("ck_labels_public_graph_is_public", sql`(${table.layer} = 'public_graph') IS NOT TRUE OR ${table.name} = 'public'`),
    // A label's name is written into a connection's settings (the clearance
    // a connection reads with, db/clearance.ts), so the table holds it to
    // the plain word the administrator's route already requires
    // (services/label-admin-service.ts): nothing in a name can end the
    // setting it is written in.
    // And not the word null, which in the array a connection's clearance
    // is written as is no label at all.
    check("labels_name_plain", sql`${table.name} ~ '^[a-z][a-z0-9_-]{0,62}$' AND ${table.name} <> 'null'`),
  ]
);

// ---------------------------------------------------------------------------
// Private graphs (docs/private-graphs.md)
//
// A private graph belongs to one account: a person, or an organization
// (a `contributors` row of kind 'organization'). It is a set of labels of
// its own inside this database. Its administrators are the person, or the
// organization's admins (organization_members); they define its labels, say
// which reads which, and grant reading at them. The deployment's
// administrators do none of that and are shown none of it.
//
// A label of a graph reads labels of the same graph, and what every account
// here reads with no grant; a boundary runs between two labels of one graph
// or from a graph's label to the deployment's base label, and nowhere else.
// Triggers hold both (migration 0244).
// ---------------------------------------------------------------------------
export const privateGraphs = pgTable(
  "private_graphs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id),
    // What its labels' names begin with: `g` and ten hex digits.
    key: text("key").notNull(),
    // The label its work is done at when none is named, and the one every
    // member of an organization's graph reads. Set in the transaction that
    // makes the graph.
    baseLabel: text("base_label").references((): AnyPgColumn => labels.name),
    createdBy: uuid("created_by").references((): AnyPgColumn => contributors.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Read by nothing since 0255, and kept because the release before it
    // reads them while a deployment changes over.
    proposesNewNodes: boolean("proposes_new_nodes").notNull().default(false),
    proposesSince: timestamp("proposes_since", { withTimezone: true }),
    // The contributor the graph acts as on the graph its host serves, so
    // that a proposal drawn from private material does not carry its
    // owner's name. Made the first time the gate is set.
    contributorId: uuid("contributor_id").references((): AnyPgColumn => contributors.id),
    // Whether the graph's agents act on the graph its host serves by their
    // own judgment (constitution §VIII.6): a new graph's do, and an owner
    // may say otherwise. False on the row alone, so that a graph made before
    // its owner could be told of it starts without. Then how the graph is
    // shown there: under its owner's name or as a private graph, with the
    // stake its owner declared shown either way. A null stake is one its
    // owner has said nothing about.
    actsInPublic: boolean("acts_in_public").notNull().default(false),
    namedInPublic: boolean("named_in_public").notNull().default(false),
    declaredStake: text("declared_stake"),
  },
  (table) => [
    // One graph for an account.
    uniqueIndex("uq_private_graphs_owner").on(table.ownerId),
    uniqueIndex("uq_private_graphs_key").on(table.key),
    check("ck_private_graphs_key", sql`${table.key} ~ '^g[0-9a-f]{10}$'`),
  ]
);

export const labelReads = pgTable(
  "label_reads",
  {
    label: text("label")
      .notNull()
      .references(() => labels.name),
    reads: text("reads")
      .notNull()
      .references(() => labels.name),
  },
  (table) => [
    primaryKey({ columns: [table.label, table.reads] }),
    // 'public' reads no other label: what it read, everyone would read.
    check("ck_label_reads_public_reads_nothing", sql`${table.label} <> 'public'`),
  ]
);

// provider_clearances: the model providers and outside services the
// administrators cleared to be sent text at a label (src/provider-labels.ts,
// services/provider-clearance-service.ts).
//
// One row is one provider cleared for one label. A provider with no row
// for a label is not cleared for it, so nothing is cleared until a person
// clears it. `public` has no rows: every provider is cleared for it. The
// rows are read only where PROVIDER_LABELS is not set; where it is, the
// deployment's settings fix the clearance. `provider` is a name the code
// gives (anthropic, endpoint:<name>, embeddings, ...) and is not held to a
// list here, since endpoints are the deployment's own. Each change is
// logged in administrative_events, and the table is part of the wall
// (db/enforcement.ts): read by a cleared connection, written by the owner.
export const providerClearances = pgTable(
  "provider_clearances",
  {
    provider: text("provider").notNull(),
    label: text("label")
      .notNull()
      .references(() => labels.name),
    clearedBy: uuid("cleared_by").references((): AnyPgColumn => contributors.id),
    clearedAt: timestamp("cleared_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.label] }),
    check("ck_provider_clearances_not_public", sql`${table.label} <> 'public'`),
  ]
);

// The label column of a row that carries one. It is sensitivity_label, not
// label, because some tables that will need one already have a `label` that
// is a display name (actions, source_segments).
//
// The default is for an insert that does not say its label, and it is the
// label of the connection the insert arrives on (minerval_default_label(),
// defined in the migration that set it; db/clearance.ts says how a
// connection gets its label). So a write that forgot its stamp inside a
// run lands at the run's label, which is what the stamp would have said.
// Where the connection carries no label the default is 'public' only while
// 'public' is the one label the deployment has, which is every write on the
// public graph. Where a second label exists and nothing says which one the
// row is for, the insert is refused: a row is never public by omission.
const sensitivityLabelColumn = () =>
  text("sensitivity_label")
    .notNull()
    .default(sql`minerval_default_label()`)
    .references(() => labels.name);

// A label's public face (src/labels.ts, "Work asked for from below"). A
// label cannot be read, or named, from the labels it reads. That it can be
// asked for work is something its administrators choose to show: a name
// and a line saying what can be asked of it. The face is a row at the
// label it is shown at, so it is read by the ordinary rule (that label and
// every label that reads it), and work is addressed to the face, never to
// the label. A label with no face at a label cannot be asked from there.
// One face for each label at each label it is shown at.
export const labelFaces = pgTable(
  "label_faces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The label whose work is asked for. It reads the row's own label.
    forLabel: text("for_label").references(() => labels.name, { onDelete: "cascade" }),
    // The boundary between a deployment and the public graph is the same
    // boundary, so a face on the public graph stands for a graph outside
    // it: a mandate an organization's own deployment published through its
    // gate to outside (published_mandates), under the account that
    // registered the deployment's key. `for_label` is then null: the work
    // is done in another deployment, at a label this graph cannot name. Its
    // name and line are the mandate's name and terms as that gate let them
    // through, and a request here is addressed to it as a request inside a
    // deployment is addressed to a label's face.
    publisherAccountId: uuid("publisher_account_id").references((): AnyPgColumn => contributors.id),
    name: text("name").notNull(),
    canBeAsked: text("can_be_asked").notNull(),
    writtenBy: uuid("written_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    // Withdrawn faces stay as rows: a request addressed to one keeps saying
    // what it was addressed to. Nothing new can be asked of a withdrawn face.
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    // The label the face is shown at.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_label_faces_for_at").on(table.forLabel, table.sensitivityLabel),
    check("ck_label_faces_not_own", sql`${table.forLabel} <> ${table.sensitivityLabel}`),
    check("ck_label_faces_stands_for", sql`(${table.forLabel} IS NULL) <> (${table.publisherAccountId} IS NULL)`),
    index("idx_label_faces_publisher").on(table.publisherAccountId),
  ]
);

// The one label a credential works at (src/server/request-labels.ts): an API
// key's, and an access token's. It is `work_label` and not sensitivity_label
// because it does not say who may read the row. A key and a token are the
// account's own and carry no label of that kind, and the step that holds
// every table with a sensitivity_label column to a clearance must not take
// these tables for labelled ones. A credential that names no label works at
// the deployment's base label (minerval_base_label(): `public` on the public
// graph, the members' label on a members-only deployment that has been
// split).
const workLabelColumn = () =>
  text("work_label")
    .notNull()
    .default(sql`minerval_base_label()`)
    .references(() => labels.name);

// ---------------------------------------------------------------------------
// parties: whose material a source is (src/permissions.ts)
//
// Every private source belongs to a party: the organization that runs the
// deployment, or an outside party that supplied the material (a customer, a
// supplier, a developer whose system is being evaluated). A deployment holds
// material from as many parties as it deals with, so a party is a row and an
// engagement is never a new graph or a new account. The permission to
// consent is granted for one party's material (permission_grants.party_id).
//
// At most one row is the organization itself (is_own_organization). The
// public graph has no parties and its sources have none.
// ---------------------------------------------------------------------------
export const parties = pgTable(
  "parties",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    isOwnOrganization: boolean("is_own_organization").notNull().default(false),
    // The administrator who added it. Null only for a row no person added.
    createdBy: uuid("created_by").references((): AnyPgColumn => contributors.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The private graph whose own material this party stands for at its
    // gate (services/graph-gate-service.ts): its administrators consent for
    // it. Null for a party of the deployment's.
    graphId: uuid("graph_id").references((): AnyPgColumn => privateGraphs.id),
  },
  (table) => [
    uniqueIndex("uq_parties_graph").on(table.graphId).where(sql`graph_id IS NOT NULL`),
    // One party per name, however it is capitalized.
    uniqueIndex("uq_parties_name").on(sql`lower(${table.name})`),
    uniqueIndex("uq_parties_own_organization")
      .on(table.isOwnOrganization)
      .where(sql`is_own_organization`),
  ]
);

// ---------------------------------------------------------------------------
// permission_grants: who may do what in a private deployment
// (src/permissions.ts)
//
// One row is one grant of one permission to one subject, and the same row
// later records its removal. Rows are never deleted or rewritten, so the
// table is the log of every grant and removal as well as the state: a grant
// is live while removed_at is null.
//
// The subject is exactly one of: an account, a named group, or an email
// domain. A group is a name the identity provider put in a person's sign-in
// (account_groups); the grant reaches whoever's latest sign-in carried that
// name. A domain grant reaches whoever's latest sign-in carried a verified
// email at that domain (account_email_domains).
//
// The scope depends on the permission: the two reading permissions are held
// at a label, releasing is held for one party's material, and the rest have
// no scope. The CHECKs hold a row to that, so a grant that reads as wider
// than it was meant cannot be written.
//
// granted_via says how the grant came to be when no administrator made it:
// the deployment's first-administrator setting, or the operator key. Those
// are the two cases where granted_by is null.
//
// The public graph grants nothing and the table stays empty there.
// ---------------------------------------------------------------------------
export const permissionGrants = pgTable(
  "permission_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    permission: text("permission").notNull(),
    accountId: uuid("account_id").references((): AnyPgColumn => contributors.id),
    groupName: text("group_name"),
    // Lower case, exact: `example.com` does not cover `eu.example.com`.
    emailDomain: text("email_domain"),
    label: text("label").references(() => labels.name),
    partyId: uuid("party_id").references(() => parties.id),
    grantedBy: uuid("granted_by").references((): AnyPgColumn => contributors.id),
    grantedVia: text("granted_via").notNull().default("administrator"),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    removedBy: uuid("removed_by").references((): AnyPgColumn => contributors.id),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "ck_permission_grants_permission",
      sql`${table.permission} IN ('direct', 'consent', 'fund', 'read', 'read_sources', 'administer', 'clear_providers', 'support', 'operate')`
    ),
    check(
      "ck_permission_grants_subject",
      sql`num_nonnulls(${table.accountId}, ${table.groupName}, ${table.emailDomain}) = 1`
    ),
    check(
      "ck_permission_grants_label_scope",
      sql`(${table.label} IS NOT NULL) = (${table.permission} IN ('read', 'read_sources'))`
    ),
    check(
      "ck_permission_grants_party_scope",
      sql`(${table.partyId} IS NOT NULL) = (${table.permission} = 'consent')`
    ),
    check(
      "ck_permission_grants_granted_via",
      sql`${table.grantedVia} IN ('administrator', 'first_administrator', 'operator', 'graph_administrator')`
    ),
    check(
      "ck_permission_grants_granted_by",
      sql`(${table.grantedBy} IS NOT NULL) = (${table.grantedVia} IN ('administrator', 'graph_administrator'))`
    ),
    check(
      "ck_permission_grants_removal",
      sql`(${table.removedBy} IS NULL) OR (${table.removedAt} IS NOT NULL)`
    ),
    // One live grant of a permission, at a scope, per subject: granting what
    // is already held is refused, not stacked.
    uniqueIndex("uq_permission_grants_live_account")
      .on(
        table.accountId,
        table.permission,
        sql`coalesce(${table.label}, '')`,
        sql`coalesce(${table.partyId}, '00000000-0000-0000-0000-000000000000'::uuid)`
      )
      .where(sql`removed_at IS NULL AND account_id IS NOT NULL`),
    uniqueIndex("uq_permission_grants_live_group")
      .on(
        table.groupName,
        table.permission,
        sql`coalesce(${table.label}, '')`,
        sql`coalesce(${table.partyId}, '00000000-0000-0000-0000-000000000000'::uuid)`
      )
      .where(sql`removed_at IS NULL AND group_name IS NOT NULL`),
    uniqueIndex("uq_permission_grants_live_email_domain")
      .on(
        table.emailDomain,
        table.permission,
        sql`coalesce(${table.label}, '')`,
        sql`coalesce(${table.partyId}, '00000000-0000-0000-0000-000000000000'::uuid)`
      )
      .where(sql`removed_at IS NULL AND email_domain IS NOT NULL`),
    check(
      "ck_permission_grants_email_domain",
      sql`${table.emailDomain} IS NULL OR ${table.emailDomain} = lower(${table.emailDomain})`
    ),
    index("idx_permission_grants_log").on(table.grantedAt),
  ]
);

// ---------------------------------------------------------------------------
// account_groups: the groups a person's latest sign-in carried
//
// The API never asks the identity provider anything. The web tier passes
// the group names from the sign-in's claims when it provisions the account,
// and they replace the account's rows here. asserted_at is that sign-in's
// time: a membership counts toward group grants only while it is recent
// (SIGN_IN_VALID_HOURS, src/permissions.ts), because a person removed from
// a group at the provider is not reported here by anything but their next
// sign-in.
// ---------------------------------------------------------------------------
export const accountGroups = pgTable(
  "account_groups",
  {
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    groupName: text("group_name").notNull(),
    assertedAt: timestamp("asserted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.groupName] }),
    index("idx_account_groups_group").on(table.groupName),
  ]
);

// ---------------------------------------------------------------------------
// account_email_domains: the verified email domain a person's latest
// sign-in carried
//
// As account_groups: the web tier says, at each sign-in, which domain the
// identity provider vouched for (a verified email, and for Google the
// Workspace domain, `hd`), or none, and it replaces the row. asserted_at is
// that sign-in's time, and the domain counts toward domain grants only while
// it is recent (SIGN_IN_VALID_HOURS), for the same reason a group does.
// ---------------------------------------------------------------------------
export const accountEmailDomains = pgTable("account_email_domains", {
  accountId: uuid("account_id")
    .primaryKey()
    .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
  emailDomain: text("email_domain").notNull(),
  assertedAt: timestamp("asserted_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ---------------------------------------------------------------------------
// sign_in_identities: the ways a person signs in to one account
//
// An account is made by its first sign-in and keeps that sign-in's subject
// as contributors.external_id. Each sign-in that reaches the account has a
// row here, the first included once it signs in again, keyed on its subject
// ("<provider>:<id>"). A second provider reaches an existing account only
// when both vouch for the same email address: the account's own sign-in
// verified it (email_verified_at), and so does the new one at the moment it
// is linked (docs/accounts.md, "Signing in more than one way").
//
// Says which account a sign-in is, as api_keys does for a key, so it is on
// the wall: read by a cleared connection, written by the owner alone.
// ---------------------------------------------------------------------------
export const signInIdentities = pgTable(
  "sign_in_identities",
  {
    externalId: text("external_id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    // The address this sign-in last carried, and when it last vouched for
    // it; null when its provider did not mark it verified.
    email: text("email"),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_sign_in_identities_account").on(table.accountId)]
);

// ---------------------------------------------------------------------------
// administrative_events: what administrators changed besides grants
//
// Append-only. A grant and its removal are logged in permission_grants
// itself. The other acts an administrator's permission covers change who
// may read or release without leaving a row that says so: defining a label,
// saying which label reads which (label_reads holds only what is true now),
// adding a party, and setting whose material a source is. Each writes one
// row here in the same transaction as the change, with what was changed in
// `detail`.
//
// `action` is a name the code gives the act ('label_defined',
// 'label_read_added', 'label_read_removed', 'party_added', 'own_organization_named',
// 'source_party_set', 'owls_created', 'standing_mandate_created'). It is not
// held to a list here, so that a later kind
// of administrative act is a new name and not a migration. actor_id is the
// administrator who did it; null only for a change no person made.
// ---------------------------------------------------------------------------
export const administrativeEvents = pgTable(
  "administrative_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    action: text("action").notNull(),
    actorId: uuid("actor_id").references((): AnyPgColumn => contributors.id),
    detail: jsonb("detail").notNull(),
    // The private graph the event is in, or null for the deployment's own
    // log. A graph's events are its administrators' to read.
    graphId: uuid("graph_id").references((): AnyPgColumn => privateGraphs.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_administrative_events_time").on(table.createdAt), index("idx_administrative_events_graph").on(table.graphId)]
);

// ---------------------------------------------------------------------------
// origin: which graph a row belongs to
//
// A private deployment holds a mirror of the public graph in the same tables
// as its own rows, because edges and judgments reference claims.id. A row
// that the mirror's applier wrote from the public graph's signed feed is
// 'mirror'; every other row is 'local', which is every row on the public
// graph. The tables that carry the column are the replicated ones
// (services/mirror-manifest.ts).
//
// A mirrored row is the public graph's, so nothing local may change what was
// replicated: the mirror_row_guard triggers (the migration that added the
// column) refuse an insert, update or delete of a 'mirror' row from any
// session but the applier's, apart from the columns that are this
// deployment's own working state on a claim (its queue state and the like).
// The triggers fire only for rows whose origin is 'mirror', so they do
// nothing where there are none.
//
// Identity is per graph. Where a replicated table has a key besides its id
// (a source's address, an edge's two nodes and relation, a link's pair, a
// question's pair of answers, a document's segment order, an argument's
// grouping of an edge, a quantity's definition, a claim's cut of a
// quantity), the unique index ends with `origin`. So a row this
// deployment made and the public graph's row for the same thing are two
// rows, the mirrored one always applies, and nothing this deployment holds
// can stop its mirror. On the public graph, where every row is 'local',
// the index holds exactly what it held before.
//
// The layer. A graph at a label is that label's own rows over the graph of
// the labels it reads, down to the public graph's rows, which a deployment
// holds through its mirror. A row's layer is its label and its origin, and
// identity is per layer: a key a labelled table has besides its id holds
// `sensitivity_label` (before `origin` where the table is replicated). So
// a row at one label and a row for the same thing at another are two rows,
// work at a label is never stopped by, or told of, a row at a label it
// does not read, and on a graph with one label each index holds exactly
// what it held before. What a reader of both rows is given, and what a
// write does where a layer below already holds the thing, is one rule for
// every table (services/layer-service.ts). The keys left as they were are
// listed, each with its reason, in tests/db/layer-identity-keys.test.ts,
// which fails on a unique key of a labelled table that is neither.
// ---------------------------------------------------------------------------
export const ROW_ORIGINS = ["local", "mirror"] as const;
export type RowOrigin = (typeof ROW_ORIGINS)[number];

const originColumn = () => text("origin").notNull().default("local");

const originCheck = (name: string, column: AnyPgColumn) =>
  check(name, sql`${column} IN ('local', 'mirror')`);

// ---------------------------------------------------------------------------
// claims
// ---------------------------------------------------------------------------
export const claims = pgTable(
  "claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    text: text("text").notNull(),
    // What kind of node this is (constitution §II.1, §II.5, §II.6): a claim about a
    // proposition, a quantity (a value the discourse estimates), a
    // question, or an artifact (a list made from other nodes). NODE_KINDS in
    // src/schemas/kinds.ts. A quantity's definition and estimates live in
    // quantity_definitions and quantity_estimates, a question's standing in
    // question_assessments, an artifact's specification and fidelity in
    // artifact_specs and artifact_assessments; `assessments` holds verdicts
    // on propositions only.
    kind: text("kind").notNull().default("claim"),
    claimType: text("claim_type").notNull().default("empirical_derived"),
    // Claim lifecycle: 'active' (live), 'merged' (merge loser, aliased to the
    // survivor via mergedInto), 'deprecated' (reversed curator-created claim,
    // soft-deleted since downstream rows may reference it), 'archived' (retired
    // pipeline-epoch cohort, see scripts/archive-legacy-claims.ts). Keep in
    // sync with claimStateEnum in src/schemas/common.ts. Non-active claims stay
    // readable by direct id but leave search, matching, browse, trees, and the
    // steward queue — all read paths filter state = 'active' (allowlist, so any
    // new state defaults to hidden).
    state: text("state").notNull().default("active"),
    mergedInto: uuid("merged_into").references((): any => claims.id),
    decompositionStatus: text("decomposition_status")
      .notNull()
      .default("pending"),
    // How load-bearing the claim is (0..1), a revisable judgment set by the
    // Steward. Scales proportional effort and orders the Steward work queue so
    // important claims are processed first under a run budget (§"Claim Importance
    // and Proportional Effort"). 0.5 = default/medium until judged.
    importance: real("importance").notNull().default(0.5),
    // How live the claim is in the discourse (0..1), disputed or actively
    // consulted, recorded separately from importance (#172 phase 1). Today
    // importance fuses consequence-if-wrong with liveness; splitting the
    // liveness half out is the first step toward scheduling on stakes ×
    // expected-yield instead of one fused score. Recorded by the Extractor (prior) and the Steward (authoritative),
    // and read by the composite queue priority below.
    contestation: real("contestation"),
    // Composite BACKGROUND-QUEUE priority (the allocation core): the drain's
    // ordering key, computed from importance + expected yield (marginal_yield,
    // contestation) + user/grant stakes + staleness + provenance with legible
    // config weights (src/services/priority-service.ts). Deliberately a
    // SEPARATE column from importance: money and demand may buy queue
    // position, never epistemic standing (§VI.3 as amended). Refreshed at
    // enqueue and by the allocation scheduler's sweep.
    queuePriority: real("queue_priority").notNull().default(0.5),
    // --- Steward work-queue state: the claim row IS the queue ---
    // A claim with steward_state='pending' is awaiting (re)processing by its
    // Steward; the drain always picks the highest-`importance` pending claim, so
    // under a budget the most load-bearing claims are stewarded and the rest stay
    // "embedded stubs". Re-triggers (a changed subclaim, a Curator action) just
    // set this back to 'pending', coalescing a propagation storm into one slot;
    // a re-trigger on a 'running' claim sets steward_requeued instead (#482).
    // Lifecycle: pending → running → done | error (→ pending again on re-trigger).
    // 'deferred' is a low-importance subclaim intentionally held OUT of the drain
    // (#98 economic brake): created and embedded/matchable but not recursively
    // decomposed. A re-trigger promotes it back to 'pending'.
    stewardState: text("steward_state").notNull().default("pending"),
    stewardTrigger: text("steward_trigger"),
    // Retired: messages for the Steward live in node_messages (the node's
    // inbox), whole. Nothing reads or writes this column; it stays only so
    // historical migrations that wrote it still apply.
    stewardContext: text("steward_context"),
    stewardError: text("steward_error"),
    // The class of steward_error, one of a few fixed words safe to publish
    // (steward-park-reason.ts). steward_error is raw text for logs and the
    // service-scoped report; every public surface shows this instead (#846).
    stewardErrorReason: text("steward_error_reason"),
    // While 'running' this is the run's lease: set when a lane claims the row
    // and refreshed by the run's heartbeat, so only a dead run goes stale
    // (steward-lease.ts).
    stewardedAt: timestamp("stewarded_at", { withTimezone: true }),
    // A message arrived while the claim was 'running' (#482). The row stays
    // 'running' — flipping it to 'pending' mid-run handed the claim to a
    // second lane while the first run was still writing — and the run's
    // release turns it into 'pending' so the message still gets its pass.
    stewardRequeued: boolean("steward_requeued").notNull().default(false),
    // Consecutive failed Steward attempts on this claim. Transient failures (API
    // budget/credit outage, 429, 5xx, network) return the claim to 'pending'
    // WITHOUT counting here — they are not the claim's fault (#97). Only genuine
    // logic errors increment it; the claim parks as 'error' once it hits the
    // attempt cap, so a truly poison claim stops spinning while a transient
    // outage never permanently strands the graph.
    stewardAttempts: integer("steward_attempts").notNull().default(0),
    // --- Steward-seeded prior (#285) ---
    // When a parent claim's Steward mints this claim as a subclaim during
    // decomposition, it may seed a prior credence (its probability the subclaim
    // is true) and a brief preliminary note. Deliberately columns on the claim
    // row, NOT an assessments row: the seed must never satisfy an is_current
    // assessment query, appear in assessment history, or move the claim out of
    // "unassessed" — it is a hint that lowers the eventual Steward's activation
    // energy, colorable in scan-over-many views but never a verdict. Read paths
    // stop serving it the moment the claim gains a current assessment. The
    // decomposition path only: Extractor-minted claims never carry one (their
    // source would bias the prior). NULL = no seed.
    seedCredence: real("seed_credence"),
    seedNote: text("seed_note"),
    // Which claim's Steward wrote the seed — the provenance the mechanical
    // "preliminary" disclaimer names. SET NULL so the seed survives its author.
    seedSourceClaimId: uuid("seed_source_claim_id").references(
      (): any => claims.id,
      { onDelete: "set null" }
    ),
    // Why the canonical form is stated in the direction it is (#360). A claim
    // and its denial are one node, so the form has a polarity and every
    // instance's stance is read against it. The direction is chosen on the
    // proposition's own terms (the affirmative form of the question as the
    // discourse poses it), never inherited from whichever source arrived
    // first; this note records the Matcher's one-sentence reason so a later
    // agent re-judging the wording does not silently re-invert it and flip
    // every recorded stance. NULL for claims minted before the note existed
    // or by paths that do not run the Matcher's direction judgment.
    canonicalDirectionNote: text("canonical_direction_note"),
    // Domain tags (docs/mathematics.md §2.1, §3.4): the skill names whose
    // domain skills (skills/<name>/SKILL.md) and tools a run on this claim
    // carries. A recorded admin judgment, never a filter: the Extractor emits
    // a prior, a new subclaim inherits its parent's tags, the Steward's
    // set_claim_domains is authoritative, and the backfill script tags the
    // pre-skills cohort by embedding centroid. Empty = no domain skill.
    domains: text("domains").array().notNull().default([]),
    // Which path wrote `domains`: extractor | matcher | inherited | steward |
    // backfill. NULL = never tagged.
    domainsSource: text("domains_source"),
    // --- Tagging queue: the claim row IS the queue, as for the Steward ---
    // NULL = awaiting the tagger (a new claim, a backfill candidate, or a
    // claim whose canonical form changed and must be re-read). Set when a
    // tagger run has attached its tags (or found none worth attaching). The
    // tags themselves live in `taggings` (subject_kind = 'claim').
    taggedAt: timestamp("tagged_at", { withTimezone: true }),
    // The drain's lease: set when a worker takes the row, cleared when the
    // run settles. A lease older than the reclaim window is a crashed worker
    // and the row is retaken; a leased row never looks tagged.
    taggingLeasedAt: timestamp("tagging_leased_at", { withTimezone: true }),
    // Consecutive failed tagger attempts; a claim parks out of the drain at
    // the cap (tagging-pipeline.ts), the same poison-row discipline as
    // steward_attempts. Transient failures do not count.
    taggingAttempts: integer("tagging_attempts").notNull().default(0),
    embedding: vector("embedding"),
    textSearch: tsvector("text_search").generatedAlwaysAs(
      (): SQL => sql`to_tsvector('english', ${claims.text})`
    ),
    // Which pipeline epoch minted this claim (config.pipelineEpoch at creation).
    // An epoch names a prompt/constitution era; when agent behavior changes
    // materially, the epoch is bumped and the previous cohort can be archived
    // wholesale (scripts/archive-legacy-claims.ts). NULL = legacy claims created
    // before stamping existed (the pre-2026-07 physics seed cohort).
    pipelineEpoch: text("pipeline_epoch"),
    createdBy: text("created_by").notNull().default("system"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this node (src/labels.ts), stamped from the usage context
    // when it is minted. Work that starts from the claim itself, outside any
    // run, runs at this label.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    // The nodes at a label other than `public`, for what asks whether a
    // label holds any (label-service.ts, everyLabel). Nearly empty where
    // nearly everything is public.
    index("idx_claims_label_not_public").on(table.sensitivityLabel).where(sql`${table.sensitivityLabel} <> 'public'`),
    originCheck("ck_claims_origin", table.origin),
    index("idx_claims_state").on(table.state),
    check("ck_claims_kind", sql`${table.kind} IN ('claim', 'quantity', 'question', 'artifact')`),
    index("idx_claims_updated").on(table.updatedAt),
    // Drain ordering: among pending claims, highest composite priority first.
    // The partial index keeps it small (only the live work queue) and fast as
    // the graph grows.
    index("idx_claims_steward_queue")
      .on(table.queuePriority.desc(), table.updatedAt)
      .where(sql`steward_state = 'pending'`),
    // Keyword search (`text_search @@ websearch_to_tsquery(...)`) scans this,
    // not the heap, as the graph grows.
    index("idx_claims_text_search").using("gin", table.textSearch),
    // "Every claim tagged mathematics" is a query the skilled mandates and the
    // backfill run; GIN serves the array-overlap operators.
    index("idx_claims_domains").using("gin", table.domains),
    // The tagging drain: only the untagged live rows, highest importance
    // first, so under a budget the load-bearing claims are labelled first.
    index("idx_claims_tagging_queue")
      .on(table.importance.desc(), table.updatedAt)
      .where(sql`tagged_at IS NULL AND state = 'active'`),
  ]
);

// ---------------------------------------------------------------------------
// tags — the graph's open topical vocabulary (#272)
// ---------------------------------------------------------------------------
// A tag names a topic claims are ABOUT ("Vaccine safety", "Prime numbers",
// "Monetary policy"): the reader's and the agents' navigation layer over the
// embedding space, which the decomposition graph does not provide. Three
// things it is not: not `claims.claim_type` (the proposition-kind facet), not
// `claims.domains` (the closed list of skill names that select an agent's
// prompt and tools), and not a verdict of any kind. The vocabulary is open
// and grows as claims land; each tag carries its own embedding so the tagger
// can find an existing tag by meaning before minting a near-duplicate, and a
// merge lifecycle (`merged_into`) so the vocabulary can be tidied without
// rewriting history.
export const tags = pgTable(
  "tags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // URL-safe identity: lowercase, hyphenated, unique. The stable handle in
    // filters (`?tag=vaccine-safety`) and links.
    slug: text("slug").notNull(),
    // Reader-facing name, Title Case noun phrase.
    name: text("name").notNull(),
    // One or two sentences delimiting the topic: what falls under it and,
    // where it matters, what does not. Embedded together with the name.
    description: text("description").notNull().default(""),
    embedding: vector("embedding"),
    // active | merged. A merged tag keeps its row (links resolve, history
    // stays honest) and points at the survivor.
    status: text("status").notNull().default("active"),
    mergedInto: uuid("merged_into").references((): any => tags.id, {
      onDelete: "set null",
    }),
    // Who minted it: tagger | cluster_seed | operator | steward | curator.
    createdBy: text("created_by").notNull().default("system"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    // One tag for a slug at each label (the layer, above).
    uniqueIndex("uq_tags_slug").on(table.slug, table.sensitivityLabel),
    index("idx_tags_status").on(table.status),
    check("ck_tags_status", sql`${table.status} IN ('active', 'merged')`),
  ]
);

// ---------------------------------------------------------------------------
// taggings — a tag attached to a subject, as a traced judgment
// ---------------------------------------------------------------------------
// Polymorphic on purpose: claims are the first subject, but a source's topics,
// a mandate's scope, and an agent report's area are the same relation, and
// one join table with a `subject_kind` serves them all without a migration
// per kind. The cost is that the subject carries no FK; claims are never
// deleted (they change state), so the rows cannot orphan in practice, and a
// read always joins through the subject table it names. Every row records
// which path attached it (`source`), how confident that path was, why, and
// the agent run it came from, so "why is this claim tagged X" has an answer.
export const TAG_SUBJECT_KINDS = ["claim", "source", "mandate"] as const;
export type TagSubjectKind = (typeof TAG_SUBJECT_KINDS)[number];

export const taggings = pgTable(
  "taggings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind").notNull(),
    subjectId: uuid("subject_id").notNull(),
    // tagger | cluster_seed | steward | curator | operator. The tagger
    // replaces only its own rows on a re-run; a judgment recorded by an
    // administrator or an operator stands until that path removes it.
    source: text("source").notNull(),
    confidence: real("confidence"),
    reasoning: text("reasoning"),
    // The agent_runs row that attached it (no FK, like llm_usage).
    runId: uuid("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_taggings_tag_subject").on(
      table.tagId,
      table.subjectKind,
      table.subjectId,
      table.sensitivityLabel
    ),
    index("idx_taggings_subject").on(table.subjectKind, table.subjectId),
    index("idx_taggings_tag").on(table.tagId, table.subjectKind),
    check(
      "ck_taggings_subject_kind",
      sql`${table.subjectKind} IN ('claim', 'source', 'mandate')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// graph_positions — where a node sits on the whole-graph map (/graph)
// ---------------------------------------------------------------------------
// Derived, never a record: two coordinates per node, made from the
// embeddings by services/graph-layout-service.ts (docs/graph-view.md), and
// rebuildable from them. A node keeps its place once it has one; a node
// added later is placed among its nearest placed neighbours and nothing
// else moves, until an operator lays the graph out again (a new
// layout_version). The row is at its node's label, so a reader sees a
// position only where they may read the node.
export const graphPositions = pgTable(
  "graph_positions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // Which layout the place belongs to; the reader's cache key.
    layoutVersion: integer("layout_version").notNull(),
    x: real("x").notNull(),
    y: real("y").notNull(),
    // layout: placed when the graph was laid out; neighbours: placed
    // later, among its nearest placed neighbours.
    placedBy: text("placed_by").notNull(),
    placedAt: timestamp("placed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_graph_positions_node").on(table.nodeId, table.sensitivityLabel),
    check("ck_graph_positions_placed_by", sql`${table.placedBy} IN ('layout', 'neighbours')`),
  ]
);

// ---------------------------------------------------------------------------
// claim_relationships
// ---------------------------------------------------------------------------
export const claimRelationships = pgTable(
  "claim_relationships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    parentClaimId: uuid("parent_claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    childClaimId: uuid("child_claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    relationType: text("relation_type").notNull().default("requires"),
    // On an 'answers' edge (KIND_RELATION_TYPES in src/schemas/kinds.ts):
    // why the answer is in the question's set, its quality, its prominence,
    // or both (§II.5). NULL on every other edge.
    answerBasis: text("answer_basis"),
    // Which named argument(s) an edge belongs to is NOT a column here: it is
    // the argument_subclaims relation below, so one edge can be grouped under
    // several arguments of the same claim (constitution §III.2, #437). An edge
    // with no membership row is part of the claim's ungrouped basis.
    reasoning: text("reasoning").notNull(),
    confidence: real("confidence").notNull().default(1.0),
    createdBy: text("created_by").notNull().default("decomposer"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_claim_relationships_origin", table.origin),
    // One edge for a parent, a child and a relation, in each layer: at
    // each label, and in each graph (the layer and the origin column,
    // above).
    uniqueIndex("idx_cr_unique").on(
      table.parentClaimId,
      table.childClaimId,
      table.relationType,
      table.sensitivityLabel,
      table.origin
    ),
    index("idx_cr_parent").on(table.parentClaimId),
    index("idx_cr_child").on(table.childClaimId),
    check(
      "no_self_reference",
      sql`${table.parentClaimId} != ${table.childClaimId}`
    ),
    check(
      "ck_cr_answer_basis",
      sql`${table.answerBasis} IS NULL OR (${table.relationType} = 'answers' AND ${table.answerBasis} IN ('quality', 'prominence', 'both'))`
    ),
  ]
);

// ---------------------------------------------------------------------------
// claim_links (#436)
// ---------------------------------------------------------------------------
// Lateral, symmetric, non-evaluative relations between claims (constitution
// §VI.1's third direction). Kept OUT of claim_relationships on purpose: that
// table is the dependency graph propagation walks, and a see-also must never
// be read as a premise. The pair is stored in canonical order (a < b), so
// one row represents the link in both directions and the unique index
// catches a reverse-direction duplicate; the check also rules out self-links.
export const claimLinks = pgTable(
  "claim_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimAId: uuid("claim_a_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    claimBId: uuid("claim_b_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // CLAIM_LINK_KINDS in src/schemas/common.ts.
    kind: text("kind").notNull(),
    reasoning: text("reasoning").notNull(),
    createdBy: text("created_by").notNull().default("curator"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_claim_links_origin", table.origin),
    uniqueIndex("idx_claim_links_unique").on(
      table.claimAId,
      table.claimBId,
      table.kind,
      table.sensitivityLabel,
      table.origin
    ),
    index("idx_claim_links_b").on(table.claimBId),
    check("ck_claim_links_ordered", sql`${table.claimAId} < ${table.claimBId}`),
    check(
      "ck_claim_links_kind",
      sql`${table.kind} IN ('related', 'rival_explanation', 'counterpart_position')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// assessments
// ---------------------------------------------------------------------------
export const assessments = pgTable(
  "assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // One of assessmentStatusEnum (src/schemas/common.ts): verified |
    // supported | inconclusive | doubtful | contradicted | unknown. Plain
    // text, no CHECK; migration 0066 retired contested and unsupported (#524).
    status: text("status").notNull(),
    // Verdict confidence: how sure the Steward is that `status` is the right
    // reading of the evidence. Meta by design; NOT the probability that the
    // claim is true (a claim can be confidently inconclusive).
    confidence: real("confidence").notNull(),
    // The other reading (§IV.2): the status the evidence could otherwise be
    // read as, named where another reading is live, so a reader of a status
    // that is not certain sees which way the doubt runs. One of
    // assessmentStatusEnum and never `status` itself. NULL = the Steward
    // named none (the status is the only reasonable reading), or a row from
    // before the column existed.
    alternativeStatus: text("alternative_status"),
    // Credence: the Steward's probability that the claim, as stated, is true.
    // Nullable by design (constitution §III.2): where a single number would be
    // false precision (normative/evaluative claims, entangled composites) no
    // credence is stated, and the omission is itself information.
    claimCredence: real("claim_credence"),
    // Reader-facing explanation shown front-and-centre on the claim page: a
    // welcoming, encyclopedia-style account of the best state of knowledge and
    // where credible disagreement lies. Distinct from reasoningTrace, which is
    // the transparent audit detail. Nullable for back-compat: assessments
    // written before this split fall back to reasoningTrace in the UI.
    summary: text("summary"),
    reasoningTrace: text("reasoning_trace").notNull(),
    // Marginal yield (0..1): the Steward's exit judgment of how much another,
    // stronger pass would improve this assessment (#172 phase 1). Near zero
    // once an uncontested fact is assessed or a values dispute is mapped to
    // its terminal disagreement; high when the pass hit evidence it could not
    // fully digest. Recorded but not yet read by scheduling — phase 3 of #172
    // will derive re-assessment priority from it. NULL = not stated (legacy
    // assessments predate the field); an unassessed claim's yield is treated
    // as maximal by convention.
    marginalYield: real("marginal_yield"),
    // Raw API id of the model that produced this assessment (#294), e.g.
    // "claude-opus-5-6" — a verdict is only as trustworthy as its assessor, so
    // the assessor is recorded on the verdict, not just in llm_usage. Nullable:
    // legacy rows predate the column and degrade gracefully (date only in UI).
    model: text("model"),
    // Funding disclosure (§VI.3 "Allocating Attention and Paid Attention"): when the
    // run that wrote this assessment was paid for — an assessment order or a
    // grant's budget job — the payer's job id is stamped here MECHANICALLY
    // from the usage context (never by the agent), so "who funded this
    // verdict" is always answerable. NULL = ordinary system work.
    fundedByJobId: uuid("funded_by_job_id"),
    // The skills the writing run had loaded when it wrote this (skill
    // names), stamped from the usage context by update_claim_assessment, so
    // "which assessments were made under the Mathematics skill" is a query.
    // NULL = legacy rows from before skills existed; [] = a run that had
    // loaded none.
    skills: text("skills").array(),
    // The agent run that wrote this assessment, stamped from the usage
    // context (never by the agent), so the transcript behind a verdict is
    // one join away. Such a run is kept for good. No FK, like llm_usage.run_id.
    // NULL = written outside a traced run, or before the column existed and
    // not matched by the backfill in the migration that added it.
    runId: uuid("run_id"),
    // Whether what this judgment was made against was recorded with it
    // (judgment_inputs, #566). False on judgments from before that record,
    // which therefore cannot be said to be stale or fresh by it.
    inputsRecorded: boolean("inputs_recorded").notNull().default(false),
    isCurrent: boolean("is_current").notNull().default(true),
    subclaimSummary: jsonb("subclaim_summary").notNull().default({}),
    trigger: text("trigger"),
    triggerContext: text("trigger_context"),
    assessedAt: timestamp("assessed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The retired status this row carried before migration 0066 relabeled
    // it (#524, #848): 'contested' (now inconclusive) or 'unsupported' (now
    // unknown). Backfilled by migration 0112 from the note 0066 appended to
    // reasoning_trace. A Steward never writes it, so a node clears it when it
    // is re-judged; set on a current row, it means the status is provisional,
    // not a finding. NULL on every other row.
    relabeledFrom: text("relabeled_from"),
    // Who may read this verdict (src/labels.ts), stamped from the usage
    // context by update_claim_assessment, never by the agent.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_assessments_origin", table.origin),
    // One current verdict per claim, where the deployment has one label,
    // which is how the public graph runs: this is the index it has always
    // had, and it is what tells the planner that a claim has at most one
    // current row, which the plans of every read of the judgment in force
    // rest on.
    //
    // Where a deployment has more than one label a node may carry a version
    // at each, written by work at that label and replaced only by it
    // (src/labels.ts, "A judgment at each label"), and this index cannot
    // hold. The step that turns enforcement on (minerval_enforcement_sync)
    // drops it there and creates idx_assessments_current_at_label in its
    // place, unique on the claim and the label, and puts this one back when
    // the last other label goes. So the database, not this file, says which
    // of the two exists, and a later migration must not name either (a test
    // holds that). The same holds for the current-row indexes on
    // argument_evaluations, quantity_estimates and question_assessments.
    // Which version a reader goes by is the *_in_force views' to say, at
    // the end of this file.
    uniqueIndex("idx_assessments_current")
      .on(table.claimId)
      .where(sql`${table.isCurrent} = true`),
    // The change stream reads assessments in the order they were written
    // (services/graph-change-service.ts, #562 / #563).
    index("idx_assessments_assessed_at").on(table.assessedAt, table.id),
    // What a mandate's budget paid for (its page, its list row, its work).
    index("idx_assessments_funded_by_job")
      .on(table.fundedByJobId, table.assessedAt)
      .where(sql`funded_by_job_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// arguments
// ---------------------------------------------------------------------------
export const arguments_ = pgTable(
  "arguments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    name: text("name"),
    description: text("description"),
    stance: text("stance").notNull(),
    // What an argument about a quantity shows about its value (§III.2): the
    // Steward's words and, where the argument places the value on its axis,
    // a range ({side: at|about|between|above|below, low, high, inclusive}).
    // valueShownSchema in src/schemas/kinds.ts. NULL for arguments about
    // propositions, which carry a stance instead.
    shows: jsonb("shows"),
    content: text("content").notNull(),
    // The accepted Lean check that makes this a machine-checked argument
    // (docs/mathematics.md §2.3), when it is one. It replaced a
    // /lean-checks/<id> entry in the old evidence_urls column (#541); the
    // badge, the claim record and the attempt stats read it.
    leanCheckId: uuid("lean_check_id").references((): AnyPgColumn => leanChecks.id, {
      onDelete: "set null",
    }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Soft retirement by the claim's Steward (retire_argument, #741): an
    // argument that no longer belongs on the claim (§III.2) is retired, but
    // the row and its evaluations stay as history. Readers that list a
    // claim's arguments skip retired ones; its subclaims were released to
    // the basis (or their other arguments) when it was retired.
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    retiredReason: text("retired_reason"),
    // Set when the Curator merges this argument into another on the same
    // claim (§II.9, #541): the two were one inference to one conclusion. The
    // absorbed row is kept as an alias, retired with the reason, its
    // evaluations as history; its instances and premise groupings moved to
    // the survivor. Cleared by the merge's undo.
    mergedInto: uuid("merged_into").references((): AnyPgColumn => arguments_.id, {
      onDelete: "set null",
    }),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_arguments_origin", table.origin),index("idx_arguments_claim").on(table.claimId)]
);

// ---------------------------------------------------------------------------
// argument_evidence_backlog (#541)
// ---------------------------------------------------------------------------
// Source URLs that were attached to an argument without a passage or a
// stance: the old arguments.evidence_urls column, and URLs PATCH
// /claims/:id is still given. A URL is not an instance (§II.7 asks for the
// passage and how it stands), so each is sent to the claim's Steward, who
// reads the source and records an instance if it makes, attacks or
// mentions the argument. sent_at marks the message; the row stays as the
// record of what was attached.
export const argumentEvidenceBacklog = pgTable(
  "argument_evidence_backlog",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    argumentId: uuid("argument_id")
      .notNull()
      .references((): AnyPgColumn => arguments_.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [uniqueIndex("idx_argument_evidence_backlog_url").on(table.argumentId, table.url, table.sensitivityLabel)]
);

// ---------------------------------------------------------------------------
// argument_instances (#541)
// ---------------------------------------------------------------------------
// Where a source makes, attacks or mentions an argument: the counterpart of
// claim_instances for the argument layer (§II.7, §III.2). An argument is canonical
// and belongs to no one who makes it; each row is one passage's use of it.
// Instances are provenance. They do not set the written form (fidelity
// governs the passage's reading, recorded here, not the argument), do not
// rate the inference, and bear only weakly on whether the argument belongs
// on its claim (§III.2). A retired argument keeps its instances, and new ones
// may still be recorded on it: retiring preserves its record.
export const argumentInstances = pgTable(
  "argument_instances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The argument the passage makes, attacks or mentions. Null while the
    // passage is unplaced: ingestion found reasoning about a claim that
    // matched none of the claim's arguments, and only the claim's Steward
    // creates arguments (Part VII), so the passage waits on the claim
    // (claim_id) for the Steward to place or dismiss. Exactly one of the
    // two is set (ck_argument_instances_placed).
    argumentId: uuid("argument_id").references((): AnyPgColumn => arguments_.id, {
      onDelete: "cascade",
    }),
    claimId: uuid("claim_id").references((): AnyPgColumn => claims.id, { onDelete: "cascade" }),
    // An unplaced passage's side on its claim as canonically worded: for,
    // against, or null where it cannot be told (a passage attacking
    // reasoning, or a quantity, which has no sides). A placed passage takes
    // its side from its argument. Flipped when a merge joins the claim to
    // its negation.
    direction: text("direction"),
    // Set when the claim's Steward dismisses an unplaced passage (it makes
    // no argument the claim's page should carry, or none at all): the row
    // is kept as provenance with the reason.
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedReason: text("dismissed_reason"),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // The passage as this source states (or attacks, or mentions) the
    // argument, verbatim.
    verbatimText: text("verbatim_text").notNull(),
    context: text("context"),
    // ARGUMENT_INSTANCE_STANCES in schemas/common.ts: advances | criticizes
    // | mentions. Free text, like claim_instances.stance.
    stance: text("stance").notNull(),
    // ARGUMENT_READINGS: how well the passage states the argument (full |
    // premise_unstated | strawman). Null when not judged, as for a mention.
    reading: text("reading"),
    // On an argument about a quantity: what the source says the argument
    // shows, as stated, in the valueShownSchema shape. The argument's own
    // `shows` is the graph's judgment; a source's different range from the
    // same inference is recorded here, as §II.7 records a source's figure.
    statedShows: jsonb("stated_shows"),
    speaker: text("speaker"),
    publication: text("publication"),
    sourceDate: text("source_date"),
    link: text("link"),
    // claim_steward | researcher | matcher (ingestion)
    createdBy: text("created_by").notNull(),
    // Whether the Steward of the argument's node has reviewed the instance,
    // as on claim_instances (reviewed_at, reviewed_by there).
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }).defaultNow(),
    reviewedBy: text("reviewed_by"),
    segmentId: uuid("segment_id").references((): AnyPgColumn => sourceSegments.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_argument_instances_origin", table.origin),
    index("idx_argument_instances_argument").on(table.argumentId),
    index("idx_argument_instances_claim").on(table.claimId),
    index("idx_argument_instances_source").on(table.sourceId),
    check(
      "ck_argument_instances_placed",
      sql`(${table.argumentId} IS NULL) <> (${table.claimId} IS NULL)`
    ),
  ]
);

// ---------------------------------------------------------------------------
// argument_subclaims
// ---------------------------------------------------------------------------
// Argument membership (#437): which decomposition edges a named argument
// groups. Many-to-many on purpose — constitution §III.2 says different arguments
// may share subclaims while arranging them differently, which a single
// argument_id on the edge could not express. Membership points at the EDGE
// (not the child claim) so the relation type travels with it and a grouping
// can never dangle: deleting the edge, or the argument, removes the row.
// An edge with no row here is one of the claim's ungrouped basis edges.
// Invariant (enforced in relationship-service, not by the FKs): the
// argument's claim is the edge's parent claim.
export const argumentSubclaims = pgTable(
  "argument_subclaims",
  {
    argumentId: uuid("argument_id")
      .notNull()
      .references(() => arguments_.id, { onDelete: "cascade" }),
    relationshipId: uuid("relationship_id")
      .notNull()
      .references(() => claimRelationships.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_argument_subclaims_origin", table.origin),
    // In each layer (the layer and the origin column, above): a grouping
    // one label recorded and another's, or the public graph's own, of the
    // same edge are two rows.
    primaryKey({ columns: [table.argumentId, table.relationshipId, table.sensitivityLabel, table.origin] }),
    index("idx_argument_subclaims_relationship").on(table.relationshipId),
  ]
);

// ---------------------------------------------------------------------------
// argument_evaluations
// ---------------------------------------------------------------------------
// The steward's judgment of a named argument (issue #173): whether the
// inference goes through granting its premises, and which premises currently
// bear the weight. The argument row itself stays structural (its written form
// states the inference without judging it); this table is the epistemic
// overlay, derived within the claim's assessment process so it tracks premise
// assessments rather than drifting as a fire-once verdict.
export const argumentEvaluations = pgTable(
  "argument_evaluations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    argumentId: uuid("argument_id")
      .notNull()
      .references(() => arguments_.id, { onDelete: "cascade" }),
    // How far the conclusion follows if the premises hold (#540):
    //   certain | likely | slight | none
    // A rating of the inference, not of the conclusion: whether the premises
    // hold is read from their own assessments. Rows written under the older
    // holds | holds_with_caveats | fails | contested scale are history only
    // (is_current = false since migration 0072).
    verdict: text("verdict").notNull(),
    // The Steward's judgment that the argument, taken alone and with its
    // premises as they are now assessed, settles its conclusion (§III.2). Lapses
    // with its premises: reconsidered whenever one of them is reassessed.
    decisive: boolean("decisive").notNull().default(false),
    // Reader-facing prose (2–4 sentences, §IV.5 voice): whether the inference
    // goes through and which premises, given their current assessments, the
    // argument lives or dies on — those premises referenced inline as
    // [[claim:<uuid>]], same syntax as the written form.
    content: text("content").notNull(),
    // Provenance: the claim assessment this evaluation was derived under. An
    // evaluation whose assessment is no longer current is detectably stale.
    // SET NULL (not cascade): assessment rows are append-only history, but an
    // evaluation should survive its provenance pointer.
    assessmentId: uuid("assessment_id").references(() => assessments.id, {
      onDelete: "set null",
    }),
    // On a quantity, the estimate the evaluation was made under (§III.2, §IV.2):
    // a quantity has no verdict, so its evaluations are dated against its
    // estimates instead of its assessments.
    estimateId: uuid("estimate_id").references((): AnyPgColumn => quantityEstimates.id, {
      onDelete: "set null",
    }),
    isCurrent: boolean("is_current").notNull().default(true),
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this evaluation (src/labels.ts), stamped from the usage
    // context when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_argument_evaluations_origin", table.origin),
    index("idx_argument_evaluations_argument").on(table.argumentId),
    // One for each node where the deployment has one label, and one for
    // each node and label (idx_argument_evaluations_current_at_label) where it has more:
    // see idx_assessments_current.
    uniqueIndex("idx_argument_evaluations_current")
      .on(table.argumentId)
      .where(sql`${table.isCurrent} = true`),
  ]
);

// ---------------------------------------------------------------------------
// sources
// ---------------------------------------------------------------------------
export const sources = pgTable("sources", {
  id: uuid("id").primaryKey().defaultRandom(),
  // One row for an address in each graph (uq_sources_url_origin, below).
  url: text("url"),
  title: text("title").notNull(),
  // SHA-256 of raw_content, written when the text is first stored
  // (services/source-content.ts). Not unique: one document can be held at
  // two addresses.
  contentHash: text("content_hash"),
  rawContent: text("raw_content"),
  sourceType: text("source_type").notNull().default("unknown"),
  retrievedAt: timestamp("retrieved_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  // Facts about the document that need no judgment (#507, phase 3), written
  // by the facts fetcher (services/source-facts-service.ts) from the page's
  // own metadata and, where the document has a DOI, from Crossref. Each is
  // filled once and never overwritten by a later guess; null means nobody
  // could find it, which the source page says rather than hides.
  authors: text("authors").array(),
  publisher: text("publisher"),
  // ISO-8601 to whatever precision is known ("2023", "2023-05",
  // "2023-05-14"): the same convention as claim_instances.source_date, so
  // the precision is the length of the string and needs no column of its own.
  publishedDate: text("published_date"),
  // Lower case, without the resolver prefix.
  doi: text("doi"),
  // A copy in a public web archive, so a page that changes or disappears
  // can still be read as it was.
  archivedUrl: text("archived_url"),
  factsCheckedAt: timestamp("facts_checked_at", { withTimezone: true }),
  // SHA-256 of the URL as a web page's identity (services/page-url.ts): the
  // key the browser extension looks a page up by, so a reader of a page the
  // graph holds as a source sees the passages recorded from it
  // (services/recorded-page-service.ts). Not unique: two rows whose URLs
  // differ only in what normalization drops are the same page. Set when the
  // row is created and filled for older rows at startup; '' marks a URL that
  // is not a web page, null one not yet looked at.
  pageUrlHash: text("page_url_hash"),
  // Who may read this document (src/labels.ts): the label of the run or
  // request that first recorded it.
  sensitivityLabel: sensitivityLabelColumn(),
  // Which graph the row belongs to (the origin column, above).
  origin: originColumn(),
  // Whose material this is (parties above): the organization itself or an
  // outside party that supplied it. Null on the public graph, where no
  // source belongs to a party, and until an administrator says. Each change
  // is logged in administrative_events.
  partyId: uuid("party_id").references(() => parties.id),
}, (table) => [
  originCheck("ck_sources_origin", table.origin),
  // One row for an address in each layer: a document recorded at one
  // label, the same address recorded at another, and the public graph's
  // row for it are separate rows (the layer and the origin column, above).
  // A read by address takes one of them (services/layer-service.ts,
  // oneSourceForAddressSql).
  uniqueIndex("uq_sources_url_origin").on(table.url, table.sensitivityLabel, table.origin),
  index("idx_sources_doi").on(table.doi),
  index("idx_sources_content_hash").on(table.contentHash),
  index("idx_sources_page_url_hash").on(table.pageUrlHash),
  // The one list of source kinds: SOURCE_KIND_DESCRIPTIONS in
  // src/schemas/common.ts (tests/unit/schemas/source-kinds.test.ts holds the
  // two together).
  check(
    "ck_sources_source_type",
    sql`${table.sourceType} IN ('dataset', 'official_statistics', 'transcript', 'treaty', 'court_record', 'legislation', 'journal_article', 'preprint', 'conference_paper', 'book', 'book_chapter', 'thesis', 'report', 'standard', 'news_article', 'opinion', 'press_release', 'blog_post', 'social_media_post', 'reference_work', 'broadcast', 'webpage', 'released_page', 'published_page', 'unknown')`
  ),
]);

// ---------------------------------------------------------------------------
// source_events (#507, phase 3)
//
// What has happened to a document since it was published: a correction, a
// retraction, an expression of concern, an update, a removal. Facts with a
// date and, where there is one, the notice that announced them. Written by
// the watchers (the Crossref poll, the facts fetcher's DOI check), never by
// an agent's judgment, and claim-independent: what a retraction means for a
// given claim is that claim's Steward's to say.
// ---------------------------------------------------------------------------
export const sourceEvents = pgTable(
  "source_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // SOURCE_EVENT_KINDS in src/schemas/common.ts.
    kind: text("kind").notNull(),
    // When it happened, as the notice dates it; null when it does not.
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    detectedAt: timestamp("detected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The notice itself, where there is one. Part of the identity of an
    // event: one paper can carry two corrections.
    noticeUrl: text("notice_url").notNull().default(""),
    note: text("note"),
    // Which watcher recorded it ("crossref_poll", "facts_fetch").
    detectedBy: text("detected_by").notNull(),
    // Who may read this row (src/labels.ts): the label of the source the
    // notice is against, whoever recorded it. A notice is looked up about
    // the document and holds no judgment of the run that asked.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_source_events_unique").on(table.sourceId, table.kind, table.noticeUrl),
    check(
      "ck_source_events_kind",
      sql`${table.kind} IN ('correction', 'retraction', 'expression_of_concern', 'update', 'removal')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// source_segments (#507, phase 4)
//
// A document's own structure: its sections, and within them the passages,
// tables, notes, and references, in order. The source page follows this
// structure rather than any claim's, and every annotation on the page (an
// instance, an examination's coverage, a finding) is anchored to a segment,
// so that the many claims a document carries share one map of it.
//
// Offsets index the document's READABLE text (htmlToText of raw_content,
// services/html-text.ts), the same text provenance_read_source returns and
// the quote check reads, so an offset an agent sees and an offset stored
// here agree. text_hash is the sha256 of the segment's text, so a copy of
// the document that differs, or a changed reading of the same copy, is
// detected and the document segmented again rather than silently
// mis-anchored (segmentsStale in services/source-segment-service.ts).
// ---------------------------------------------------------------------------
export const sourceSegments = pgTable(
  "source_segments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // The enclosing section; null at the top level.
    parentId: uuid("parent_id").references((): AnyPgColumn => sourceSegments.id, {
      onDelete: "cascade",
    }),
    // Position in document order, across the whole source.
    ordinal: integer("ordinal").notNull(),
    // A section's heading, a table's caption number; null for a passage.
    label: text("label"),
    // SOURCE_SEGMENT_KINDS in src/schemas/common.ts.
    kind: text("kind").notNull(),
    charStart: integer("char_start").notNull(),
    charEnd: integer("char_end").notNull(),
    textHash: text("text_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts): the source's label, whoever
    // segmented it, because the segments are computed from the document's
    // text. Not `label` above, which is the heading a reader sees.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_source_segments_origin", table.origin),
    uniqueIndex("idx_source_segments_order").on(table.sourceId, table.ordinal, table.origin),
    index("idx_source_segments_parent").on(table.parentId),
    check(
      "ck_source_segments_kind",
      sql`${table.kind} IN ('section', 'passage', 'table', 'note', 'reference')`
    ),
    check("ck_source_segments_span", sql`${table.charStart} >= 0 AND ${table.charEnd} >= ${table.charStart}`),
  ]
);

// ---------------------------------------------------------------------------
// examinations (#507, phase 5)
//
// An in-depth check of one document, as a record of its own: what was asked
// (the brief and the facets to check: the data, the quotation, the method),
// who asked and why (while assessing a claim, or as a review of the document
// itself), what was actually examined (coverage, by segment and facet), and
// what was found, each finding anchored to the passage it is about.
//
// There is no verdict on the source and no accept/reject on a finding.
// Findings stay attributed to the run that produced them; each claim's
// Steward decides what a finding means for its claim and cites it from its
// reading (reading_citations), and the Audit agent may annotate a finding
// about the document (audit_notes). That is how a fair picture of a source
// builds up from many claims' work without any one viewpoint owning it.
// ---------------------------------------------------------------------------
export const examinations = pgTable(
  "examinations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // EXAMINATION_SCOPES: 'claim' (commissioned while assessing a claim) or
    // 'document' (a review of the document for its own sake).
    scope: text("scope").notNull(),
    // EXAMINATION_TRIGGERS: who decided to spend on it. 'claim' (a Steward),
    // 'request' (whoever funded a request bearing on the document, #865),
    // 'mandate' (a Grantmaker, before #602 kept mandate research off the
    // graph), or 'mechanical' (never written).
    trigger: text("trigger").notNull(),
    // The commissioning claim, for a claim-scoped examination. SET NULL: the
    // findings are about the document and outlive the claim.
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "set null" }),
    grantId: uuid("grant_id"),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    brief: text("brief").notNull(),
    // What to check, as short labels ("data", "quotation", "method").
    facets: text("facets").array().notNull(),
    requestedBy: text("requested_by").notNull(),
    // The request a document review was asked for in (#865): its runs take
    // up that request, and every stage of it records onto this one
    // examination. SET NULL: the findings are the document's and outlive it.
    requestId: uuid("request_id").references((): AnyPgColumn => requests.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_examinations_source").on(table.sourceId),
    index("idx_examinations_claim").on(table.claimId),
    index("idx_examinations_request").on(table.requestId),
    check("ck_examinations_scope", sql`${table.scope} IN ('claim', 'document')`),
    check("ck_examinations_trigger", sql`${table.trigger} IN ('claim', 'request', 'mechanical', 'mandate')`),
  ]
);

/** Which parts of the document an examination actually looked at, for which facet. */
export const examinationCoverage = pgTable(
  "examination_coverage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    examinationId: uuid("examination_id")
      .notNull()
      .references(() => examinations.id, { onDelete: "cascade" }),
    segmentId: uuid("segment_id")
      .notNull()
      .references(() => sourceSegments.id, { onDelete: "cascade" }),
    facet: text("facet").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_examination_coverage_unique").on(
      table.examinationId,
      table.segmentId,
      table.facet,
      table.sensitivityLabel
    ),
  ]
);

/** What an examination found, anchored to a passage. No status: findings are attributed, never ruled on. */
export const examinationFindings = pgTable(
  "examination_findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    examinationId: uuid("examination_id")
      .notNull()
      .references(() => examinations.id, { onDelete: "cascade" }),
    // The passage the finding is about. SET NULL if the document is
    // re-segmented; the evidence still quotes it.
    segmentId: uuid("segment_id").references(() => sourceSegments.id, { onDelete: "set null" }),
    facet: text("facet").notNull(),
    statement: text("statement").notNull(),
    // The located passage, computation, or comparison the finding rests on.
    evidence: text("evidence").notNull(),
    createdBy: text("created_by").notNull().default("researcher"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_examination_findings_examination").on(table.examinationId)]
);

/** A claim Steward's reading citing a finding it relied on. Written by that claim's Steward. */
export const readingCitations = pgTable(
  "reading_citations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    readingId: uuid("reading_id")
      .notNull()
      .references(() => claimInstanceReadings.id, { onDelete: "cascade" }),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => examinationFindings.id, { onDelete: "cascade" }),
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_reading_citations_unique").on(table.readingId, table.findingId, table.sensitivityLabel),
    index("idx_reading_citations_finding").on(table.findingId),
  ]
);

/** The Audit agent's attributed note on a finding about the document itself. */
export const auditNotes = pgTable(
  "audit_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => examinationFindings.id, { onDelete: "cascade" }),
    note: text("note").notNull(),
    createdBy: text("created_by").notNull().default("audit_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_audit_notes_finding").on(table.findingId)]
);

// ---------------------------------------------------------------------------
// claim_instances
// ---------------------------------------------------------------------------
export const claimInstances = pgTable(
  "claim_instances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // The passage as THIS source stated it: provenance, the author's wording
    // and framing (§II.7). Every source's excerpt is equally verbatim to itself;
    // the column was `original_text` until #360, a name that implied the
    // first source's wording had precedence over the others' and that the
    // canonical form derived from it. Neither is true: the canonical form
    // states the proposition, and each instance records one voice on it.
    verbatimText: text("verbatim_text").notNull(),
    // The canonical form the EXTRACTOR proposed for this passage (§II.3), kept
    // next to the verbatim text it was proposed for. The Matcher has the
    // last word on a new claim's wording (url-extraction.ts stores its
    // rewrite as claims.text), and until this column existed the proposal
    // was discarded — so who authored the graph's language, and whether the
    // second author improved it, was unmeasurable (#334, 2026-08-11). Null
    // for instances recorded without a proposal (a Steward sighting of an
    // existing claim).
    proposedCanonicalForm: text("proposed_canonical_form"),
    context: text("context"),
    summaryContext: text("summary_context"),
    // Whether this source asserts the canonical claim ("affirms"), its
    // negation/contrary ("denies"), or states the proposition as an open
    // question without endorsing either side ("poses", #445: a survey
    // stating a conjecture), or only refers to it, citing it or reporting
    // the debate without taking a side ("mentions"). Lets a claim and its
    // denial share one canonical node while preserving which side each
    // source takes, so the disagreement lives on the claim instead of in two
    // mirror-image pages. Values are INSTANCE_STANCES in schemas/common.ts;
    // the column is free text, so a new value needs no migration.
    stance: text("stance").notNull().default("affirms"),
    // Kinds (§II.7, §II.5). An instance of a quantity states its value
    // (stance 'states'): the figure as the source gives it, in the estimate
    // shape (quantityEstimateSchema in src/schemas/kinds.ts), and the
    // quantity's argument that rests on it, if one does. An instance of a
    // question asks it ('asks') or answers it ('answers'), and an answering
    // instance names the answer node its answer matches. A figure read from
    // a table has no sentence: its verbatim_text is empty, and read paths
    // serve it as null.
    statedEstimate: jsonb("stated_estimate"),
    // A probability the source states for the claim (§II.7): what the source
    // said, recorded with its instance, never the graph's own credence.
    statedProbability: real("stated_probability"),
    argumentId: uuid("argument_id").references((): AnyPgColumn => arguments_.id, {
      onDelete: "set null",
    }),
    answerClaimId: uuid("answer_claim_id").references((): AnyPgColumn => claims.id, {
      onDelete: "set null",
    }),
    confidence: real("confidence").notNull().default(1.0),
    // Attribution metadata (#278/#281), all nullable — many instances won't
    // have all of these. Who asserted it (the speaker/author, which for a
    // quote is the person quoted, not the outlet reporting it), where it
    // appeared (the publication/outlet), when (as stated by the source,
    // ISO-8601 to whatever precision is known: "2023", "2023-05", or
    // "2023-05-14" — text, because partial dates are common and ISO text
    // still sorts), and a deep link to the statement itself where it differs
    // from the source document's URL (an anchor, a tweet inside a thread).
    speaker: text("speaker"),
    publication: text("publication"),
    sourceDate: text("source_date"),
    link: text("link"),
    // Which agent recorded the instance: "extractor" (ingest-time extraction,
    // the historical default) or "claim_steward" (encountered during
    // assessment web search, #278).
    createdBy: text("created_by").notNull().default("extractor"),
    // The passage of the source this instance's verbatim text sits in
    // (#507), found by locating the text in the segmented document. Null
    // until the source is segmented, or when the text cannot be found in it
    // (which the quote check reports separately).
    segmentId: uuid("segment_id").references(() => sourceSegments.id, {
      onDelete: "set null",
    }),
    // Detached by the claim's Steward: the source does not assert, deny or
    // pose this proposition, so the instance no longer belongs to the claim.
    // The row is kept, never deleted, because provenance edges, readings and
    // the reading log reference it; every read that shows or weighs a
    // claim's instances filters on detached_at IS NULL. Reattaching clears
    // all three columns.
    detachedAt: timestamp("detached_at", { withTimezone: true }),
    detachedReason: text("detached_reason"),
    detachedBy: text("detached_by"),
    // The Steward's chosen position for this instance on the claim page,
    // 1 first; null follows the default order (the provenance story's
    // order, then the date of the statement). Set only by set_instance_order.
    displayRank: integer("display_rank"),
    // Whether the claim's Steward has reviewed the instance (§VII.4): null
    // while it has not. The record tools leave it null when anyone but the
    // node's own Steward records an instance (instance-review-service.ts),
    // and the Steward reviews one by correcting, detaching, reattaching or
    // ordering it, or by marking it reviewed (set_instance_order). Every
    // other path that writes an instance (ingestion, merges, stated views,
    // published pages, the gate) records it reviewed, by this default.
    // reviewed_by is "claim_steward" when the Steward reviewed it, and null
    // for a row recorded reviewed by one of those paths, or before the
    // column existed (migration 0237).
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }).defaultNow(),
    reviewedBy: text("reviewed_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_claim_instances_origin", table.origin),
    check(
      "ck_instances_stated_probability",
      sql`${table.statedProbability} IS NULL OR (${table.statedProbability} >= 0 AND ${table.statedProbability} <= 1)`
    ),
    index("idx_instances_claim").on(table.claimId),
    index("idx_instances_segment").on(table.segmentId),
    index("idx_instances_source").on(table.sourceId),
  ]
);

// ---------------------------------------------------------------------------
// claim_provenance_edges (#286)
//
// Graph-shaped provenance, done PER CLAIM. The edge runs from one source's
// assertion of a claim (a claim_instances row) to the document that assertion
// draws on (a sources row).
//
// Why not source-to-source, as #286's sketch proposed: a bibliography is a
// document-level fact and our question is claim-level. A paper cites forty
// works; at most a couple bear on any one proposition, and a document-level
// edge cannot say which. Scoping the edge to the claim is what keeps the map
// about the claim instead of about the literature.
//
// Why the target is a SOURCE and not another instance: the upstream document
// frequently does not assert the claim at all. A news article asserting C
// commonly rests on a study that states only the narrower finding C was built
// from, so requiring the target to be an instance would drop exactly the edge
// the map exists to show. Where the target does also assert the claim,
// to_instance_id carries it and the propagation chain (#280) is a join away.
//
// Every edge is a JUDGMENT recorded by an agent that read both documents, never
// an import of a citation index. `evidence` is the structural guard: it holds
// the located passage in the asserting source where it draws on the target, so
// an edge copied from declared metadata has nothing to put in the field.
// ---------------------------------------------------------------------------
export const claimProvenanceEdges = pgTable(
  "claim_provenance_edges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The asserting side: this source's assertion of this claim. The claim
    // is reached through the instance and is deliberately not denormalized
    // here: a merge or a split moves instances between claims (§II.9), and an
    // edge is a property of the assertion, so it must move with it rather
    // than keep a stale claim of its own.
    fromInstanceId: uuid("from_instance_id")
      .notNull()
      .references(() => claimInstances.id, { onDelete: "cascade" }),
    // The document drawn upon.
    toSourceId: uuid("to_source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // Set when the upstream document ALSO asserts this claim, so the chain of
    // who-said-it-after-whom is directly traversable. SET NULL, not cascade:
    // losing the instance must not silently delete a real dependency edge.
    toInstanceId: uuid("to_instance_id").references(() => claimInstances.id, {
      onDelete: "set null",
    }),
    // CLAIM_PROVENANCE_RELATION_TYPES in src/schemas/common.ts.
    relationType: text("relation_type").notNull(),
    // PROVENANCE_FIDELITY: what survived the crossing. The field no citation
    // index anywhere holds, and the reason this map is worth building.
    fidelity: text("fidelity").notNull().default("unclear"),
    // The located passage in the asserting source where it draws on the
    // target — a quotation or an unambiguous locator. notNull by design: it
    // is what makes an unread, metadata-copied edge structurally awkward to
    // write rather than merely discouraged.
    evidence: text("evidence").notNull(),
    reasoning: text("reasoning").notNull(),
    // How sure the recording agent is that the dependency is real and this
    // is its kind. A judgment, never adjusted by mechanism: whether the
    // target was opened is recorded beside it instead, so a reader can
    // discount for themselves.
    confidence: real("confidence").notNull().default(0.5),
    // Whether the agent opened the target document, or judged the edge from
    // the asserting source's own description of it. Recorded rather than
    // used to cap confidence (Part VII): the fact is what the Steward and
    // the reader need, and the confidence stays the agent's.
    targetRead: boolean("target_read").notNull().default(false),
    // The agent key of the writer: the Steward, or a researcher it commissioned.
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_cpe_unique").on(
      table.fromInstanceId,
      table.toSourceId,
      table.relationType,
      table.sensitivityLabel
    ),
    index("idx_cpe_to_source").on(table.toSourceId),
  ]
);

// ---------------------------------------------------------------------------
// source_relationships (#286)
//
// The thin claim-INDEPENDENT layer: facts about a pair of documents that stay
// true whatever proposition is being traced. Deliberately short. These are
// what let a map say that five sources are three voices, which is exactly the
// concentration a reader should see and which no claim-scoped edge can state.
//
// `shares_authorship` is symmetric and stored canonically (smaller uuid as
// parent) so one relation cannot enter twice as its own mirror.
// ---------------------------------------------------------------------------
export const sourceRelationships = pgTable(
  "source_relationships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    parentSourceId: uuid("parent_source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    childSourceId: uuid("child_source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // SOURCE_RELATION_TYPES in src/schemas/common.ts.
    relationType: text("relation_type").notNull(),
    reasoning: text("reasoning").notNull(),
    confidence: real("confidence").notNull().default(0.5),
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_sr_unique").on(
      table.parentSourceId,
      table.childSourceId,
      table.relationType,
      table.sensitivityLabel
    ),
    index("idx_sr_parent").on(table.parentSourceId),
    index("idx_sr_child").on(table.childSourceId),
    check(
      "sr_no_self_reference",
      sql`${table.parentSourceId} != ${table.childSourceId}`
    ),
  ]
);

// ---------------------------------------------------------------------------
// claim_instance_readings (#286)
//
// What the Steward (or a researcher working for it) concluded from actually
// opening one source and reading it against the claim it is an instance of.
// Kept off claim_instances deliberately: an instance is the Extractor's record
// of what a document said, and this is a later agent's judgment about it. Same
// separation as assessments and claims. The claim is reached through the
// instance, so a reading follows its instance through merges and splits.
//
// This is the richest thing the map produces and the main payload the Steward
// weighs. A stance count treats every instance as one vote; this says which of
// those votes rest on evidence the source actually has.
// ---------------------------------------------------------------------------
export const claimInstanceReadings = pgTable(
  "claim_instance_readings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => claimInstances.id, { onDelete: "cascade" }),
    // INSTANCE_SUPPORT_READINGS: whether the source's OWN evidence bears the
    // assertion it makes. Explicitly not whether the claim is true — that
    // judgment stays with the Steward (§IV.1).
    support: text("support").notNull().default("unclear"),
    // What this source is USING the claim for: the context of deployment.
    // Prose, because the interesting cases are not enumerable ("cited in
    // passing to motivate a policy proposal it does not otherwise argue for").
    deployment: text("deployment"),
    // The reader's note on this appearance, in reader-facing register (§IV.5).
    note: text("note"),
    // QUOTE_CHECK_RESULTS — mechanical, never model-written.
    quoteCheck: text("quote_check").notNull().default("no_stored_content"),
    // Whether a Steward should open this source itself, and why. The direct
    // answer to "what should I read closely", which is the whole point of
    // handing this to assessment.
    worthReading: boolean("worth_reading").notNull().default(false),
    worthReadingReason: text("worth_reading_reason"),
    // Whether the agent actually read the source's stored content, or was
    // working from metadata and the excerpt alone. A map that could not open
    // its sources should say so rather than look complete.
    sourceRead: boolean("source_read").notNull().default(false),
    // The model that produced the reading and the agent key that wrote it.
    model: text("model"),
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this reading (src/labels.ts): the label of the run that
    // first recorded it. A re-read replaces the reading in place and leaves
    // this as it was; the log row each re-read appends carries its own.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    // One current reading per instance at each label (the layer, above); a
    // re-map overwrites in place. The edges and the map summary carry the
    // durable record.
    uniqueIndex("idx_cir_instance").on(table.instanceId, table.sensitivityLabel),
  ]
);

// ---------------------------------------------------------------------------
// claim_instance_reading_log (#507)
//
// Every reading as it was recorded, append-only. claim_instance_readings keeps
// the current reading per instance and is overwritten on a re-read; this keeps
// the earlier ones, so a source's history can say that a Steward first found
// it overstating and later, after a correction, found it sound.
// ---------------------------------------------------------------------------
export const claimInstanceReadingLog = pgTable(
  "claim_instance_reading_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => claimInstances.id, { onDelete: "cascade" }),
    support: text("support").notNull(),
    note: text("note"),
    sourceRead: boolean("source_read").notNull().default(false),
    worthReading: boolean("worth_reading").notNull().default(false),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_cirl_instance").on(table.instanceId)]
);

// ---------------------------------------------------------------------------
// claim_source_maps (#286)
//
// The per-claim READING: what the support rests on, in the graph's voice
// (§IV.5). One row per claim, refreshed in place — it is a derived account of
// the current edges, and the edges plus readings are the durable record.
//
// `material` is the gate on the claim page: most claims' provenance is
// unremarkable and saying so on every page would be clutter. The reader-facing
// prose surfaces only where the structure actually bears on how the evidence
// should be read.
// ---------------------------------------------------------------------------
export const claimSourceMaps = pgTable(
  "claim_source_maps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // Reader-facing account of what the support rests on. Plain prose, no
    // edge-type names (§IV.5). Figures are fine where they inform; what #286
    // rules out is a figure deciding in place of the Steward's reasoning.
    summary: text("summary").notNull(),
    // Whether the structure is worth surfacing on the claim page at all.
    material: boolean("material").notNull().default(false),
    // Bookkeeping, for the audit-minded view and for staleness decisions.
    sourcesConsidered: integer("sources_considered").notNull().default(0),
    sourcesRead: integer("sources_read").notNull().default(0),
    edgesRecorded: integer("edges_recorded").notNull().default(0),
    model: text("model"),
    mappedBy: text("mapped_by").notNull().default("claim_steward"),
    mappedAt: timestamp("mapped_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [uniqueIndex("idx_csm_claim").on(table.claimId, table.sensitivityLabel)]
);

// ---------------------------------------------------------------------------
// claim_provenance_roots (#507)
//
// Where a claim's story begins. The map reads top to bottom from its origins,
// and a source with no recorded upstream edge is one of two quite different
// things: a confirmed origin (the transcript of the meeting, the statistics
// release) or simply untraced (nobody has yet followed it upstream). Shown
// alike, the second passes for the first.
//
// Most of the distinction is derived, not stored: a source the claim's edges
// lead upward from is not a top node at all, and a top node whose kind is a
// primary one (PRIMARY_SOURCE_KINDS) reads as an origin on that basis. This
// table holds only the Steward's judgment where it overrides or confirms the
// derivation: an origin the kind does not reveal, or a mislabelled
// "transcript" demoted to untraced. Claim-scoped, because the same document
// can be where one claim begins and a late restatement of another.
//
// Keyed on the claim rather than an instance: an underlying source (a document
// the claim draws on that does not state it) can be the origin and has no
// instance to hang from. A merge therefore leaves these rows with the loser;
// the survivor's Steward re-records them when it refreshes the stale map.
// ---------------------------------------------------------------------------
export const claimProvenanceRoots = pgTable(
  "claim_provenance_roots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // PROVENANCE_ROOT_STATUSES in src/schemas/common.ts.
    status: text("status").notNull(),
    // Why: what was looked for upstream and not found, or what makes this the
    // first record. The reader sees it on the origin's card.
    basis: text("basis").notNull(),
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_cpr_claim_source").on(table.claimId, table.sourceId, table.sensitivityLabel),
    check("ck_cpr_status", sql`${table.status} IN ('origin', 'untraced')`),
  ]
);

// ---------------------------------------------------------------------------
// source_interests (§IV.1)
//
// A stake a source's author or publisher has in what the source says: a
// developer describing its own system, a company reporting on its own
// product, the funder of a study. It is a fact about the source, recorded by
// the agent that noticed it (record_source_interest), and never a finding
// against the source: what the source says stays evidence, and each claim's
// Steward weighs it knowing the stake.
//
// `claim_id` sets the scope. NULL: the interest holds for whatever this
// source says about the party's own affairs. A claim id: it holds for that
// one claim. A read for a claim prefers the claim's own record and falls back
// to the source-wide one (services/source-interest-service.ts).
//
// Append-only. A new row for the same source and scope supersedes the older
// one for readers, and the older rows stay as the history. Nothing here is
// updated or deleted.
// ---------------------------------------------------------------------------
export const sourceInterests = pgTable(
  "source_interests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "cascade" }),
    // Who has the stake, as a name.
    party: text("party").notNull(),
    // What they stand to gain or lose, in a sentence or two.
    stake: text("stake").notNull(),
    recordedBy: text("recorded_by").notNull(),
    // The agent run that recorded it, from the usage context. No FK, like
    // llm_usage.run_id.
    runId: uuid("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_source_interests_origin", table.origin),
    index("idx_source_interests_source").on(table.sourceId, table.claimId, table.createdAt),
    index("idx_source_interests_claim")
      .on(table.claimId)
      .where(sql`claim_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// connections: an organization's data, read where it lives
// (src/connections.ts)
//
// A connection points the deployment at one MCP server over a system the
// organization or one of its parties runs: a warehouse, a wiki, a ticket or
// log store. Administrators add and change them, and each change is a row in
// administrative_events. The public graph has none.
//
// What a connection holds:
//   - where the server is and how to speak to it (url, transport). The
//     transport is a name the code knows ('streamable_http', 'sse') and is
//     not held to a list here, so that a later one is not a migration.
//   - how to authenticate, one of two ways or neither. credential_env is the
//     NAME of an environment variable that holds the credential, never the
//     credential. Or the credential was given in the app and is kept here
//     sealed (services/connection-credential.ts): credential_sealed is
//     AES-256-GCM ciphertext under a key that is only in the environment,
//     bound to this connection's id, address and transport, and
//     credential_key_id says which key sealed it. Changing the address or
//     the transport clears it. credential_header is the header either is
//     sent in. Both empty means the server asks for none.
//   - whose system it is (party_id), carried by every reading kept from it:
//     the source belongs to the party. stake, where an administrator gave
//     one, is what that party stands to gain or lose from what the system
//     shows, and is recorded on every reading kept in source_interests.
//     NULL records none: for an organization's own system it is usually
//     nothing the party does not already say, and an interest that bears on
//     one claim is the Steward's to record for that claim (§IV.1).
//   - its one label (sensitivity_label): who may read what comes through it.
//     A run is offered the connection only when its label reads this one.
//     The column has the shared default like every labelled table; the
//     service that adds a connection always states the label.
//   - calls_per_minute: a rate its administrator may set, across all runs,
//     because calls cost the organization's system and no owls, so a run's
//     budget does not bound them. NULL sets none.
//   - timeout_seconds: how long a call may go unanswered before it is given
//     up, since the run that made it waits.
//   - the state an administrator sees: when the server last answered, and
//     the last failure to reach it.
//
// tool_prefix names the connection in tool names: an agent is offered the
// server's tool `run_query` as `<tool_prefix>__run_query`, so two
// connections' tools cannot collide with each other or with a built-in tool.
// ---------------------------------------------------------------------------
export const connections = pgTable(
  "connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    toolPrefix: text("tool_prefix").notNull(),
    transport: text("transport").notNull().default("streamable_http"),
    url: text("url").notNull(),
    credentialEnv: text("credential_env"),
    credentialSealed: text("credential_sealed"),
    credentialKeyId: text("credential_key_id"),
    credentialSetAt: timestamp("credential_set_at", { withTimezone: true }),
    credentialSetBy: uuid("credential_set_by").references((): AnyPgColumn => contributors.id),
    credentialHeader: text("credential_header").notNull().default("Authorization"),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    stake: text("stake"),
    sensitivityLabel: sensitivityLabelColumn(),
    // The roles a run is offered the connection in, an administrator's
    // choice (CONNECTION_ROLES in src/connections.ts). Not held to a list
    // here, so that a role added later is not a migration. The default is
    // the roles a new connection is offered to; the service always states it.
    offeredTo: text("offered_to")
      .array()
      .notNull()
      .default([
        "steward",
        "researcher",
        "lookout",
        "grantmaker",
        "program_officer",
        "curator",
        "consistency_checker",
        "contribution_reviewer",
        "dispute_arbitrator",
        "assistant",
      ]),
    callsPerMinute: integer("calls_per_minute"),
    timeoutSeconds: integer("timeout_seconds").notNull().default(120),
    // Off: no run is offered its tools. A connection is never deleted, since
    // calls and kept readings refer to it.
    enabled: boolean("enabled").notNull().default(true),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastAnsweredAt: timestamp("last_answered_at", { withTimezone: true }),
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    createdBy: uuid("created_by").references((): AnyPgColumn => contributors.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_connections_name").on(sql`lower(${table.name})`),
    uniqueIndex("uq_connections_tool_prefix").on(table.toolPrefix),
    check("ck_connections_rate", sql`${table.callsPerMinute} IS NULL OR ${table.callsPerMinute} > 0`),
    check("ck_connections_timeout", sql`${table.timeoutSeconds} > 0`),
    // A sealed credential is whole: the ciphertext, the key that sealed it
    // and when it was given, or none of them.
    check(
      "ck_connections_credential_whole",
      sql`(${table.credentialSealed} IS NULL) = (${table.credentialKeyId} IS NULL) AND (${table.credentialSealed} IS NULL) = (${table.credentialSetAt} IS NULL)`
    ),
    // One credential, from one place.
    check("ck_connections_one_credential", sql`${table.credentialEnv} IS NULL OR ${table.credentialSealed} IS NULL`),
  ]
);

// ---------------------------------------------------------------------------
// connection_tools: a connection's tools as an administrator last saw them,
// and which of them are offered to agents
//
// One row per tool the server listed when an administrator last looked:
// its name, description, input schema and the server's own markings
// (annotations, where `readOnlyHint` is the server's word that the tool
// only reads: a hint, shown beside the tool, never proof). definition_hash
// is taken over those four, so a later change to any of them shows.
//
// `offered` is the administrator's choice, tool by tool, and nothing is
// offered that was not picked. A pick holds for the definition it was made
// on: when the server's tool no longer matches definition_hash, or is no
// longer listed, or the connection's address changes, the tool stops being
// offered (offered false, withdrawn_at and withdrawn_reason set) until an
// administrator looks again and picks it again. `listed` says whether the
// server still listed the tool at the last look.
//
// A pick is of a tool that reads unless it carries a write grant (`writes`):
// the administrator's acknowledgement, in the words it had then
// (write_acknowledgement), and their reason (write_reason), with who and
// when. The grant is told to every agent offered the tool. write_held says
// the tool's calls wait for an administrator before they are sent.
// call_price_micro_usd is what one answered call is charged to the run's
// budget, zero for a tool whose calls cost the organization's system and no
// money. A tool left out of a later pick loses all of these; a tool
// withdrawn keeps them as what was granted, and offers nothing.
//
// sensitivity_label is the connection's: a tool's name, description and
// input schema are the organization's system describing itself, the same
// whoever looks, so the row is derived from the connection and carries its
// label (src/labels.ts). Whoever may not read the connection may not read
// what its tools are called.
// ---------------------------------------------------------------------------
export const connectionTools = pgTable(
  "connection_tools",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    inputSchema: jsonb("input_schema").notNull(),
    annotations: jsonb("annotations"),
    definitionHash: text("definition_hash").notNull(),
    listed: boolean("listed").notNull().default(true),
    seenAt: timestamp("seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    offered: boolean("offered").notNull().default(false),
    offeredBy: uuid("offered_by").references((): AnyPgColumn => contributors.id),
    offeredAt: timestamp("offered_at", { withTimezone: true }),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    // 'changed' | 'missing' | 'address_changed': a name the code gives.
    withdrawnReason: text("withdrawn_reason"),
    writes: boolean("writes").notNull().default(false),
    writeReason: text("write_reason"),
    writeAcknowledgement: text("write_acknowledgement"),
    writeGrantedBy: uuid("write_granted_by").references((): AnyPgColumn => contributors.id),
    writeGrantedAt: timestamp("write_granted_at", { withTimezone: true }),
    writeHeld: boolean("write_held").notNull().default(false),
    callPriceMicroUsd: integer("call_price_micro_usd").notNull().default(0),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_connection_tools_name").on(table.connectionId, table.name),
    // A write grant is whole: the reason and the acknowledgement with it.
    check(
      "ck_connection_tools_write_grant",
      sql`NOT ${table.writes} OR (${table.writeReason} IS NOT NULL AND ${table.writeAcknowledgement} IS NOT NULL AND ${table.writeGrantedAt} IS NOT NULL)`
    ),
    // Only a call that writes waits for an administrator.
    check("ck_connection_tools_held_writes", sql`NOT ${table.writeHeld} OR ${table.writes}`),
    check("ck_connection_tools_price", sql`${table.callPriceMicroUsd} >= 0`),
  ]
);

// ---------------------------------------------------------------------------
// connection_calls: every call an agent made through a connection
//
// One row per call: which tool, with what arguments, when, and what came
// back. The result is stored whole as text with its SHA-256, whatever part
// of it the agent was shown, so that a reading kept later is the reading as
// it was made. outcome is NULL while the call is in flight, then
// 'answered', 'tool_error' (the system answered with an error) or 'failed'
// (no answer: unreachable, credential refused, timed out), with `error`
// saying which.
//
// `writes` says the call was to a tool granted to write when it was made;
// those are the calls an administrator watches, with what was sent and what
// came back. Where the tool's calls are held, the row is made with outcome
// 'held' and nothing is sent: held_at says since when, and
// tool_definition_hash which definition the agent wrote its arguments
// against. An administrator's decision is on the row (decided_by,
// decided_at, decision_note): approved, the call is sent then, once, and
// the outcome becomes what a call's is; declined, or found no longer
// sendable when approved (the connection off, the grant gone or changed),
// the outcome is 'declined' or 'not_sent' and nothing was sent.
// charged_micro_usd is what the call cost the run's budget, at the tool's
// price when it was made (price_micro_usd). A held call is charged when it
// is sent, to whoever was paying for the run that made it (charge_to: the
// account, key and job from that run's usage context).
//
// A call is not a source. When an agent's work rests on one it keeps it
// (keep_reading): source_id then names the source row made from the call,
// and kept_at when. Calls nobody kept stay here as the record of what was
// asked of the organization's system, and are what calls_per_minute counts.
//
// sensitivity_label is the label of the run that made the call, like
// anything a run writes: the arguments are the run's own words, stored with
// what came back. That label always reads the connection's, or the run
// would not have been offered the tool. party_id is the connection's when
// the call was made: whose material came back does not depend on who asked.
// A source kept from the call takes both from here.
//
// run_id, agent and claim_id are the calling run's, from the usage context,
// with no foreign keys, like llm_usage.
// ---------------------------------------------------------------------------
export const connectionCalls = pgTable(
  "connection_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    tool: text("tool").notNull(),
    arguments: jsonb("arguments").notNull(),
    calledAt: timestamp("called_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    durationMs: integer("duration_ms"),
    outcome: text("outcome"),
    error: text("error"),
    result: text("result"),
    resultHash: text("result_hash"),
    resultChars: integer("result_chars"),
    runId: uuid("run_id"),
    agent: text("agent"),
    claimId: uuid("claim_id"),
    partyId: uuid("party_id").references(() => parties.id),
    sourceId: uuid("source_id").references(() => sources.id, { onDelete: "set null" }),
    keptAt: timestamp("kept_at", { withTimezone: true }),
    writes: boolean("writes").notNull().default(false),
    priceMicroUsd: integer("price_micro_usd").notNull().default(0),
    chargedMicroUsd: integer("charged_micro_usd").notNull().default(0),
    chargeTo: jsonb("charge_to"),
    toolDefinitionHash: text("tool_definition_hash"),
    heldAt: timestamp("held_at", { withTimezone: true }),
    decidedBy: uuid("decided_by").references((): AnyPgColumn => contributors.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    // The rate check counts a connection's calls in the last minute, and an
    // administrator's list reads them newest first.
    index("idx_connection_calls_connection_time").on(table.connectionId, table.calledAt),
    // The calls an administrator watches: those that wrote, newest first.
    index("idx_connection_calls_writes")
      .on(table.connectionId, table.calledAt)
      .where(sql`writes`),
    index("idx_connection_calls_source")
      .on(table.sourceId)
      .where(sql`source_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// file_sets: files of any kind, taken in as a set (src/file-sets.ts)
//
// The third way material comes into a private deployment, beside a document
// and a connection: data exports, logs, evaluation transcripts, code, too
// large or too raw to be documents. Agents explore a set by running
// commands in a sandbox the deployment runs, with no network. The public
// graph has none.
//
// What a set holds:
//   - a name people and agents know it by, and a slug: a short lower-case
//     word that is the set's directory name in the store and in the
//     sandbox, and the first part of the address of every file kept from
//     it. `description` is what whoever added it says it holds.
//   - where its files are. origin is 'upload' (files streamed in through
//     the route and kept in the deployment's store) or 'directory' (a
//     directory already under the root the operator configured, read where
//     it lies). storage_key is the set's path under the store or under that
//     root, never an absolute path: the API and the sandbox mount the same
//     files at different places. Both names are the code's and not held to
//     a list here.
//   - whose material it is (party_id), carried by every source kept from
//     the set, and what that party stands to gain or lose from what the
//     files show (stake), recorded on those sources where it was given and
//     NULL where it was not, as a connection has.
//   - its one label (sensitivity_label): who may read its files. A run is
//     offered the set only when the label it works at reads this one. The
//     column has the shared default like every labelled table; the service
//     that adds a set always states the label.
//   - state: 'open' while files are being uploaded, 'hashing' while a
//     registered directory is walked, then 'closed', or 'failed' with
//     `problem` saying why. A set is closed once filled: no file is added,
//     changed or removed afterwards, and new files are a new set. Only a
//     closed set is offered to a run.
//   - file_count, total_bytes and manifest_hash, written when it closes.
//     manifest_hash is one SHA-256 over every file's hash and path, so it
//     fixes the whole set.
//   - enabled: false switches it off, so no run is offered it. A set is
//     never deleted, since calls and kept sources refer to it.
// ---------------------------------------------------------------------------
export const fileSets = pgTable(
  "file_sets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    description: text("description").notNull().default(""),
    origin: text("origin").notNull(),
    storageKey: text("storage_key").notNull(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    stake: text("stake"),
    sensitivityLabel: sensitivityLabelColumn(),
    state: text("state").notNull().default("open"),
    problem: text("problem"),
    fileCount: integer("file_count").notNull().default(0),
    totalBytes: bigint("total_bytes", { mode: "number" }).notNull().default(0),
    manifestHash: text("manifest_hash"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: uuid("created_by").references((): AnyPgColumn => contributors.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_file_sets_name").on(sql`lower(${table.name})`),
    uniqueIndex("uq_file_sets_slug").on(table.slug),
  ]
);

// ---------------------------------------------------------------------------
// file_set_files: a set's manifest
//
// One row per file: its path inside the set, its size, and the SHA-256
// taken when it was added. Rows are written while the set fills and never
// changed afterwards.
//
// sensitivity_label is the set's: a path can say as much as the file it
// names (a person, a customer, a project), and a hash answers whether a
// known file is in the set. The row is derived from the set, the same
// whoever asks, so it carries the set's label (src/labels.ts).
// ---------------------------------------------------------------------------
export const fileSetFiles = pgTable(
  "file_set_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileSetId: uuid("file_set_id")
      .notNull()
      .references(() => fileSets.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [uniqueIndex("uq_file_set_files_path").on(table.fileSetId, table.path)]
);

// ---------------------------------------------------------------------------
// sandbox_calls: every command an agent ran in the sandbox
//
// One row per command: the command line, the files the agent gave with it
// (a script, usually; `files` holds each one's path, text and SHA-256), the
// sets it could read (`file_sets`: each one's id, name, slug, manifest hash
// and where it was mounted), when, and what came back. The output is stored
// whole as text with its SHA-256, whatever part of it the agent was shown.
// outcome is NULL while the command is running, then how it ended:
// 'exited' (with exit_code), 'timed_out', 'memory', 'output_ceiling',
// 'scratch_full', 'killed', or 'failed' when the sandbox gave no answer
// (`error` says why). `written` lists the files the command wrote in its
// scratch directory, each with its size and hash; their contents are not
// kept. sandbox_version, sandbox_image and python name what it ran in.
//
// A call is not a source. When an agent's work rests on one it keeps it
// (keep_analysis): source_id then names the source row made from the call,
// and kept_at when.
//
// sensitivity_label is the label of the run that ran the command, like
// anything a run writes: the command and any script are the run's own
// words, stored with what they produced. That label always reads the label
// of every set the command could read, or the run would not have been
// offered them. A source kept from the call takes its label from here.
//
// run_id, agent and claim_id are the calling run's, from the usage context,
// with no foreign keys, like llm_usage.
// ---------------------------------------------------------------------------
export const sandboxCalls = pgTable(
  "sandbox_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    command: text("command").notNull(),
    files: jsonb("files").notNull().default([]),
    fileSets: jsonb("file_sets").notNull().default([]),
    calledAt: timestamp("called_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    durationMs: integer("duration_ms"),
    outcome: text("outcome"),
    exitCode: integer("exit_code"),
    error: text("error"),
    output: text("output"),
    outputHash: text("output_hash"),
    outputChars: integer("output_chars"),
    written: jsonb("written"),
    writtenNotListed: integer("written_not_listed"),
    sandboxVersion: text("sandbox_version"),
    sandboxImage: text("sandbox_image"),
    python: text("python"),
    runId: uuid("run_id"),
    agent: text("agent"),
    claimId: uuid("claim_id"),
    sourceId: uuid("source_id").references(() => sources.id, { onDelete: "set null" }),
    keptAt: timestamp("kept_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    // The lists read them newest first.
    index("idx_sandbox_calls_time").on(table.calledAt),
    // A set's page lists and counts the commands that had it mounted
    // (file_sets @> '[{"id": ...}]').
    index("idx_sandbox_calls_file_sets").using("gin", table.fileSets),
    index("idx_sandbox_calls_source")
      .on(table.sourceId)
      .where(sql`source_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// file_set_keeps: a file of a set, or a passage of one, kept as a source
//
// One row per source made by keep_file: which file, and for a passage which
// lines (first_line and last_line, counted from 1; both NULL for the whole
// file). The source is derived mechanically from the file and is the same
// whoever asks, so it carries the set's label and party, and the same file
// or passage kept twice is one source and one row. For the same reason the
// row does not say which run kept it or for which node: a run at a label
// that reads the set's may keep a file, and the row is at the set's label
// (sensitivity_label): it says which file of the set work has rested on,
// and which lines of it.
// ---------------------------------------------------------------------------
export const fileSetKeeps = pgTable(
  "file_set_keeps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileSetId: uuid("file_set_id")
      .notNull()
      .references(() => fileSets.id, { onDelete: "cascade" }),
    fileId: uuid("file_id")
      .notNull()
      .references(() => fileSetFiles.id, { onDelete: "cascade" }),
    firstLine: integer("first_line"),
    lastLine: integer("last_line"),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    keptAt: timestamp("kept_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_file_set_keeps_source").on(table.sourceId),
    index("idx_file_set_keeps_set").on(table.fileSetId),
  ]
);

// ---------------------------------------------------------------------------
// jobs
// ---------------------------------------------------------------------------
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    status: text("status").notNull().default("pending"),
    input: jsonb("input").notNull(),
    result: jsonb("result"),
    error: text("error"),
    // Attribution for per-token metering (#70): the account and API key that
    // requested this job. Workers restore these into the LLM usage context so
    // background agent calls (extraction, matching) are billed to the
    // requesting user, not lost as anonymous work. Null = system-initiated.
    userId: uuid("user_id").references(() => contributors.id, {
      onDelete: "set null",
    }),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    // The label of the work that made this job (src/labels.ts). The worker
    // that picks the job up runs at it, so what it extracts and enqueues
    // keeps the label the request or run had.
    sensitivityLabel: sensitivityLabelColumn(),
    // The ledger row this job executes (an ingest: the engine executor
    // claims the row, then submits the source), so the row can say whether
    // its extraction is queued or being read, and the recovery sweep can
    // find the row of an extraction that stopped (docs/infrastructure.md,
    // "The extraction lane"). Null for a job no ledger row is behind.
    actionId: uuid("action_id").references(() => actions.id, {
      onDelete: "set null",
    }),
    // When a worker last took the job up (null while it waits in its
    // queue), how many times one has, and when the work last made progress
    // (a model call finished, a claim was matched). A run checks it still
    // holds the job by its attempt number, so a run the lane gave up on
    // stops at its next step rather than finishing beside its successor.
    startedAt: timestamp("started_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_jobs_status").on(table.status),
    index("idx_jobs_action").on(table.actionId),
  ]
);

// ---------------------------------------------------------------------------
// contributors
//
// The single account table (issue #70): a *user* (API consumer) and a
// *contributor* (graph editor) are the same identity — one human, one row.
// `externalId` is the auth subject in the form "<provider>:<subject>"
// (e.g. "github:12345"), minted by the web app's sign-in flow; the API never
// talks to the auth provider itself. Consumer concerns (API keys, usage,
// credits) and contributor concerns (reputation, owl awards — #71) both hang off
// this row.
//
// `kind` says what the account is (docs/organizations.md): a person, who
// signs in; an organization, which nobody signs in as (its external id is
// `org:<id>`, which no sign-in provider makes) and whose admins and members
// are people (organization_members); or the platform account
// (`platform:minerval`, services/platform-account.ts).
// ---------------------------------------------------------------------------
export const ACCOUNT_KINDS = ["person", "organization", "platform"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const contributors = pgTable("contributors", {
  id: uuid("id").primaryKey().defaultRandom(),
  externalId: text("external_id").unique(),
  kind: text("kind").$type<AccountKind>().notNull().default("person"),
  displayName: text("display_name").notNull(),
  email: text("email").unique(),
  avatarUrl: text("avatar_url"),
  reputationScore: real("reputation_score").notNull().default(50),
  contributionsAccepted: integer("contributions_accepted").notNull().default(0),
  contributionsRejected: integer("contributions_rejected").notNull().default(0),
  contributionsEscalated: integer("contributions_escalated")
    .notNull()
    .default(0),
  // Lifetime owls EARNED from accepted contributions (#71 recognition, now
  // paid in the spendable currency) — denormalized SUM of the owl_ledger's
  // contribution_award rows, in face-value micro-USD, for cheap profile and
  // leaderboard reads. Lifetime-earned (not balance) so spending owls never
  // lowers a contributor's standing; owl_ledger is the source of truth.
  owlsEarnedMicroUsd: bigint("owls_earned_micro_usd", { mode: "number" })
    .notNull()
    .default(0),
  // Lifetime PRIZE owls (docs/mathematics.md §8.7): the owl_ledger's
  // prize_award rows, kept apart from owlsEarnedMicroUsd so the leaderboard
  // keeps its meaning — a prize is an answer bought, not standing earned.
  // Excluded from the leaderboard sum.
  owlsPrizedMicroUsd: bigint("owls_prized_micro_usd", { mode: "number" })
    .notNull()
    .default(0),
  // Barred from filing prize claims (§8.4): mandate funders and program
  // contractors, set by the operator. The route gate refuses with 403.
  prizeIneligible: boolean("prize_ineligible").notNull().default(false),
  // Good-faith-free / bad-faith-pay standing (#71):
  //   'good'     — contribution is free (always, even when rejected on merits).
  //   'must_pay' — a suspected-bad-faith flag was recorded; contributing now
  //                requires a deposit/fee. No payment rail exists yet, so this
  //                state returns 402 DEPOSIT_REQUIRED at POST /contributions
  //                (the payment seam, like the consumer credits ledger).
  //                Restored to 'good' when the flag is overturned on appeal.
  contributionStanding: text("contribution_standing").notNull().default("good"),
  badFaithFlags: integer("bad_faith_flags").notNull().default(0),
  isVerified: boolean("is_verified").notNull().default(false),
  isSuspended: boolean("is_suspended").notNull().default(false),
  suspensionReason: text("suspension_reason"),
  // When the current suspension was imposed (#180) — lets the audit sweep
  // find suspensions that have stood unexamined for too long. Cleared on
  // unsuspension so it always describes the live suspension.
  suspendedAt: timestamp("suspended_at", { withTimezone: true }),
  // A hold a supporter put on the account's spending and contributing
  // (docs/support.md, "Suspending an account"). Apart from is_suspended,
  // which is the reputation process's and locks the account out: a held
  // account still signs in, reads its own account and asks for help. Set
  // and lifted only through support_acts, which keeps who and why.
  spendingHeldAt: timestamp("spending_held_at", { withTimezone: true }),
  spendingHoldReason: text("spending_hold_reason"),
  // What the account says it holds or can do that a request might need
  // (request-matching-service.ts): data, access, methods, a lab, standing
  // to ask. Written by the account (an organization's by its admins), shown
  // on its public page, and read by the request matcher as a candidate's own
  // account of itself. The embedding retrieves candidates; it never decides.
  capabilityNote: text("capability_note"),
  // The vector search_candidates reads: the note and the nodes of the
  // account's recent accepted contributions at labels every member reads,
  // not the note alone (request-matching-service.ts, "Candidate
  // embeddings"). Null until the backfill makes it, and cleared when that
  // text changes.
  capabilityNoteEmbedding: vector("capability_note_embedding"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}, (table) => [
  check("ck_contributors_kind", sql`${table.kind} IN ('person', 'organization', 'platform')`),
]);

// ---------------------------------------------------------------------------
// guest_passes: the owls given to guests on /ask (docs/accounts.md, "Guests";
// src/services/guest-service.ts). One row per guest account made. The
// day's giving is summed from these rows against GUEST_ASK_DAILY_OWLS, and
// `address_hash` counts the guests one address made against
// GUEST_ASK_PER_ADDRESS_PER_DAY. The address itself is never stored: the
// hash is of the address and the UTC day, so it matches only that day's
// passes, and making a pass clears it on rows older than two days.
// ---------------------------------------------------------------------------
export const guestPasses = pgTable(
  "guest_passes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    addressHash: text("address_hash"),
    grantedMicroUsd: bigint("granted_micro_usd", { mode: "number" }).notNull(),
    // The account the guest went on to make, when they signed in and their
    // conversations were carried to it.
    carriedToId: uuid("carried_to_id").references(() => contributors.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_guest_passes_time").on(table.createdAt),
    index("idx_guest_passes_address").on(table.addressHash, table.createdAt),
    uniqueIndex("uq_guest_passes_account").on(table.accountId),
  ]
);

// ---------------------------------------------------------------------------
// Organizations (docs/organizations.md, "Organizations on minerval.ai")
//
// An organization is a `contributors` row of kind 'organization'. The people
// who act for it are here, each an admin or a member. A removal sets
// removed_at and keeps the row, so the record of who belonged when stays;
// a change of role is changed on the row and written to organization_log.
// None of these tables carries a label: they say who an account is, as
// api_keys does.
// ---------------------------------------------------------------------------
export const ORGANIZATION_ROLES = ["admin", "member"] as const;
export type OrganizationRole = (typeof ORGANIZATION_ROLES)[number];

export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    // A person's account. Deleting it takes them out of every organization;
    // what the organization did stays the organization's.
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    role: text("role").$type<OrganizationRole>().notNull(),
    // Null where the operator key added them, or a conversion made them the
    // first admin of the account they were named for.
    addedBy: uuid("added_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
    removedBy: uuid("removed_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_organization_members_live")
      .on(table.organizationId, table.accountId)
      .where(sql`${table.removedAt} IS NULL`),
    index("idx_organization_members_account").on(table.accountId),
    check("ck_organization_members_role", sql`${table.role} IN ('admin', 'member')`),
  ]
);

// A single-use link an admin makes to add a person. Only its hash is kept,
// as for an API key. The person opens it signed in as themselves and
// accepts; nobody is added without accepting.
export const organizationInvitations = pgTable(
  "organization_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    role: text("role").$type<OrganizationRole>().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    madeBy: uuid("made_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedBy: uuid("accepted_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    cancelledBy: uuid("cancelled_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_organization_invitations_org").on(table.organizationId),
    check("ck_organization_invitations_role", sql`${table.role} IN ('admin', 'member')`),
  ]
);

// Every change to an organization, readable by its members and by nobody
// else: who made it (null for the operator key), with which credential, and
// what it was. Rows are added, never changed.
export const organizationLog = pgTable(
  "organization_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    // 'session' (a person signed in), 'operator' (the operator key), or
    // 'deployment' (a connected deployment's own key: replacing it, retiring itself).
    credential: text("credential").notNull(),
    kind: text("kind").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_organization_log_org").on(table.organizationId, table.createdAt),
    check("ck_organization_log_credential", sql`${table.credential} IN ('session', 'operator', 'deployment')`),
  ]
);

// A shared login's request to become an organization, naming the person
// who is to be its first admin. Nothing changes until that person accepts
// from their own session (docs/organizations.md, "Converting an existing
// shared account").
export const accountConversions = pgTable(
  "account_conversions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    firstAdminId: uuid("first_admin_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull().defaultNow(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_account_conversions_open")
      .on(table.accountId)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.cancelledAt} IS NULL`),
    index("idx_account_conversions_first_admin").on(table.firstAdminId),
  ]
);

// ---------------------------------------------------------------------------
// Connected deployments (docs/organizations.md, "A deployment's identity")
//
// A private deployment that belongs to an organization and signs its own
// requests to the public graph with a key that never leaves it. What it may
// do is the grants an admin of the organization gave it. None of these
// tables carries a label: they say who a request is, as api_keys does.
// ---------------------------------------------------------------------------
// What an organization grants (docs/organizations.md, "What an organization
// grants"): one list for its members and its deployments, each kind of act
// severable. Admins hold every member permission, always, and are the only
// ones who grant. Which routes each opens is src/server/organization-routes.ts.
export const ORGANIZATION_PERMISSIONS = [
  "spend",
  "buy",
  "speak",
  "propose",
  "take_up",
  "claim_prizes",
  "publish",
  "read_feed",
  "report_usage",
] as const;
export type OrganizationPermission = (typeof ORGANIZATION_PERMISSIONS)[number];

// What a member can be granted: publishing, the feed and usage reports are a
// deployment's, done with its own keys and its own private graph.
export const MEMBER_PERMISSIONS = ["spend", "buy", "speak", "propose", "take_up", "claim_prizes"] as const satisfies readonly OrganizationPermission[];
export type MemberPermission = (typeof MEMBER_PERMISSIONS)[number];

// What a deployment can be granted: buying and claiming a prize need a person
// present (a card payment; the prize rules' identity code and tax form).
export const DEPLOYMENT_GRANTS = ["read_feed", "report_usage", "publish", "spend", "speak", "propose", "take_up"] as const satisfies readonly OrganizationPermission[];
export type DeploymentGrant = (typeof DEPLOYMENT_GRANTS)[number];

// The grant phase 2 named `act`, which phase 3 split. A deployment built
// before the split still asks for it when it connects; it means these four.
export const ACT_SPLIT = ["spend", "speak", "propose", "take_up"] as const satisfies readonly DeploymentGrant[];

export const deployments = pgTable(
  "deployments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // As the deployment stated it: one of HOSTING_WORDS in src/published-page/verify.ts.
    hosting: text("hosting").notNull(),
    // The connection key: the base64 of its 32 raw bytes, and its id (hex sha-256 of them).
    publicKey: text("public_key").notNull(),
    keyId: text("key_id").notNull(),
    // The identifier the deployment puts on its usage reports (docs/usage-report.md).
    reportIdentifier: uuid("report_identifier"),
    // Where its own site is, as it stated when it asked to connect: used only
    // for links back to it, never checked or fetched.
    address: text("address"),
    // Whether Minerval provisioned it: it presented a hosting token Minerval's
    // operator made (hosted_deployment_tokens) when it connected. Only such a
    // deployment may say it runs on Minerval's machines, and it may say
    // nothing else (docs/organizations.md, "Hosted by Minerval").
    hostedByMinerval: boolean("hosted_by_minerval").notNull().default(false),
    approvedBy: uuid("approved_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
    retiredBy: uuid("retired_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_deployments_live_key").on(table.keyId).where(sql`${table.retiredAt} IS NULL`),
    index("idx_deployments_org").on(table.organizationId),
    check("ck_deployments_hosting", sql`${table.hosting} IN ('own_machines', 'minerval', 'third_party')`),
  ]
);

// One row per permission an organization gave, to a member or to a
// deployment (docs/organizations.md, "What an organization grants").
// Withdrawing sets withdrawn_at; nothing is edited. A member's grants are
// withdrawn when they leave, so a person added again starts with none.
export const organizationGrants = pgTable(
  "organization_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    // Exactly one of these: the member's account, or the deployment.
    accountId: uuid("account_id").references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    deploymentId: uuid("deployment_id").references((): AnyPgColumn => deployments.id, { onDelete: "cascade" }),
    permission: text("permission").$type<OrganizationPermission>().notNull(),
    // For `spend`: a sum of the organization's owls this grantee may spend,
    // in micro-USD, set by an admin and raised only by one; null spends from
    // the whole balance. It has no period (docs/organizations.md, "Decisions").
    allowanceMicroUsd: bigint("allowance_micro_usd", { mode: "number" }),
    // What the grantee has spent against it: what each debit held when it was
    // made. Owls that come back to the organization later go to its balance.
    allowanceSpentMicroUsd: bigint("allowance_spent_micro_usd", { mode: "number" }).notNull().default(0),
    grantedBy: uuid("granted_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    withdrawnBy: uuid("withdrawn_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_organization_grants_member_live")
      .on(table.organizationId, table.accountId, table.permission)
      .where(sql`${table.withdrawnAt} IS NULL AND ${table.accountId} IS NOT NULL`),
    uniqueIndex("uq_organization_grants_deployment_live")
      .on(table.deploymentId, table.permission)
      .where(sql`${table.withdrawnAt} IS NULL AND ${table.deploymentId} IS NOT NULL`),
    index("idx_organization_grants_org").on(table.organizationId),
    check("ck_organization_grants_one_grantee", sql`(${table.accountId} IS NULL) <> (${table.deploymentId} IS NULL)`),
    check(
      "ck_organization_grants_permission",
      sql`(${table.accountId} IS NOT NULL AND ${table.permission} IN ('spend', 'buy', 'speak', 'propose', 'take_up', 'claim_prizes'))
        OR (${table.deploymentId} IS NOT NULL AND ${table.permission} IN ('read_feed', 'report_usage', 'publish', 'spend', 'speak', 'propose', 'take_up'))`
    ),
  ]
);

// A deployment asking to be connected (RFC 8628, with the key standing in
// for the device code). The code is shown on the deployment and typed or
// followed by an admin of the organization, who approves or denies.
export const deploymentConnectRequests = pgTable(
  "deployment_connect_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: text("code").notNull().unique(),
    publicKey: text("public_key").notNull(),
    keyId: text("key_id").notNull(),
    suggestedName: text("suggested_name").notNull(),
    hosting: text("hosting").notNull(),
    // The grants its own settings need, as it said: kept as asked_grants for
    // the grants alone, and with why in needs ([{ grant, why }]). The admin
    // approving chooses from every grant, these ticked to start with.
    askedGrants: text("asked_grants").array().notNull(),
    needs: jsonb("needs").$type<Array<{ grant: string; why: string | null }>>().notNull().default(sql`'[]'::jsonb`),
    // Where its own site is, as it stated: used for the links back to it.
    address: text("address"),
    reportIdentifier: uuid("report_identifier"),
    // The hosting token it presented, where Minerval provisioned it.
    hostingTokenId: uuid("hosting_token_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // 'waiting', 'approved' or 'denied'.
    state: text("state").notNull().default("waiting"),
    decidedBy: uuid("decided_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    deploymentId: uuid("deployment_id").references((): AnyPgColumn => deployments.id, { onDelete: "set null" }),
  },
  (table) => [
    index("idx_deployment_connect_requests_key").on(table.keyId),
    check("ck_deployment_connect_requests_state", sql`${table.state} IN ('waiting', 'approved', 'denied')`),
    check("ck_deployment_connect_requests_hosting", sql`${table.hosting} IN ('own_machines', 'minerval', 'third_party')`),
  ]
);

// A domain an organization's admin added, and whether DNS shows it holds it
// (docs/organizations.md, "A verified domain"). The admin puts a TXT record
// at _minerval.<domain>: minerval-organization=<token>. The public graph
// checks it when asked and once a day. Once it is found, an agent judges
// whether the domain is that of the organization the name names. While both
// hold (domainShownSql in services/organization-domains.ts) the domain is
// shown beside the organization's name; after a failure it is shown as
// unconfirmed for seven days, then not at all. The row stays as the record of
// when it was verified.
export const organizationDomains = pgTable(
  "organization_domains",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    // Lowercase, without a trailing dot.
    domain: text("domain").notNull(),
    // Made for this organization and this domain; what the TXT record names.
    token: text("token").notNull(),
    addedBy: uuid("added_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
    // When a check first found the record, and when one last did.
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    // Since when checks have failed, after it was confirmed; null while they pass.
    failingSince: timestamp("failing_since", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastError: text("last_error"),
    // What the Domain Checker found, and the organization's name it was asked
    // about: under any other name the finding does not count.
    judgedName: text("judged_name"),
    judgedTheirs: boolean("judged_theirs"),
    judgedReason: text("judged_reason"),
    judgedAt: timestamp("judged_at", { withTimezone: true }),
    // Set while an agent is looking, so that one look runs at a time.
    judgingSince: timestamp("judging_since", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_organization_domains_live").on(table.organizationId, table.domain).where(sql`${table.removedAt} IS NULL`),
    index("idx_organization_domains_domain").on(table.domain),
  ]
);

// minerval.ai as an OpenID Connect provider for organizations
// (docs/organizations.md, "Hosted by Minerval", "Signing in"). An admin
// registers a client for a deployment: its name and where to send people
// back. A deployment set with AUTH_OIDC_ISSUER to minerval.ai's issuer, and
// this client's id and secret, signs its members in with their minerval.ai
// accounts. Only live members of the organization the client is for can
// sign in, and the ID token carries the organization and the person's role
// there as `groups`. A role grants nothing inside the deployment by itself.
export const organizationOidcClients = pgTable(
  "organization_oidc_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    clientId: text("client_id").notNull().unique(),
    // sha-256 of the secret, hex; the secret is shown once.
    clientSecretHash: text("client_secret_hash").notNull(),
    name: text("name").notNull(),
    redirectUris: text("redirect_uris").array().notNull(),
    createdBy: uuid("created_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("idx_organization_oidc_clients_org").on(table.organizationId)]
);

// One sign-in through an organization's client: asked by the deployment,
// approved by the person on minerval.ai, and its code exchanged once.
export const oidcAuthorizationRequests = pgTable(
  "oidc_authorization_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references((): AnyPgColumn => organizationOidcClients.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    scope: text("scope").notNull(),
    state: text("state"),
    nonce: text("nonce"),
    // S256 only, where the client sent one.
    codeChallenge: text("code_challenge"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // The person who approved, when, and the code (sha-256) they were given.
    accountId: uuid("account_id").references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    codeHash: text("code_hash").unique(),
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    deniedAt: timestamp("denied_at", { withTimezone: true }),
  },
  (table) => [index("idx_oidc_authorization_requests_client").on(table.clientId)]
);

// This deployment's choice for its acts on the public graph
// (docs/organizations.md, "Who acted"): whether an act a person makes there
// sends their name, as written on their account here, for the public record
// to name them beside the organization. Off unless set. One row at most.
export const outsideNaming = pgTable(
  "outside_naming",
  {
    id: text("id").primaryKey().default("this"),
    namesPerson: boolean("names_person").notNull().default(false),
    setBy: uuid("set_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("ck_outside_naming_one", sql`${table.id} = 'this'`)]
);

// An organization's own choices about its public record (docs/organizations.md,
// "Who acted"): whether what its members put on the record as it names them.
export const organizationSettings = pgTable("organization_settings", {
  organizationId: uuid("organization_id")
    .primaryKey()
    .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
  namesPeople: boolean("names_people").notNull().default(false),
  setBy: uuid("set_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
  setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
});

// A token Minerval's operator makes for a deployment Minerval provisions, and
// the provisioning puts in its settings (MINERVAL_HOSTING_TOKEN). It is sent
// when the deployment connects: the public graph accepts the hosting word
// `minerval` only with a live token, and refuses any other word with one, so
// "Minerval's machines" is checked, not badged (docs/organizations.md, "Hosted
// by Minerval"). Only its hash is kept. A token serves one live deployment;
// one that reconnects (a lost key) presents it again.
export const hostedDeploymentTokens = pgTable(
  "hosted_deployment_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenHash: text("token_hash").notNull().unique(),
    // What the operator says it is for: the organization and the machine, in their words.
    note: text("note").notNull(),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
    // The deployment it was last used by, when an admin approved it.
    deploymentId: uuid("deployment_id").references((): AnyPgColumn => deployments.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  }
);

// One row per signed request that wrote, for the organization's members.
// Reads are not recorded: the public graph keeps no record of what a
// deployment looks at.
export const deploymentRequests = pgTable(
  "deployment_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    deploymentId: uuid("deployment_id")
      .notNull()
      .references((): AnyPgColumn => deployments.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    route: text("route").notNull(),
    status: integer("status").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_deployment_requests_deployment").on(table.deploymentId, table.at)]
);

// Nonces of signed writes seen in the last ten minutes, so a write cannot
// be replayed. Pruned as new ones arrive.
export const deploymentRequestNonces = pgTable(
  "deployment_request_nonces",
  {
    keyId: text("key_id").notNull(),
    nonce: text("nonce").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.keyId, table.nonce] }),
    index("idx_deployment_request_nonces_seen").on(table.seenAt),
  ]
);

export type Deployment = typeof deployments.$inferSelect;

// ---------------------------------------------------------------------------
// deployment_settings: what the administrators set in the app
// (docs/settings.md; services/settings-service.ts).
//
// One row for each setting an administrator has set, keyed by the setting's
// name in the registry (src/settings-registry.ts). `value` is the setting as
// the environment would hold it. A key someone outside issued is held in
// `sealed_value` instead, sealed under CREDENTIAL_ENCRYPTION_KEY the way a
// connection's credential is, with its last four characters beside it so
// the page can say which key is set without opening it.
//
// A setting with no row is on its default. The table keeps no history: each
// change writes an administrative_events row in the same transaction, and
// that log is the history.
//
// It is the owner's alone (the enforcement step's owner_only list): it holds
// sealed keys, and what it says decides which model reads a label's text. It
// is read and written on the owner's connection once the route has checked
// the administrator.
// ---------------------------------------------------------------------------
export const deploymentSettings = pgTable(
  "deployment_settings",
  {
    key: text("key").primaryKey(),
    value: text("value"),
    sealedValue: text("sealed_value"),
    lastFour: text("last_four"),
    setBy: uuid("set_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      "ck_deployment_settings_one_value",
      sql`(${table.value} IS NULL) <> (${table.sealedValue} IS NULL)`
    ),
  ]
);

// ---------------------------------------------------------------------------
// first_administrator_codes: the one-time code that makes the first
// administrator (docs/accounts.md, "The first administrator").
//
// On its first start with no administrator, a members-only deployment
// prints a code in its log and keeps the code's hash here. The first person
// to sign in and give the code is granted every permission. A code works
// once and for a day. The owner's alone, as deployment_settings is.
// ---------------------------------------------------------------------------
export const firstAdministratorCodes = pgTable("first_administrator_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  codeHash: text("code_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  usedBy: uuid("used_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
});

// ---------------------------------------------------------------------------
// versions_run: each version of Minerval this deployment's API has started
// as (docs/releases.md, "The deployment records what it has run").
//
// One row per version, with when the API first and last started as it. It is
// how a deployment says "upgraded from 0.4.1 on 3 March" and which releases'
// notes lie between the version it ran before and the one it runs now. It
// carries no label and says nothing of the deployment's material; it is
// written at start, on the owner's connection.
// ---------------------------------------------------------------------------
export const versionsRun = pgTable("versions_run", {
  version: text("version").primaryKey(),
  commit: text("commit"),
  firstStartedAt: timestamp("first_started_at", { withTimezone: true }).notNull().defaultNow(),
  lastStartedAt: timestamp("last_started_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// product_release_entries: the list of Minerval's releases
// (docs/releases.md, "What is current").
//
// Not the gate's releases of pages (`releases`, `release_pages`): these are
// versions of the software. On the public graph the table is the list
// itself, filled by Minerval's release workflow through the operator route.
// On any other deployment it is that deployment's copy of the list, as it
// last read it or as an administrator uploaded it.
//
// An entry is a signed statement and is never edited. `kind` 'release' is a
// release's facts at one `revision`: a correction is the next revision, and
// the list shows the latest. `kind` 'withdrawal' says a release was found to
// be bad, why, and which version to move to. `payload` is exactly what was
// signed; `signature` is Ed25519 over its canonical JSON, by the release
// key whose public half is in the code (src/release-key.ts), so a copy of
// the list cannot invent, withdraw or change a release. A release's prose
// is kept beside its facts and not inside them, so the list can be read
// without it: the payload carries the prose's hash, which fixes it.
// ---------------------------------------------------------------------------
export const productReleaseEntries = pgTable(
  "product_release_entries",
  {
    version: text("version").notNull(),
    kind: text("kind").notNull(),
    revision: integer("revision").notNull().default(1),
    payload: jsonb("payload").notNull(),
    prose: text("prose"),
    signature: text("signature").notNull(),
    keyId: text("key_id").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.version, table.kind, table.revision] }),
    check("ck_product_release_entries_kind", sql`${table.kind} IN ('release', 'withdrawal')`),
    check("ck_product_release_entries_revision", sql`${table.revision} >= 1`),
  ]
);

// ---------------------------------------------------------------------------
// release_steps_done: the operator steps of a release that an administrator
// has marked done (docs/releases.md, "What a deployment shows"). A step is
// shown on Health until it has a row here. `step` is the step's sentence, as
// the release's notes give it.
// ---------------------------------------------------------------------------
export const releaseStepsDone = pgTable(
  "release_steps_done",
  {
    version: text("version").notNull(),
    step: text("step").notNull(),
    doneBy: uuid("done_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    doneAt: timestamp("done_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.version, table.step] })]
);

// ---------------------------------------------------------------------------
// public_graph_connection: this deployment's own connection to the public
// graph (docs/organizations.md, "The deployment's own key"). One row at most.
// The private key never leaves the deployment: the table is the owner's
// alone, revoked from the cleared and SQL-view roles by the enforcement step
// (migration 0181, owner_only), read and written on the owner's connection
// only (services/public-graph-connection.ts), and no route, view or tool
// returns it.
// ---------------------------------------------------------------------------
export const publicGraphConnection = pgTable(
  "public_graph_connection",
  {
    id: text("id").primaryKey().default("this"),
    apiUrl: text("api_url").notNull(),
    privateKeyPem: text("private_key_pem").notNull(),
    publicKey: text("public_key").notNull(),
    keyId: text("key_id").notNull(),
    // 'waiting' (a code shown, not yet approved), 'connected', 'denied',
    // 'expired', or 'by_hand' (a request shown to carry by hand, for a
    // deployment the network does not join: it sends nothing over it).
    state: text("state").notNull(),
    code: text("code"),
    verificationUri: text("verification_uri"),
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
    askedGrants: text("asked_grants").array().notNull().default(sql`'{}'::text[]`),
    // Where it runs, as the administrator who connected it answered (or the
    // operator's DEPLOYMENT_HOSTING, which fixes it). Packages state it too.
    hosting: text("hosting"),
    // What the public graph said when it was approved, and last read.
    deploymentId: uuid("deployment_id"),
    deploymentName: text("deployment_name"),
    organizationId: uuid("organization_id"),
    organizationName: text("organization_name"),
    grants: text("grants").array().notNull().default(sql`'{}'::text[]`),
    // The allowance on its spend, as last read: what it may spend of the
    // organization's owls and what is left (micro-USD); null where none is set.
    allowanceMicroUsd: bigint("allowance_micro_usd", { mode: "number" }),
    allowanceLeftMicroUsd: bigint("allowance_left_micro_usd", { mode: "number" }),
    // The signed request shown to carry by hand, where it was connected that way.
    byHandRequest: text("by_hand_request"),
    startedBy: uuid("started_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (table) => [
    check("ck_public_graph_connection_one", sql`${table.id} = 'this'`),
    check("ck_public_graph_connection_state", sql`${table.state} IN ('waiting', 'connected', 'denied', 'expired', 'by_hand')`),
  ]
);

// ---------------------------------------------------------------------------
// publish_signing_key: the key this deployment made for itself to sign what
// it releases outside (docs/published-pages.md, "The key"). One row at most,
// written once, the first time an administrator registers the deployment as
// a publisher and the machine sets no PUBLISH_SIGNING_KEY, which wins where
// it is set. Nothing in the app replaces or removes it: a new key starts
// every published page's record again. The owner's alone, as
// public_graph_connection is (services/publish-signing-key.ts).
// ---------------------------------------------------------------------------
export const publishSigningKey = pgTable(
  "publish_signing_key",
  {
    id: text("id").primaryKey().default("this"),
    privateKeyPem: text("private_key_pem").notNull(),
    keyId: text("key_id").notNull(),
    madeBy: uuid("made_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("ck_publish_signing_key_one", sql`${table.id} = 'this'`)]
);

// ---------------------------------------------------------------------------
// outside_ref_salt: the secret a node's ref outside is made from
// (services/outside-ref.ts, docs/published-pages.md, "The node's ref"). One
// row, made the first time a page is recorded for a release or a node is
// named outside, before any signing key need exist, and never replaced: a
// new salt would give every node a new ref and cut every page outside from
// the pages before it. It is not the signing key and outlives it. The
// owner's alone, as publish_signing_key is.
// ---------------------------------------------------------------------------
export const outsideRefSalt = pgTable(
  "outside_ref_salt",
  {
    id: text("id").primaryKey().default("this"),
    salt: text("salt").notNull(),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("ck_outside_ref_salt_one", sql`${table.id} = 'this'`)]
);

export type OrganizationMember = typeof organizationMembers.$inferSelect;
export type OrganizationInvitation = typeof organizationInvitations.$inferSelect;
export type AccountConversion = typeof accountConversions.$inferSelect;

// ---------------------------------------------------------------------------
// api_keys
//
// DB-backed API keys (#70). A user mints keys from the dashboard; the key is
// shown once and only its SHA-256 hash is stored. Keys are high-entropy random
// strings, so a fast unsalted hash is the correct construction (unlike
// passwords) — it gives O(1) lookup by hash with no oracle risk.
//
// scope:
//   'user'    — a normal consumer key; acts as its owning user.
//   'service' — a trusted first-party key (e.g. the web frontend's BFF key)
//               that may additionally act ON BEHALF OF another user via the
//               x-acting-user header. Never issued from the public dashboard.
// ---------------------------------------------------------------------------
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // First characters of the plaintext key (e.g. "epk_a1b2c3d4"), kept so the
    // dashboard can identify a key without ever storing the key itself.
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    scope: text("scope").notNull().default("user"),
    // The label every request made with this key works at, fixed when the
    // key is minted and never changed: an outside agent holding the key
    // does not choose a label call by call.
    workLabel: workLabelColumn(),
    // The organization the key acts as, chosen when it is made, or null for
    // the person's own (docs/organizations.md, "Other credentials"). Each
    // request is then checked against the person's standing there as it is.
    actingFor: uuid("acting_for").references(() => contributors.id, { onDelete: "cascade" }),
    // The key reads and does nothing else (server/read-only-key.ts), and,
    // where a view is named, reads that view alone. The view is named
    // without a reference, so that a view that goes leaves a key that reads
    // nothing, never one that reads more.
    readOnly: boolean("read_only").notNull().default(false),
    viewId: uuid("view_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_api_keys_user").on(table.userId),
    check("ck_api_keys_view_reads_only", sql`${table.viewId} IS NULL OR ${table.readOnly}`),
  ]
);

// ---------------------------------------------------------------------------
// llm_usage
//
// The per-token meter (#70): one row per LLM call, written at the single
// chokepoint in src/llm/client.ts. Captured at token granularity from day one
// because backfill is impossible; a credits ledger (Stripe metered billing)
// can later decrement against these rows without schema upheaval — see
// src/services/billing-service.ts for the seam.
//
// userId/apiKeyId null = system-initiated governance work (Steward sweeps,
// audits, contribution review), which is deliberately NOT billed to users:
// the metered surface is user-initiated agentic work (extraction, matching).
// ---------------------------------------------------------------------------
export const llmUsage = pgTable(
  "llm_usage",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").references(() => contributors.id, {
      onDelete: "set null",
    }),
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, {
      onDelete: "set null",
    }),
    // Which agent made the call (extractor, matcher, steward, curator,
    // contribution_reviewer, dispute_arbitrator, audit, ...) — set by the
    // agent's entry point via the usage context.
    agent: text("agent").notNull().default("unknown"),
    model: text("model").notNull(),
    // Which backend served the call: anthropic | openai | openrouter (see
    // src/llm/providers/routing.ts). Defaults to anthropic so rows written
    // before multi-provider support keep their true provider. Non-token
    // spend (docs/mathematics.md §6.3) meters here too — provider `lean`,
    // `elicit`, `pangram`, `anthropic_code_execution`, or `anthropic_web_search`, model carrying the pinned
    // identity (`lean-checker/<pin_id>`, `elicit/search_papers`) — so every
    // escrow, budget-job, and cost-estimate query that sums cost_micro_usd
    // sees real money the token columns cannot.
    provider: text("provider").notNull().default("anthropic"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
    // Derived cost in micro-USD (1e-6 USD) from src/llm/pricing.ts at insert
    // time, so historical rows keep the price that was in effect when the
    // tokens were spent.
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    // External (non-token) usage, §6.3: how much of what was consumed —
    // checker wall milliseconds, Elicit calls, container seconds — with the
    // unit named so a per-provider cost query can be re-derived from units
    // if a price changes. NULL on ordinary token rows.
    externalUnits: numeric("external_units"),
    externalUnitKind: text("external_unit_kind"),
    jobId: uuid("job_id"),
    // The claim whose stewardship this call served (#217): makes per-claim
    // cost a query instead of unrecoverable — the marginal-cost half of the
    // allocation estimate. Plain uuid (like jobId): metering must stay a
    // cheap, unconditional insert.
    claimId: uuid("claim_id"),
    // The agent run this call belongs to (#334 L0): joins a usage row to its
    // agent_runs row, making per-run cost exact instead of approximated by
    // per-claim grouping (cost-estimate-service). Plain uuid, no FK, for the
    // same reason as jobId/claimId: metering stays a cheap, unconditional
    // insert, and a run row written fire-and-forget may not exist yet.
    runId: uuid("run_id"),
    // The ledger row whose run made the call: what a run still going has
    // spent of the money held for it (regrant-service.ts,
    // runningMeteredSql). Plain uuid, no FK, like jobId. NULL outside a
    // ledger run and on rows from before the column.
    actionId: uuid("action_id"),
    requestId: text("request_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request the call was made for (src/labels.ts).
    // A usage row holds counts and cost, never content, but it says that a
    // run happened, on which claim and for whom.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_llm_usage_user_time").on(table.userId, table.createdAt),
    index("idx_llm_usage_key_time").on(table.apiKeyId, table.createdAt),
    index("idx_llm_usage_time").on(table.createdAt),
    index("idx_llm_usage_claim").on(table.claimId),
    // Budget pacing sums a job's metered cost on every check — the hottest
    // read of the highest-volume table; it must not seq-scan.
    // With the cost, so a job's metered total (every report of a mandate's
    // spend, grantEscrowBreakdown) is read from the index alone.
    index("idx_llm_usage_job").on(table.jobId, table.costMicroUsd),
    index("idx_llm_usage_run").on(table.runId),
    // What a ledger row's run has metered since it started (runningMeteredSql).
    index("idx_llm_usage_action")
      .on(table.actionId, table.createdAt)
      .where(sql`action_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// agent_runs / agent_steps
//
// The trace substrate (#334 L0, from #274): one agent_runs row per agent
// invocation (opened by withAgent in src/llm/usage-context.ts), and one
// agent_steps row per turn of the tool-use loop — the full transcript that
// previously died with the process. Domain artifacts (assessments.
// reasoning_trace, audit_log) remain the summaries; these tables are the raw
// material under them, for eval consumption, debugging, and — later — the
// production monitors.
//
// Deliberately span-shaped (run → ordered steps with timestamps) so an
// OTel/Langfuse exporter stays an adapter, never a migration (#334 §II.7).
//
// Writes are fire-and-forget from the hot path by default (like llm_usage):
// tracing does not fail or slow an agent run, so there are no FKs to domain
// tables and consumers must tolerate a run row without steps or an
// unfinished run (finished_at NULL after a crash). A run whose every step
// was written is sealed (log_hash, sealed_at), which is how a reader tells
// a whole log from a partial one; RUN_LOG_MODE=record makes the run wait on
// that seal (#552). Retention is the operator's policy knob:
// traces are large, TRACE_LEVEL=off disables writes entirely (the production
// default until a retention job exists), and rows are safe to prune by
// started_at — nothing joins to them by FK except agent_steps, which cascades.
// ---------------------------------------------------------------------------
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Which agent ran: steward | curator | matcher | extractor | judge | ...
    // — same vocabulary as llm_usage.agent.
    agent: text("agent").notNull(),
    // Attribution snapshot of the usage context at open time (plain uuids, no
    // FKs — same reasoning as llm_usage).
    userId: uuid("user_id"),
    jobId: uuid("job_id"),
    claimId: uuid("claim_id"),
    requestId: text("request_id"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // 'ok' | 'error'; NULL while running (or forever, if the process died).
    outcome: text("outcome"),
    error: text("error"),
    // Step count at finish — a cheap completeness check against agent_steps
    // (fire-and-forget step inserts can individually fail).
    steps: integer("steps").notNull().default(0),
    // The skills the run had in hand (skill names): those in its prompt when
    // it opened (usually none) and each it loaded with load_skill, updated
    // at every load; NULL for runs that never opened a skills list.
    skills: text("skills").array(),
    // Whether the run wrote to the graph (db/graph-writes.ts), set on its
    // first graph write. A run that did is kept for good; the retention
    // sweep (workers/trace-retention.ts) expires only the others.
    wroteToGraph: boolean("wrote_to_graph").notNull().default(false),
    // The commit the code that ran was built from (config.gitSha); NULL for
    // runs before it was recorded and for local runs.
    commitSha: text("commit_sha"),
    // Why the run's transcript is private (llm/run-visibility.ts): its
    // agent's inputs are not public by construction, or it called a tool
    // that reads private data or that no one has classified. Empty = public.
    // A reason is only ever added while the run is live; nothing removes one
    // except a release that names it (a grant conversation that has closed).
    privateReasons: text("private_reasons").array().notNull().default(sql`'{}'::text[]`),
    // The seal (#552; services/run-log.ts): the hash the run's chain of
    // steps reached, and when the run closed with every step written. NULL
    // on a run still open, on one that lost a step, and on runs from before
    // steps were chained. A sealed run's log can be checked against log_hash.
    logHash: text("log_hash"),
    sealedAt: timestamp("sealed_at", { withTimezone: true }),
    // How much work the run was, counted from its own tool calls as they
    // ran and written when it closed (services/run-work.ts):
    // the budget it was given and what it had spent of it, the documents it
    // opened, its web searches and its petitions for more. Counts, not
    // content, so a judgment can say how much stands behind it without a
    // reader opening the steps. NULL on a run from before the column and on
    // one still open.
    work: jsonb("work"),
    // The label the run wrote at (src/labels.ts): every labelled row it
    // wrote carries the same one, and so does its prompt step's setup.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_agent_runs_agent_time").on(table.agent, table.startedAt),
    // The retention sweep reads only the runs it may expire.
    index("idx_agent_runs_expirable")
      .on(table.startedAt)
      .where(sql`wrote_to_graph = false`),
    index("idx_agent_runs_claim").on(table.claimId),
    // A job's runs, and one agent's latest under it (a mandate's Grantmaker
    // sittings), newest first.
    index("idx_agent_runs_job").on(table.jobId, table.agent, table.startedAt),
  ]
);

export const agentSteps = pgTable(
  "agent_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    // Client-side sequence within the run (0-based). Unique within a run
    // for chained steps (the partial index below); steps recorded before
    // the chain were not held to that.
    seq: integer("seq").notNull(),
    // 'assistant' (one model turn: stop reason + full content blocks) or
    // 'tool_results' (the executed tools of that turn: name, input, output).
    kind: text("kind").notNull(),
    content: jsonb("content").notNull(),
    // The hash chain (#552; services/run-log.ts): the hash of the step
    // before this one (the run's genesis hash for step 0), and this step's
    // own, taken over prev_hash, seq, kind and the content as stored. NULL
    // on steps recorded before the chain.
    prevHash: text("prev_hash"),
    hash: text("hash"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run the step belongs to (src/labels.ts), taken from
    // the run when it opened and not from whatever is in the air when the
    // queued write lands (services/trace-service.ts). The hash chain covers
    // prev_hash, seq, kind and content, not this column: the label a run
    // worked at is under the chain in its prompt step's setup.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_agent_steps_run").on(table.runId, table.seq),
    uniqueIndex("uq_agent_steps_chained")
      .on(table.runId, table.seq)
      .where(sql`hash IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// setup_parts — the versioned parts of agent runs' setups (#552 groundwork)
//
// One row per distinct text of a setup part: the constitution, a role prompt
// (system block with the constitution and date removed), a tool descriptor.
// Identity is (kind, name, hash); `version` numbers the texts of one
// (kind, name) in order of first sighting and never changes. A run's prompt
// step records which parts it ran under (services/setup-service.ts).
// `public` marks text the API may serve: the constitution and role prompts
// that match the repository's code; other parts are served by hash only.
// ---------------------------------------------------------------------------
export const setupParts = pgTable(
  "setup_parts",
  {
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    hash: text("hash").notNull(),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    public: boolean("public").notNull().default(false),
    sourcePath: text("source_path"),
    firstSeenCommit: text("first_seen_commit"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run that first stored this text (src/labels.ts). A
    // part is stored once and shared by every run that used the same text,
    // so this is the label of the first sighting and stays that way.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.name, table.hash] }),
    uniqueIndex("uq_setup_parts_version").on(table.kind, table.name, table.version),
    check("ck_setup_parts_kind", sql`${table.kind} IN ('constitution', 'role', 'tool')`),
  ]
);

// ---------------------------------------------------------------------------
// enqueue_events
//
// Orchestration telemetry (#334 L0, #217's fan-out half): one row per enqueue
// through the queue-service chokepoint — who (source agent run) caused what
// (target queue + trigger). This is the data that answers "when an agent of
// type Y runs in situation A, how many agents of type X does it enqueue",
// reconstructs propagation trees for cascade-stability analysis (#295's
// empirical R), and measures how much of a propagation storm the steward's
// pending-slot coalescing (#182) actually absorbs (`coalesced`).
//
// Source attribution rides in from the ambient usage context; a NULL
// source_agent means the enqueue came from a route/worker outside any agent
// run (e.g. ingestion intake). Writes are fire-and-forget (like llm_usage and
// the trace tables): telemetry never fails or slows an enqueue. Plain uuids,
// no FKs, safe to prune by created_at.
// ---------------------------------------------------------------------------
export const enqueueEvents = pgTable(
  "enqueue_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Target queue: steward | curator | contribution | arbitration | audit |
    // claim_pipeline | url_extraction.
    queue: text("queue").notNull(),
    // The message's situation taxonomy: StewardMessage.trigger,
    // curation request source, ArbitrationMessage.trigger, AuditMessage.
    // auditType. NULL for queues whose messages carry no trigger.
    trigger: text("trigger"),
    // Target-side attribution, when the message names one.
    claimId: uuid("claim_id"),
    jobId: uuid("job_id"),
    contributionId: uuid("contribution_id"),
    // Source-side attribution, snapshotted from the usage context: which
    // agent run did the enqueuing (join agent_runs via source_run_id for the
    // full causal lineage), and which claim's work it was doing.
    sourceAgent: text("source_agent"),
    sourceRunId: uuid("source_run_id"),
    sourceClaimId: uuid("source_claim_id"),
    // Steward lane only: true when the enqueue APPENDED to an existing
    // pending slot (absorbed by #182's coalescing), false when it created
    // the slot. NULL for the other queues, which have no slots.
    coalesced: boolean("coalesced"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request that enqueued (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_enqueue_events_queue_time").on(table.queue, table.createdAt),
    index("idx_enqueue_events_source_run").on(table.sourceRunId),
    index("idx_enqueue_events_claim").on(table.claimId),
  ]
);

// ---------------------------------------------------------------------------
// queue_depth_snapshots
//
// Periodic depth samples (#217): the steward lane by state plus the open
// action ledger, persisted so fan-out spikes and silent pile-ups are visible
// over time instead of only at the moment someone hits GET /queue. Written by
// the queue-depth sampler worker on a period key, so concurrent instances
// record each period at most once. Safe to prune by created_at.
// ---------------------------------------------------------------------------
export const queueDepthSnapshots = pgTable(
  "queue_depth_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // '<unix period number>' for the sampling interval in effect; UNIQUE so
    // one row per period across processes (losers' inserts no-op).
    periodKey: text("period_key").unique(),
    // Extracted for cheap charting; the full detail rides in `detail`.
    stewardPending: integer("steward_pending").notNull().default(0),
    detail: jsonb("detail").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_queue_depth_snapshots_time").on(table.createdAt)]
);

// ---------------------------------------------------------------------------
// eval_runs
//
// The eval-run registry (#334 L1): scorecard history as a table, so "how did
// this metric move across the last N runs" is a query instead of file
// archaeology. Written by corpus:score alongside its file artifacts; read by
// corpus:runs and corpus:compare (db:<id> refs). In the corpus database this
// table is deliberately EXCLUDED from corpus:reset's truncate list — the
// graph is disposable, the history of measurements of it is not. The
// committed corpus/scorecards/ files remain the cross-machine record;
// this is the queryable local one, and the seam the noise-band compare
// machinery (#334 L2) will read.
// ---------------------------------------------------------------------------
export const evalRuns = pgTable(
  "eval_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cluster: text("cluster").notNull(),
    // What produced this row: 'score' today; 'corpus_run', 'model_swap',
    // 'golden' etc. as the harness grows.
    kind: text("kind").notNull().default("score"),
    // The run's configuration fingerprint (pipelineEpoch, git commit, agent +
    // judge models) — comparisons only mean something within a fingerprint.
    config: jsonb("config").notNull(),
    // The full scorecard JSON, null if the run was registered but not scored.
    scorecard: jsonb("scorecard"),
    // Where the file artifacts (report.md, trace.jsonl, scorecard.md) live.
    runDir: text("run_dir"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_eval_runs_cluster_time").on(table.cluster, table.createdAt)]
);

// ---------------------------------------------------------------------------
// claim_predictions (#334 S6, from #296)
//
// A prediction is an ordinary claim with a lifecycle the rest of the graph
// lacks: it RESOLVES, and reality — not a judge, not consensus — grades the
// credence the Steward assigned. This is the one objective calibration
// handle the project has, so predictions carry, one row per claim, what
// makes them resolvable: the criterion, the date by which the world settles
// it, and the source of truth that settles it. Credence is not frozen here;
// assessment history already keeps every verdict with its timestamp, and the
// scorer reads the last credence stated before resolution (scripts/corpus/
// prediction-score.ts) — the contemporaneous belief, never a later revision.
// A market or community probability captured at seeding is the baseline the
// Minerval-vs-crowd comparative needs. A resolved row keeps its outcome and a
// note on how it was settled; scoring only ever reads resolved rows.
// ---------------------------------------------------------------------------
export const claimPredictions = pgTable(
  "claim_predictions",
  {
    claimId: uuid("claim_id")
      .primaryKey()
      .references(() => claims.id, { onDelete: "cascade" }),
    // The fixture entry this row was seeded from (corpus/predictions/), so
    // seeding is idempotent and a resolution can name the question by id.
    // Null for predictions that arrive by other paths.
    fixtureId: text("fixture_id"),
    resolutionCriterion: text("resolution_criterion").notNull(),
    // The date by which the outcome is knowable; the scorer uses it (or the
    // earlier actual resolution) as the cutoff for the credence it grades.
    resolutionDate: date("resolution_date").notNull(),
    operationalization: text("operationalization").notNull(),
    domain: text("domain"),
    baselineProbability: real("baseline_probability"),
    baselineSource: text("baseline_source"),
    baselineAt: timestamp("baseline_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // true = the claim as stated came true; false = it did not. Null = open.
    outcome: boolean("outcome"),
    resolutionNote: text("resolution_note"),
    resolvedBy: text("resolved_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of whatever seeded the prediction (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_claim_predictions_fixture").on(table.fixtureId),
    index("idx_claim_predictions_due").on(table.resolutionDate),
  ]
);

// ---------------------------------------------------------------------------
// owl_ledger
//
// The one spendable balance: owls, the platform's unit of account (1 owl =
// OWL_PRICE_MICRO_USD of face value, ~$4 ≈ one claim assessment). Every earn
// and every spend is an explicit signed row in face-value micro-USD, and
// balance = SUM(amount_micro_usd) — no derived drawdown against llm_usage
// (which remains internal cost observability, not the bill). Positive rows:
// purchases (Stripe packs), signup/monthly free grants, contribution awards,
// escrow refunds. Negative rows: flat-price charges, escrow holds, clawbacks.
//
// idempotencyKey is UNIQUE so every grant path is safely re-runnable: Stripe
// webhook retries ("stripe:<session_id>"), the one-time signup grant
// ("signup:<user_id>"), and the monthly trickle ("monthly:<user_id>:<YYYY-MM>")
// each credit exactly once.
//
// claimId / contributionId / jobId attribute the row for the account-page
// history ("1 owl — assessment of claim X"); they never affect the balance.
// jobId points at the budgeted-jobs entity (escrow holds/refunds) and is a
// plain uuid until that table lands.
// ---------------------------------------------------------------------------
export const owlLedger = pgTable(
  "owl_ledger",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // Signed face value in micro-USD (1e-6 USD), matching
    // llm_usage.cost_micro_usd so cost/price arithmetic never converts units.
    amountMicroUsd: bigint("amount_micro_usd", { mode: "number" }).notNull(),
    // purchase | signup_grant | monthly_grant | contribution_award | charge |
    // refund | escrow_hold | escrow_refund | admin_adjust | owl_created
    // (OWL_REASONS in src/services/owl-ledger-service.ts has them all)
    reason: text("reason").notNull().default("purchase"),
    // For charges/refunds: the priced operation (claim_proposal,
    // source_ingest, extension_analysis, …) — see src/services/owl.ts.
    op: text("op"),
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "set null",
    }),
    contributionId: uuid("contribution_id").references(() => contributions.id, {
      onDelete: "set null",
    }),
    jobId: uuid("job_id"),
    idempotencyKey: text("idempotency_key").unique(),
    stripeEventId: text("stripe_event_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_owl_ledger_user_time").on(table.userId, table.createdAt),
    index("idx_owl_ledger_contribution").on(table.contributionId),
    // A job's escrow holds: its backers, on every mandate list row and page.
    index("idx_owl_ledger_job").on(table.jobId, table.reason).where(sql`job_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// support_acts: what a supporter did to an account (docs/support.md)
//
// Append-only, one row per act, each with the reason the supporter gave.
// The account it concerns reads every row about it (GET /users/me/support-acts),
// and the public record of support (GET /support/record) counts them without
// names. actor_id is the supporter; null when the operator key acted (`via`
// says which). owls_micro_usd is what the act returned to the account's
// balance: a correction's refund, a released job's escrow, a purchase
// credited. ledger_entry_id is the entry a correction wrote and
// corrects_entry_id the entry it corrects, which is what holds the
// refunds-only rule: a correction is never free-standing. made_through is
// how a supporter's act was made: at the desk ('page'), or by an agent
// holding the supporter's credential ('api_key', 'mcp_client', 'assistant');
// null for the operator key's.
// ---------------------------------------------------------------------------
export const supportActs = pgTable(
  "support_acts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references((): AnyPgColumn => contributors.id),
    via: text("via").notNull().default("supporter"),
    madeThrough: text("made_through"),
    act: text("act").notNull(),
    reason: text("reason").notNull(),
    owlsMicroUsd: bigint("owls_micro_usd", { mode: "number" }).notNull().default(0),
    ledgerEntryId: uuid("ledger_entry_id"),
    correctsEntryId: uuid("corrects_entry_id"),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    helpRequestId: uuid("help_request_id"),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("ck_support_acts_via", sql`${table.via} IN ('supporter', 'operator')`),
    check("ck_support_acts_actor", sql`(${table.actorId} IS NOT NULL) = (${table.via} = 'supporter')`),
    check("ck_support_acts_made_through", sql`(${table.madeThrough} IS NOT NULL) = (${table.via} = 'supporter')`),
    check(
      "ck_support_acts_made_through_kind",
      sql`${table.madeThrough} IS NULL OR ${table.madeThrough} IN ('page', 'api_key', 'mcp_client', 'assistant')`
    ),
    check("ck_support_acts_reason", sql`length(btrim(${table.reason})) > 0`),
    check("ck_support_acts_owls", sql`${table.owlsMicroUsd} >= 0`),
    index("idx_support_acts_account").on(table.accountId, table.createdAt),
    index("idx_support_acts_actor").on(table.actorId, table.createdAt),
    index("idx_support_acts_corrects").on(table.correctsEntryId).where(sql`corrects_entry_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// checkout_sessions: the Stripe Checkout sessions this deployment started
//
// Written when POST /billing/checkout creates one, so a supporter can see a
// purchase that was paid and never credited: a session here with no
// `stripe:<id>` row in owl_ledger. Stripe is still the record of payment;
// retrying a fulfilment asks Stripe whether the session was paid.
// ---------------------------------------------------------------------------
export const checkoutSessions = pgTable(
  "checkout_sessions",
  {
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    owls: integer("owls").notNull(),
    priceCents: integer("price_cents").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("idx_checkout_sessions_user").on(table.userId, table.createdAt)]
);

// ---------------------------------------------------------------------------
// help_requests: a person asking the deployment's supporters for help
//
// Started from /account, optionally about one item of the account's (an
// owl entry, an order, a job, a mandate, a purchase, a key, a conversation).
// shares_content is the person's leave for a supporter to read what that
// item quotes of what they wrote (an Assistant or granting conversation);
// without it, and once the request is closed, a supporter sees the item's
// facts and none of its words.
//
// handed_over_at marks a request passed to a person on the support team
// (by an agent working the queue, or by a supporter), with the note saying
// why; a reply from support at the desk clears it.
// ---------------------------------------------------------------------------
export const helpRequests = pgTable(
  "help_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind"),
    subjectId: text("subject_id"),
    sharesContent: boolean("shares_content").notNull().default(false),
    status: text("status").notNull().default("open"),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedBy: uuid("closed_by").references((): AnyPgColumn => contributors.id),
    handedOverAt: timestamp("handed_over_at", { withTimezone: true }),
    handedOverBy: uuid("handed_over_by").references((): AnyPgColumn => contributors.id),
    handoverNote: text("handover_note"),
  },
  (table) => [
    check("ck_help_requests_handover", sql`(${table.handedOverAt} IS NULL) = (${table.handoverNote} IS NULL)`),
    check("ck_help_requests_status", sql`${table.status} IN ('open', 'closed')`),
    check("ck_help_requests_closed", sql`(${table.status} = 'closed') = (${table.closedAt} IS NOT NULL)`),
    check("ck_help_requests_subject", sql`(${table.subjectKind} IS NULL) = (${table.subjectId} IS NULL)`),
    index("idx_help_requests_account").on(table.accountId, table.openedAt),
    index("idx_help_requests_open").on(table.openedAt).where(sql`status = 'open'`),
  ]
);

export const helpRequestMessages = pgTable(
  "help_request_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    helpRequestId: uuid("help_request_id")
      .notNull()
      .references(() => helpRequests.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    fromSupport: boolean("from_support").notNull().default(false),
    /** How it was written: in a page, or by an agent through a credential (support_acts.made_through). */
    madeThrough: text("made_through").notNull().default("page"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("idx_help_request_messages_request").on(table.helpRequestId, table.createdAt),
    check(
      "ck_help_request_messages_made_through",
      sql`${table.madeThrough} IN ('page', 'api_key', 'mcp_client', 'assistant')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// usage_reports: what this deployment reports of its own owl spend
//
// A members-only deployment on the metered price reports, for each closed
// UTC day, the owls its runs spent: one total and nothing else
// (docs/usage-report.md; src/services/usage-report-service.ts). A row is
// one report. `body` is the report exactly as it is sent, character for
// character, written when the report is prepared and never changed, so an
// administrator can read before sending what will leave, and afterwards
// what left. It is text and not jsonb for that reason: jsonb would reorder
// it.
//
// A period's report is not rewritten. If a later count of the same day
// differs, the correction is a new row with the next `revision`, and both
// are sent. `deployment_id` is minted with the first report and repeated on
// every one, so that two deployments reporting under one account are told
// apart.
//
// The sending columns are the only ones that change: when the public graph
// acknowledged the report (`sent_at`, `sent_via` 'online', `receipt`), or
// when it was written to a file to be handed over (`sent_via` 'file',
// `receipt` holding the file's name), and the last failed attempt. Empty
// on the public graph, which reports to no one.
//
// The table carries no label. A report is a day, a total and identifiers,
// taken over runs at every label, and it is made to leave the deployment:
// nothing in it is a run's or a person's words.
// ---------------------------------------------------------------------------
export const usageReports = pgTable(
  "usage_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    deploymentId: uuid("deployment_id").notNull(),
    // The UTC day the report is of.
    period: date("period").notNull(),
    // 0 for the day's first report; each correction takes the next number.
    revision: integer("revision").notNull().default(0),
    body: text("body").notNull(),
    // sha256 of `body`, hex.
    bodyHash: text("body_hash").notNull(),
    // The total the body states, in millionths of an owl, kept beside it so
    // that a recount can be compared without parsing the body.
    spentMicroOwls: bigint("spent_micro_owls", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    // 'online' | 'file'; null until sent.
    sentVia: text("sent_via"),
    receipt: jsonb("receipt"),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
  },
  (table) => [
    uniqueIndex("uq_usage_reports_period_revision").on(table.period, table.revision),
    index("idx_usage_reports_unsent").on(table.period).where(sql`${table.sentAt} IS NULL`),
  ]
);

// ---------------------------------------------------------------------------
// usage_reports_received: what other deployments reported to this one
//
// The receiving side of the same report (POST /usage-reports): a private
// deployment sends its report privately to Minerval's server under the
// organization's account, and it is recorded here against that account
// alone, as it was sent. Only that organization's admins read them back
// (GET /organizations/:id/usage-reports), seeing what its deployments'
// Budget pages already show as sent.
// Nothing reads these rows to bill yet. One row per account, deployment,
// period and revision: the same report sent again is recognized by its
// hash and changes nothing, and a different report for a period already
// reported is refused unless it is the next revision. Empty on a
// deployment nobody reports to.
//
// No label here either: the same day, total and identifiers, held against
// the account that sent them, as the owl ledger holds an account's money.
// ---------------------------------------------------------------------------
export const usageReportsReceived = pgTable(
  "usage_reports_received",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    deploymentId: uuid("deployment_id").notNull(),
    period: date("period").notNull(),
    revision: integer("revision").notNull().default(0),
    // The report as received, in canonical form (keys sorted, no spaces),
    // which is the form a deployment sends it in.
    body: text("body").notNull(),
    bodyHash: text("body_hash").notNull(),
    // The total the body states, in millionths of an owl.
    spentMicroOwls: bigint("spent_micro_owls", { mode: "number" }).notNull(),
    // How it came (docs/organizations.md, "Billing"): 'signed' by a connected
    // deployment (connected_deployment_id names it), 'uploaded' by an admin of
    // the organization (uploaded_by names them), or 'account_key'.
    receivedVia: text("received_via").notNull().default("account_key"),
    connectedDeploymentId: uuid("connected_deployment_id"),
    uploadedBy: uuid("uploaded_by"),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_usage_reports_received").on(
      table.accountId,
      table.deploymentId,
      table.period,
      table.revision
    ),
  ]
);

// ---------------------------------------------------------------------------
// assessment_orders
//
// A user's purchase of one Steward assessment of one claim — the demand side
// of the owl economy. Orders run on the EXPRESS lane: dispatched ahead of the
// background importance-ordered drain (a purchase doesn't queue), with the
// run's spend attributed to the ordering user via the usage context.
//
// Charge-at-start: the order is created UNCHARGED (chargeEntryId null) and
// the owl is debited by the dispatcher at the moment the Steward run begins —
// so a pending order cancels free, and a user is never charged for work that
// hasn't started. A proposal-funded order (contributionId set) was already
// paid by the claim_proposal charge and is never charged again.
//
// Lifecycle: pending → running → done | failed (refunded if charged);
// pending → cancelled (free). A transient failure returns the order to
// pending WITH its charge intact, so the retry doesn't double-charge.
// ---------------------------------------------------------------------------
export const assessmentOrders = pgTable(
  "assessment_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // Set when this order was funded by an accepted claim proposal's charge.
    contributionId: uuid("contribution_id").references(() => contributions.id, {
      onDelete: "set null",
    }),
    priceMicroUsd: bigint("price_micro_usd", { mode: "number" }).notNull(),
    // The owl_ledger debit that paid for this order; null until charged.
    chargeEntryId: uuid("charge_entry_id").references(() => owlLedger.id, {
      onDelete: "set null",
    }),
    // pending | running | done | cancelled | failed
    status: text("status").notNull().default("pending"),
    error: text("error"),
    // What the Steward pass concluded (llm/agents/pass-outcome.ts, #1027):
    // a new assessment, a logged decision that the one in force stands, a
    // pause, or no conclusion. Null until the pass ends, and for orders that
    // ended before it was kept.
    outcome: jsonb("outcome"),
    // The label of the request or run that placed the order (src/labels.ts);
    // the Steward pass the order buys runs at it.
    sensitivityLabel: sensitivityLabelColumn(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    // The express drain: oldest pending first. Partial index = just the lane.
    index("idx_orders_pending")
      .on(table.createdAt)
      .where(sql`status = 'pending'`),
    index("idx_orders_user_time").on(table.userId, table.createdAt),
    index("idx_orders_claim").on(table.claimId),
    // One OPEN order per user per claim and label, enforced: two racing
    // clicks (or a network retry) must join one order, not charge twice. An
    // order is for a pass at its label (src/labels.ts), so one person may
    // have one open at each label they may start work at.
    uniqueIndex("uq_orders_open_per_claim")
      .on(table.userId, table.claimId, table.sensitivityLabel)
      .where(sql`status IN ('pending', 'running')`),
  ]
);

// ---------------------------------------------------------------------------
// actions — the action ledger, the mechanical contract of the allocation
// engine.
//
// One row per potential action the graph could take. Rows that are
// ALTERNATIVE ways of doing the same thing (assess this claim with the
// standard model vs. the strong model vs., later, with more effort or
// research tools) share an exclusion_group: at most one sibling ever
// runs. This table directly and mechanically governs execution — the
// executors are dumb loops over covered rows, and every judgment (what
// is valuable, which variant, how much to back) lives upstream in
// mandate_valuations and action_allocations.
// ---------------------------------------------------------------------------

export const actions = pgTable(
  "actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // assess | reassess | ingest | grant_planning (a registry, extensible)
    kind: text("kind").notNull(),
    // Siblings sharing this key are mutually exclusive alternatives,
    // e.g. 'assess:<claim_id>' or 'ingest:<url>'.
    exclusionGroup: text("exclusion_group").notNull(),
    // The way of doing it: standard | strong (| strong+elicit, ...).
    variant: text("variant").notNull().default("standard"),
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "cascade",
    }),
    // Non-claim targets: a source URL, a grant id.
    targetRef: text("target_ref"),
    // Human description for surfaces (never a bare id).
    label: text("label").notNull(),
    // Shared, objective expected cost (refreshed from cost estimates).
    costEstMicroUsd: bigint("cost_est_micro_usd", { mode: "number" })
      .notNull(),
    // open | running | done | superseded | cancelled
    status: text("status").notNull().default("open"),
    meteredCostMicroUsd: bigint("metered_cost_micro_usd", { mode: "number" }),
    // What came of the run, beside what it spent (§VI.3, #1027): for a
    // Steward pass, what it concluded (llm/agents/pass-outcome.ts). Null for
    // kinds that do not report one yet.
    outcome: jsonb("outcome"),
    // The budget job the run's llm_usage metering was attributed to (the
    // largest funder's job), stamped at completion. Lets escrow accounting
    // subtract ledger-consumed metering from a job's llm_usage total so a
    // self-funded run is never counted twice.
    meteredJobId: uuid("metered_job_id"),
    // The label of the work that opened this row (src/labels.ts), which the
    // run that executes it works at. Not `label`, which is the display name
    // above. A row is reused for the next piece of work on its group: while
    // it is open or running it keeps its label, and a finished row that is
    // opened again takes the label of the work that reopens it
    // (LABEL_ON_REOPEN_SQL in services/action-service.ts).
    sensitivityLabel: sensitivityLabelColumn(),
    // The wait of a row whose last attempt a platform fault stopped (#971;
    // services/deployment-fault.ts): the fault's public class
    // (credits_fault | credentials_fault | provider_unavailable), when the
    // row first failed on it, how many attempts it has stopped in a row,
    // and when the executors may pick the row again. Set by releaseAction,
    // cleared when the row leaves open/running (trigger
    // actions_clear_fault, so no closing statement can forget to). All null
    // or zero on a row that is not waiting on a fault.
    faultReason: text("fault_reason"),
    faultSince: timestamp("fault_since", { withTimezone: true }),
    faultAttempts: integer("fault_attempts").notNull().default(0),
    retryAfter: timestamp("retry_after", { withTimezone: true }),
    // When the run now holding the row claimed it (claimAction). A row is
    // reused for each pass on its group and updated_at moves during a run,
    // so this is what tells this run's metered calls from an earlier one's.
    runStartedAt: timestamp("run_started_at", { withTimezone: true }),
    // Why a cancelled row was cancelled, in words its payer can read (a
    // fetch the site refused, a document too long to read), written with
    // the cancel by cancelActionGroup (#1045). Never a provider's or the
    // database's own text: it is on the public ledger. Cleared when the row
    // leaves cancelled (trigger actions_clear_closed_reason). Null on a row
    // cancelled by a path that gives no reason.
    closedReason: text("closed_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_actions_group_variant").on(
      table.exclusionGroup,
      table.variant
    ),
    index("idx_actions_status_kind").on(table.status, table.kind),
    index("idx_actions_claim").on(table.claimId),
    index("idx_actions_metered_job").on(table.meteredJobId),
  ]
);

export type Action = typeof actions.$inferSelect;

// ---------------------------------------------------------------------------
// deployment_faults — a fault the operator must fix, while it lasts (#971).
//
// One open row per (class, provider): a provider that refuses calls because
// the deployment's account is out of credits, or rejects its key
// (services/deployment-fault-service.ts). Every failure of that class
// collapses onto the open row, so a fault that fails a thousand calls is one
// record, one report to maintainers, and one line on /monitors. The row
// closes when the provider serves a call again after a quiet spell. The raw
// provider text is kept here for maintainers and is never served publicly;
// public surfaces show the class.
// ---------------------------------------------------------------------------

export const deploymentFaults = pgTable(
  "deployment_faults",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // credits_fault | credentials_fault
    reason: text("reason").notNull(),
    // anthropic | openai | openrouter | endpoint:<name> | embeddings | unknown
    provider: text("provider").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    occurrences: integer("occurrences").notNull().default(1),
    // The provider's own words on the latest failure. Service-only.
    lastError: text("last_error"),
    // When maintainers were told (the agents' report channel, #366).
    reportedAt: timestamp("reported_at", { withTimezone: true }),
    clearedAt: timestamp("cleared_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("uq_deployment_faults_open")
      .on(table.reason, table.provider)
      .where(sql`${table.clearedAt} IS NULL`),
    index("idx_deployment_faults_first_seen").on(table.firstSeenAt),
  ]
);

// ---------------------------------------------------------------------------
// mandate_valuations — each mandate's own opinions, sparse.
//
// A mandate values only the actions it knows and cares about, by its own
// definition of importance (the AI Math mandate holds no opinion on a
// politics claim). Values are written by the mandate's valuer: a formula
// (the General mandate's allocation policy, run in bulk), a scoped
// formula, or its Grantmaker's judgment. Value is perspectival and lives
// here; cost is shared and lives on the action row.
// ---------------------------------------------------------------------------

export const mandateValuations = pgTable(
  "mandate_valuations",
  {
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    actionId: uuid("action_id")
      .notNull()
      .references(() => actions.id, { onDelete: "cascade" }),
    valueEst: real("value_est").notNull(),
    rationale: text("rationale"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the work that wrote the valuation and its rationale
    // (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.grantId, table.actionId] }),
    index("idx_mandate_valuations_action").on(table.actionId),
  ]
);

// ---------------------------------------------------------------------------
// action_allocations — money placed on actions; the engine's only input.
//
// An allocation targets an exclusion GROUP ("get this claim assessed"),
// optionally pinned to one variant row ("...with the strong model"). An
// unpinned allocation counts toward every sibling's coverage and is
// consumed by whichever wins; a pinned allocation counts only toward its
// variant and is RELEASED back to its funder if a sibling wins instead
// (a vote for a losing way of doing it is returned, not spent). An
// action runs exactly when its coverage (pinned + unpinned unspent
// allocations) meets its expected cost; the metered cost of the run is
// split across the covering allocations pro rata.
// ---------------------------------------------------------------------------
export const actionAllocations = pgTable(
  "action_allocations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    exclusionGroup: text("exclusion_group").notNull(),
    // Pinned variant; NULL = any variant in the group.
    actionId: uuid("action_id").references(() => actions.id, {
      onDelete: "cascade",
    }),
    // Denormalized convenience for claim-scoped queries.
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "cascade",
    }),
    // The funder: exactly one of a mandate or a person directly.
    grantId: uuid("grant_id").references(() => grants.id, {
      onDelete: "cascade",
    }),
    userId: uuid("user_id").references(() => contributors.id, {
      onDelete: "cascade",
    }),
    amountMicroUsd: bigint("amount_micro_usd", { mode: "number" }).notNull(),
    // The funder's consumed share of runs this allocation helped cover.
    spentMicroUsd: bigint("spent_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    // Set when a losing sibling's pinned allocation was returned.
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // A COMMISSION (commission-service.ts) is an allocation that pays for a
    // run whole: its amount is the run's budget, chosen by whoever paid, and
    // the row runs as soon as it has one. These say who commissioned it (an
    // agent role, or 'person'), the brief the run's agent reads, the reason
    // for the public record, and the run that paid when an agent spent from
    // its own budget (the chain a petition is routed along). NULL on the
    // allocator's increments.
    commissionedBy: text("commissioned_by"),
    brief: text("brief"),
    reason: text("reason"),
    parentActionId: uuid("parent_action_id").references((): AnyPgColumn => actions.id, {
      onDelete: "set null",
    }),
    // The lookout whose budget it is, or that placed it. NULL for
    // everything else.
    lookoutId: uuid("lookout_id").references((): AnyPgColumn => lookouts.id, {
      onDelete: "set null",
    }),
    // The node fund this money was drawn from (node-fund-service.ts): the
    // fund's group. What a run it paid for leaves unspent goes back to that
    // fund rather than to the funders, since keeping or refunding it is the
    // node's Steward's decision. Carried down a chain of runs, so research a
    // pass commissions with drawn money returns to the same fund. NULL for
    // everything else.
    fundGroup: text("fund_group"),
    // The label of the work that placed the money, which is the label its
    // brief and reason are read at (src/labels.ts). The money itself is
    // read and settled whole, whatever the label, through
    // minerval_whole.allocation_money (db/money.ts): what a run costs is
    // split across every allocation that covers it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_action_allocations_group").on(table.exclusionGroup),
    index("idx_action_allocations_parent").on(table.parentActionId),
    index("idx_action_allocations_claim").on(table.claimId),
    // A mandate's allocations, and those in a window (its operations view,
    // its pace).
    index("idx_action_allocations_grant").on(table.grantId, table.createdAt),
    index("idx_action_allocations_user").on(table.userId),
    // What a lookout's budget placed or holds (lookout-budget-service.ts).
    index("idx_action_allocations_lookout")
      .on(table.lookoutId, table.createdAt)
      .where(sql`lookout_id IS NOT NULL`),
    // The live money drawn from a fund or a lookout's budget and out with
    // runs (lookout-budget-service.ts, lookoutBudgetState).
    index("idx_action_allocations_fund_group")
      .on(table.fundGroup)
      .where(sql`fund_group IS NOT NULL AND released_at IS NULL`),
    // Exactly one funder, positive money, spend never past the amount —
    // the invariants the comments promise, enforced.
    check(
      "ck_action_allocations_one_funder",
      sql`(grant_id IS NULL) <> (user_id IS NULL)`
    ),
    check("ck_action_allocations_amount", sql`amount_micro_usd > 0`),
    check(
      "ck_action_allocations_spent",
      sql`spent_micro_usd >= 0 AND spent_micro_usd <= amount_micro_usd`
    ),
    // A mandate holds at most one LIVE placement per (group, pin): the
    // backstop under the allocators' advisory locks. Fully spent or
    // released rows are history and don't block re-funding a later pass.
    uniqueIndex("uq_action_allocations_live_placement")
      .on(
        table.grantId,
        table.exclusionGroup,
        sql`(COALESCE(${table.actionId}::text, ''))`,
        // Money a node's fund put on a row is its own placement, so what
        // the row leaves unspent can go back to the fund (fund_group).
        sql`(COALESCE(${table.fundGroup}, ''))`
      )
      .where(
        sql`released_at IS NULL AND grant_id IS NOT NULL AND spent_micro_usd < amount_micro_usd`
      ),
  ]
);


// ---------------------------------------------------------------------------
// budget_jobs
//
// An escrowed owl budget funding open-ended work — the entity behind every
// operation whose cost can't be a flat price: deep decomposition today,
// grantor agents later. Funding writes an owl_ledger escrow_hold (the owls
// leave the spendable balance immediately); real spend accrues against the
// budget via llm_usage rows attributed with job_id = this row's id; and on
// completion/cancellation the unspent remainder returns via escrow_refund.
//
// At the budget floor the job PAUSES (status 'paused_budget') with a
// checkpoint describing progress — it never silently dies mid-run — and a
// top-up (another escrow_hold) resumes it.
//
// Named budget_jobs because `jobs` is the ingestion-pipeline table.
// ---------------------------------------------------------------------------
export const budgetJobs = pgTable(
  "budget_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // deep_decomposition | (grantor_agent, …)
    kind: text("kind").notNull(),
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "set null",
    }),
    // Total escrowed (sum of holds), face-value micro-USD.
    budgetMicroUsd: bigint("budget_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    // running | paused_budget | completed | cancelled | failed
    status: text("status").notNull().default("running"),
    // Progress the job reports as it works and when it pauses — what the job
    // page renders ("assessed 7 of ~12, budget exhausted at claim X").
    checkpoint: jsonb("checkpoint"),
    error: text("error"),
    // The label of the request or run that funded this job (src/labels.ts).
    // The passes a deep-decomposition job pays for run at it.
    sensitivityLabel: sensitivityLabelColumn(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_budget_jobs_user_time").on(table.userId, table.createdAt),
    index("idx_budget_jobs_running")
      .on(table.updatedAt)
      .where(sql`status = 'running'`),
  ]
);

// ---------------------------------------------------------------------------
// grants
//
// A grantmaker's mandate: an escrowed owl budget (the budget_jobs row, kind
// 'grant') + a SCOPE (a claim's subtree and/or a topic query) + a POLICY for
// how to spend attention there + public attribution. Scales from a person
// with 20 owls ("keep my subdomain's cruxes fresh") to an institution
// funding a whole area through a grantor agent.
//
// Policies:
//   deepen   — steward the scope's pending/deferred claims, buying the depth
//              the background economics wouldn't (like deep_decomposition).
//   cover    — get every in-scope claim at least one assessment, breadth
//              first.
//   maintain — reassess in-scope claims whose assessment has gone stale.
//   agent    — a grantor agent surveys the scope and proposes an allocation
//              plan (stored on `plan`); the funder approves it before an owl
//              is spent, then execution is mechanical.
//
// Grant work runs on the grant's own budget (steward runs metered to the
// budget job) and records claim_stakes (source 'grant') for attribution and
// background-priority subsidy. Assessments produced under a grant carry
// funded_by_job_id — the §VI.3 disclosure that funding is visible, while the
// verdict's standards never change.
// ---------------------------------------------------------------------------
export const grants = pgTable(
  "grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    funderUserId: uuid("funder_user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    budgetJobId: uuid("budget_job_id")
      .notNull()
      .references(() => budgetJobs.id, { onDelete: "cascade" }),
    // The mandate's working title, shown ONLY on the funder's own dashboard.
    // Never rendered on claim surfaces: funding disclosures there describe
    // the arrangement ("a funded mandate"), not the party (§IV.5/§VI.3).
    name: text("name").notNull(),
    // Scope: a subtree root and/or a keyword query — at least one.
    scopeClaimId: uuid("scope_claim_id").references(() => claims.id, {
      onDelete: "set null",
    }),
    scopeQuery: text("scope_query"),
    // deepen | cover | maintain | agent
    policy: text("policy").notNull(),
    // planning | pending_approval | active | completed | cancelled
    // (budget pauses live on the budget job; the grant status is the
    // mandate's lifecycle).
    status: text("status").notNull().default("active"),
    // The grantor agent's proposed allocation (policy 'agent'):
    // [{claim_id, action: 'assess'|'deepen', rationale}], plus the agent's
    // overall strategy note. Executed in order once approved.
    plan: jsonb("plan"),
    planCursor: integer("plan_cursor").notNull().default(0),
    // The full Grantmaker-drafted mandate (title, objective, plan, quote,
    // notes) copied here at funding time — the public dashboard's text.
    // Agent-authored, never funder-authored.
    mandate: jsonb("mandate"),
    // Platform-run mandates (Minerval's own: Mathematics, AI Economics, …)
    // get pride of place on the public /mandates page.
    isPlatform: boolean("is_platform").notNull().default(false),
    // How fast the money may be committed (services/pace-service.ts):
    // {kind: 'as_needed'}, the escrow the only bound, or {kind: 'steady',
    // owls, period_hours}, at most that much allocated to runs in
    // any rolling window. Drafted with the funder and changed only with the funder.
    pace: jsonb("pace").notNull().default(sql`'{"kind":"as_needed"}'::jsonb`),
    // Owls only the Grantmaker may commit (set_reserve), with its reason:
    // money held back for the directions worth pursuing once the first
    // wave of work reports. Officers, lookouts and routine runs see it and
    // cannot draw on it.
    reserveMicroUsd: bigint("reserve_micro_usd", { mode: "number" }).notNull().default(0),
    reserveReason: text("reserve_reason"),
    // The Grantmaker's long-lived session (session-service.ts): where
    // escalations, funder notes and the check-ins it sets are delivered.
    // A mandate whose session has ended opens a fresh review pass.
    grantmakerSessionId: uuid("grantmaker_session_id"),
    // The mandate's own figures for pricing and pacing work: cost priors,
    // the re-check cadence, attempt bounds, sweep and scan settings
    // (services/allocation-policy-service.ts). Null = the shared defaults.
    // The General mandate's row governs the platform's own work. No agent
    // writes this column; scripts/seed-platform-mandates.ts is the one
    // writer. A row from before #855, when a Grantmaker tool set it, may
    // hold keys since removed, which the loader ignores.
    allocationPolicy: jsonb("allocation_policy"),
    // The Grantmaker's own working memory: a document it reads in full at
    // the start of every review pass and rewrites as it works — its map
    // of the territory, source backlog, strategy, open questions. Owned
    // entirely by the agent; a mandate-scale mission is impossible
    // without durable working state between passes.
    workspace: text("workspace"),
    // While a program officer (or the Grantmaker, deciding escalations) is
    // working this mandate's inbox: one at a time, so petitions that arrive
    // together are decided together, side by side. Expires on its own.
    officerLeaseUntil: timestamp("officer_lease_until", { withTimezone: true }),
    // How far the inbox collector (mandate-event-service.ts) has read the
    // graph for this mandate: events are what happened after this. Null
    // until the first scan, which starts from then rather than replaying
    // the mandate's history.
    eventsScannedAt: timestamp("events_scanned_at", { withTimezone: true }),
    // The domain skills this mandate's Grantmaker carries (skill names): its
    // conversation and review passes splice these views in. They select the
    // Grantmaker's view and nothing else; the agents that write to the graph
    // take their skills from the claim, never from the funder.
    skills: text("skills").array().notNull().default([]),
    // The public approval behind a platform-funded mandate (#529): the
    // reviewed pull request that put Minerval's money behind the
    // Grantmaker's draft, who merged it, and the draft's hash. Null for
    // every mandate a person funds and for the seeded standing mandates.
    platformApproval: jsonb("platform_approval"),
    // Whether the mandate is directed in public (docs/allocation.md,
    // "Directing the public graph is public"): its Grantmaker's and officers'
    // runs, its planning, what its funder says to it and its working notes
    // are public, from the first message. Anything used to direct the public
    // graph is public; private reasons belong with the Assistant or in a
    // private graph. False on the mandates made before that rule, which were
    // made under a promise that their funder's words were private, and keep
    // it (migration 0183). The platform's own mandates were always public.
    directedInPublic: boolean("directed_in_public").notNull().default(true),
    // What the mandate is placed to take up, as an account's capability
    // note says it for a person (request-matching-service.ts): written by
    // its funder, shown on its page, read by the request matcher beside the
    // mandate's terms. Null: the matcher reads its terms alone.
    capabilityNote: text("capability_note"),
    // The vector search_candidates reads: the mandate's title, objective and
    // note, not the note alone. Null until the backfill makes it, and
    // cleared when any of them changes.
    capabilityNoteEmbedding: vector("capability_note_embedding"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the request or run that created the mandate
    // (src/labels.ts). A mandate decides for its work: its plan, its review
    // and planning rows, its sittings and its events are opened at this label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_grants_funder").on(table.funderUserId, table.createdAt),
    index("idx_grants_status").on(table.status),
  ]
);

// ---------------------------------------------------------------------------
// regrants
//
// A grant funding another grant. All grants live on the same level: any
// mandate can be funded separately (user contributions) AND fund other
// mandates — carving budget out for ingestion run by another Grantmaker,
// splitting basic research from applications, and so on. A regrant moves
// escrowed budget from the source grant's budget job to the target's:
// the amount counts against the source's committed money (headroom and
// pause checks include it) and joins the target's refund basis, so when
// the target settles with unspent budget the source's share flows back
// into its escrow, pro rata with the target's user contributors.
// ---------------------------------------------------------------------------
export const regrants = pgTable(
  "regrants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fromGrantId: uuid("from_grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    toGrantId: uuid("to_grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    amountMicroUsd: bigint("amount_micro_usd", { mode: "number" }).notNull(),
    // The Grantmaker's one-line why, recorded with the transfer.
    note: text("note"),
    // Unspent share returned to the source when the target settled.
    refundedMicroUsd: bigint("refunded_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the work that moved the money, which is the label its
    // note is read at. The amounts are read whole through
    // minerval_whole.regrant_money (db/money.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_regrants_from").on(table.fromGrantId),
    index("idx_regrants_to").on(table.toGrantId),
    check("ck_regrants_amount", sql`amount_micro_usd > 0`),
    check(
      "ck_regrants_refunded",
      sql`refunded_micro_usd >= 0 AND refunded_micro_usd <= amount_micro_usd`
    ),
  ]
);

// ---------------------------------------------------------------------------
// grant_sources
//
// The ingestion-pipeline record: one row per source a grant ingested (an
// 'ingest' plan item executed). What the public mandate dashboard's
// pipeline view digs into: joined through claim_instances it answers
// "where are the claims coming from" and "what do they look like"
// (importance and contestation distributions per source, match vs create
// rates), and the Grantmaker's analytics tools read the same rows.
// ---------------------------------------------------------------------------

export const grantSources = pgTable(
  "grant_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    // The extraction job, for status ("queued/processing/completed/failed").
    jobId: uuid("job_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_grant_sources_grant").on(table.grantId, table.createdAt),
  ]
);

export type GrantSource = typeof grantSources.$inferSelect;

// ---------------------------------------------------------------------------
// source_extractions
//
// One row per extraction of a source: what it was read FOR. A whole-document
// extraction has no focus; a scoped ingest names one in the words of the
// mandate that asked ("this author's claims about monetary policy"), and the
// extractor proposed only the claims bearing on it. The record is what lets
// a source page say honestly how much of a document's argument the graph
// holds, and what lets a later ingest of the same URL, with another focus or
// none, extract what is missing instead of being refused as a duplicate.
// Sources extracted before this table existed have no rows (whole-document,
// by the rule of the time).
// ---------------------------------------------------------------------------
export const sourceExtractions = pgTable(
  "source_extractions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    // Null = the whole document.
    focus: text("focus"),
    // The mandate whose ingest this was, when one was.
    grantId: uuid("grant_id").references(() => grants.id, { onDelete: "set null" }),
    jobId: uuid("job_id"),
    claimsExtracted: integer("claims_extracted").notNull().default(0),
    claimsCreated: integer("claims_created").notNull().default(0),
    claimsMatched: integer("claims_matched").notNull().default(0),
    // Proposals the Matcher could not decide on, even after a second run at
    // the end of the job (#738): kept here (proposal, form, kind, context)
    // rather than dropped, so the source record shows them and a reading
    // that left any does not count as covering the document.
    claimsUndecided: integer("claims_undecided").notNull().default(0),
    undecided: jsonb("undecided"),
    // What the Extractor reported about the document itself (#740):
    // unreadable | partial | not_the_document | injected_instructions, with its note.
    // A reading with a problem does not count as covering the document.
    documentProblem: text("document_problem"),
    documentProblemNote: text("document_problem_note"),
    // The address the reading fetched its text from, when it fetched it;
    // null when it read text already stored or handed over with the source.
    // A reading of an arXiv abstract address covers the paper only where
    // this is one of the paper's full-text addresses (#1394): before then
    // such a reading read the abstract page.
    fetchedFrom: text("fetched_from"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_source_extractions_source").on(table.sourceId, table.createdAt)]
);

export type SourceExtraction = typeof sourceExtractions.$inferSelect;

// ---------------------------------------------------------------------------
// ingest_focuses
//
// The focus of a scoped ingest action, keyed by its exclusion group
// (INGEST_GROUP(url, focus)): ledger rows carry only a target_ref, and the
// focus is what the executor hands the extractor.
// ---------------------------------------------------------------------------
export const ingestFocuses = pgTable("ingest_focuses", {
  exclusionGroup: text("exclusion_group").primaryKey(),
  url: text("url").notNull(),
  focus: text("focus").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  // The label of the work that first opened the scoped ingest (src/labels.ts).
  sensitivityLabel: sensitivityLabelColumn(),
});

// ---------------------------------------------------------------------------
// lookouts
//
// A standing watch a mandate or a node's Steward posts: a cheap agent with a brief (scope in
// words, where to look, what to look out for), a set of triggers, and a
// bounded, delegated slice of the mandate's spending judgment. It runs
// when a trigger fires (a heartbeat on its own cadence, an input event
// queued by a poller or a person), reads the graph and the open web, and
// answers one question: has anything happened that warrants work in
// scope? Its outputs are work, never conclusions: work it commissions from
// the budget its poster put in its charge, a pass or an ingest it raises to
// whoever posted it, and a note for its poster. Importance and assessments are beyond its
// reach by construction.
//
// Scope is the brief's words: "this claim and what it turns on" is one
// shape, "the retraction record for sources behind the nutrition claims"
// or "new arXiv preprints on X" are others. Which happenings fall under
// the brief is the lookout's judgment, never a keyword filter's.
// ---------------------------------------------------------------------------
export const lookouts = pgTable(
  "lookouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Who posted it: exactly one of a mandate or a node's Steward.
    //
    // The mandate that posted it. Every run is a `lookout_run` action, paid
    // from the budget the mandate put in the lookout's charge from its
    // escrow (lookout-service.ts, fundLookoutRuns), so a lookout can never
    // outspend what it was given.
    grantId: uuid("grant_id").references(() => grants.id, { onDelete: "cascade" }),
    // The node whose Steward posted it. Its runs are paid from the budget
    // the Steward put in its charge from the node's fund (lookout-service.ts,
    // fundLookoutRuns); what it raises goes to the node's inbox.
    nodeId: uuid("node_id").references((): AnyPgColumn => claims.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // The brief, written by the Grantmaker: scope, where to look, what
    // to look out for, what to leave alone. Read in full every run.
    brief: text("brief").notNull(),
    // active | paused | retired
    status: text("status").notNull().default("active"),
    // Paused because its budget could no longer pay for a run, not by
    // whoever posted it: it resumes once its budget can pay.
    pausedForFund: boolean("paused_for_fund").notNull().default(false),
    // Posted before lookouts held budgets (migration 0239): its first budget
    // is still to be moved from its poster's money, and its poster told, on
    // the executor's tick (lookout-budget-seed.ts).
    budgetSeedPending: boolean("budget_seed_pending").notNull().default(false),
    // Heartbeat cadence in hours; 0 = event-driven only.
    heartbeatHours: integer("heartbeat_hours").notNull().default(24),
    // Input kinds beyond the heartbeat this lookout wakes on:
    // ["retraction", "manual", ...] — see LOOKOUT_TRIGGER_KINDS.
    triggers: jsonb("triggers").notNull().default([]),
    // Per-lookout model override; null = config.lookoutModel.
    model: text("model"),
    // Its poster's guidance in words on how to spend the budget it put in the
    // lookout's charge. The budget itself is money, kept on the group
    // lookout-budget:<id> (lookout-budget-service.ts): each run draws it and
    // works to it, and it is the only bound on what the lookout spends.
    budgetGuidance: text("budget_guidance"),
    // The graph feed: the part of the graph the lookout follows (nodes, with
    // everything beneath them, and tags), and how far through the change
    // stream it has read.
    territoryClaimIds: uuid("territory_claim_ids").array().notNull().default(sql`'{}'::uuid[]`),
    territoryTagIds: uuid("territory_tag_ids").array().notNull().default(sql`'{}'::uuid[]`),
    changesCursor: text("changes_cursor"),
    // The lookout's own durable notes, read back every run: what it has
    // already seen and flagged, sources checked and when, what to watch.
    workspace: text("workspace"),
    // The run-end note, recorded on the mandate's public page.
    lastNote: text("last_note"),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    // When the heartbeat next falls due. The reconcile sweep opens a
    // lookout_run row when this has passed or an unconsumed event waits.
    nextDueAt: timestamp("next_due_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    runs: integer("runs").notNull().default(0),
    flags: integer("flags").notNull().default(0),
    // Who set it up: 'grantmaker:review' | 'grantmaker:chat' | 'seed'.
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run that set the lookout up (src/labels.ts). A
    // lookout decides for its work: its runs, its feed polls and the events
    // a timer queues for it are at this label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_lookouts_grant").on(table.grantId, table.createdAt),
    index("idx_lookouts_node").on(table.nodeId).where(sql`node_id IS NOT NULL`),
    check("ck_lookouts_one_owner", sql`(${table.grantId} IS NULL) <> (${table.nodeId} IS NULL)`),
    index("idx_lookouts_due")
      .on(table.nextDueAt)
      .where(sql`status = 'active'`),
    check(
      "ck_lookouts_status",
      sql`${table.status} IN ('active', 'paused', 'retired')`
    ),
    check("ck_lookouts_heartbeat", sql`${table.heartbeatHours} >= 0`),
  ]
);

export type Lookout = typeof lookouts.$inferSelect;

// ---------------------------------------------------------------------------
// lookout_events
//
// Inputs queued for a lookout by something other than its heartbeat: a
// retraction the Crossref poller matched to a source in the graph, a note
// a Grantmaker or funder poked it with. Unconsumed events make the lookout
// due; the run reads them all and they are stamped consumed when it ends.
// ---------------------------------------------------------------------------
export const lookoutEvents = pgTable(
  "lookout_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    lookoutId: uuid("lookout_id")
      .notNull()
      .references(() => lookouts.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    // The label of whoever queued it; for an event a timer queues (a
    // retraction, a feed wake), the lookout's (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_lookout_events_pending")
      .on(table.lookoutId, table.createdAt)
      .where(sql`consumed_at IS NULL`),
  ]
);

// ---------------------------------------------------------------------------
// mandate_events — a mandate's inbox: what its work produced since its
// Grantmaker last looked (an assessment on a node it funded, with the
// children that pass surfaced; a decision on a contribution it submitted;
// a source in its pipeline whose extraction finished; a lookout's flag).
// Pending events wake a review
// pass; the pass reads them and marks them consumed
// (mandate-event-service.ts).
// ---------------------------------------------------------------------------

export const mandateEvents = pgTable(
  "mandate_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    claimId: uuid("claim_id"),
    // The row the event is about (an assessment, a contribution, a source,
    // a lookout flag), so a rescan never records it twice.
    refId: uuid("ref_id").notNull(),
    payload: jsonb("payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    // The mandate's label (src/labels.ts): events are collected for a
    // mandate, by a timer that works at the mandate's label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_mandate_events_pending")
      .on(table.grantId, table.createdAt)
      .where(sql`consumed_at IS NULL`),
    uniqueIndex("uq_mandate_events_ref").on(table.grantId, table.kind, table.refId),
  ]
);

// ---------------------------------------------------------------------------
// lookout_flags
//
// What a lookout produced: one row per candidate it raised. A `reassess`
// flag points at the claim's assess/reassess action and snapshots the
// assessment at flag time, so the record can later say whether the funded
// pass moved anything — the lookout's precision, read by its Grantmaker
// when deciding whether to keep paying for it. An `ingest` flag records the
// URL appended to the mandate's plan; a `note` is a message for the next
// review pass. A flag stays OPEN while its action is still open or running,
// and a second flag on the same target is folded into it (no duplicates,
// no re-flagging the same retraction every heartbeat).
// ---------------------------------------------------------------------------
export const lookoutFlags = pgTable(
  "lookout_flags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    lookoutId: uuid("lookout_id")
      .notNull()
      .references(() => lookouts.id, { onDelete: "cascade" }),
    // reassess | ingest | note
    kind: text("kind").notNull(),
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "cascade",
    }),
    url: text("url"),
    // The ledger row the flag opened or valued (reassess: the standard
    // variant; ingest: null until the reconcile sweep opens it).
    actionId: uuid("action_id").references(() => actions.id, {
      onDelete: "set null",
    }),
    rationale: text("rationale").notNull(),
    // Historical (#695 to the retirement of valuations): the lookout's
    // urgency 0–10, and the value written on the mandate's behalf after its
    // ceiling clamped it. New flags write neither.
    urgency: real("urgency"),
    valueWritten: real("value_written"),
    // The assessment at flag time (reassess flags), for the precision read.
    statusAtFlag: text("status_at_flag"),
    credenceAtFlag: real("credence_at_flag"),
    assessmentIdAtFlag: uuid("assessment_id_at_flag"),
    // Folded duplicates: how many times the lookout raised this again while
    // it was still open.
    repeats: integer("repeats").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the lookout's run that raised it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_lookout_flags_lookout").on(table.lookoutId, table.createdAt),
    index("idx_lookout_flags_claim").on(table.claimId),
    check(
      "ck_lookout_flags_kind",
      sql`${table.kind} IN ('reassess', 'ingest', 'note')`
    ),
  ]
);

export type LookoutFlag = typeof lookoutFlags.$inferSelect;

// ---------------------------------------------------------------------------
// lookout_feeds
//
// An RSS or Atom feed a lookout follows (#305): an author's blog, a
// publication, a tag or a category. Polling is code and costs nothing; new
// items land in the lookout's inbox (lookout_feed_items), and the feed's
// WAKE RULE says when the waiting items are worth a funded run:
//   batch       — N new items since the last wake, or the oldest has
//                 waited H hours; never more often than every M hours
//   each        — any new item, at most every M hours
//   heartbeat   — never; items wait for the lookout's own heartbeat
//   paused      — never; the feed keeps polling and items keep
//   auto_ingest — no run: each new item goes onto the mandate's plan as an
//                 ingest, up to a daily cap (the Grantmaker's choice only)
// The feed is data, never instructions, as every ingested document is.
// ---------------------------------------------------------------------------
export const lookoutFeeds = pgTable(
  "lookout_feeds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    lookoutId: uuid("lookout_id")
      .notNull()
      .references(() => lookouts.id, { onDelete: "cascade" }),
    // What the feed is: 'rss' (an RSS, Atom or RDF document at url) or
    // 'common_notes' (the post list of Common Notes, read through its
    // notewriter API; docs/common-notes.md). url is then the API's address.
    kind: text("kind").notNull().default("rss"),
    // The feed document itself (resolved from whatever URL was given).
    url: text("url").notNull(),
    siteUrl: text("site_url"),
    title: text("title"),
    // active | broken (too many failed polls) | removed
    status: text("status").notNull().default("active"),
    wake: text("wake").notNull().default("batch"),
    batchSize: integer("batch_size").notNull().default(10),
    maxWaitHours: integer("max_wait_hours").notNull().default(24),
    minWakeHours: integer("min_wake_hours").notNull().default(4),
    pollHours: integer("poll_hours").notNull().default(6),
    // Untriaged items expire after this many days (counted, never hidden).
    retainDays: integer("retain_days").notNull().default(14),
    // The focus an ingest from this feed carries by default (auto_ingest,
    // and the lookout's triage unless it gives its own): "the author's
    // claims about X". Null = the whole document.
    ingestFocus: text("ingest_focus"),
    // Null until the first poll, which records what is already there
    // without queueing it: subscribing does not flood the inbox.
    seededAt: timestamp("seeded_at", { withTimezone: true }),
    lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
    nextPollAt: timestamp("next_poll_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastWokeAt: timestamp("last_woke_at", { withTimezone: true }),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastError: text("last_error"),
    // Who added it: 'grantmaker:chat' | 'grantmaker:review' | 'lookout' | …
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run that added the feed (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_lookout_feeds_url").on(table.lookoutId, table.url),
    index("idx_lookout_feeds_due")
      .on(table.nextPollAt)
      .where(sql`status = 'active'`),
    check(
      "ck_lookout_feeds_status",
      sql`${table.status} IN ('active', 'broken', 'removed')`
    ),
    check(
      "ck_lookout_feeds_wake",
      sql`${table.wake} IN ('batch', 'each', 'heartbeat', 'paused', 'auto_ingest')`
    ),
    check("ck_lookout_feeds_kind", sql`${table.kind} IN ('rss', 'common_notes')`),
  ]
);

export type LookoutFeed = typeof lookoutFeeds.$inferSelect;

// ---------------------------------------------------------------------------
// lookout_feed_items
//
// The lookout's inbox: one row per item a feed has carried, unique on the
// feed's own id for it, so a re-poll never duplicates. Status:
//   seen     — present at the first poll; recorded, never queued
//   new      — waiting for triage
//   deferred — the lookout chose to come back to it
//   ingested — put on the mandate's plan (by the lookout, or auto_ingest)
//   skipped  — the lookout judged it not worth ingesting (or it already
//              was in the graph or on the plan)
//   expired  — nobody triaged it within the feed's retention
// `body` caches the page the lookout fetched to read it, so an ingest of
// the same URL does not download it again.
// ---------------------------------------------------------------------------
export const lookoutFeedItems = pgTable(
  "lookout_feed_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    feedId: uuid("feed_id")
      .notNull()
      .references(() => lookoutFeeds.id, { onDelete: "cascade" }),
    lookoutId: uuid("lookout_id")
      .notNull()
      .references(() => lookouts.id, { onDelete: "cascade" }),
    // The feed's guid/id for the item, else its link.
    itemKey: text("item_key").notNull(),
    url: text("url"),
    title: text("title"),
    author: text("author"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    summary: text("summary"),
    // The item's content as the feed carried it (often the whole post).
    content: text("content"),
    body: text("body"),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    status: text("status").notNull().default("new"),
    reason: text("reason"),
    // lookout | auto | expiry
    triagedBy: text("triaged_by"),
    triagedAt: timestamp("triaged_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when the poll records the item. The page a lookout later fetches into
    // `body` lands on the row and leaves this as it was.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_lookout_feed_items_key").on(table.feedId, table.itemKey, table.sensitivityLabel),
    index("idx_lookout_feed_items_inbox")
      .on(table.lookoutId, table.firstSeenAt)
      .where(sql`status IN ('new', 'deferred')`),
    index("idx_lookout_feed_items_url").on(table.url),
    check(
      "ck_lookout_feed_items_status",
      sql`${table.status} IN ('seen', 'new', 'deferred', 'ingested', 'skipped', 'expired')`
    ),
  ]
);

export type LookoutFeedItem = typeof lookoutFeedItems.$inferSelect;

// ---------------------------------------------------------------------------
// correspondents (#563)
//
// A Graph Correspondent: an agent that reads the graph for an audience and
// sends it updates about what deserves its attention (docs/allocation.md,
// "Correspondents"). It is the Lookout's counterpart: a lookout watches the
// world and brings material into the graph; a correspondent reads the graph
// and reports to people. A mandate funds it one `correspondent_run` action
// at a time, out of its escrow and its day like a lookout run, and it is
// woken the same way: a heartbeat, a material change in its scope, a poke.
//
// It holds no private access. Everything it reads (the graph reads, the
// change stream) is the same read MCP and the API serve, so anyone can run
// a correspondent of their own outside Minerval without registering here.
// ---------------------------------------------------------------------------
export const correspondents = pgTable(
  "correspondents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The funding mandate; every run is covered from its escrow.
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // A short name for the reading room (a few words); null shows the title.
    name: text("name"),
    // The brief in the Grantmaker's words: what it covers, what matters to
    // its readers, how to read the graph for them, what to leave alone, how
    // to present it. Public, as mandates are.
    brief: text("brief").notNull(),
    // Who the updates are for, in words: "evaluators reviewing X", "the
    // public following Y".
    audience: text("audience").notNull(),
    // What the brief links to: claims (with what lies beneath them) and
    // tags. These answer "which correspondents cover this claim?" and are
    // the mechanical wake filter for graph_change; what deserves the
    // audience's attention is still the run's judgment.
    scopeClaimIds: uuid("scope_claim_ids").array().notNull().default(sql`'{}'::uuid[]`),
    scopeTagIds: uuid("scope_tag_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // active | paused | retired
    status: text("status").notNull().default("active"),
    // Heartbeat cadence in hours (a weekly digest is 168); 0 = event-only.
    heartbeatHours: integer("heartbeat_hours").notNull().default(168),
    // Inputs beyond the heartbeat it wakes on: ["graph_change", "manual"].
    triggers: jsonb("triggers").notNull().default([]),
    // The least time between two runs a change can wake, so a busy scope
    // does not send its readers an update every few minutes. Set by the
    // Grantmaker for the audience; it bounds human attention, which no
    // budget prices. The heartbeat and a poke are not held by it.
    minWakeHours: integer("min_wake_hours").notNull().default(24),
    // Per-correspondent model override; null = config.correspondentModel.
    model: text("model"),
    // Somewhere outside the graph it also writes for, beside its updates:
    // null, or 'common_notes', where it proposes notes on posts
    // (common_notes, below; docs/common-notes.md).
    outlet: text("outlet"),
    // Where its reading of the change stream stands (a changes cursor,
    // services/graph-change-service.ts). Changes after it are new to it.
    changesCursor: text("changes_cursor"),
    // Its own durable notes, read back every run.
    workspace: text("workspace"),
    lastNote: text("last_note"),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    nextDueAt: timestamp("next_due_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    runs: integer("runs").notNull().default(0),
    updates: integer("updates").notNull().default(0),
    // When it last published, for ordering the directory by what is fresh.
    lastUpdateAt: timestamp("last_update_at", { withTimezone: true }),
    // 'grantmaker:chat' | 'grantmaker:review' | 'seed'
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run that set the correspondent up (src/labels.ts). Its
    // runs and the wakes a timer queues for it are at this label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_correspondents_grant").on(table.grantId, table.createdAt),
    index("idx_correspondents_due")
      .on(table.nextDueAt)
      .where(sql`status = 'active'`),
    check(
      "ck_correspondents_status",
      sql`${table.status} IN ('active', 'paused', 'retired')`
    ),
    check("ck_correspondents_heartbeat", sql`${table.heartbeatHours} >= 0`),
    check("ck_correspondents_min_wake", sql`${table.minWakeHours} >= 0`),
    check("ck_correspondents_outlet", sql`${table.outlet} IS NULL OR ${table.outlet} IN ('common_notes')`),
  ]
);

export type Correspondent = typeof correspondents.$inferSelect;

// Inputs queued for a correspondent by something other than its heartbeat:
// a material change in its scope (one wake, never one per change: the run
// reads the change stream from its cursor), or a poke. Unconsumed events
// make it due.
export const correspondentEvents = pgTable(
  "correspondent_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    // The label of whoever queued it; for a wake the change scan queues, the
    // correspondent's (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_correspondent_events_pending")
      .on(table.correspondentId, table.createdAt)
      .where(sql`consumed_at IS NULL`),
  ]
);

// A correspondent's plan: what it means to do across runs (follow a
// question until it settles, write a summary once a subtree is assessed,
// ask its Grantmaker for a wider scope), each item open until it marks it
// done or dropped, with a note on what became of it.
export const correspondentPlanItems = pgTable(
  "correspondent_plan_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    // open | done | dropped
    status: text("status").notNull().default("open"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the correspondent's run that added it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_correspondent_plan_items").on(table.correspondentId, table.status, table.createdAt),
    check(
      "ck_correspondent_plan_items_status",
      sql`${table.status} IN ('open', 'done', 'dropped')`
    ),
  ]
);

// One update a correspondent published: structured items for agents (a
// node, the reason it deserves attention, the changes behind it), a prose
// rendering for people, and what it did not cover: the changes in its
// window it did not mention (computed by the mechanism, never the agent)
// and what in scope it has not looked at (the agent's own account).
// Served at /correspondents/:id/updates and as an Atom feed.
export const correspondentUpdates = pgTable(
  "correspondent_updates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    // The mandate that paid for the run, so every update can say so.
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // An optional line under the title, the correspondent's own.
    summary: text("summary"),
    // The prose rendering, in Markdown.
    body: text("body").notNull(),
    // [{ claim_id, reason, change_ids: [], then: { status, confidence, standing, assessed_at } }]
    // `then` is the node's judgment as it stood when the update was
    // published, so a reader can be shown what it said beside what holds now.
    items: jsonb("items").notNull().default([]),
    // { changes: [{ change_id, claim_id, kind }], changes_total, unexamined }
    notCovered: jsonb("not_covered").notNull().default({}),
    // The window of the change stream this update read: from the cursor it
    // started at to the one it ended at.
    changesFrom: text("changes_from"),
    changesTo: text("changes_to"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the correspondent's run that published it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_correspondent_updates_feed").on(table.correspondentId, table.createdAt),
    // Latest outputs across every correspondent (GET /correspondent-updates).
    index("idx_correspondent_updates_latest").on(table.createdAt),
  ]
);

export type CorrespondentUpdate = typeof correspondentUpdates.$inferSelect;

// One run of a correspondent, published or not: when, whether it failed,
// the update it published if any, and the note it ended on. A run that
// publishes nothing is a decision its readers may want to see ("Every run").
export const correspondentRuns = pgTable(
  "correspondent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    updateId: uuid("update_id").references(() => correspondentUpdates.id, { onDelete: "set null" }),
    failed: boolean("failed").notNull().default(false),
    // The note the run ended on; null for a failed run, whose error is not
    // its readers' business.
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The correspondent's label (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_correspondent_runs").on(table.correspondentId, table.createdAt)]
);

// A note a Correspondent proposed for Common Notes (docs/common-notes.md):
// a passage of a post the graph has read, what the graph holds of the claim
// the passage states, and the note that reports it. A note is held until the
// mandate's manager lets it through or holds it; letting it through reserves
// the post at Common Notes, posts the note and finishes the reservation.
// Readers' votes come back onto the row. A posted note cannot be changed or
// withdrawn at Common Notes, so `judgment` keeps what the graph held when it
// was proposed, and a note whose claim has since moved is shown as stale.
export const commonNotes = pgTable(
  "common_notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    // The mandate that paid for the run that proposed it.
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    // The post at Common Notes: its id there, address and title.
    postId: text("post_id").notNull(),
    postUrl: text("post_url").notNull(),
    postTitle: text("post_title"),
    // The exact words of the post the note is about (at least 20 characters).
    passage: text("passage").notNull(),
    // The node the passage states, and the instance that records it.
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    instanceId: uuid("instance_id").references(() => claimInstances.id, { onDelete: "set null" }),
    // How the passage stands toward the node: the instance's stance, or
    // "related" where the note cites a node the passage implies or bears on.
    stance: text("stance").notNull(),
    // What the graph held of the node when the note was proposed: status,
    // credence, estimate, assessed_at.
    judgment: jsonb("judgment").notNull(),
    // The note (at most 1,000 characters) and its sources, the node's page
    // among them: [{url, quote?, explanation?}].
    note: text("note").notNull(),
    sources: jsonb("sources").notNull(),
    // held | posted | not_posted (Common Notes refused it, `outcome` says
    // why) | declined (the manager held it back, `decision_note` says why)
    status: text("status").notNull().default("held"),
    decidedBy: uuid("decided_by").references(() => contributors.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    // What Common Notes answered: its note id once posted, or its reason.
    externalNoteId: text("external_note_id"),
    outcome: text("outcome"),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    // Readers' votes, as last read.
    helpful: integer("helpful").notNull().default(0),
    somewhatHelpful: integer("somewhat_helpful").notNull().default(0),
    notHelpful: integer("not_helpful").notNull().default(0),
    votesReadAt: timestamp("votes_read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The correspondent's label (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_common_notes_correspondent").on(table.correspondentId, table.createdAt),
    index("idx_common_notes_held").on(table.createdAt).where(sql`status = 'held'`),
    uniqueIndex("uq_common_notes_external").on(table.externalNoteId),
    check(
      "ck_common_notes_status",
      sql`${table.status} IN ('held', 'posted', 'not_posted', 'declined')`
    ),
  ]
);

export type CommonNote = typeof commonNotes.$inferSelect;

// An account following a correspondent (#1281). Kept at the correspondent's
// label: whoever follows reads it there, and the row says no more than that.
export const correspondentFollows = pgTable(
  "correspondent_follows",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    // A paused follow stays listed but its outputs leave Following.
    paused: boolean("paused").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.accountId, table.correspondentId] }),
    index("idx_correspondent_follows_correspondent").on(table.correspondentId),
  ]
);

// An output an account saved to read again, at the output's label.
export const correspondentSavedUpdates = pgTable(
  "correspondent_saved_updates",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    updateId: uuid("update_id")
      .notNull()
      .references(() => correspondentUpdates.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.updateId] })]
);

// The key an account's combined feed of what it follows is fetched with, by
// a feed reader that cannot sign in. Only its hash is kept; resetting it
// ends the old address. The account's own record, as an API key is: it
// carries no label, and the feed it serves is read at the published label.
export const correspondentFeedKeys = pgTable("correspondent_feed_keys", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => contributors.id, { onDelete: "cascade" }),
  keyHash: text("key_hash").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ---------------------------------------------------------------------------
// Email for a correspondent's readers (#1281, "Email"; docs/allocation.md,
// "Email"). A subscription is an address following one correspondent, by
// each output or in the weekly email. Signed out, nothing is sent until the
// address is confirmed by a link; signed in, the account's verified address
// needs none. Only outputs at the published label are ever emailed, so a
// subscription is to a correspondent at that label and is written there.
// ---------------------------------------------------------------------------
export const emailSubscriptions = pgTable(
  "email_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Lower-cased.
    address: text("address").notNull(),
    accountId: uuid("account_id").references(() => contributors.id, { onDelete: "set null" }),
    correspondentId: uuid("correspondent_id")
      .notNull()
      .references(() => correspondents.id, { onDelete: "cascade" }),
    // "each": every output as it is published. "weekly": in one weekly email per address.
    cadence: text("cadence").notNull(),
    // A cadence asked for without signing in, on a subscription already in
    // force: it takes effect when its confirmation link is followed.
    pendingCadence: text("pending_cadence"),
    // The confirmation link's token, as its sha256; cleared once confirmed.
    confirmTokenHash: text("confirm_token_hash").unique(),
    confirmExpiresAt: timestamp("confirm_expires_at", { withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    // The token in every email's unsubscribe link. It can only end this subscription.
    unsubscribeToken: text("unsubscribe_token").notNull().unique(),
    unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_email_subscriptions_address_correspondent").on(table.address, table.correspondentId),
    index("idx_email_subscriptions_correspondent").on(table.correspondentId),
    index("idx_email_subscriptions_account").on(table.accountId),
    check("ck_email_subscriptions_cadence", sql`${table.cadence} IN ('each', 'weekly')`),
    check("ck_email_subscriptions_address", sql`${table.address} = lower(${table.address})`),
  ]
);

// An address nothing is sent to: it bounced hard, complained, or asked.
export const emailSuppressions = pgTable("email_suppressions", {
  address: text("address").primaryKey(),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// One row per message sent or tried: the weekly email's window, the
// throttle on confirmation links, and the record for diagnosing delivery.
export const emailSends = pgTable(
  "email_sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    address: text("address").notNull(),
    // "confirm", "output" or "weekly".
    kind: text("kind").notNull(),
    subscriptionId: uuid("subscription_id").references(() => emailSubscriptions.id, { onDelete: "set null" }),
    updateId: uuid("update_id").references(() => correspondentUpdates.id, { onDelete: "set null" }),
    // What the provider called the message, once accepted; the error otherwise.
    providerMessageId: text("provider_message_id"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_email_sends_address").on(table.address, table.kind, table.createdAt),
    uniqueIndex("uq_email_sends_output")
      .on(table.subscriptionId, table.updateId)
      .where(sql`kind = 'output'`),
    check("ck_email_sends_kind", sql`${table.kind} IN ('confirm', 'output', 'weekly')`),
  ]
);

// ---------------------------------------------------------------------------
// consistency_sweeps
//
// One Consistency Checker sweep (#330; docs/allocation.md, "Consistency
// sweeps"): the agent's read of one partition of the graph (a tag, or the
// residual bucket of claims no sweepable tag covers). The row is the
// coverage record the scheduler reads ("tag X last swept at T"), and its
// note is the checker's memory of the partition: the next sweep of the
// same partition is briefed with it.
// ---------------------------------------------------------------------------
export const consistencySweeps = pgTable(
  "consistency_sweeps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Null for the residual bucket (or a whole-graph sweep).
    tagId: uuid("tag_id").references(() => tags.id, { onDelete: "set null" }),
    // 'tag' | 'residual' | 'graph': what the sweep covered.
    partition: text("partition").notNull(),
    // running | done | error
    status: text("status").notNull().default("running"),
    // agent_runs.id of the checker's run (no FK: traces are pruned).
    runId: uuid("run_id"),
    // Assessed claims in the partition when the sweep started.
    claimsInScope: integer("claims_in_scope").notNull().default(0),
    // The ledger variant a funded sweep ran as ('standard' | 'strong'),
    // null for an eval or one-off sweep (#756): what the per-variant cost
    // and yield the sweep's pricing and variant choice read are keyed on.
    variant: text("variant"),
    // What the sweep's run was metered at, in micro-USD (null when it ran
    // without a pass meter): the observed cost per node (#756).
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }),
    flagsRaised: integer("flags_raised").notNull().default(0),
    note: text("note"),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // The label of the run that swept (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_consistency_sweeps_tag").on(table.tagId, table.startedAt),
    index("idx_consistency_sweeps_started").on(table.startedAt),
    check(
      "ck_consistency_sweeps_partition",
      sql`${table.partition} IN ('tag', 'residual', 'graph')`
    ),
    check(
      "ck_consistency_sweeps_status",
      sql`${table.status} IN ('running', 'done', 'error')`
    ),
  ]
);

export type ConsistencySweep = typeof consistencySweeps.$inferSelect;

// ---------------------------------------------------------------------------
// consistency_flags
//
// A place where assessments do not cohere, as judged by the Consistency
// Checker: reasoning that conflicts with a neighbor's, evidence recorded
// under one claim that another's assessment never weighed, a verdict that
// is not a defensible function of what it rests on. One row per flag,
// naming the PRIMARY claim (the one whose Steward reconciles) and every
// claim in the tension.
// Like lookout_flags, a flag is a candidate, never a conclusion: it
// enqueues the primary's Steward, and its expected_gain goes to the General
// mandate's officers with the flag; whether the pass is commissioned is
// theirs to decide under the operating policy. The assessment at flag time is
// snapshotted so precision ("did the pass move anything?") is a query.
// ---------------------------------------------------------------------------
export const consistencyFlags = pgTable(
  "consistency_flags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sweepId: uuid("sweep_id").references(() => consistencySweeps.id, {
      onDelete: "set null",
    }),
    // CONSISTENCY_FLAG_KINDS (consistency-service.ts).
    kind: text("kind").notNull(),
    primaryClaimId: uuid("primary_claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // Every claim in the tension, primary first.
    claimIds: uuid("claim_ids").array().notNull(),
    // The claim's standard assess/reassess row when the flag was raised.
    actionId: uuid("action_id").references(() => actions.id, {
      onDelete: "set null",
    }),
    rationale: text("rationale").notNull(),
    // The checker's estimate (0–1) that a fresh pass changes the primary's
    // verdict or reasoning materially: the formula's expected-gain input.
    expectedGain: real("expected_gain").notNull(),
    statusAtFlag: text("status_at_flag"),
    credenceAtFlag: real("credence_at_flag"),
    assessmentIdAtFlag: uuid("assessment_id_at_flag"),
    repeats: integer("repeats").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the sweep that raised it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_consistency_flags_primary").on(table.primaryClaimId, table.createdAt),
    index("idx_consistency_flags_action").on(table.actionId),
    index("idx_consistency_flags_sweep").on(table.sweepId),
  ]
);

export type ConsistencyFlag = typeof consistencyFlags.$inferSelect;

// ---------------------------------------------------------------------------
// grant_conversations
//
// Grantmaking is a conversation, not a form: a funder talks a mandate
// through with the grantmaker agent (best model, constitution loaded), the
// agent surveys the graph, quotes expected costs in owls, and drafts a
// mandate; nothing is escrowed until the funder explicitly funds the draft.
// The transcript is the record of that negotiation; the drafted mandate and
// the eventual grant link ride alongside.
// ---------------------------------------------------------------------------

export const grantConversations = pgTable(
  "grant_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // active | proposed | funded | declined | abandoned
    status: text("status").notNull().default("active"),
    // What the conversation is called until a mandate is drafted, whose
    // title then takes its place: the first message's opening words, until
    // the small title model names it (services/conversation-title.ts).
    title: text("title"),
    // [{role: 'user'|'assistant', content, at}] — the visible transcript.
    // Tool traffic stays internal.
    messages: jsonb("messages").notNull().default([]),
    // The agent's drafted mandate once the conversation converges:
    // {title, objective, scope_claim_id?, scope_query?, plan: {strategy,
    //  items: [...]}, expected_cost_owls, notes}. Null until proposed.
    mandate: jsonb("mandate"),
    // Set when the mandate was funded and became a grant.
    grantId: uuid("grant_id").references(() => grants.id, {
      onDelete: "set null",
    }),
    // The Grantmaker's turn runs in the background after the funder's
    // message is saved. Set while a turn holds the conversation; the
    // heartbeat is refreshed while it runs, so a turn whose process died
    // (a deploy, a crash) reads as lost rather than as running forever.
    turnStartedAt: timestamp("turn_started_at", { withTimezone: true }),
    turnHeartbeatAt: timestamp("turn_heartbeat_at", { withTimezone: true }),
    // Why the last turn failed; cleared when the next turn starts.
    turnError: text("turn_error"),
    // The running turn's reply as the Grantmaker writes it, saved about once
    // a second so whoever is reading the conversation sees it form. Cleared
    // when the turn ends: the finished reply is in messages.
    turnPartial: text("turn_partial"),
    // What the running turn has done so far: {steps, recent: [{tool, about,
    // at}]}, the latest few steps newest last. A Grantmaker turn can spend
    // minutes in tools before it writes a word, so this is what a reader
    // sees of it meanwhile. Cleared when the turn ends.
    turnActivity: jsonb("turn_activity"),
    // Whether the conversation is public (grants.directed_in_public): talking
    // to the Grantmaker is directing the public graph, so a conversation is
    // public from its first message, funded or not. False on the
    // conversations held before that rule, under a promise that they were
    // private (migration 0183).
    inPublic: boolean("in_public").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the request that opened the conversation (src/labels.ts).
    // Its turns are in `messages`, on this row.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_grant_convos_user").on(table.userId, table.createdAt),
  ]
);

export type GrantConversation = typeof grantConversations.$inferSelect;

// ---------------------------------------------------------------------------
// assistant_conversations, assistant_held_actions, assistant_allowances
//
// The Assistant (#646, #619, #312): an agent that works for one user, with
// the account's own tools. A conversation is the user's: private, deletable,
// and the only place its text is kept besides the run log.
// ---------------------------------------------------------------------------
export const assistantConversations = pgTable(
  "assistant_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // The organization the user was acting as when they started it
    // (docs/organizations.md, "Acting as the organization"), or null for
    // their own. The conversation stays that organization's: its tools act as
    // it, under the user's permissions there, and its work is charged to the
    // organization's owls. It is listed only while the user acts as it.
    actingFor: uuid("acting_for").references(() => contributors.id, { onDelete: "cascade" }),
    // The user's first message, shortened: what the conversation list shows.
    title: text("title").notNull().default(""),
    // Where the user is: 'web' today.
    surface: text("surface").notNull().default("web"),
    // The node page the conversation was opened from, if any: {node_id}.
    origin: jsonb("origin"),
    // The model the user chose for this conversation; null is the default.
    model: text("model"),
    // [{role, content, at, citations?, worked?, cost_micro_usd?, run_id?,
    //   cards?, stopped?}]: the visible transcript. Tool traffic is in the
    // run log, which is private.
    messages: jsonb("messages").notNull().default([]),
    // What the conversation has cost its user so far.
    spentMicroUsd: bigint("spent_micro_usd", { mode: "number" }).notNull().default(0),
    // Kinds of held action the user allows without asking, for this
    // conversation alone (assistant_allowances holds the account's).
    allowedKinds: jsonb("allowed_kinds").notNull().default([]),
    // The turn protocol is the granting conversation's: a turn runs in the
    // background, refreshes a heartbeat, and saves the reply as it forms.
    turnStartedAt: timestamp("turn_started_at", { withTimezone: true }),
    turnHeartbeatAt: timestamp("turn_heartbeat_at", { withTimezone: true }),
    turnError: text("turn_error"),
    turnPartial: text("turn_partial"),
    // The running turn's one-line progress note and its cost so far.
    turnNote: text("turn_note"),
    // What the running turn has done so far, newest last: [{tool, about}].
    turnActivity: jsonb("turn_activity"),
    turnCostMicroUsd: bigint("turn_cost_micro_usd", { mode: "number" }).notNull().default(0),
    // Set by the user's stop button; the running turn ends at its next step.
    stopRequested: boolean("stop_requested").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the request that opened the conversation (src/labels.ts).
    // Its turns are in `messages`, on this row.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_assistant_convos_user").on(table.userId, table.updatedAt),
  ]
);

export type AssistantConversation = typeof assistantConversations.$inferSelect;

export const assistantHeldActions = pgTable(
  "assistant_held_actions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => assistantConversations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // The account tool the Assistant called, and the kind it belongs to.
    tool: text("tool").notNull(),
    kind: text("kind").notNull(),
    // Exactly what the Assistant passed: what runs if the user presses.
    input: jsonb("input").notNull(),
    // held | running | done | declined | failed
    status: text("status").notNull().default("held"),
    // True when the user had allowed this kind and it ran without a card.
    auto: boolean("auto").notNull().default(false),
    // The tool's answer once it ran: {ok, status, body}.
    result: jsonb("result"),
    // The label of the Assistant's turn that made the call (src/labels.ts).
    // The call runs at it when the user presses, however long after.
    sensitivityLabel: sensitivityLabelColumn(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_assistant_held_convo").on(table.conversationId, table.createdAt),
  ]
);

export type AssistantHeldAction = typeof assistantHeldActions.$inferSelect;

export const assistantAllowances = pgTable("assistant_allowances", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => contributors.id, { onDelete: "cascade" }),
  // Kinds of held action the account allows without asking, in every
  // conversation.
  kinds: jsonb("kinds").notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// A page: something made for a user to keep (a brief, a ranked list, a
// table), by their Assistant or their own agent. Markdown, with embeds that
// show nodes of the graph as they stand when the page is read. Private to
// its user.
export const assistantPages = pgTable(
  "assistant_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    // What the graph held for each embedded node when the page was saved:
    // {id: {status, standing, estimate}}. The page marks what has moved.
    snapshot: jsonb("snapshot").notNull().default({}),
    // Earlier saves, newest last: [{title, body, saved_at}].
    versions: jsonb("versions").notNull().default([]),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The label of the run or request that made the page (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
    // Set while the user shares the page: whoever holds the link reads it.
    shareToken: text("share_token").unique(),
  },
  (table) => [index("idx_assistant_pages_user").on(table.userId, table.savedAt)]
);

export type AssistantPage = typeof assistantPages.$inferSelect;

// ---------------------------------------------------------------------------
// oauth_clients
//
// OAuth 2.1 clients for the remote MCP server (#73 follow-up): hosted MCP
// clients (Claude.ai / Cowork, etc.) register themselves via RFC 7591 dynamic
// client registration, then send users through the authorize/consent flow.
// `clientId` is the public OAuth client_id; the secret (confidential clients
// only) is stored hashed like API keys — high-entropy random material, so a
// fast unsalted SHA-256 is the right construction.
// ---------------------------------------------------------------------------
export const oauthClients = pgTable("oauth_clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: text("client_id").notNull().unique(),
  // NULL for public clients (token_endpoint_auth_method 'none'), which prove
  // possession via PKCE instead of a secret.
  clientSecretHash: text("client_secret_hash"),
  name: text("name").notNull(),
  redirectUris: text("redirect_uris").array().notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method")
    .notNull()
    .default("client_secret_basic"),
  logoUri: text("logo_uri"),
  clientUri: text("client_uri"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ---------------------------------------------------------------------------
// oauth_authorization_requests
//
// One row per authorize→consent→code round-trip. Created (pending) when the
// client hits GET /oauth/authorize; the web consent page approves or denies
// it on behalf of the signed-in user; approval mints the single-use
// authorization code (stored hashed). The row is the code's audit trail:
// which client, which user, which PKCE challenge, when it was consumed.
// ---------------------------------------------------------------------------
export const oauthAuthorizationRequests = pgTable(
  "oauth_authorization_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    redirectUri: text("redirect_uri").notNull(),
    scope: text("scope"),
    state: text("state"),
    // PKCE is mandatory (OAuth 2.1); only S256 is accepted.
    codeChallenge: text("code_challenge").notNull(),
    codeChallengeMethod: text("code_challenge_method").notNull().default("S256"),
    // RFC 8707 resource indicator sent by MCP clients; stored for audit.
    resource: text("resource"),
    status: text("status").notNull().default("pending"), // pending|approved|denied|consumed
    // The consenting account; set at approval.
    userId: uuid("user_id").references(() => contributors.id, {
      onDelete: "cascade",
    }),
    codeHash: text("code_hash").unique(),
    // The label the person approving named for the tokens this consent
    // issues; null until it is approved, and where the approval named none
    // (a deployment whose only label is 'public').
    workLabel: text("work_label").references(() => labels.name),
    // The organization the person approving chose for the client to act as,
    // or null for themselves (docs/organizations.md, "Other credentials").
    actingFor: uuid("acting_for").references(() => contributors.id, { onDelete: "cascade" }),
    // For a client that acts as the person: the organizations they also let
    // it act as, on the calls that name one (docs/organizations.md, "Naming
    // an organization on a call").
    mayActFor: uuid("may_act_for").array().notNull().default(sql`'{}'::uuid[]`),
    // The consent window: an unapproved request dies after this.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // The minted code's own (shorter) lifetime.
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  }
);

// ---------------------------------------------------------------------------
// oauth_tokens
//
// Access and refresh tokens, stored hashed. `grantId` groups every token ever
// issued for one user consent (the initial exchange plus each refresh
// rotation) so refresh-token reuse can revoke the whole grant at once.
// ---------------------------------------------------------------------------
export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id").notNull(),
    clientId: uuid("client_id")
      .notNull()
      .references(() => oauthClients.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    tokenType: text("token_type").notNull(), // 'access' | 'refresh'
    scope: text("scope"),
    // The label every request made with this token works at: the one the
    // person named when they approved the consent, carried through each
    // refresh. Fixed for the life of the grant.
    workLabel: workLabelColumn(),
    // The organization the grant acts as, carried through each refresh, or
    // null for the person's own.
    actingFor: uuid("acting_for").references(() => contributors.id, { onDelete: "cascade" }),
    // The organizations a call made with a person's own grant may name to be
    // made as, carried through each refresh. Each call is checked against the
    // person's standing there then; an admin there takes its organization out.
    mayActFor: uuid("may_act_for").array().notNull().default(sql`'{}'::uuid[]`),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_oauth_tokens_grant").on(table.grantId),
    index("idx_oauth_tokens_user").on(table.userId),
  ]
);

// ---------------------------------------------------------------------------
// contributions
// ---------------------------------------------------------------------------
export const contributions = pgTable(
  "contributions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Nullable for intake contributions (#157): a 'propose_claim' or
    // 'propose_source' suggestion has no target claim while pending — nothing
    // touches the claims table until review accepts it. On acceptance the
    // materialized (or matched) claim id is written here, so accepted intake
    // rows read like any other contribution on their claim's page.
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "cascade",
    }),
    contributorId: uuid("contributor_id")
      .notNull()
      .references(() => contributors.id),
    contributionType: text("contribution_type").notNull(),
    content: text("content").notNull(),
    evidenceUrls: text("evidence_urls").array().notNull().default([]),
    // Research a mandate funds submits what it finds as contributions
    // (Part VII): the mandate, shown as "a funded mandate" and never by
    // name (§IV.5/§VI.3), and the budget job its review is metered to. A
    // mandate's contribution builds no one's reputation and earns no owls.
    grantId: uuid("grant_id").references((): AnyPgColumn => grants.id, {
      onDelete: "set null",
    }),
    // The person who put it on the record for an organization, where the
    // organization chose to name them (docs/organizations.md, "Who acted";
    // services/named-person.ts). Null otherwise, and always for a person's own.
    namedPerson: text("named_person"),
    fundedByJobId: uuid("funded_by_job_id"),
    // The research run that submitted it, when one did: its review is paid
    // from the contribution budget that run was delegated.
    researchRunId: uuid("research_run_id").references((): AnyPgColumn => researchRuns.id, {
      onDelete: "set null",
    }),
    // What reviewing it cost, metered across every attempt. NULL until a
    // review has run.
    reviewCostMicroUsd: bigint("review_cost_micro_usd", { mode: "number" }),
    // The Contribution Reviewer's run on it: the latest attempt's, written
    // when that run opens, so its progress can be followed live
    // (services/work-progress.ts). No FK, like llm_usage.run_id.
    reviewRunId: uuid("review_run_id"),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    reviewStatus: text("review_status").notNull().default("pending"),
    // Why the reviewer escalated (#178). Written by record_review_decision's
    // escalate (formerly escalate_to_arbitrator) so the reason reaches the
    // Arbitrator first; the review record carries the fuller reasoning.
    escalationReason: text("escalation_reason"),
    // Why the Arbitrator sent the contribution to humans with
    // flag_for_human_review (#713): a human opening the case reads why, and
    // the action is not a quiet one (§IV.4, §V.3).
    humanReviewReason: text("human_review_reason"),
    mergeTargetClaimId: uuid("merge_target_claim_id").references(
      () => claims.id
    ),
    // A contribution about one of the node's arguments (#541): the argument
    // an add_instance says a source makes, a propose_split would divide, or
    // a propose_merge would join with merge_target_argument_id (both on the
    // contribution's node). Null for a contribution about the node itself.
    argumentId: uuid("argument_id").references((): AnyPgColumn => arguments_.id, {
      onDelete: "set null",
    }),
    mergeTargetArgumentId: uuid("merge_target_argument_id").references((): AnyPgColumn => arguments_.id, {
      onDelete: "set null",
    }),
    proposedCanonicalForm: text("proposed_canonical_form"),
    // For a proposed node (propose_claim, propose_question, propose_quantity):
    // whether its first assessment runs as soon as review accepts it, which
    // is the default (docs/accounts.md, "Proposing a node"). False when the
    // proposer chose to propose without assessing: the node then waits for
    // the graph's own allocation like any other.
    assessOnAccept: boolean("assess_on_accept").notNull().default(true),
    // For a propose_source: the most of the nodes its reading brings in
    // that are assessed on the submitter's orders once the document is read
    // (source-follow-service.ts). Null or 0: reading only.
    assessClaimsMax: integer("assess_claims_max"),
    // 'propose_artifact' intake: which kind of artifact (its subtype) and
    // any parts of its suggested structure the proposer gave
    // (proposedArtifactSchema in src/schemas/kinds.ts). The specification's
    // words ride in proposed_canonical_form, as a proposed node's wording
    // does. Null for every other type.
    proposedArtifact: jsonb("proposed_artifact"),
    // Which side of the node an admitted proposal's words fall on, as the
    // Matcher found (matcher.ts, MatchedInstanceStance). Null until then.
    admittedStance: text("admitted_stance"),
    // 'propose_source' intake (#157): the stored document awaiting review. A
    // source row is inert until extraction runs — it appears in no read path
    // except through claim instances — so storing the submission verbatim
    // before review is safe.
    sourceId: uuid("source_id").references(() => sources.id),
    // A `challenge` filed against a formal statement during its review
    // period (docs/mathematics.md §5.6): which statement it names. An upheld
    // challenge returns the statement to 'reviewed' and pays the review
    // award. SET NULL so the contribution outlives a retired statement.
    challengedFormalizationId: uuid("challenged_formalization_id").references(
      (): any => claimFormalizations.id,
      { onDelete: "set null" }
    ),
    // A `challenge` filed against an accepted prize claim inside its
    // challenge window (§8.5): which prize claim it names. Admission by the
    // Reviewer pauses that claim's window.
    challengedPrizeClaimId: uuid("challenged_prize_claim_id").references(
      (): any => prizeClaims.id,
      { onDelete: "set null" }
    ),
    // A contribution made through a published page on its node
    // (docs/outward-acts.md, "What the public says back"): a challenge to
    // the page, or a proposal to the node made from it. Which page it
    // names. It is reviewed as any contribution on the node is. The graph
    // that published the page learns of it from the mirror's feed. SET NULL
    // so the contribution outlives a publication.
    aboutPublishedPageId: uuid("about_published_page_id").references(
      (): any => publishedPages.id,
      { onDelete: "set null" }
    ),
    // A propose_request addressed to a mandate another graph published here
    // (docs/published-pages.md, "A published mandate"): which one. The
    // contributor chose it, so the request the Reviewer files on acceptance
    // is addressed to it whatever the Reviewer passes as addressed_to.
    addressedToFaceId: uuid("addressed_to_face_id").references((): AnyPgColumn => labelFaces.id, {
      onDelete: "set null",
    }),
    // Crash-safe processing claim, mirroring the Steward's stewarded_at
    // reclaim (#218): the pipeline handler atomically stamps this before
    // running, so duplicate messages (recovery-sweep re-enqueues, SQS
    // redelivery, multi-process races) no-op, and a claim older than the
    // reclaim window counts as abandoned. One column serves both the
    // pending->review and escalated->arbitration phases — their statuses are
    // disjoint.
    reviewClaimedAt: timestamp("review_claimed_at", { withTimezone: true }),
    // Attempts consumed in the current phase (reset on escalation). The
    // recovery sweep stops re-driving a row at the attempt cap so a poisoned
    // contribution cannot burn LLM spend forever.
    reviewAttempts: integer("review_attempts").notNull().default(0),
    // The label of the request or run that submitted this (src/labels.ts).
    // Its review runs at it, whichever worker or sweep picks it up, and so
    // does its arbitration when the reviewer escalates.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_contributions_claim").on(table.claimId),
    index("idx_contributions_contributor").on(table.contributorId),
    index("idx_contributions_status").on(table.reviewStatus),
    index("idx_contributions_research_run").on(table.researchRunId).where(sql`research_run_id IS NOT NULL`),
    index("idx_contributions_funded_by_job").on(table.fundedByJobId).where(sql`funded_by_job_id IS NOT NULL`),
  ]
);

// ---------------------------------------------------------------------------
// stated_views (§II.7)
//
// A view an account states on a node to the graph directly: what the
// speaker submitted, in its own terms. It is filed as a contribution
// (contribution_type 'state_view') so that it passes the Contribution
// Reviewer like any outside material, and its text is stored as a source
// (contributions.source_id) when it is submitted. When the Reviewer admits
// it, the statement becomes an instance of the node, `instance_id` is set,
// and the speaker's declared stake is recorded in source_interests. From
// then on the instance is the graph's record of the view: it follows the
// node through merges and splits, and reads take the node and the stance
// from it. This row keeps what was said as it was said, and what has to be
// remembered between submission and admission.
//
// Nothing here is updated after admission, and a later statement by the
// same account on the same node is a new row with a new source: both stay,
// dated, and the newer is the one shown as current.
//
// The row holds the speaker's statement, reasons and stake as text, and the
// stake is written nowhere else until admission, so it carries a label of
// its own (src/labels.ts): the label of the request that filed it, the same
// as the source and the contribution written beside it.
// ---------------------------------------------------------------------------
export const statedViews = pgTable(
  "stated_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id, { onDelete: "cascade" }),
    // Null until the Reviewer admits the statement.
    instanceId: uuid("instance_id").references(() => claimInstances.id, {
      onDelete: "set null",
    }),
    // How the speaker stands toward the node, in its own terms:
    // STATED_VIEW_STANCES in src/schemas/common.ts. Free text, like
    // claim_instances.stance, so a new value needs no migration.
    stance: text("stance").notNull(),
    // A probability the speaker gives for a claim, against the claim as
    // worded when it was stated.
    statedProbability: real("stated_probability"),
    // A figure the speaker gives for a quantity, in the estimate shape
    // (quantityEstimateSchema in src/schemas/kinds.ts).
    statedEstimate: jsonb("stated_estimate"),
    // The view, in the speaker's words.
    statement: text("statement").notNull(),
    // The speaker's reasons, when it gave any. Admitted reasons go to the
    // node's Steward and are heard as §V.2 requires.
    reasons: text("reasons"),
    // What the speaker says it stands to gain or lose by the answer. Null
    // when it declared that it has no stake.
    stake: text("stake"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("idx_stated_views_contribution").on(table.contributionId),
    index("idx_stated_views_instance").on(table.instanceId),
    check(
      "ck_stated_views_probability",
      sql`${table.statedProbability} IS NULL OR (${table.statedProbability} >= 0 AND ${table.statedProbability} <= 1)`
    ),
  ]
);

// ---------------------------------------------------------------------------
// contribution_reviews
// ---------------------------------------------------------------------------
export const contributionReviews = pgTable("contribution_reviews", {
  id: uuid("id").primaryKey().defaultRandom(),
  contributionId: uuid("contribution_id")
    .notNull()
    .references(() => contributions.id, { onDelete: "cascade" }),
  decision: text("decision").notNull(),
  reasoning: text("reasoning").notNull(),
  confidence: real("confidence").notNull(),
  policyCitations: text("policy_citations").array().notNull().default([]),
  // Suspected bad faith (#71) — distinct from rejected-on-the-merits. Only
  // meaningful alongside a 'reject' decision; drives the contributor's
  // must-pay standing and a reputation penalty. Appealable like any review.
  suspectedBadFaith: boolean("suspected_bad_faith").notNull().default(false),
  // 'spam' | 'vandalism' | 'sybil' | 'misinformation' when flagged.
  badFaithCategory: text("bad_faith_category"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  reviewedBy: text("reviewed_by").notNull().default("contribution_reviewer"),
  // True once an audit re-review replaced this decision (#180): the row stays
  // as history, but exactly one non-superseded review is live per contribution
  // and get_recent_decisions shows only live ones.
  superseded: boolean("superseded").notNull().default(false),
  // The label of the run that reviewed (src/labels.ts).
  sensitivityLabel: sensitivityLabelColumn(),
});

// ---------------------------------------------------------------------------
// appeals
// ---------------------------------------------------------------------------
export const appeals = pgTable(
  "appeals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id, { onDelete: "cascade" }),
    originalReviewId: uuid("original_review_id")
      .notNull()
      .references(() => contributionReviews.id),
    appellantId: uuid("appellant_id")
      .notNull()
      .references(() => contributors.id),
    appealReasoning: text("appeal_reasoning").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    status: text("status").notNull().default("pending"),
    // Crash-safe arbitration claim + attempt cap — same recovery mechanics as
    // contributions.review_claimed_at (#218).
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    arbitrationAttempts: integer("arbitration_attempts").notNull().default(0),
    // The label of the request or run that filed the appeal (src/labels.ts);
    // the arbitration it asks for runs at it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_appeals_contribution").on(table.contributionId),
    index("idx_appeals_status").on(table.status),
  ]
);

// ---------------------------------------------------------------------------
// arbitration_results
// ---------------------------------------------------------------------------
export const arbitrationResults = pgTable("arbitration_results", {
  id: uuid("id").primaryKey().defaultRandom(),
  contributionId: uuid("contribution_id")
    .notNull()
    .references(() => contributions.id, { onDelete: "cascade" }),
  appealId: uuid("appeal_id").references(() => appeals.id),
  outcome: text("outcome").notNull(),
  decision: text("decision").notNull(),
  reasoning: text("reasoning").notNull(),
  // Bad-faith finding by the second instance (#213), mirroring the review
  // columns: only meaningful alongside an 'uphold_original' outcome, and the
  // consequences apply only when the case arrived by escalation (an appealed
  // rejection already applied its outcome). Appealable like any finding.
  suspectedBadFaith: boolean("suspected_bad_faith").notNull().default(false),
  // 'spam' | 'vandalism' | 'sybil' | 'misinformation' when flagged.
  badFaithCategory: text("bad_faith_category"),
  consensusAchieved: boolean("consensus_achieved"),
  modelVotes: jsonb("model_votes"),
  humanReviewRecommended: boolean("human_review_recommended")
    .notNull()
    .default(false),
  arbitratedAt: timestamp("arbitrated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  arbitratedBy: text("arbitrated_by").notNull().default("dispute_arbitrator"),
  // The label of the run that ruled (src/labels.ts).
  sensitivityLabel: sensitivityLabelColumn(),
});

// ---------------------------------------------------------------------------
// reputation_events
//
// Append-only ledger of every reputation change (#71) — the audit trail that
// makes `contributors.reputation_score` load-bearing instead of a static
// default. One row per change, with the score after applying it, so a
// contributor's standing is always reconstructible and reversible (appeal
// overturns insert a compensating event rather than editing history).
// ---------------------------------------------------------------------------
export const reputationEvents = pgTable(
  "reputation_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contributorId: uuid("contributor_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // Nullable so the ledger outlives a deleted contribution/claim.
    contributionId: uuid("contribution_id").references(() => contributions.id, {
      onDelete: "set null",
    }),
    reviewId: uuid("review_id").references(() => contributionReviews.id, {
      onDelete: "set null",
    }),
    delta: real("delta").notNull(),
    scoreAfter: real("score_after").notNull(),
    // 'contribution_accepted' | 'contribution_rejected' | 'bad_faith_flag' |
    // 'appeal_overturned' | 'manual_adjustment'
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request behind the change (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_reputation_events_contributor_time").on(
      table.contributorId,
      table.createdAt
    ),
    index("idx_reputation_events_contribution").on(table.contributionId),
  ]
);

// ---------------------------------------------------------------------------
// curation_requests
//
// The inputs a `curate` ledger action reads (#363). Curation is chosen and
// funded work, not a fire-and-forget message: a Steward's escalation, the
// reconcile-candidate scan, or an operator records a structural concern
// here and opens (or reopens) the anchor claim's `curate:<claim_id>` row;
// the mandates value that row and the engine executor runs it once it is
// covered. One funded run reads every live request on its anchor, the way
// a lookout run reads its queued events, and marks them consumed. A repeat
// of a live request (same anchor, same other claim, same source) is a
// repeat, not a new request.
// ---------------------------------------------------------------------------
export const curationRequests = pgTable(
  "curation_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    anchorClaimId: uuid("anchor_claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // The suspected duplicate / counterpart, when the requester knows it.
    otherClaimId: uuid("other_claim_id").references(() => claims.id, {
      onDelete: "cascade",
    }),
    // steward_escalation | consistency_sweep | audit | matcher | reconcile_candidate | operator | commission
    source: text("source").notNull(),
    concern: text("concern").notNull(),
    // What the requester suspects is wrong (#955), from CURATION_DEFECTS in
    // services/curation-service.ts: duplicate | conflation | wrong_kind |
    // mislabeled_edge | missing_link | bad_merge | other. Every request
    // records one; null only on requests recorded before it existed (the
    // migration classified the Matcher's and the scan's as duplicate).
    defect: text("defect"),
    // reconcile_candidate: the scan's similarity score (0–1). Null otherwise.
    signal: real("signal"),
    // The claim whose Steward escalated (bounds live escalations per claim).
    requestedByClaimId: uuid("requested_by_claim_id").references(
      () => claims.id,
      { onDelete: "set null" }
    ),
    // The escalating agent_runs row, when tracing recorded one.
    requestedByRunId: uuid("requested_by_run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    consumedByActionId: uuid("consumed_by_action_id").references(
      () => actions.id,
      { onDelete: "set null" }
    ),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    // The label of the run or request that asked (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_curation_requests_live")
      .on(
        table.anchorClaimId,
        sql`COALESCE(${table.otherClaimId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        table.source,
        table.sensitivityLabel
      )
      .where(sql`consumed_at IS NULL`),
    index("idx_curation_requests_anchor_live")
      .on(table.anchorClaimId)
      .where(sql`consumed_at IS NULL`),
    index("idx_curation_requests_requester_live")
      .on(table.requestedByClaimId)
      .where(sql`consumed_at IS NULL`),
    check(
      "ck_curation_requests_source",
      sql`source IN ('steward_escalation', 'consistency_sweep', 'audit', 'matcher', 'reconcile_candidate', 'operator', 'commission')`
    ),
    check(
      "ck_curation_requests_defect",
      sql`defect IS NULL OR defect IN ('duplicate', 'conflation', 'wrong_kind', 'mislabeled_edge', 'missing_link', 'bad_merge', 'other')`
    ),
  ]
);

export type CurationRequest = typeof curationRequests.$inferSelect;

// ---------------------------------------------------------------------------
// reconciliation_events
//
// An append-only audit log of the Curator's re-individuation surgery (§V.4):
// every merge and split primitive records what it changed, in enough detail to
// be reversed. `reversed` flags an event that has been undone.
// ---------------------------------------------------------------------------
export const reconciliationEvents = pgTable("reconciliation_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  // 'merge' | 'change_kind' | 'create_claim' | 'add_edge' | 'remove_edge' |
  // 'reassign_instance' | 'link_claims' | 'unlink_claims' | 'set_definition' |
  // 'reclassify' | 'reverse' (a reversal, naming the event it undid)
  operation: text("operation").notNull(),
  reasoning: text("reasoning").notNull().default(""),
  // Operation-specific snapshot sufficient to reverse the change (moved ids,
  // pre-flip stances, deleted edge rows, previous state, …).
  payload: jsonb("payload").notNull().default({}),
  reversed: boolean("reversed").notNull().default(false),
  createdBy: text("created_by").notNull().default("curator"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  // Who may read this row (src/labels.ts), stamped from the usage context
  // when it is written.
  sensitivityLabel: sensitivityLabelColumn(),
});

// ---------------------------------------------------------------------------
// claim_state_changes
//
// One row per change to a node's lifecycle state (claims.state): archived,
// restored, merged, un-merged, deprecated (#962). The state column says what a
// node is now; this says when it became so, who did it, why, and which nodes
// carry on what it stated (`successor_ids`: a merge's survivor, a split's
// parts). Before it, an archive was a bare UPDATE and left a node reading as
// dead with nothing to say who retired it or where its proposition went.
// Append-only. The node's history (claim events), the changes stream and the
// refusal a write to a retired node meets all read it.
// ---------------------------------------------------------------------------
export const claimStateChanges = pgTable(
  "claim_state_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    fromState: text("from_state").notNull(),
    toState: text("to_state").notNull(),
    // Who made the change: 'curator' for surgery, 'operator:<name>' for a
    // script an operator ran.
    actor: text("actor").notNull(),
    reason: text("reason").notNull(),
    // Nodes that carry on what this one stated, when there are any.
    successorIds: uuid("successor_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // The cohort an archive script retired the node with (its file's name or
    // epoch tag), so one retirement reads as one act.
    cohort: text("cohort"),
    // The Curator's reversible-surgery event the change was part of.
    reconciliationEventId: uuid("reconciliation_event_id").references(() => reconciliationEvents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_claim_state_changes_claim").on(table.claimId, table.createdAt)]
);

// ---------------------------------------------------------------------------
// audit_log
//
// The durable stewardship audit trail (#100). The constitution and the
// Steward's prompt promise one ("Log All Changes", "maintain an accurate audit
// trail", §II.1/§IV.4), and log_stewardship_decision is where the Steward records
// its reasoning — so those records must outlive the tool result. Append-only:
// one row per logged decision. Distinct from reconciliation_events (the
// Curator's reversible-surgery snapshots) — this is reasoning, not undo state.
// ---------------------------------------------------------------------------
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // Free-form action label, e.g. 'reassessed', 'updated_canonical_form',
    // 'no_action_needed' — the tool schema deliberately leaves this open.
    action: text("action").notNull(),
    reasoning: text("reasoning").notNull().default(""),
    // Which agent logged it. Only the Steward writes today; the column keeps
    // the trail reusable without a schema change.
    createdBy: text("created_by").notNull().default("claim_steward"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request that made the entry (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
    // The run that made the entry, where one did and said so. Recorded for a
    // judgment left standing (action 'left_standing'; services/
    // left-standing-service.ts), so that a reader can open the run that
    // examined the node. No foreign key, like llm_usage.run_id.
    runId: uuid("run_id"),
  },
  (table) => [index("idx_audit_log_claim_time").on(table.claimId, table.createdAt)]
);

// ---------------------------------------------------------------------------
// audit_runs
//
// One row per Audit Agent invocation (#180) — created when the audit is
// requested, before it runs. Serves three jobs at once: it is the dedupe
// gate (dedupe_key makes "one sweep per day" and "one audit per bad-faith
// flag" a DB constraint, safe across concurrent ECS tasks), the run's
// identity that findings attach to, and the heartbeat that makes a dormant
// audit subsystem observable — this table being empty IS the #180 bug report.
// ---------------------------------------------------------------------------
export const auditRuns = pgTable(
  "audit_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // 'decision_audit' | 'pattern_analysis' | 'contributor_review' |
    // 'anomaly_investigation' — the AuditMessage interface.
    auditType: text("audit_type").notNull(),
    context: text("context").notNull().default(""),
    // What caused the run: 'arbitration_overturn' | 'bad_faith_flag' |
    // 'scheduled_sweep' | 'suspension_review' | 'manual'.
    triggeredBy: text("triggered_by").notNull().default("manual"),
    // Idempotency key for triggers that must fire at most once per subject
    // (e.g. 'sweep:2026-07-18', 'bad-faith:<contribution_id>'). Null for
    // triggers that may repeat.
    dedupeKey: text("dedupe_key"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Set when the worker finishes the run; a stale null marks a run that
    // was enqueued but never completed.
    completedAt: timestamp("completed_at", { withTimezone: true }),
    findingsCount: integer("findings_count").notNull().default(0),
    // The `audit` ledger action that runs this audit (#363): an audit is
    // funded like any other work, and this row stays its record.
    actionId: uuid("action_id").references(() => actions.id, {
      onDelete: "set null",
    }),
    // The mandate this audit examines, when it examines one (a posted
    // bounty names its posting mandate). Recusal (#363): no mandate values
    // or funds an audit of itself, enforced by a trigger on
    // action_allocations as well as by the valuers.
    subjectGrantId: uuid("subject_grant_id").references(() => grants.id, {
      onDelete: "set null",
    }),
    // A prize audit (docs/mathematics.md §8.6): funded from this bounty's
    // prize-review reserve rather than valued by a mandate.
    bountyId: uuid("bounty_id").references(() => bounties.id, {
      onDelete: "set null",
    }),
    // The label the audit was asked for at (src/labels.ts): the run or
    // request that asked, or, for one a timer opens, the thing audited.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_audit_runs_action").on(table.actionId),
    uniqueIndex("uq_audit_runs_dedupe_key")
      .on(table.dedupeKey)
      .where(sql`dedupe_key IS NOT NULL`),
    index("idx_audit_runs_requested").on(table.requestedAt),
  ]
);

// ---------------------------------------------------------------------------
// audit_findings
//
// Durable audit findings (#180): what flag_issue writes. A finding is the
// decision record every audit consequence must trace to — the audit tools
// that change contributor standing require a finding_id, mirroring the
// every-change-traces-to-its-decision invariant of reputation_events. The
// typed FK columns (claim/contribution/review/contributor) let findings feed
// re-review and appeals; status gives later runs memory, so a sweep doesn't
// rediscover and re-punish the same pattern.
// ---------------------------------------------------------------------------
export const auditFindings = pgTable(
  "audit_findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Nullable so the tool still records when invoked outside a tracked run.
    runId: uuid("run_id").references(() => auditRuns.id, {
      onDelete: "set null",
    }),
    // 'low' | 'medium' | 'high' | 'critical'
    severity: text("severity").notNull(),
    // 'decision_quality' | 'consistency' | 'process_compliance' |
    // 'bias_detected' | 'manipulation_suspected'
    category: text("category").notNull(),
    description: text("description").notNull(),
    evidence: text("evidence").notNull(),
    recommendation: text("recommendation").notNull(),
    // 'open' | 'resolved' | 'dismissed'
    status: text("status").notNull().default("open"),
    resolutionNote: text("resolution_note"),
    resolvedBy: text("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    // Typed targets, all nullable — a finding names what it is about.
    claimId: uuid("claim_id").references(() => claims.id, {
      onDelete: "set null",
    }),
    contributionId: uuid("contribution_id").references(() => contributions.id, {
      onDelete: "set null",
    }),
    reviewId: uuid("review_id").references(() => contributionReviews.id, {
      onDelete: "set null",
    }),
    contributorId: uuid("contributor_id").references(() => contributors.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the audit run that recorded it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_audit_findings_status").on(table.status, table.createdAt),
    index("idx_audit_findings_contributor").on(table.contributorId),
    index("idx_audit_findings_contribution").on(table.contributionId),
  ]
);

// ---------------------------------------------------------------------------
// claim_formalizations
//
// A claim's formal statement (docs/mathematics.md §5.1): its own table, not
// columns on `claims`, because a statement has a lifecycle with more than
// one live row (a draft beside the published one), prizes and attempts pin
// it by id and by hash, the claims row is hot, and provenance needs columns
// of its own. Statuses: draft | reviewed | published | retired. At most one
// PUBLISHED statement per claim (uq_formalization_published); versions are
// unique per claim and chain through superseded_by.
//
// Two hashes on purpose: source_hash is what a reader or an outside solver
// recomputes from the published text and the pin; expr_hash is what the
// checker compares. The prize terms cite both.
// ---------------------------------------------------------------------------
export const claimFormalizations = pgTable(
  "claim_formalizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // RESTRICT: a statement that prizes and attempts pin must not vanish
    // under a claim delete; the claim is merged or archived, never dropped.
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "restrict" }),
    version: integer("version").notNull(),
    language: text("language").notNull().default("lean4"),
    // The pin: e.g. 'mathlib-v4.33.1', 'leanprover/lean4:v4.33.1', the full
    // Mathlib commit SHA, its tag when one exists, and the checker image
    // digest the statement was elaborated in (§5.5).
    pinId: text("pin_id").notNull(),
    leanToolchain: text("lean_toolchain").notNull(),
    mathlibRev: text("mathlib_rev").notNull(),
    mathlibTag: text("mathlib_tag"),
    imageDigest: text("image_digest").notNull(),
    // 'Minerval.S<8 hex of claim id>_v<version>' (§5.4).
    namespace: text("namespace").notNull(),
    // The statement file, verbatim.
    statementSource: text("statement_source").notNull(),
    // sha256 over normalized source + pin, for the public record.
    sourceHash: text("source_hash").notNull(),
    // Structural hash of the elaborated body, for the checker.
    exprHash: text("expr_hash").notNull(),
    // Pretty-printed proposition.
    ppType: text("pp_type").notNull(),
    // Mathlib constants the statement references.
    constants: jsonb("constants").notNull(),
    // Axioms used by any definitions the statement introduces.
    definitionsAxioms: jsonb("definitions_axioms").notNull(),
    // An `example` witnessing satisfiable hypotheses elaborated.
    witnessPresent: boolean("witness_present").notNull(),
    // The statement introduces a definition Mathlib lacks, written by the
    // Steward (or taken from a public formalization project) and declared
    // as its own in the correspondence note (docs/mathematics.md §5.4).
    ownDefinitions: boolean("own_definitions").notNull().default(false),
    // Reader-facing note, graph voice.
    correspondence: text("correspondence"),
    // Audit-facing; may name tools and checks.
    reviewNotes: text("review_notes"),
    status: text("status").notNull().default("draft"),
    // 'claim_steward' | 'contributor:<uuid>'
    authoredBy: text("authored_by").notNull(),
    model: text("model"),
    createdByRunId: uuid("created_by_run_id"),
    reviewedByRunId: uuid("reviewed_by_run_id"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    // published_at + FORMALIZATION_REVIEW_PERIOD_DAYS: no bounty binds
    // before this (§5.6).
    reviewPeriodEndsAt: timestamp("review_period_ends_at", {
      withTimezone: true,
    }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    retireReason: text("retire_reason"),
    supersededBy: uuid("superseded_by").references(
      (): any => claimFormalizations.id
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    unique("uq_claim_formalizations_claim_version").on(
      table.claimId,
      table.version,
      table.sensitivityLabel
    ),
    uniqueIndex("uq_formalization_published")
      .on(table.claimId, table.sensitivityLabel)
      .where(sql`status = 'published'`),
    index("idx_claim_formalizations_claim").on(table.claimId),
  ]
);

// ---------------------------------------------------------------------------
// lean_checks
//
// The server-side truth for every check the platform ever runs (§5.1) —
// the Steward's scratch re-run, the solver's iteration, a prize verdict.
// mode: prize | attempt | steward; kind: proof | disproof; verdict:
// accepted | rejected | error (an error is never evidence, §5.2). The
// unique constraint makes a re-run of the same submission under the same
// checker version and mode a no-op, which is the dedup the tools rely on.
// prize_claim_id and attempt_id are plain uuids: prize_claims points back
// at this table by lean_check_id, and a check must be insertable before the
// row that will cite it.
// ---------------------------------------------------------------------------
export const leanChecks = pgTable(
  "lean_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    formalizationId: uuid("formalization_id")
      .notNull()
      .references(() => claimFormalizations.id),
    mode: text("mode").notNull(),
    kind: text("kind").notNull(),
    submissionSha256: text("submission_sha256").notNull(),
    // Verbatim, checker header excluded.
    submissionSource: text("submission_source").notNull(),
    // contributor:<uuid> | math_solver | claim_steward
    submittedBy: text("submitted_by").notNull(),
    prizeClaimId: uuid("prize_claim_id"),
    attemptId: uuid("attempt_id"),
    runId: uuid("run_id"),
    verdict: text("verdict").notNull(),
    // The per-gate record (§5.2).
    checks: jsonb("checks").notNull(),
    diagnostics: jsonb("diagnostics").notNull(),
    truncated: boolean("truncated").notNull().default(false),
    // wall_ms, cpu_ms, max_rss_mb, exit_code, killed
    resource: jsonb("resource").notNull(),
    pinId: text("pin_id").notNull(),
    imageDigest: text("image_digest").notNull(),
    checkerVersion: text("checker_version").notNull(),
    // An outside checker's result when requested; never decisive.
    secondOpinion: jsonb("second_opinion"),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    unique("uq_lean_checks_submission").on(
      table.formalizationId,
      table.submissionSha256,
      table.checkerVersion,
      table.mode,
      table.sensitivityLabel
    ),
    index("idx_lean_checks_formalization").on(table.formalizationId),
    index("idx_lean_checks_submission_sha256").on(table.submissionSha256),
  ]
);

// ---------------------------------------------------------------------------
// proof_attempts
//
// One row per solver attempt on a published statement (§7.9): the ledger
// action it ran under, its budget ceiling and spend, the notebook, the
// report, and the check that verified its result if any. status: running |
// completed | failed | cancelling | cancelled | refused | budget | orphaned |
// stale_formalization; outcome: proof | disproof | partial | reduction |
// negative | none. heartbeat_at is stamped every turn so the reopen sweep
// can tell a dead worker from a long one.
// ---------------------------------------------------------------------------
export const proofAttempts = pgTable(
  "proof_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id").notNull(),
    formalizationId: uuid("formalization_id")
      .notNull()
      .references(() => claimFormalizations.id),
    actionId: uuid("action_id").references(() => actions.id),
    runId: uuid("run_id"),
    grantId: uuid("grant_id"),
    jobId: uuid("job_id"),
    model: text("model").notNull(),
    // standard | max (§7.2)
    variant: text("variant").notNull(),
    effort: text("effort").notNull(),
    status: text("status").notNull().default("running"),
    outcome: text("outcome"),
    report: jsonb("report"),
    leanProof: text("lean_proof"),
    leanCheckId: uuid("lean_check_id").references(() => leanChecks.id),
    notebook: jsonb("notebook").notNull().default({}),
    // A calibration run on a settled problem (§7.5): exempt from the review
    // period, never a result the claim's status depends on.
    isCalibration: boolean("is_calibration").notNull().default(false),
    // cost_est × (1 + ATTEMPT_OVERAGE_FRACTION): the beforeTurn hook stops
    // the loop here (§7.3).
    ceilingMicroUsd: bigint("ceiling_micro_usd", { mode: "number" }).notNull(),
    spentMicroUsd: bigint("spent_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    turns: integer("turns").notNull().default(0),
    compactions: integer("compactions").notNull().default(0),
    servedModels: jsonb("served_models"),
    // When the report and notebook became public.
    publishedAt: timestamp("published_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_proof_attempts_claim").on(table.claimId),
    index("idx_proof_attempts_status").on(table.status),
    index("idx_proof_attempts_formalization").on(table.formalizationId),
    check("ck_proof_attempts_ceiling", sql`ceiling_micro_usd > 0`),
    check("ck_proof_attempts_spent", sql`spent_micro_usd >= 0`),
  ]
);

// ---------------------------------------------------------------------------
// platform_flags
//
// Operator switches read at runtime without a deploy (§7.3): a
// `solver_paused` row polled by the solver's beforeTurn hook halts a run
// mid-attempt. Key/value so a later switch is a row, not a migration.
// ---------------------------------------------------------------------------
export const platformFlags = pgTable("platform_flags", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ---------------------------------------------------------------------------
// research_runs (#298)
//
// One bounded investigation by the researcher: an administrator (the Claim
// Steward, or a Grantmaker for its mandate) commissions it with a task, a
// model tier, and a dollar ceiling, or it takes up a funded request
// (constitution §VII.3). The row is the durable record of the work: what
// was asked, on which model, what it cost, how it ended, the report it
// returned, and the notebook it kept. The researcher records no assessment;
// its report is evidence the commissioning administrator weighs. Same shape
// as proof_attempts, whose solver is a narrower agent of the same kind that
// runs with Lean, no network, and no constitution.
// ---------------------------------------------------------------------------
export const researchRuns = pgTable(
  "research_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The claim the investigation serves, when it serves one. Cascade: a
    // deleted claim takes its research record with it, as it takes its
    // instances and assessments.
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "cascade" }),
    // The mandate whose Grantmaker launched it, when one did.
    grantId: uuid("grant_id"),
    // The request the run takes up, when a mandate funded one (Part VII):
    // the request's text is the brief, and the outcome is recorded as work
    // on the request for its keeper to judge.
    requestId: uuid("request_id").references((): AnyPgColumn => requests.id, {
      onDelete: "set null",
    }),
    // The agent key of the launcher (claim_steward, grantmaker) and its
    // agent_runs row, so a report is traceable to the run that asked for it.
    requestedBy: text("requested_by").notNull(),
    requesterRunId: uuid("requester_run_id"),
    // The researcher's own agent_runs row, and the job the spend rides on.
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    // The launcher's brief, verbatim: the question, the context, and the
    // guidance it wrote for the researcher.
    task: text("task").notNull(),
    model: text("model").notNull(),
    // strong | standard | cheap: the tier the launcher chose.
    modelTier: text("model_tier").notNull(),
    effort: text("effort"),
    // Whether the constitution was prepended to the researcher's prompt.
    includeConstitution: boolean("include_constitution").notNull().default(true),
    // running | completed | no_report | budget | paused | timeout | refused | failed
    status: text("status").notNull().default("running"),
    // The tools the run was offered, by name, so a reader of the report knows
    // what the researcher could and could not do.
    tools: jsonb("tools").notNull().default([]),
    ceilingMicroUsd: bigint("ceiling_micro_usd", { mode: "number" }).notNull(),
    // For research a mandate funds: the budget its Grantmaker delegated for
    // reviewing the contributions it submits (Part VII). 0 = it submits none.
    contributionBudgetMicroUsd: bigint("contribution_budget_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    spentMicroUsd: bigint("spent_micro_usd", { mode: "number" }).notNull().default(0),
    turns: integer("turns").notNull().default(0),
    servedModels: jsonb("served_models"),
    report: jsonb("report"),
    notebook: jsonb("notebook").notNull().default({}),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    // A commissioned run (commission kind research): the agent session its
    // report returns to (agent_sessions), or, with none waiting, the node
    // whose inbox gets it. Null on a run that reports back only to its session
    // or for a request.
    replyToSession: uuid("reply_to_session"),
    deliverToNode: uuid("deliver_to_node").references((): AnyPgColumn => claims.id, {
      onDelete: "set null",
    }),
    // The examination of a document this run carried out, when it was
    // launched as one (#507). One direction only: an examination's runs
    // are found from here, its spend is theirs, and a continuation run can
    // serve the same examination.
    examinationId: uuid("examination_id").references((): AnyPgColumn => examinations.id, {
      onDelete: "set null",
    }),
    // The label of the run that launched the investigation (src/labels.ts).
    // The report and the notebook are the researcher's, whose run works at
    // the same label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_research_runs_claim").on(table.claimId),
    index("idx_research_runs_examination").on(table.examinationId),
    index("idx_research_runs_grant").on(table.grantId),
    index("idx_research_runs_request").on(table.requestId),
    index("idx_research_runs_status").on(table.status),
    check("ck_research_runs_ceiling", sql`ceiling_micro_usd > 0`),
    check("ck_research_runs_contribution_budget", sql`contribution_budget_micro_usd >= 0`),
    check("ck_research_runs_spent", sql`spent_micro_usd >= 0`),
  ]
);

// ---------------------------------------------------------------------------
// eval_sessions
//
// A commissioned Claude Code session that designs and runs evals of Minerval
// (docs/eval-sessions.md, #1183): commissioned like the Researcher,
// by a person or by an agent from its budget, run on the ledger as an
// `eval_session` row by the eval session worker, in a container of its own
// whose model calls go through the worker's gateway and are metered and
// logged on the session's run. What comes back is kept here: the report, the
// branch its changes were pushed to, and the session's whole transcript, the
// record of the commands and edits the gateway does not see.
export const evalSessions = pgTable(
  "eval_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The ledger row that runs it, and the gateway's agent_runs row: every
    // model call the session made is a step of that run.
    actionId: uuid("action_id"),
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    // Who commissioned it: 'person' (requested_by_user says who), or the
    // agent role that paid from its own budget, with that agent's run.
    requestedBy: text("requested_by").notNull(),
    requestedByUser: uuid("requested_by_user"),
    requesterRunId: uuid("requester_run_id"),
    // The mandate it serves, when a Grantmaker commissioned it.
    grantId: uuid("grant_id"),
    // The claims about Minerval the session bears on (phase 3): its results
    // are submitted as sources on them.
    claimIds: uuid("claim_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // The brief, verbatim: what to measure and why.
    brief: text("brief").notNull(),
    // The commit the session's checkout starts from (a sha or a ref, resolved at launch).
    commitRef: text("commit_ref").notNull(),
    model: text("model").notNull(),
    // What the copy of Minerval starts from (services/eval-data.ts): 'graph',
    // the deployment's own at the session's label, or 'fixtures', the
    // committed corpus clusters. run_logs adds the run log's steps.
    data: text("data").notNull().default("graph"),
    runLogs: boolean("run_logs").notNull().default(false),
    // queued | starting | running | completed | budget | failed | cancelling | cancelled | orphaned
    status: text("status").notNull().default("queued"),
    ceilingMicroUsd: bigint("ceiling_micro_usd", { mode: "number" }).notNull(),
    spentMicroUsd: bigint("spent_micro_usd", { mode: "number" }).notNull().default(0),
    // The part of the spend that was the container's hours.
    hostingMicroUsd: bigint("hosting_micro_usd", { mode: "number" }).notNull().default(0),
    calls: integer("calls").notNull().default(0),
    // sha256 of the token the session's container presents to the gateway.
    // The token itself is never stored: it lives in the worker and the container.
    tokenHash: text("token_hash"),
    // How it was started (ecs | docker) and the task or container it runs as.
    launcher: text("launcher"),
    taskRef: text("task_ref"),
    // What came back: the report (outcome first, findings, what they rest
    // on), the branch the changes were pushed to with its head and the diff
    // stat, and the transcript (gzip of the session's JSONL files).
    report: jsonb("report"),
    branch: text("branch"),
    headSha: text("head_sha"),
    diffStat: text("diff_stat"),
    transcriptGz: bytea("transcript_gz"),
    transcriptBytes: integer("transcript_bytes"),
    // The sources the report was submitted as, on the claims above (phase 3).
    sourceIds: uuid("source_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // Where the report goes when it closes, beside the commissioner's own
    // view of it: an agent's node inbox, or a mandate's.
    deliverToNode: uuid("deliver_to_node"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    // The label the session works at: the one the person named when they
    // commissioned it, or the label of the agent's run that paid for it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_eval_sessions_status").on(table.status),
    index("idx_eval_sessions_user").on(table.requestedByUser),
    index("idx_eval_sessions_grant").on(table.grantId),
    check("ck_eval_sessions_ceiling", sql`ceiling_micro_usd > 0`),
    check("ck_eval_sessions_spent", sql`spent_micro_usd >= 0 AND hosting_micro_usd >= 0`),
  ]
);

// ---------------------------------------------------------------------------
// experiment_sessions
//
// A commissioned Claude Code session that designs and runs an experiment on
// models (docs/experiment-sessions.md, #1351): commissioned like the
// Researcher, by a person or by an agent from its budget, run on
// the ledger as an `experiment_session` row by the experiment session
// worker, in a container of its own on the container session harness. Its
// own calls and its calls to the models under test go through the worker's
// gateway and are metered and logged on the session's run; no call to a
// model under test is relayed before the session has pre-registered what it
// will run and how it will judge the result. What comes back is kept here:
// the pre-registrations, the models it called and which served them, the
// report, the workspace (code, Inspect logs, data) and the transcript.
export const experimentSessions = pgTable(
  "experiment_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actionId: uuid("action_id"),
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    requestedBy: text("requested_by").notNull(),
    requestedByUser: uuid("requested_by_user"),
    requesterRunId: uuid("requester_run_id"),
    grantId: uuid("grant_id"),
    // The claims the experiment bears on: its report is submitted as a source on each.
    claimIds: uuid("claim_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // The brief, verbatim: what to find out and why.
    brief: text("brief").notNull(),
    // The Claude model the session itself runs on.
    model: text("model").notNull(),
    // queued | starting | running | completed | budget | failed | cancelling | cancelled | orphaned
    status: text("status").notNull().default("queued"),
    ceilingMicroUsd: bigint("ceiling_micro_usd", { mode: "number" }).notNull(),
    spentMicroUsd: bigint("spent_micro_usd", { mode: "number" }).notNull().default(0),
    hostingMicroUsd: bigint("hosting_micro_usd", { mode: "number" }).notNull().default(0),
    // Every model call relayed, the session's own and those to models under test.
    calls: integer("calls").notNull().default(0),
    tokenHash: text("token_hash"),
    launcher: text("launcher"),
    taskRef: text("task_ref"),
    // The pre-registrations, in order: [{ n, sha256, at, plan, amends }].
    // The first opens the models under test; each later one is an amendment
    // with its reason, recorded before the calls it covers.
    preregistrations: jsonb("preregistrations").notNull().default(sql`'[]'::jsonb`),
    // The models under test it called: { "<model>": { calls, served: [...] } },
    // the model it asked for and the models that answered.
    modelsUnderTest: jsonb("models_under_test").notNull().default(sql`'{}'::jsonb`),
    // What came back: the report, the workspace's history pushed as a branch
    // of EXPERIMENT_SESSION_REPO with its head (its code, Inspect's logs, its
    // data), and the transcript (gzip of JSONL). A session from before
    // branches kept its workspace here as a gzipped tarball instead.
    report: jsonb("report"),
    branch: text("branch"),
    headSha: text("head_sha"),
    workspaceGz: bytea("workspace_gz"),
    workspaceBytes: integer("workspace_bytes"),
    transcriptGz: bytea("transcript_gz"),
    transcriptBytes: integer("transcript_bytes"),
    sourceIds: uuid("source_ids").array().notNull().default(sql`'{}'::uuid[]`),
    deliverToNode: uuid("deliver_to_node"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    error: text("error"),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_experiment_sessions_status").on(table.status),
    index("idx_experiment_sessions_user").on(table.requestedByUser),
    index("idx_experiment_sessions_grant").on(table.grantId),
    check("ck_experiment_sessions_ceiling", sql`ceiling_micro_usd > 0`),
    check("ck_experiment_sessions_spent", sql`spent_micro_usd >= 0 AND hosting_micro_usd >= 0`),
  ]
);

// ---------------------------------------------------------------------------
// bounties
//
// A public offer bound to one formalization (§8.1): denominated in owls
// (stored as micro-USD at cost, one owl per dollar of metered work), posted
// by a mandate's Grantmaker in two passes and, at or above the autonomy
// threshold, confirmed by a person, and held against that mandate's escrow
// from the moment it opens until it resolves: its amount is a term in the
// mandate's committed money (src/services/prize-commitment.ts), and the
// payout row is what consumes it. Lifecycle: requested → confirm_pending →
// open → claim_pending → paid | resolved_unpaid | open; open →
// house_result_pending → resolved_internally | open | rebinding; open →
// expired | withdrawn | rebinding. At most one LIVE bounty per claim
// (uq_bounty_live_per_claim). No prize fund exists: the escrow the bounty
// holds against is the only source of the prize.
// ---------------------------------------------------------------------------
export const bounties = pgTable(
  "bounties",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "restrict" }),
    formalizationId: uuid("formalization_id")
      .notNull()
      .references(() => claimFormalizations.id, { onDelete: "restrict" }),
    // lean_statement; reserved: steward_judgment | external_resolution
    conditionType: text("condition_type").notNull().default("lean_statement"),
    // proof | disproof | either
    resolution: text("resolution").notNull().default("either"),
    // Owls at cost (micro-USD).
    amountMicroUsd: bigint("amount_micro_usd", { mode: "number" }).notNull(),
    // requested | confirm_pending | open | claim_pending |
    // house_result_pending | rebinding | paid | resolved_internally |
    // resolved_unpaid | expired | withdrawn
    status: text("status").notNull().default("requested"),
    // The official-rules version in force when posted (§8.10).
    rulesVersion: text("rules_version").notNull(),
    // The mandate whose escrow the bounty holds against (§8.1).
    postedByGrantId: uuid("posted_by_grant_id")
      .notNull()
      .references(() => grants.id),
    rationale: text("rationale").notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    openedAt: timestamp("opened_at", { withTimezone: true }),
    // Suspended while any prize claim on the bounty is non-terminal.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    humanConfirmedAt: timestamp("human_confirmed_at", { withTimezone: true }),
    humanConfirmedBy: text("human_confirmed_by"),
    // Withdrawal is prospective only, with notice (BOUNTY_NOTICE_DAYS).
    withdrawEffectiveAt: timestamp("withdraw_effective_at", {
      withTimezone: true,
    }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolutionNote: text("resolution_note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request that posted it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_bounties_claim").on(table.claimId),
    index("idx_bounties_status").on(table.status),
    index("idx_bounties_formalization").on(table.formalizationId),
    check("ck_bounties_amount", sql`amount_micro_usd > 0`),
    uniqueIndex("uq_bounty_live_per_claim")
      .on(table.claimId, table.sensitivityLabel)
      .where(
        sql`status IN ('requested', 'confirm_pending', 'open', 'claim_pending', 'house_result_pending', 'rebinding')`
      ),
  ]
);

// ---------------------------------------------------------------------------
// prize_claims
//
// The money and verification state of one `claim_prize` contribution
// (§8.4), one row per contribution: the contribution carries the written
// account, the review pipeline, appeals, and audit; this row carries the
// state machine. Statuses: queued | checking | check_error | checked |
// in_review | in_challenge_window | payable | defect_award_pending | paid |
// rejected (rejected_stage: check | review | steward) | voided | withdrawn |
// superseded | forfeited. Priority is the contribution's submitted_at;
// tie_group binds claims with equal submitted_at that split a prize. One
// LIVE claim per claimant per statement version
// (uq_prize_claim_live_per_claimant) is the gate's DUPLICATE_LIVE_CLAIM
// refusal, enforced.
// ---------------------------------------------------------------------------
export const prizeClaims = pgTable(
  "prize_claims",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contributionId: uuid("contribution_id")
      .notNull()
      .unique()
      .references(() => contributions.id),
    bountyId: uuid("bounty_id")
      .notNull()
      .references(() => bounties.id),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "restrict" }),
    formalizationId: uuid("formalization_id")
      .notNull()
      .references(() => claimFormalizations.id),
    claimantId: uuid("claimant_id")
      .notNull()
      .references(() => contributors.id),
    // proof | disproof
    direction: text("direction").notNull(),
    status: text("status").notNull().default("queued"),
    rejectedStage: text("rejected_stage"),
    leanCheckId: uuid("lean_check_id").references(() => leanChecks.id),
    // Checker attempts consumed; `error` requeues up to
    // PRIZE_CHECK_MAX_ATTEMPTS, then check_error holds the statement's queue.
    checkAttempts: integer("check_attempts").notNull().default(0),
    tieGroup: uuid("tie_group"),
    // {decision, reason, result_category, statement_defect, run_id, at}
    stewardDecision: jsonb("steward_decision"),
    // new_result | formalization_of_known_proof | reference_to_prior_work |
    // statement_defect
    resultCategory: text("result_category"),
    defectAwardMicroUsd: bigint("defect_award_micro_usd", { mode: "number" }),
    // Set at acceptance: payment waits until this passes (§8.5). The window
    // pauses only while an admitted challenge is open; the pause total is
    // capped at twice the window.
    windowEndsAt: timestamp("window_ends_at", { withTimezone: true }),
    windowPausedMs: bigint("window_paused_ms", { mode: "number" })
      .notNull()
      .default(0),
    auditOutcome: text("audit_outcome"),
    signedOffAt: timestamp("signed_off_at", { withTimezone: true }),
    signedOffBy: text("signed_off_by"),
    // The winner's steps (§8.7): identity, residency, tax form kind,
    // screening result, recorded by, at.
    payee: jsonb("payee"),
    creditName: text("credit_name"),
    toolsDisclosure: text("tools_disclosure"),
    declarations: jsonb("declarations"),
    rulesVersion: text("rules_version").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the request that submitted it (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_prize_claims_bounty_status").on(table.bountyId, table.status),
    index("idx_prize_claims_claimant").on(table.claimantId),
    index("idx_prize_claims_formalization_status").on(
      table.formalizationId,
      table.status
    ),
    uniqueIndex("uq_prize_claim_live_per_claimant")
      .on(table.claimantId, table.formalizationId)
      .where(
        sql`status IN ('queued', 'checking', 'check_error', 'checked', 'in_review', 'in_challenge_window', 'payable', 'defect_award_pending')`
      ),
    check(
      "ck_prize_claims_defect_award",
      sql`defect_award_micro_usd IS NULL OR defect_award_micro_usd >= 0`
    ),
    check("ck_prize_claims_window_paused", sql`window_paused_ms >= 0`),
  ]
);

// ---------------------------------------------------------------------------
// prize_payouts
//
// The discharge of a prize (§8.7, §8.8). v1 pays in owls (kind 'owls',
// provider 'internal'); the row is written before the owl_ledger
// prize_award row, carrying withholding, the tax form kind (w9 | w8ben),
// and the sanctions screening result, so the grant is refused until all
// three are recorded. `cash` is reserved for a rail; the idempotency key
// (prize:<prize_claim_id>:owls | :cash) is what a provider would receive.
// status: pending | sent | paid | failed | reversed.
// ---------------------------------------------------------------------------
export const prizePayouts = pgTable(
  "prize_payouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    prizeClaimId: uuid("prize_claim_id")
      .notNull()
      .references(() => prizeClaims.id),
    // owls | cash
    kind: text("kind").notNull(),
    amountMicroUsd: bigint("amount_micro_usd", { mode: "number" }).notNull(),
    withholdingMicroUsd: bigint("withholding_micro_usd", { mode: "number" })
      .notNull()
      .default(0),
    currency: text("currency").notNull().default("usd"),
    payeeCountry: text("payee_country"),
    taxFormKind: text("tax_form_kind"),
    screeningResult: text("screening_result"),
    provider: text("provider").notNull().default("internal"),
    providerPayeeId: text("provider_payee_id"),
    providerPayoutId: text("provider_payout_id"),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_prize_payouts_claim").on(table.prizeClaimId),
    check("ck_prize_payouts_amount", sql`amount_micro_usd > 0`),
    check(
      "ck_prize_payouts_withholding",
      sql`withholding_micro_usd >= 0 AND withholding_micro_usd <= amount_micro_usd`
    ),
  ]
);

// ---------------------------------------------------------------------------
// attachments
//
// Uploaded files on contributions (§8.4): the Lean source, documents and
// data, and a winner's tax form. Bodies live in Postgres for v1 with a
// `storage` discriminator (db | s3) so an object-store path is a code
// change, not a migration. kind: lean_source | document | dataset | code |
// tax_form; visibility: restricted | public (a Lean source becomes public
// when the Steward accepts the claim; a rejected source stays restricted
// until the bounty closes). Content type is decided by magic bytes against
// an allowlist, never from the client's header.
// ---------------------------------------------------------------------------
export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => contributors.id),
    kind: text("kind").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    storage: text("storage").notNull().default("db"),
    body: bytea("body"),
    storageKey: text("storage_key"),
    visibility: text("visibility").notNull().default("restricted"),
    // pending | clean | flagged | skipped
    scanStatus: text("scan_status").notNull().default("pending"),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the request or run that stored it (src/labels.ts). Who
    // may fetch the bytes is `visibility`, which this does not replace.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_attachments_contribution").on(table.contributionId),
    // Duplicate detection: the same file from another account.
    index("idx_attachments_sha256").on(table.sha256),
    check("ck_attachments_size", sql`size_bytes >= 0`),
    // The body lives where `storage` says it does.
    check(
      "ck_attachments_body_location",
      sql`(storage = 'db' AND body IS NOT NULL) OR (storage = 's3' AND storage_key IS NOT NULL)`
    ),
  ]
);

// agent_reports
//
// The agents' own bug tracker (#366): what raise_issue writes. Every agent
// (and every external agent on the MCP surface) can report, in its own
// words, a system failure, a gap in its tools, or a concrete improvement
// idea. Deliberately NOT audit_log, which is claim-scoped and belongs to the
// claim's history: a report is about the machinery, not the graph, so it
// carries attribution as plain columns (no FKs into agent_runs, which is
// empty when tracing is off, and none into claims, whose history this is
// not part of). Operational telemetry: separately retained, safe to prune by
// last_seen_at.
//
// The same failure recurs across thousands of runs, so the row is an
// upsert: dedupe_key collapses repeats into one row with an occurrence
// count and a last-seen stamp — frequency × severity is the triage signal.
// Reports quote whatever the agent was working on (source text, contribution
// bodies), so body is capped at write time and context_refs holds ids, not
// content.
// ---------------------------------------------------------------------------
export const agentReports = pgTable(
  "agent_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // 'system_failure' | 'tool_gap' | 'improvement' — reportKindEnum in
    // src/schemas/common.ts.
    kind: text("kind").notNull(),
    // 'blocking' | 'degraded' | 'annoyance' | 'idea' — reportSeverityEnum.
    severity: text("severity").notNull(),
    // One line, written as a claim about what is wrong or what should exist.
    title: text("title").notNull(),
    // What the agent was trying to do, what happened, what it expected, and
    // for improvements the concrete proposal.
    body: text("body").notNull().default(""),
    // The tool / prompt / pipeline the report is about, when there is one.
    surface: text("surface"),
    // 'internal' (our own agents) | 'external' (MCP callers). External
    // reports triage in their own queue: a report is cheap to file and "the
    // reviewer's tool is broken" is a convenient thing for a rejected
    // contributor's agent to claim.
    origin: text("origin").notNull().default("internal"),
    // The reporting agent (steward | curator | matcher | ... | mcp).
    agent: text("agent").notNull(),
    // The model that wrote the report, when known.
    model: text("model"),
    // External reports are attributed to the contributor whose key filed
    // them; null for internal agents.
    reporterContributorId: uuid("reporter_contributor_id").references(
      () => contributors.id,
      { onDelete: "set null" }
    ),
    // Optional pointers (claim id, contribution id, source url, job id) as
    // ids only — never quoted content.
    contextRefs: jsonb("context_refs").notNull().default({}),
    // Attribution snapshotted from the usage context at write time. Plain
    // columns, no FKs: run identity only exists when tracing is on.
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    claimId: uuid("claim_id"),
    // 'new' | 'triaged' | 'duplicate' | 'actioned' | 'wontfix' |
    // 'withdrawn' — reportStatusEnum. A sighting on an actioned report is a
    // regression and moves it back to new; withdrawn is the reporter's own
    // reversal through update_issue.
    status: text("status").notNull().default("new"),
    // In a deployment that keeps its agents' reports inside
    // (docs/outward-acts.md, "An agent's report, sent to Minerval's
    // maintainers"): what Audit's triage found the report to be about.
    // 'minerval' is the machinery every deployment runs, and only such a
    // report is offered for sending; 'deployment' is this deployment's own
    // setup, data or connections. NULL until triage says.
    about: text("about"),
    triageNote: text("triage_note"),
    // Who moved the status last: an audit run id, a service caller, a name.
    triagedBy: text("triaged_by"),
    triagedAt: timestamp("triaged_at", { withTimezone: true }),
    // For status 'duplicate': the report this one collapses into. Not a
    // self-FK so a triager can point at a row that later gets pruned.
    duplicateOfId: uuid("duplicate_of_id"),
    // Collapses the same report across runs: hash of origin, agent, kind,
    // surface, and the normalized title. Computed server-side, never by
    // the reporter.
    dedupeKey: text("dedupe_key").notNull(),
    // Match-before-write (the findings mechanism, applied here): the
    // report's title + body embedded, so a new report is searched against
    // the reports on record before it is written and the agent is shown a
    // near match instead of minting a paraphrase. Null when embedding was
    // unavailable at write time; the exact-title dedupe key still holds.
    embedding: vector("embedding"),
    // The GitHub issue this report was filed as, on first sighting, when the
    // sync is configured (GITHUB_TOKEN + GITHUB_ISSUES_REPO). Null until the
    // filing succeeds; a report that never made it to GitHub is still a
    // report, so the write never waits on this.
    githubIssueNumber: integer("github_issue_number"),
    githubIssueUrl: text("github_issue_url"),
    githubSyncedAt: timestamp("github_synced_at", { withTimezone: true }),
    occurrenceCount: integer("occurrence_count").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request that first filed the report
    // (src/labels.ts). A repeat lands on this row and leaves it alone.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_agent_reports_dedupe_key").on(table.dedupeKey),
    index("idx_agent_reports_status_seen").on(table.status, table.lastSeenAt),
    index("idx_agent_reports_agent_seen").on(table.agent, table.lastSeenAt),
    index("idx_agent_reports_origin_status").on(table.origin, table.status),
    // The GitHub sync worker's backlog scan: open reports with no issue yet.
    index("idx_agent_reports_github_pending").on(
      table.githubIssueNumber,
      table.status,
      table.firstSeenAt
    ),
  ]
);

// ---------------------------------------------------------------------------
// agent_report_sightings
//
// Every time a report is seen again — an exact repeat collapsing onto the
// dedupe key, a `joins` answer to the match-before-write search, or a note
// the reporter adds through update_issue — this records who saw it, in what
// run, and what they said. The parent row keeps the count; this keeps the
// accounts, so a maintainer reading the issue sees the new case and not a
// counter, and the Audit Agent can tell a report that recurs across roles
// from one agent repeating itself. Mirrors agent_finding_sightings.
// ---------------------------------------------------------------------------
export const agentReportSightings = pgTable(
  "agent_report_sightings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reportId: uuid("report_id")
      .notNull()
      .references(() => agentReports.id, { onDelete: "cascade" }),
    // 'sighting' (the problem occurred again; bumps occurrence_count) |
    // 'note' (an amendment from update_issue; does not).
    kind: text("kind").notNull().default("sighting"),
    // The reporter's account of this occurrence, capped like a report body.
    // Empty for an exact repeat that carried no body.
    body: text("body").notNull().default(""),
    contextRefs: jsonb("context_refs").notNull().default({}),
    agent: text("agent").notNull(),
    model: text("model"),
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    claimId: uuid("claim_id"),
    seenAt: timestamp("seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run or request that saw it again (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_agent_report_sightings_report").on(table.reportId, table.seenAt),
  ]
);

// ---------------------------------------------------------------------------
// agent_findings
//
// The notable-finding channel (#394): what note_finding writes. A finding is
// something an administrator found in the course of its work that people who
// hold the question would be better for knowing (what most of them believe
// is wrong, or missing, or true for reasons the record now supplies), in
// the graph's voice, published as written on the findings page. It is the
// sibling of agent_reports (the same fire-and-forget channel shape, the same
// no-FK attribution snapshot so a row outlives the trace-retention sweep),
// but a finding is about the world, not the machinery, so it is public, it
// carries typed refs into the graph (checked on write), and it is searchable
// by meaning: the embedding is what lets search_findings show an agent the
// finding already on record, so it can join it rather than mint a paraphrase.
//
// A repeat sighting (an agent passing `joins`) is a row in
// agent_finding_sightings and a bumped sighting_count here; the finding keeps
// its first wording, and the sighting keeps its account.
// ---------------------------------------------------------------------------
export const agentFindings = pgTable(
  "agent_findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // One sentence in the graph's voice, stating the result as a claim about
    // the world.
    headline: text("headline").notNull(),
    // One to three paragraphs in the graph's voice: what is generally
    // believed, what the record shows, what decides it. Published as written.
    account: text("account").notNull(),
    // The claim the finding is chiefly about. RESTRICT: a published note
    // must not lose its subject; claims change state rather than vanish.
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "restrict" }),
    // The records the finding rests on, as [{kind, id}] with kind in
    // FINDING_REF_KINDS (finding-service.ts). Every id was checked to exist
    // when written; unresolved refs were dropped and named to the agent.
    refs: jsonb("refs").notNull().default([]),
    // 1..10, the importance of the finding (not of the claim): the ladder is
    // in the note_finding tool description.
    importance: integer("importance").notNull(),
    // Embedding of headline + account, for search_findings.
    embedding: vector("embedding"),
    // Attribution snapshotted from the usage context: plain columns, no FKs,
    // as agent_reports does, so the row survives trace retention.
    agent: text("agent").notNull(),
    model: text("model"),
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    // The domain skills the noting run carried (assessments.skills likewise).
    skills: text("skills").array(),
    // 'published' | 'withdrawn' — findingStatusEnum in src/schemas/common.ts.
    // Published as written is the rule; withdrawn is the operator's reversal
    // of a note that should not have been made, kept on the row so the id
    // still resolves.
    status: text("status").notNull().default("published"),
    withdrawnNote: text("withdrawn_note"),
    sightingCount: integer("sighting_count").notNull().default(1),
    firstNotedAt: timestamp("first_noted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastNotedAt: timestamp("last_noted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run that noted the finding (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_agent_findings_claim").on(table.claimId, table.lastNotedAt),
    index("idx_agent_findings_job").on(table.jobId).where(sql`job_id IS NOT NULL`),
    index("idx_agent_findings_status_noted").on(table.status, table.lastNotedAt),
    index("idx_agent_findings_importance").on(table.importance, table.lastNotedAt),
    check(
      "ck_agent_findings_importance",
      sql`${table.importance} BETWEEN 1 AND 10`
    ),
    check(
      "ck_agent_findings_status",
      sql`${table.status} IN ('published', 'withdrawn')`
    ),
  ]
);

// A later run that met the same finding and said so (`joins`). The account
// it wrote is kept: corroboration in its own words, beside the original.
export const agentFindingSightings = pgTable(
  "agent_finding_sightings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    findingId: uuid("finding_id")
      .notNull()
      .references(() => agentFindings.id, { onDelete: "cascade" }),
    account: text("account").notNull().default(""),
    refs: jsonb("refs").notNull().default([]),
    importance: integer("importance"),
    agent: text("agent").notNull(),
    model: text("model"),
    runId: uuid("run_id"),
    jobId: uuid("job_id"),
    notedAt: timestamp("noted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the run that met the finding again (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_agent_finding_sightings_finding").on(table.findingId, table.notedAt),
  ]
);

// ---------------------------------------------------------------------------
// shared_page_analyses
//
// The browser extension's shared cache: what an analysis of a PUBLIC page
// found, so the next reader of that page sees it without re-running the
// pipeline. A page enters only after the server fetched its URL without
// credentials and found the analysis's on-page phrases in that copy
// (services/shared-analysis-service.ts), so nothing here is anything a
// stranger couldn't read. It holds no page text beyond those short phrases,
// and no trace of who analyzed it. Claim status is not stored: it is re-read
// from the graph whenever an entry is served. Keyed by the hash of the
// normalized URL (services/page-url.ts), which is what lookups send.
// ---------------------------------------------------------------------------
export const sharedPageAnalyses = pgTable(
  "shared_page_analyses",
  {
    urlHash: text("url_hash").notNull(),
    url: text("url").notNull(),
    // [{ verbatim_text, stance, verdict, why, confidence, claim_id,
    //    proposed_canonical_form }] — see StoredAnnotation.
    annotations: jsonb("annotations").notNull(),
    extracted: integer("extracted").notNull(),
    analyzedAt: timestamp("analyzed_at", { withTimezone: true }).notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this entry (src/labels.ts): the label of the request whose
    // analysis first entered the page. A later analysis replaces the entry
    // in place and leaves this as it was.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  // One entry for a page at each label (the layer, above). Lookups ask for
  // every hash sharing a short prefix: a range scan on the primary key
  // (url_hash >= 'abcd' AND url_hash < 'abcdg'), no index of its own.
  (table) => [primaryKey({ columns: [table.urlHash, table.sensitivityLabel] })]
);

// Type exports
export type Claim = typeof claims.$inferSelect;
export type NewClaim = typeof claims.$inferInsert;
export type ClaimRelationship = typeof claimRelationships.$inferSelect;
export type NewClaimRelationship = typeof claimRelationships.$inferInsert;
export type Assessment = typeof assessments.$inferSelect;
export type NewAssessment = typeof assessments.$inferInsert;
export type Argument = typeof arguments_.$inferSelect;
export type NewArgument = typeof arguments_.$inferInsert;
export type ArgumentEvaluation = typeof argumentEvaluations.$inferSelect;
export type NewArgumentEvaluation = typeof argumentEvaluations.$inferInsert;
export type Source = typeof sources.$inferSelect;
export type NewSource = typeof sources.$inferInsert;
export type ClaimInstance = typeof claimInstances.$inferSelect;
export type NewClaimInstance = typeof claimInstances.$inferInsert;
export type Job = typeof jobs.$inferSelect;
export type NewJob = typeof jobs.$inferInsert;
export type Contributor = typeof contributors.$inferSelect;
export type NewContributor = typeof contributors.$inferInsert;
export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;
export type LlmUsage = typeof llmUsage.$inferSelect;
export type NewLlmUsage = typeof llmUsage.$inferInsert;
export type OwlLedgerEntry = typeof owlLedger.$inferSelect;
export type NewOwlLedgerEntry = typeof owlLedger.$inferInsert;
export type OAuthClient = typeof oauthClients.$inferSelect;
export type NewOAuthClient = typeof oauthClients.$inferInsert;
export type OAuthAuthorizationRequest =
  typeof oauthAuthorizationRequests.$inferSelect;
export type NewOAuthAuthorizationRequest =
  typeof oauthAuthorizationRequests.$inferInsert;
export type OAuthToken = typeof oauthTokens.$inferSelect;
export type NewOAuthToken = typeof oauthTokens.$inferInsert;
export type Contribution = typeof contributions.$inferSelect;
export type NewContribution = typeof contributions.$inferInsert;
export type ContributionReview = typeof contributionReviews.$inferSelect;
export type NewContributionReview = typeof contributionReviews.$inferInsert;
export type Appeal = typeof appeals.$inferSelect;
export type NewAppeal = typeof appeals.$inferInsert;
export type ArbitrationResult = typeof arbitrationResults.$inferSelect;
export type NewArbitrationResult = typeof arbitrationResults.$inferInsert;
export type ReputationEvent = typeof reputationEvents.$inferSelect;
export type NewReputationEvent = typeof reputationEvents.$inferInsert;
export type AuditLogEntry = typeof auditLog.$inferSelect;
export type NewAuditLogEntry = typeof auditLog.$inferInsert;
export type AuditRun = typeof auditRuns.$inferSelect;
export type NewAuditRun = typeof auditRuns.$inferInsert;
export type AuditFinding = typeof auditFindings.$inferSelect;
export type AssessmentOrder = typeof assessmentOrders.$inferSelect;
export type NewAssessmentOrder = typeof assessmentOrders.$inferInsert;
export type ActionAllocation = typeof actionAllocations.$inferSelect;
export type NewActionAllocation = typeof actionAllocations.$inferInsert;
export type BudgetJob = typeof budgetJobs.$inferSelect;
export type NewBudgetJob = typeof budgetJobs.$inferInsert;
export type Grant = typeof grants.$inferSelect;
export type NewGrant = typeof grants.$inferInsert;
export type NewAuditFinding = typeof auditFindings.$inferInsert;
export type ClaimFormalization = typeof claimFormalizations.$inferSelect;
export type NewClaimFormalization = typeof claimFormalizations.$inferInsert;
export type LeanCheck = typeof leanChecks.$inferSelect;
export type NewLeanCheck = typeof leanChecks.$inferInsert;
export type ProofAttempt = typeof proofAttempts.$inferSelect;
export type NewProofAttempt = typeof proofAttempts.$inferInsert;
export type PlatformFlag = typeof platformFlags.$inferSelect;
export type Bounty = typeof bounties.$inferSelect;
export type NewBounty = typeof bounties.$inferInsert;
export type PrizeClaim = typeof prizeClaims.$inferSelect;
export type NewPrizeClaim = typeof prizeClaims.$inferInsert;
export type PrizePayout = typeof prizePayouts.$inferSelect;
export type NewPrizePayout = typeof prizePayouts.$inferInsert;
export type Attachment = typeof attachments.$inferSelect;
export type NewAttachment = typeof attachments.$inferInsert;
export type AgentReport = typeof agentReports.$inferSelect;
export type NewAgentReport = typeof agentReports.$inferInsert;
export type AgentFinding = typeof agentFindings.$inferSelect;
export type NewAgentFinding = typeof agentFindings.$inferInsert;
export type AgentFindingSighting = typeof agentFindingSightings.$inferSelect;
export type SharedPageAnalysis = typeof sharedPageAnalyses.$inferSelect;
export type Tag = typeof tags.$inferSelect;
export type NewTag = typeof tags.$inferInsert;
export type Tagging = typeof taggings.$inferSelect;
export type NewTagging = typeof taggings.$inferInsert;

// ---------------------------------------------------------------------------
// Node kinds: quantities (constitution §II.1, §II.4, §IV.2)
//
// A quantity is a node whose subject is a value: what it measures, in which
// population and under which conditions, and in what unit. The graph's
// estimate of it is a distribution at the precision the evidence supports,
// with the share of probability that lies outside every value (the event
// does not happen, the quantity proves undefined). Estimates are kept apart
// from `assessments` so that table stays a record of verdicts on
// propositions, and a quantity is never "verified".
// ---------------------------------------------------------------------------
export const quantityDefinitions = pgTable("quantity_definitions", {
  claimId: uuid("claim_id")
    .notNull()
    .references(() => claims.id, { onDelete: "cascade" }),
  measures: text("measures").notNull(),
  population: text("population"),
  conditions: text("conditions"),
  // quantityUnitSchema in src/schemas/kinds.ts.
  unit: jsonb("unit").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // Who may read this row (src/labels.ts), stamped from the usage context
  // when it is written.
  sensitivityLabel: sensitivityLabelColumn(),
  // Which graph the row belongs to (the origin column, above).
  origin: originColumn(),
}, (table) => [
  originCheck("ck_quantity_definitions_origin", table.origin),
  // One definition for a quantity in each layer (the layer and the origin
  // column, above), as every other key a replicated table has besides an
  // id: the public graph's row always applies, whatever this deployment
  // holds.
  primaryKey({ columns: [table.claimId, table.sensitivityLabel, table.origin] }),
]);

export const quantityEstimates = pgTable(
  "quantity_estimates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // quantityEstimateSchema in src/schemas/kinds.ts: the form (distribution,
    // interval, bound, magnitude, point, none) and its figures.
    estimate: jsonb("estimate").notNull(),
    // Reader-facing account of what is known about the value; `work` is the
    // audit detail, as reasoning_trace is on an assessment.
    summary: text("summary"),
    work: text("work").notNull(),
    // The Steward's exit judgment (#755): how much another, stronger pass
    // would improve this estimate, as on assessments. The valuer reads it
    // from whichever table the node's kind keeps (NODE_MARGINAL_YIELD_SQL).
    marginalYield: real("marginal_yield"),
    model: text("model"),
    fundedByJobId: uuid("funded_by_job_id"),
    // Whether what this judgment was made against was recorded with it
    // (judgment_inputs, #566). False on judgments from before that record,
    // which therefore cannot be said to be stale or fresh by it.
    inputsRecorded: boolean("inputs_recorded").notNull().default(false),
    isCurrent: boolean("is_current").notNull().default(true),
    trigger: text("trigger"),
    triggerContext: text("trigger_context"),
    assessedAt: timestamp("assessed_at", { withTimezone: true }).notNull().defaultNow(),
    // Who may read this estimate (src/labels.ts), as on assessments.sensitivity_label.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
    // The agent run that wrote it, as on assessments.run_id: what a reader
    // opens on the run log to see how the estimate was reached, and a page of
    // the quantity shown across a boundary carries that run's log seal. Null
    // on estimates written before it was recorded. Last, so that the views
    // that list every column gain it at their end.
    runId: uuid("run_id"),
  },
  (table) => [
    originCheck("ck_quantity_estimates_origin", table.origin),
    // One for each node where the deployment has one label, and one for
    // each node and label (idx_quantity_estimates_current_at_label) where it has more:
    // see idx_assessments_current.
    uniqueIndex("idx_quantity_estimates_current")
      .on(table.claimId)
      .where(sql`${table.isCurrent} = true`),
    index("idx_quantity_estimates_claim").on(table.claimId),
    index("idx_quantity_estimates_funded_by_job")
      .on(table.fundedByJobId)
      .where(sql`funded_by_job_id IS NOT NULL`),
  ]
);

// A reading of an instrument (a survey, a test, a register, a model) taken
// to indicate the quantity: evidence about it, recorded with what was
// actually measured (§II.4). How far it speaks to the quantity is the
// Steward's `bearing`, and a claim of its own (bearing_claim_id) when that
// is disputed or load-bearing.
export const quantityReadings = pgTable(
  "quantity_readings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    measured: text("measured").notNull(),
    figure: text("figure").notNull(),
    bearing: text("bearing").notNull(),
    bearingClaimId: uuid("bearing_claim_id").references(() => claims.id, {
      onDelete: "set null",
    }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_quantity_readings_origin", table.origin),index("idx_quantity_readings_claim").on(table.claimId)]
);

// A claim about which side of a figure a quantity lies, where one has a node
// of its own (rare: most such statements are estimates on the quantity). The
// claim's credence must agree with the quantity's estimate, which the
// consistency checks read from here.
export const quantityCuts = pgTable(
  "quantity_cuts",
  {
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    quantityId: uuid("quantity_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(),
    value: real("value").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_quantity_cuts_origin", table.origin),
    // One cut for a claim in each layer (the layer and the origin column,
    // above): a cut recorded at one label, one recorded at another and the
    // public graph's own for the same claim are separate rows, and a read
    // takes one (oneCutForClaimSql in services/layer-service.ts).
    primaryKey({ columns: [table.claimId, table.sensitivityLabel, table.origin] }),
    index("idx_quantity_cuts_quantity").on(table.quantityId),
    check("ck_quantity_cuts_direction", sql`${table.direction} IN ('above', 'below')`),
    check("ck_quantity_cuts_self", sql`${table.claimId} != ${table.quantityId}`),
  ]
);

// ---------------------------------------------------------------------------
// Node kinds: questions (constitution §II.5, §IV.2)
//
// A question's answers, subquestions and presuppositions are edges in
// claim_relationships from the question ('answers', 'part_of', and the
// ordinary 'assumes'/'requires'); how two answers bear on each other is
// recorded pair by pair in answer_relations; how well answered it is lives
// here.
// ---------------------------------------------------------------------------
export const questionAssessments = pgTable(
  "question_assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // QUESTION_STANDINGS in src/schemas/kinds.ts.
    standing: text("standing").notNull(),
    // The answers the assessment favors: one when answered, one or more when
    // leaning, none otherwise. Not foreign keys (a uuid array cannot be);
    // read paths join and drop ids that no longer resolve.
    favoredClaimIds: uuid("favored_claim_ids").array().notNull().default([]),
    summary: text("summary"),
    reasoningTrace: text("reasoning_trace").notNull(),
    // The Steward's note when it judges the set of answers incomplete.
    incomplete: text("incomplete"),
    // How sure the Steward is that the standing is the right reading of the
    // evidence, as an assessment's confidence; and its exit judgment, as on
    // assessments (#755). Null when not stated.
    confidence: real("confidence"),
    marginalYield: real("marginal_yield"),
    model: text("model"),
    fundedByJobId: uuid("funded_by_job_id"),
    // The agent run that wrote it, as on assessments.run_id.
    runId: uuid("run_id"),
    // Whether what this judgment was made against was recorded with it
    // (judgment_inputs, #566). False on judgments from before that record,
    // which therefore cannot be said to be stale or fresh by it.
    inputsRecorded: boolean("inputs_recorded").notNull().default(false),
    isCurrent: boolean("is_current").notNull().default(true),
    trigger: text("trigger"),
    triggerContext: text("trigger_context"),
    assessedAt: timestamp("assessed_at", { withTimezone: true }).notNull().defaultNow(),
    // Who may read this assessment (src/labels.ts), as on assessments.sensitivity_label.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_question_assessments_origin", table.origin),
    // One for each node where the deployment has one label, and one for
    // each node and label (idx_question_assessments_current_at_label) where it has more:
    // see idx_assessments_current.
    uniqueIndex("idx_question_assessments_current")
      .on(table.claimId)
      .where(sql`${table.isCurrent} = true`),
    index("idx_question_assessments_claim").on(table.claimId),
    index("idx_question_assessments_funded_by_job")
      .on(table.fundedByJobId)
      .where(sql`funded_by_job_id IS NOT NULL`),
    check(
      "ck_question_assessments_standing",
      sql`${table.standing} IN ('answered', 'leaning', 'open', 'ill_posed', 'unknown')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// Artifacts (constitution §II.6, #845)
//
// An artifact is a node made from other nodes: a list, or a safety case. Its
// identity is its specification (artifact_specs); the nodes it draws on are
// ordinary edges in claim_relationships with relation_type 'draws_on', the
// artifact the parent and each entry the child, so propagation reaches the
// artifact when an entry changes and judgment_inputs records the entries a
// judgment was made against. A 'draws_on' edge is not decomposition (§III.1):
// nothing reads it as evidence for or against either end. The judgment
// (artifact_assessments) says how far the artifact can be relied on (§II.6).
// ---------------------------------------------------------------------------

// What an artifact is. For a list: what it is for, what qualifies an entry,
// what is excluded, and on what basis entries are ordered. For a safety case
// (#1211): the system and the deployment it is about, the claim it argues
// for, the standard that conclusion has to meet and whose standard it is,
// the framework it follows, and what it does not cover. Two artifacts with
// different specifications are two artifacts (§II.6). One row for each
// artifact in each layer, as quantity_definitions.
export const artifactSpecs = pgTable("artifact_specs", {
  claimId: uuid("claim_id")
    .notNull()
    .references(() => claims.id, { onDelete: "cascade" }),
  // ARTIFACT_SUBTYPES in src/schemas/kinds.ts.
  subtype: text("subtype").notNull().default("list"),
  // The specification in words: what the artifact is for and what it
  // covers (§II.6). Every artifact has one.
  // The parts below are the suggested structure for its subtype, which its
  // Steward writes out from these words where the proposer did not; until
  // then they are null. Identity is matched on these words and the parts.
  statement: text("statement").notNull(),
  // A list: what it is for, the question a reader brings to it.
  purpose: text("purpose"),
  // A list: what qualifies an entry, stated so that a node can be checked against it.
  inclusion: text("inclusion"),
  // What is ruled out even where it would otherwise qualify. Null when nothing is.
  exclusion: text("exclusion"),
  // The stated basis of the order, never which way an entry points (§II.6).
  ordering: text("ordering"),
  // A list: what an entry is, in words: a node of the graph, or an event, a
  // person, a dataset, a site... Null where the inclusion says it.
  entryDescription: text("entry_description"),
  // A list: the named fields each entry carries (years, subtype, deaths...),
  // which the list shows as columns. Empty when entries carry none.
  entryFields: text("entry_fields").array().notNull().default([]),
  // A timeline (#1357): the period it covers, in words.
  span: text("span"),
  // A safety case: the system it is about, named specifically enough that a
  // later model is plainly another case.
  system: text("system"),
  // A safety case: the deployment it is about, likewise.
  deployment: text("deployment"),
  // A safety case: the claim it argues for. The conclusion keeps its own
  // Steward and its own assessment; the case's verdict is another thing
  // (artifact_assessments.verdict).
  conclusionClaimId: uuid("conclusion_claim_id").references(() => claims.id, { onDelete: "restrict" }),
  // A safety case: the standard the conclusion has to meet, and whose it is.
  standard: text("standard"),
  standardOf: text("standard_of"),
  // A safety case: CASE_FRAMEWORKS in src/schemas/kinds.ts.
  framework: text("framework"),
  // A safety case, a model or an artifact of no kind: what it does not
  // cover. Null when it names nothing.
  notCovered: text("not_covered"),
  // A model (#488): the phenomenon or question it accounts for, which is how
  // its rivals are found and compared.
  phenomenon: text("phenomenon"),
  // A model: MODEL_ORIENTATIONS, whether it describes how something works or
  // prescribes how it was designed to work.
  orientation: text("orientation"),
  // A model: who uses it, where that helps a reader place it. Optional, and
  // no part of its identity: the model is the same whoever states it.
  heldBy: text("held_by"),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // Who may read this row (src/labels.ts), stamped from the usage context
  // when it is written.
  sensitivityLabel: sensitivityLabelColumn(),
  // Which graph the row belongs to (the origin column, above).
  origin: originColumn(),
}, (table) => [
  originCheck("ck_artifact_specs_origin", table.origin),
  check("ck_artifact_specs_subtype", sql`${table.subtype} IN ('list', 'timeline', 'safety_case', 'view', 'model', 'other')`),
  // A specification may be its words alone (§II.6): the parts of its subtype's
  // suggested structure are written by its Steward, or given by the
  // proposer. What is required is that a structure, once written, is whole:
  // a list's criteria come with its purpose, a case's system with its
  // deployment and standard. A case's conclusion and framework are set once
  // and may be set before the rest.
  check(
    "ck_artifact_specs_list",
    sql`${table.subtype} <> 'list' OR ((${table.purpose} IS NULL) = (${table.inclusion} IS NULL))`
  ),
  check(
    "ck_artifact_specs_timeline",
    sql`${table.subtype} <> 'timeline' OR (
          (${table.purpose} IS NULL) = (${table.inclusion} IS NULL)
          AND (${table.purpose} IS NULL) = (${table.span} IS NULL))`
  ),
  check(
    "ck_artifact_specs_safety_case",
    sql`${table.subtype} <> 'safety_case' OR (
          (${table.system} IS NULL) = (${table.deployment} IS NULL)
          AND (${table.system} IS NULL) = (${table.standard} IS NULL)
          AND (${table.system} IS NULL) = (${table.standardOf} IS NULL)
          AND (${table.framework} IS NULL OR ${table.framework} IN ('assurance_2_cae', 'none')))`
  ),
  // A model's phenomenon comes with its orientation (#488).
  check(
    "ck_artifact_specs_model",
    sql`${table.subtype} <> 'model' OR (
          (${table.phenomenon} IS NULL) = (${table.orientation} IS NULL)
          AND (${table.orientation} IS NULL OR ${table.orientation} IN ('descriptive', 'prescriptive')))`
  ),
  primaryKey({ columns: [table.claimId, table.sensitivityLabel, table.origin] }),
]);

// What the Steward of a model or of an artifact of no kind keeps (#488,
// #1324): a document, markdown with the embeds a saved page uses
// (page-service.ts) and figures. For a model it is the description of the
// model; for an artifact of no kind it is the artifact. Every node it embeds is a
// 'draws_on' edge from the artifact, kept beside it by the service
// (artifact-document-service.ts), so propagation and judgment_inputs reach
// it as they reach a list. One row for each artifact in each layer. The
// bodies it replaced are kept in `history`, newest first, so a reader can
// see what it said before.
export const artifactDocuments = pgTable(
  "artifact_documents",
  {
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    // How many times its Steward has written it. Every body is the Steward's,
    // written in its passes: a proposer's text reaches the Steward as a
    // message and is never stored here (constitution §II.6).
    revision: integer("revision").notNull().default(1),
    // The bodies it replaced, newest first: [{ revision, body, at }].
    history: jsonb("history").notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_artifact_documents_origin", table.origin),
    check("ck_artifact_documents_revision", sql`${table.revision} >= 1`),
    primaryKey({ columns: [table.claimId, table.sensitivityLabel, table.origin] }),
  ]
);

// A view's versions (#1807): each JSON Schema it has carried, with the
// content that matched it. The version with the highest number is the view as
// it stands; its Steward writes both, and a schema it replaces keeps the last
// content that matched, so a program that reads that form goes on being
// served it, marked as superseded. Content names a node as {"$node": id},
// which a read fills in (view-service.ts); each node the current content
// names is a 'draws_on' edge from the view.
export const viewVersions = pgTable(
  "view_versions",
  {
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    // As written, with the graph's own keyword for a node's place (src/schemas/view-schema.ts).
    jsonSchema: jsonb("json_schema").notNull(),
    // Why this version replaced the one before it, for a reader of either. Null on the first.
    reason: text("reason"),
    // Null until its Steward has written it.
    content: jsonb("content"),
    // How many times its content has been written.
    revision: integer("revision").notNull().default(0),
    contentAt: timestamp("content_at", { withTimezone: true }),
    // When a later version replaced this one, and the nodes its content
    // names as the graph held them then, by id: what a superseded version
    // serves is what it said when it stood.
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    supersededNodes: jsonb("superseded_nodes"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_view_versions_origin", table.origin),
    check("ck_view_versions_version", sql`${table.version} >= 1`),
    check("ck_view_versions_content", sql`(${table.content} IS NULL) = (${table.revision} = 0)`),
    check("ck_view_versions_superseded", sql`(${table.supersededAt} IS NULL) = (${table.supersededNodes} IS NULL)`),
    primaryKey({ columns: [table.claimId, table.version, table.sensitivityLabel, table.origin] }),
  ]
);

// How one model stands to another (#488, MODEL_RELATIONS): rival, refines,
// special_case_of, variant_of, builds_on, component_of, read "model relation
// other". Written by the first model's Steward. A rival is recorded once,
// from either side, and read from both; so is a model building on another,
// recorded as builds_on or as its converse component_of (#1397). No 'draws_on' edge follows it: a model does not present its
// rivals, and its Steward reads them on each pass.
export const modelRelations = pgTable(
  "model_relations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    modelId: uuid("model_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    otherModelId: uuid("other_model_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    relation: text("relation").notNull(),
    // How the two differ.
    note: text("note").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_model_relations_origin", table.origin),
    check("ck_model_relations_relation", sql`${table.relation} IN ('rival', 'refines', 'special_case_of', 'variant_of', 'builds_on', 'component_of')`),
    check("ck_model_relations_not_self", sql`${table.modelId} <> ${table.otherModelId}`),
    uniqueIndex("uq_model_relations_pair").on(table.modelId, table.otherModelId, table.sensitivityLabel, table.origin),
    index("idx_model_relations_other").on(table.otherModelId),
  ]
);

// A list's entries (#1359). An entry is either a node of the graph (node_id)
// or a thing the graph holds no node for, named (name), described in a body
// of markdown that may embed nodes, and given the list's fields. Its note is
// why it qualifies. Each node an entry is or embeds is also a 'draws_on' edge
// from the list (artifact-service.ts keeps the two together), so propagation
// and judgment_inputs reach the list.
export const listEntries = pgTable(
  "list_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    listId: uuid("list_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id").references(() => claims.id, { onDelete: "cascade" }),
    name: text("name"),
    body: text("body"),
    // { field: value } for the list's entry_fields.
    fields: jsonb("fields").notNull().default({}),
    note: text("note").notNull(),
    // A timeline's entry (#1357): when it happened or began, and for a period
    // when it ended, each to the precision known ("1918", "1918-03",
    // "1918-03-04"; a year before the common era negative), and what
    // qualifies the date ("about", "disputed"). Null on a list's entry.
    startsOn: text("starts_on"),
    endsOn: text("ends_on"),
    dateNote: text("date_note"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_list_entries_origin", table.origin),
    check("ck_list_entries_named", sql`${table.name} IS NOT NULL OR ${table.nodeId} IS NOT NULL`),
    check("ck_list_entries_not_self", sql`${table.nodeId} IS NULL OR ${table.nodeId} <> ${table.listId}`),
    check("ck_list_entries_starts_on", sql`${table.startsOn} IS NULL OR ${table.startsOn} ~ '^-?[0-9]{1,6}(-[0-9]{2}(-[0-9]{2})?)?$'`),
    check("ck_list_entries_ends_on", sql`${table.endsOn} IS NULL OR (${table.startsOn} IS NOT NULL AND ${table.endsOn} ~ '^-?[0-9]{1,6}(-[0-9]{2}(-[0-9]{2})?)?$')`),
    uniqueIndex("uq_list_entries_node")
      .on(table.listId, table.nodeId, table.sensitivityLabel, table.origin)
      .where(sql`${table.nodeId} IS NOT NULL`),
    index("idx_list_entries_list").on(table.listId),
    index("idx_list_entries_node").on(table.nodeId),
  ]
);

// The structure of a safety case as its Steward writes it (#1211): a tree of
// claims, argument steps, side claims, evidence and defeaters, and (#1441)
// assumptions the case takes as given, other cases whose conclusions it
// relies on, and models it relies on in a regime. Every element
// but a step points at the graph node it presents, which keeps its own
// wording and its own assessment; what the row holds is the case's own: where
// the node sits in the structure, what the case needs of it, and, for a
// defeater, what it doubts and where it stands in the case. The graph has no
// defeaters: the node a defeater points at is an ordinary claim, and nothing
// outside this table says it plays that part anywhere.
//
// Each node an element points at is also a 'draws_on' edge from the case
// (safety-case-service.ts keeps the two together), so propagation and
// judgment_inputs reach a case as they reach a list.
export const caseElements = pgTable(
  "case_elements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // CASE_ELEMENT_TYPES in src/schemas/kinds.ts.
    elementType: text("element_type").notNull(),
    // What it hangs under: a step under the claim it argues for, a claim
    // under the step it is a premise of (or under the defeater its subcase
    // answers), a side claim and evidence under their step, a defeater under
    // what it doubts. Null for the case's top claim alone.
    parentId: uuid("parent_id").references((): AnyPgColumn => caseElements.id, { onDelete: "cascade" }),
    // The graph node the element presents. Null for a step.
    nodeId: uuid("node_id").references(() => claims.id, { onDelete: "cascade" }),
    // A step: the argument (§III.2) it is the case's reading of, where the graph holds one.
    argumentId: uuid("argument_id").references(() => arguments_.id, { onDelete: "set null" }),
    // A step: which of the framework's building blocks it is (CASE_BLOCKS). The case's own reading.
    block: text("block"),
    // A step: the inference in words. Any other element: what the case needs of the node it presents.
    statement: text("statement").notNull(),
    // A defeater: where it stands in the case (DEFEATER_STANDINGS), and why.
    standing: text("standing"),
    standingReason: text("standing_reason"),
    // Who accepted it and why: for a sustained defeater the case proceeds
    // past (a residual doubt), and for an assumption (#1441). One record for
    // both, since each is something the case does not establish and proceeds
    // past on a party's word.
    acceptedBy: text("accepted_by"),
    acceptance: text("acceptance"),
    // A model element: the regime it relies on the model in, in the words the
    // model's judgment uses for it (#1441). Null on any other element.
    regime: text("regime"),
    // Where the element departs from the framework, in the Steward's words (§II.6). Null where it does not.
    departure: text("departure"),
    // Whether the developer's own published case raises this element. Null where no published case is being read in.
    raisedInPublished: boolean("raised_in_published"),
    position: integer("position").notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_case_elements_origin", table.origin),
    index("idx_case_elements_case").on(table.caseId),
    index("idx_case_elements_parent").on(table.parentId),
    index("idx_case_elements_node").on(table.nodeId).where(sql`node_id IS NOT NULL`),
    check(
      "ck_case_elements_type",
      sql`${table.elementType} IN ('claim', 'step', 'side_claim', 'evidence', 'defeater', 'assumption', 'case', 'model')`
    ),
    check(
      "ck_case_elements_step",
      sql`CASE WHEN ${table.elementType} = 'step'
               THEN ${table.nodeId} IS NULL AND ${table.block} IN ('decomposition', 'substitution', 'concretion', 'calculation', 'evidence_incorporation')
               ELSE ${table.nodeId} IS NOT NULL AND ${table.block} IS NULL AND ${table.argumentId} IS NULL END`
    ),
    check(
      "ck_case_elements_defeater",
      sql`CASE WHEN ${table.elementType} = 'defeater'
               THEN ${table.standing} IN ('open', 'answered', 'sustained')
                    AND (${table.acceptedBy} IS NULL OR (${table.standing} = 'sustained' AND ${table.acceptance} IS NOT NULL))
               WHEN ${table.elementType} = 'assumption'
               THEN ${table.standing} IS NULL AND (${table.acceptedBy} IS NULL) = (${table.acceptance} IS NULL)
               ELSE ${table.standing} IS NULL AND ${table.acceptedBy} IS NULL AND ${table.acceptance} IS NULL END`
    ),
    check(
      "ck_case_elements_regime",
      sql`CASE WHEN ${table.elementType} = 'model' THEN ${table.regime} IS NOT NULL ELSE ${table.regime} IS NULL END`
    ),
  ]
);

// That one safety case succeeds another (#1441): this case replaces an
// earlier one for a later model or deployment. §II.6 makes those two cases,
// and this lets a reader follow the line from one to the next. Written by the
// later case's Steward and read from both. The note says what changed (the
// system, the deployment, the standard). No 'draws_on' edge follows it: a
// case does not present the one it succeeds.
export const caseSuccessions = pgTable(
  "case_successions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    earlierCaseId: uuid("earlier_case_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    note: text("note").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_case_successions_origin", table.origin),
    check("ck_case_successions_not_self", sql`${table.caseId} <> ${table.earlierCaseId}`),
    uniqueIndex("uq_case_successions_pair").on(table.caseId, table.earlierCaseId, table.sensitivityLabel, table.origin),
    index("idx_case_successions_earlier").on(table.earlierCaseId),
  ]
);

// An artifact's judgment: whether it faithfully and currently represents
// what it draws on under its specification (§II.6). The fifth table of
// judgments, kept as the others are: one current row for each node (and
// label), read through artifact_assessments_in_force. Beside the fidelity
// it holds the rendering it judged: the order of the entries and the nodes
// considered and left out, each with why.
export const artifactAssessments = pgTable(
  "artifact_assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // ARTIFACT_FIDELITIES in src/schemas/kinds.ts.
    fidelity: text("fidelity").notNull(),
    summary: text("summary"),
    reasoningTrace: text("reasoning_trace").notNull(),
    // What the Steward knows is missing: qualifying nodes the graph does not
    // hold yet, or searches it could not make. Null when it knows of none.
    gaps: text("gaps"),
    // The entries (list_entries ids) in the order the list shows them. Not foreign keys (a uuid
    // array cannot be); read paths join and drop ids that are no longer
    // entries, and show entries missing from it after the ordered ones.
    entryOrder: uuid("entry_order").array().notNull().default([]),
    // What was considered and left out: [{ node_id?, name?, reason }].
    leftOut: jsonb("left_out").notNull().default([]),
    // A safety case's second judgment (#1211): whether the case establishes
    // its conclusion to the standard in its specification (CASE_VERDICTS).
    // The burden is on the case. It says nothing of the conclusion's own
    // assessment, which is its claim's. Null for any other artifact.
    verdict: text("verdict"),
    // Why: what the verdict rests on, the residual doubts among it.
    verdictBasis: text("verdict_basis"),
    // What would change the verdict.
    wouldChange: text("would_change"),
    // A model's judgment (#488), beside its fidelity, which for a model says
    // whether the description is faithful to the model. Whether its parts
    // fit together (MODEL_COHERENCES), and why.
    coherence: text("coherence"),
    coherenceBasis: text("coherence_basis"),
    // A model: how well it does in each regime or on each question it is used
    // for: [{ regime, adequacy, basis }] (MODEL_ADEQUACIES).
    regimes: jsonb("regimes").notNull().default([]),
    // A model: how it stands among its rivals of the same phenomenon.
    comparison: text("comparison"),
    // A model: a headline only where one is honest (MODEL_HEADLINES). Null
    // for most models, whose standing is their regimes.
    headline: text("headline"),
    confidence: real("confidence"),
    marginalYield: real("marginal_yield"),
    model: text("model"),
    fundedByJobId: uuid("funded_by_job_id"),
    runId: uuid("run_id"),
    inputsRecorded: boolean("inputs_recorded").notNull().default(false),
    isCurrent: boolean("is_current").notNull().default(true),
    trigger: text("trigger"),
    triggerContext: text("trigger_context"),
    assessedAt: timestamp("assessed_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_artifact_assessments_origin", table.origin),
    check(
      "ck_artifact_assessments_verdict",
      sql`${table.verdict} IS NULL OR (${table.verdict} IN ('established', 'not_established') AND ${table.verdictBasis} IS NOT NULL)`
    ),
    check(
      "ck_artifact_assessments_coherence",
      sql`${table.coherence} IS NULL OR (${table.coherence} IN ('coherent', 'strained', 'incoherent') AND ${table.coherenceBasis} IS NOT NULL)`
    ),
    check(
      "ck_artifact_assessments_headline",
      sql`${table.headline} IS NULL OR ${table.headline} IN ('reliable', 'useful_approximation', 'contested', 'poor', 'untested', 'superseded')`
    ),
    // As idx_assessments_current: swapped for one for each node and label by
    // the enforcement step where a deployment has a second label.
    uniqueIndex("idx_artifact_assessments_current")
      .on(table.claimId)
      .where(sql`${table.isCurrent} = true`),
    index("idx_artifact_assessments_claim").on(table.claimId),
    index("idx_artifact_assessments_funded_by_job")
      .on(table.fundedByJobId)
      .where(sql`funded_by_job_id IS NOT NULL`),
    check(
      "ck_artifact_assessments_fidelity",
      sql`${table.fidelity} IN ('faithful', 'incomplete', 'misleading', 'ill_specified')`
    ),
  ]
);

// How two of a question's answers bear on each other (§II.5): whether they
// exclude each other or can both hold. Stored in canonical order (a < b), as
// claim_links is, so one row covers both directions.
export const answerRelations = pgTable(
  "answer_relations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    questionId: uuid("question_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    claimAId: uuid("claim_a_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    claimBId: uuid("claim_b_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    relation: text("relation").notNull(),
    reasoning: text("reasoning"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_answer_relations_origin", table.origin),
    uniqueIndex("idx_answer_relations_pair").on(
      table.questionId,
      table.claimAId,
      table.claimBId,
      table.sensitivityLabel,
      table.origin
    ),
    check("ck_answer_relations_ordered", sql`${table.claimAId} < ${table.claimBId}`),
    check("ck_answer_relations_relation", sql`${table.relation} IN ('excludes', 'compatible')`),
  ]
);

// ---------------------------------------------------------------------------
// requests (constitution Part VII, Requests)
//
// Something someone could do that would improve what the graph knows: a
// measurement, a document, a proof, an expert's reading. Filed by an
// administrator, a contributor, or a mandate (through the Reviewer); kept
// by the Steward of the one node it bears on, or by the Curator when it
// bears on several or on none the graph holds. The keeper decides when it
// is met. Work on a request is recorded in request_work, and every outcome
// there (including a negative result or a refusal) is a complete one.
// ---------------------------------------------------------------------------
export const requests = pgTable(
  "requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // What it asks for in a line, as lists show it (request-service.ts,
    // REQUEST_TITLE_MAX). NULL on a request filed before titles, and on one
    // taken up from the mirror, where a title does not travel yet.
    title: text("title"),
    ask: text("ask").notNull(),
    // What the judgments it bears on would become under its outcomes.
    why: text("why").notNull(),
    satisfiedBy: text("satisfied_by").notNull(),
    whoCould: text("who_could"),
    // A party the request is put to, in words; NULL = open to anyone.
    addressedTo: text("addressed_to"),
    // What it bears on that the graph does not yet hold, in words.
    bearsOnText: text("bears_on_text"),
    // admin | contributor | mandate. A mandate's request names no party on
    // public surfaces (§IV.5/§VI.3): the label read paths serve is "a funded
    // mandate", and filer_grant_id is for the funder's own dashboard.
    filerKind: text("filer_kind").notNull(),
    // The administrator role that filed it (claim_steward, curator, ...).
    filerAgent: text("filer_agent"),
    filerContributorId: uuid("filer_contributor_id").references(() => contributors.id, {
      onDelete: "set null",
    }),
    filerGrantId: uuid("filer_grant_id").references(() => grants.id, {
      onDelete: "set null",
    }),
    filerRunId: uuid("filer_run_id"),
    // steward | curator, fixed when the request is filed from its targets.
    keeperKind: text("keeper_kind").notNull(),
    keeperClaimId: uuid("keeper_claim_id").references(() => claims.id, {
      onDelete: "set null",
    }),
    state: text("state").notNull().default("open"),
    stateNote: text("state_note"),
    // What doing the request should cost, in micro-USD: the cost of its
    // `full` row on the action ledger and the ceiling of the run that takes
    // it up. Null until someone states it; a request without one is scoped
    // first (a cheap pass that returns a quote, which becomes this).
    budgetMicroUsd: bigint("budget_micro_usd", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    // Search over what a request asks (the /requests search box and
    // list_requests' `q`), the same hybrid as claims: the embedding of its
    // ask and why for meaning, and a keyword vector for exact terms, weighted
    // so a match in the ask outranks one in its reasons (ask A, why B, what
    // would satisfy it and what it bears on C). The embedding is written on
    // filing and on revision, and is NULL when the embedder was down.
    embedding: vector("embedding"),
    textSearch: tsvector("text_search").generatedAlwaysAs(
      (): SQL => sql`setweight(to_tsvector('english', ${requests.ask}), 'A')
        || setweight(to_tsvector('english', ${requests.why}), 'B')
        || setweight(to_tsvector('english', ${requests.satisfiedBy}), 'C')
        || setweight(to_tsvector('english', coalesce(${requests.bearsOnText}, '')), 'C')`
    ),
    // Work asked for from below (services/ask-above-service.ts): the face
    // of a label above that this request was addressed to, whether it asked
    // for one piece of work or for a mandate, and the budget its asker paid
    // with it. Set when it is filed and never after: this is the asker's
    // own record of what was asked. The work is done at that label, so no
    // ledger row is opened for it at this one, and nothing of what happens
    // there is written here.
    askedOfFaceId: uuid("asked_of_face_id").references((): AnyPgColumn => labelFaces.id),
    askedAs: text("asked_as"),
    askedBudgetMicroUsd: bigint("asked_budget_micro_usd", { mode: "number" }),
    // Who a request is asked of, where it is asked of one party
    // (request-service.ts, "Who a request is asked of"). addressed_to holds
    // the party's name in words, always; these say which party it is where
    // that can be said. An account or an organization on this graph (both
    // are contributors rows), a party this deployment deals with, or, for a
    // party that is not here, a stable outside identifier: orcid:, ror:,
    // domain: or doi: (the authors of that work). An address by domain is
    // read as the organization that verified the domain, once one has, so
    // the party is linked when it arrives. Who a request is asked of is not
    // a state: the request's state says how far its work has got.
    addresseeAccountId: uuid("addressee_account_id").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    addresseePartyId: uuid("addressee_party_id").references((): AnyPgColumn => parties.id, { onDelete: "set null" }),
    addresseeIdentifier: text("addressee_identifier"),
    // Who the request matcher judged well placed to supply what it asks for
    // (request-matching-service.ts): [{account_id | mandate_id, reason}],
    // accounts and mandates alike, each with its reason in plain words.
    // Part of the request's record, at its label. Null until a matching run
    // has read it; an empty list is a run that found no one.
    matches: jsonb("matches"),
    matchedAt: timestamp("matched_at", { withTimezone: true }),
    matchedRunId: uuid("matched_run_id"),
    // The label of the run or request that filed it (src/labels.ts). The
    // ledger rows for its work are opened at it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    check("ck_requests_asked_as", sql`${table.askedAs} IS NULL OR ${table.askedAs} IN ('work', 'mandate')`),
    index("idx_requests_state").on(table.state, table.createdAt),
    index("idx_requests_text_search").using("gin", table.textSearch),
    index("idx_requests_keeper").on(table.keeperClaimId),
    index("idx_requests_matches").using("gin", sql`${table.matches} jsonb_path_ops`),
    check("ck_requests_filer_kind", sql`${table.filerKind} IN ('admin', 'contributor', 'mandate')`),
    check("ck_requests_keeper_kind", sql`${table.keeperKind} IN ('steward', 'curator')`),
    check(
      "ck_requests_keeper_claim",
      sql`(${table.keeperKind} = 'steward') = (${table.keeperClaimId} IS NOT NULL)`
    ),
    check("ck_requests_budget", sql`${table.budgetMicroUsd} IS NULL OR ${table.budgetMicroUsd} > 0`),
    check(
      "ck_requests_state",
      sql`${table.state} IN ('open', 'in_progress', 'met', 'declined', 'withdrawn', 'moot')`
    ),
    check(
      "ck_requests_addressee_identifier",
      sql`${table.addresseeIdentifier} IS NULL OR ${table.addresseeIdentifier} ~ '^(orcid|ror|domain|doi):[^[:space:]]+$'`
    ),
    // An address says which party it is only beside the party's name.
    check(
      "ck_requests_addressee_named",
      sql`${table.addressedTo} IS NOT NULL OR (${table.addresseeAccountId} IS NULL AND ${table.addresseePartyId} IS NULL AND ${table.addresseeIdentifier} IS NULL)`
    ),
  ]
);

// What a request bears on: graph nodes, or sources (a request for a
// document's full text, a corrected table).
export const requestTargets = pgTable(
  "request_targets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id, { onDelete: "cascade" }),
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id").references(() => sources.id, { onDelete: "cascade" }),
    // The label of the run or request that named the target (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_request_targets_request").on(table.requestId),
    index("idx_request_targets_claim").on(table.claimId),
    uniqueIndex("idx_request_targets_unique").on(
      table.requestId,
      sql`COALESCE(${table.claimId}, ${table.sourceId})`
    ),
    check(
      "ck_request_targets_one",
      sql`(${table.claimId} IS NULL) != (${table.sourceId} IS NULL)`
    ),
  ]
);

export const requestWork = pgTable(
  "request_work",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id, { onDelete: "cascade" }),
    // Who did it, in words a reader can follow ("Researcher", a
    // contributor's display name); the ids below are the record.
    byLabel: text("by_label").notNull(),
    contributorId: uuid("contributor_id").references(() => contributors.id, {
      onDelete: "set null",
    }),
    researchRunId: uuid("research_run_id").references(() => researchRuns.id, {
      onDelete: "set null",
    }),
    // NULL while the work is under way.
    outcome: text("outcome"),
    summary: text("summary").notNull(),
    fundedByJobId: uuid("funded_by_job_id"),
    // For a run on the request's full work: the budget its payer gave it,
    // and what the work was priced at then (the request's budget, a scoping
    // quote or its keeper's figure). A run funded below its price is marked
    // so on the work log, so a starved partial result can be told from a
    // real one (#885). NULL for scoping passes and for work nobody priced.
    budgetMicroUsd: bigint("budget_micro_usd", { mode: "number" }),
    quoteMicroUsd: bigint("quote_micro_usd", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // An account's own statement that it is taking the request up
    // (docs/outward-acts.md, "Taking up a request in public"), as distinct
    // from work a run recorded. It commits the account to doing the work
    // well, not to a result, and funds nothing. `outcome` stays NULL until
    // the account says it will not do the work ('declined', with a reason
    // from a fixed list in decline_reason) or takes the statement back
    // (withdrawn_at). What else followed is read from the record: a page
    // the account published on a node the request bears on.
    takenUp: boolean("taken_up").notNull().default(false),
    // An account's own statement that it sent a request to the party it is
    // asked of, where that party is not on this graph and so is told of it
    // by nobody else, and by what means: fixed words, as a take-up is.
    sentChannel: text("sent_channel"),
    declineReason: text("decline_reason"),
    outcomeAt: timestamp("outcome_at", { withTimezone: true }),
    // The label of the run that recorded the work (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_request_work_request").on(table.requestId),
    uniqueIndex("uq_request_work_taken_up").on(table.requestId, table.contributorId).where(sql`taken_up`),
    index("idx_request_work_funded_by_job").on(table.fundedByJobId).where(sql`funded_by_job_id IS NOT NULL`),
    check(
      "ck_request_work_outcome",
      sql`${table.outcome} IS NULL OR ${table.outcome} IN ('met', 'partly_met', 'negative', 'cannot_be_met', 'declined', 'revise')`
    ),
    check(
      "ck_request_work_sent_channel",
      sql`${table.sentChannel} IS NULL OR (${table.sentChannel} IN ('email', 'issue_tracker', 'contact_form', 'in_person', 'other') AND NOT ${table.takenUp})`
    ),
    // One statement per account, request and label (a row at one label must not be stopped by one it may not read).
    uniqueIndex("uq_request_work_sent")
      .on(table.requestId, table.contributorId, table.sensitivityLabel)
      .where(sql`sent_channel IS NOT NULL`),
  ]
);

export type QuantityDefinition = typeof quantityDefinitions.$inferSelect;
export type QuantityEstimateRow = typeof quantityEstimates.$inferSelect;
export type QuestionAssessment = typeof questionAssessments.$inferSelect;
export type RequestRow = typeof requests.$inferSelect;

// A node's inbox: one row per message to its Steward, kept whole until
// a pass reads it. Replaces appending to claims.steward_context, which cut the
// oldest text past 16,000 characters and was invisible to funders and readers.
// A message alone is a note, read on the node's next pass whenever someone
// pays for it; `paid` marks one that came with its pass commissioned. The
// receiving Steward answers each (outcome, outcome_note), and an answer to
// another node's Steward arrives in that node's inbox as a reply
// (trigger message_reply, reply_to set), which opens no work of its own.
export const nodeMessages = pgTable(
  "node_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    trigger: text("trigger").notNull(),
    // steward, curator, contribution_reviewer, dispute_arbitrator, audit,
    // consistency_checker, lookout, mandate, user, system
    senderKind: text("sender_kind").notNull(),
    senderNodeId: uuid("sender_node_id").references((): AnyPgColumn => claims.id, {
      onDelete: "set null",
    }),
    // What the sender acted through, when it is not a node: a contribution id,
    // a mandate id, an audit run id.
    senderRef: text("sender_ref"),
    body: text("body").notNull(),
    paid: boolean("paid").notNull().default(false),
    replyTo: uuid("reply_to").references((): AnyPgColumn => nodeMessages.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
    outcome: text("outcome"),
    outcomeNote: text("outcome_note"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    // The session that asked (agent_sessions), when the sender waits for the
    // answer: the answer returns into that session instead of the sender
    // node's inbox.
    replyToSession: uuid("reply_to_session"),
    // The label of whoever sent it (src/labels.ts). A claim left pending by
    // unread messages of one label is taken up at that label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_node_messages_unread")
      .on(table.nodeId, table.createdAt)
      .where(sql`read_at IS NULL`),
    index("idx_node_messages_sender").on(table.senderNodeId),
    check(
      "node_messages_outcome_check",
      sql`${table.outcome} IS NULL OR ${table.outcome} IN ('changed', 'no_change', 'disagree')`
    ),
  ]
);

// A message read at a label above the one it was sent at (src/labels.ts,
// "Word from the layer below"). A message is one row at its sender's label,
// and its own read_at, outcome and answer are those of the pass at that
// label. A pass at a label that reads it is given it too, and what that
// pass did with it is this row, at the pass's label: that it was read, and
// the answer if one was given. Nothing is written to the message, so its
// own Steward's inbox, and what readers of its label see, are as they were.
// One row for each message and label.
export const nodeMessageReads = pgTable(
  "node_message_reads",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => nodeMessages.id, { onDelete: "cascade" }),
    readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
    outcome: text("outcome"),
    outcomeNote: text("outcome_note"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    // The label of the pass that read it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.sensitivityLabel] }),
    check(
      "ck_node_message_reads_outcome",
      sql`${table.outcome} IS NULL OR ${table.outcome} IN ('changed', 'no_change', 'disagree')`
    ),
  ]
);

// A petition (petition_mandate): a running agent asking the mandate paying
// for it for more money. Decided by a program officer under the mandate's
// operating policy, or by its Grantmaker when the officer escalates. A
// waiting petitioner reads the decision in the same run.
export const petitions = pgTable(
  "petitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    // more_budget | follow_up
    kind: text("kind").notNull(),
    askedMicroUsd: bigint("asked_micro_usd", { mode: "number" }).notNull(),
    plan: text("plan").notNull(),
    why: text("why"),
    ifRefused: text("if_refused"),
    requesterAgent: text("requester_agent"),
    requesterActionId: uuid("requester_action_id").references(() => actions.id, { onDelete: "set null" }),
    requesterNodeId: uuid("requester_node_id").references(() => claims.id, { onDelete: "set null" }),
    // The chain of runs that led to the petitioner: [{action_id, kind, node_id, budget_micro_usd}], root first.
    chain: jsonb("chain").notNull().default([]),
    waiting: boolean("waiting").notNull().default(false),
    // pending | escalated | granted | refused | follow_up
    status: text("status").notNull().default("pending"),
    grantedMicroUsd: bigint("granted_micro_usd", { mode: "number" }),
    decidedBy: text("decided_by"),
    reason: text("reason"),
    // A follow_up decision is commissioned once the petitioner's run has ended.
    followUpCommissionedAt: timestamp("follow_up_commissioned_at", { withTimezone: true }),
    // The session that asked (agent_sessions): the decision returns into it,
    // shown mid-run or resuming it if it paused (session-service.ts).
    replyToSession: uuid("reply_to_session"),
    // What the asking run says it has established so far and what is still
    // open, so the officer judges the ask against the work, not the money.
    doneSoFar: text("done_so_far"),
    // A petition an officer held for perspective (status 'held'): until a
    // time, or until named runs settle, whichever comes first, with what it
    // is waiting to learn. It comes back to the officers then, never refused
    // by the passing of time.
    heldUntil: timestamp("held_until", { withTimezone: true }),
    holdRefs: jsonb("hold_refs").notNull().default([]),
    holdReason: text("hold_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    // The label of the run that asked (src/labels.ts). A sitting works the
    // petitions of its mandate's label, and a follow-up runs at this one.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_petitions_open").on(table.grantId, table.createdAt).where(sql`status IN ('pending', 'escalated')`),
    check("petitions_kind_check", sql`${table.kind} IN ('more_budget', 'follow_up')`),
    check(
      "petitions_status_check",
      sql`${table.status} IN ('pending', 'held', 'escalated', 'granted', 'refused', 'follow_up')`
    ),
  ]
);

// A mandate's inbox: what wants its program officers' attention besides
// petitions. Work a lookout raised, a message addressed to the mandate, the
// outcome of work it paid for, a note from its funder. An officer handles or
// escalates each item; the Grantmaker sees escalated ones.
export const mandateInbox = pgTable(
  "mandate_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    // raised | outcome | funder_note | notice
    kind: text("kind").notNull(),
    targetNodeId: uuid("target_node_id").references(() => claims.id, { onDelete: "set null" }),
    targetRef: text("target_ref"),
    // Who put it here: a lookout's title, an agent role, 'funder', 'system'.
    source: text("source").notNull(),
    summary: text("summary").notNull(),
    // Structured detail: a suggested kind and budget, an outcome's spend.
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    handledAt: timestamp("handled_at", { withTimezone: true }),
    handledBy: text("handled_by"),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    escalationNote: text("escalation_note"),
    // Held by an officer until a time or until named runs settle, with what
    // it waits to learn (as a petition is held).
    heldUntil: timestamp("held_until", { withTimezone: true }),
    holdRefs: jsonb("hold_refs").notNull().default([]),
    holdReason: text("hold_reason"),
    // The label of the run that raised it (src/labels.ts). A sitting works
    // the items of its mandate's label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_mandate_inbox_open").on(table.grantId, table.createdAt).where(sql`handled_at IS NULL`),
  ]
);

// The decision log: every commission, grant, refusal, decline and note a
// mandate's agents made, with its reason, read back by the next decision and
// by the Grantmaker's review. Public, like everything a mandate does.
export const mandateDecisions = pgTable(
  "mandate_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    // officer | grantmaker | lookout
    decidedBy: text("decided_by").notNull(),
    // petition | commission | decline | note | escalation | policy | terms
    itemKind: text("item_kind").notNull(),
    decision: text("decision").notNull(),
    target: text("target"),
    owlsMicroUsd: bigint("owls_micro_usd", { mode: "number" }),
    reason: text("reason"),
    petitionId: uuid("petition_id").references(() => petitions.id, { onDelete: "set null" }),
    actionId: uuid("action_id").references(() => actions.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The label of the run or request that decided (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_mandate_decisions_grant").on(table.grantId, table.createdAt)]
);

// Every version of a mandate's operating policy (the Grantmaker's standing
// instructions to its program officers) and of its terms (the title and
// objective its funder approved), with the note that justified each change.
export const mandatePolicyVersions = pgTable(
  "mandate_policy_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    grantId: uuid("grant_id")
      .notNull()
      .references(() => grants.id, { onDelete: "cascade" }),
    // policy | terms
    part: text("part").notNull(),
    // A policy section (mission, priorities, budgets, petitions, delegation), or null for the whole.
    section: text("section"),
    content: jsonb("content").notNull(),
    note: text("note"),
    author: text("author").notNull(),
    // applied | awaiting_approval (a platform mandate's amended terms)
    status: text("status").notNull().default("applied"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // The label of the run or request that wrote the version (src/labels.ts).
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_mandate_policy_versions_grant").on(table.grantId, table.createdAt)]
);

// ---------------------------------------------------------------------------
// agent_sessions: an agent run that pauses while it waits on something it
// asked for (research it commissioned, an answer from another node's
// Steward) and resumes, with its transcript, when the answer arrives
// (session-service.ts). The run ends its turn to wait, as any agent does;
// the session keeps what it read and reasoned, so the answer lands in the
// context that asked for it rather than in a fresh pass.
//
// status: running (the run is live; replies arriving now are shown in its
// next tool result), waiting (paused, nothing back yet), ready (an answer
// arrived; a resumption pass is commissioned), expired (the deadline passed;
// its answers went to the node's inbox), closed (finished).
// ---------------------------------------------------------------------------
export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: uuid("id").primaryKey(),
    role: text("role").notNull(),
    // The node a Steward's session is on; null for agents whose work is not
    // one node's (the Consistency Checker, the Audit Agent, a Correspondent).
    nodeId: uuid("node_id").references(() => claims.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("running"),
    // What the agent's run was called with, to rebuild it on resumption
    // (engine-executor.ts, runResumeAction). Stewards resume through a pass
    // on their node instead and need none.
    context: jsonb("context"),
    // The conversation so far, in the provider-neutral message form, made
    // portable at suspension (server-tool and thinking blocks become text or
    // are dropped).
    transcript: jsonb("transcript"),
    model: text("model"),
    // What it waits on: [{kind, ref}], kind research (a research run id) or
    // reply (a node message id).
    awaiting: jsonb("awaiting").notNull().default([]),
    // What came back: [{kind, ref, text, at, delivered}].
    replies: jsonb("replies").notNull().default([]),
    // Who paid for the paused run, and what it had left: a resumption is
    // commissioned from the same payer at that budget.
    payer: jsonb("payer"),
    budgetLeftMicroUsd: bigint("budget_left_micro_usd", { mode: "number" }).notNull().default(0),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    deadline: timestamp("deadline", { withTimezone: true }),
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
    resumes: integer("resumes").notNull().default(0),
    // Not resumed before this (a Grantmaker's quiet_minutes): what arrives
    // in a burst is read by one resumption rather than one each.
    wakeAfter: timestamp("wake_after", { withTimezone: true }),
    // Money granted to the session while it was paused (a petition decided
    // after its run ended): [{grantId, microUsd}], each placed on the pass
    // that resumes it, beside what the paused run had left.
    extraFunding: jsonb("extra_funding").notNull().default([]),
    // Why the paused run's transcript was private (llm/run-visibility.ts).
    // The transcript is the resumed run's opening, so the resumed run takes
    // these reasons on; nothing a run read is made public by resuming it.
    privateReasons: text("private_reasons").array().notNull().default(sql`'{}'::text[]`),
    // The label the paused run worked at (src/labels.ts). The transcript is
    // the resumed run's opening, so the run that resumes it works at the
    // same label, whoever delivers the answer it waited for.
    sensitivityLabel: sensitivityLabelColumn(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_agent_sessions_node").on(table.nodeId, table.status),
    check(
      "agent_sessions_status_check",
      sql`${table.status} IN ('running', 'waiting', 'ready', 'expired', 'closed')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// The event log (services/event-service.ts): one append-only row per thing
// that happened which someone may want to be told of: a run settling, a
// petition decided or escalated, an item raised to a mandate, a node's
// assessment, a source's retraction, a message answered. Each carries the
// refs it touches, so a subscription can match on any of them, and a
// sequence number, so every reader (the subscription router, and later
// feeds and webhooks) reads it in order from a cursor.
// ---------------------------------------------------------------------------
export const events = pgTable(
  "events",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").notNull(),
    nodeId: uuid("node_id"),
    actionId: uuid("action_id"),
    grantId: uuid("grant_id"),
    sourceId: uuid("source_id"),
    // Any other refs: {petition, research_run, request, lookout, correspondent, session, ...}.
    refs: jsonb("refs").notNull().default({}),
    summary: text("summary").notNull(),
    payload: jsonb("payload").notNull().default({}),
    // The label the event was recorded at (src/labels.ts): a delivery never
    // carries a summary to a subscriber that may not read it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_events_node").on(table.nodeId, table.seq),
    index("idx_events_action").on(table.actionId),
    index("idx_events_grant").on(table.grantId, table.seq),
    index("idx_events_kind").on(table.kind, table.seq),
  ]
);

// A standing interest in events, or in a time or a money threshold
// (services/subscription-service.ts). The subscriber is a session (its
// agent is told, and a paused session is woken when the delivery is
// `wake`), a mandate's inbox, a node's inbox, a lookout or a correspondent.
// `filter` names what to match: kinds and refs (action ids, node ids, the
// subtree under a node, the nodes resting on a node, tags, sources,
// mandates). `due_at` makes it a scheduled check-in; `condition` a
// threshold the router evaluates (money committed since it was set). A
// `once` subscription ends at its first delivery.
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subscriberKind: text("subscriber_kind").notNull(),
    subscriberRef: text("subscriber_ref").notNull(),
    filter: jsonb("filter").notNull().default({}),
    condition: jsonb("condition"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    delivery: text("delivery").notNull().default("wake"),
    once: boolean("once").notNull().default(false),
    reason: text("reason").notNull(),
    // Who made it: the agent role, or 'system' for one made on an agent's behalf.
    createdBy: text("created_by").notNull(),
    active: boolean("active").notNull().default(true),
    deliveries: integer("deliveries").notNull().default(0),
    lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    // The label of the run that made it (src/labels.ts): its reason is that
    // run's words.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_subscriptions_subscriber").on(table.subscriberKind, table.subscriberRef, table.active),
    index("idx_subscriptions_due").on(table.dueAt).where(sql`${table.active} AND ${table.dueAt} IS NOT NULL`),
    check("subscriptions_delivery_check", sql`${table.delivery} IN ('wake', 'queue')`),
    check(
      "subscriptions_subscriber_check",
      sql`${table.subscriberKind} IN ('session', 'mandate_inbox', 'node_inbox', 'lookout', 'correspondent', 'webhook')`
    ),
  ]
);

// Where the subscription router has read the event log to.
export const eventRouterState = pgTable("event_router_state", {
  id: integer("id").primaryKey(),
  lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// A webhook subscription to an event type, held by an account for a callback
// address outside the deployment (services/event-webhook-service.ts;
// docs/events.md). One row per (account, address, event type, arguments):
// `subscription_key` is derived from the four and is the id the receiver is
// told. The row is the account's own record, as an API key is, and carries
// no label: what it delivers is read at the published label each time. It is deleted
// when it ends (unsubscribed, expired, or its account's access gone).
//
// `cursor` is the position after the last event delivered or given up on.
// `wake_at` is set when the router matched an event to it (through its row
// in `subscriptions`, `router_subscription_id`) and cleared when its events
// have been sent; `checked_at` is when the stream was last read for it, for
// the sweep that finds what the log does not record. `attempt_*` is the one
// delivery in flight: the event, the message id its retries keep, how many
// tries, and when the next is due. `lease_until` keeps two processes from
// sending for the same subscription at once.
export const eventWebhooks = pgTable(
  "event_webhooks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    subscriptionKey: text("subscription_key").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => contributors.id, { onDelete: "cascade" }),
    // The key the subscription was made with, when it was made with one:
    // revoking the key ends it.
    apiKeyId: uuid("api_key_id").references(() => apiKeys.id, { onDelete: "cascade" }),
    eventName: text("event_name").notNull(),
    arguments: jsonb("arguments").notNull().default({}),
    url: text("url").notNull(),
    // The caller's signing secret, sealed (connection-credential.ts's key).
    secretSealed: text("secret_sealed").notNull(),
    secretKeyId: text("secret_key_id").notNull(),
    // The secret before a rotation, signed with as well until this time.
    previousSecretSealed: text("previous_secret_sealed"),
    previousSecretKeyId: text("previous_secret_key_id"),
    previousSecretUntil: timestamp("previous_secret_until", { withTimezone: true }),
    cursor: text("cursor").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // When the address proved it wants this account's deliveries.
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    // False while delivery is suspended after an hour of failures.
    active: boolean("active").notNull().default(true),
    wakeAt: timestamp("wake_at", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    attemptEventId: text("attempt_event_id"),
    attemptMessageId: text("attempt_message_id"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    failedSince: timestamp("failed_since", { withTimezone: true }),
    lastError: text("last_error"),
    lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
    deliveries: integer("deliveries").notNull().default(0),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    routerSubscriptionId: uuid("router_subscription_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_event_webhooks_key").on(table.subscriptionKey),
    index("idx_event_webhooks_user").on(table.userId),
    index("idx_event_webhooks_due").on(table.wakeAt, table.nextAttemptAt, table.checkedAt),
  ]
);

// ---------------------------------------------------------------------------
// judgment_inputs: what each judgment was made against (#566)
//
// When a node's judgment is written (a claim's assessment, a quantity's
// estimate, a question's assessment), the state of what it rests on is
// recorded with it, one row per input:
//
//   - 'premise': a node under this one (an edge with this node as parent),
//     with the relation and the id of that node's judgment in force at the
//     time, or NULL when it had none.
//   - 'source': a source attached to this node by a live instance, with the
//     source's content hash when it had one.
//
//   - 'beside': another label's version of this same node that was current
//     when this one was written, at a label this one's label reads, with
//     that label (input_label). A node may carry a version at each label
//     (src/labels.ts), and each is made beside the ones its label reads. An
//     argument's evaluation records the same, and nothing else.
//
// Staleness then follows from versions instead of from someone remembering
// to say so: a judgment is out of date when a premise has been judged again,
// when a premise or a source has been added or removed, or when one of its
// sources has had a correction or a retraction since, and it was made
// against an earlier version when one it was made beside has been replaced
// (services/judgment-inputs-service.ts).
//
// judgment_id points at one of four tables by judgment_kind, so it carries
// no foreign key; the rows are written in the same statement sequence as the
// judgment and never updated. A judgment whose inputs_recorded is false has
// no rows here because none were recorded, not because it rests on nothing.
//
// A fifth kind, 'left_standing', records no judgment. A Steward at a label
// that examined a node at a label it reads and left the judgment there
// standing has an entry in audit_log saying so (action 'left_standing'),
// and judgment_id is that entry's id. Its 'beside' rows name the judgments
// it left standing, as a judgment's name the ones it was made beside, so
// that the same record says when one of them has been replaced
// (services/left-standing-service.ts).
// ---------------------------------------------------------------------------
export const judgmentInputs = pgTable(
  "judgment_inputs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    judgmentKind: text("judgment_kind").notNull(),
    judgmentId: uuid("judgment_id").notNull(),
    inputKind: text("input_kind").notNull(),
    // 'premise': the node under this one, the edge's relation, and that
    // node's judgment in force when this judgment was written.
    nodeId: uuid("node_id"),
    relationType: text("relation_type"),
    inputJudgmentId: uuid("input_judgment_id"),
    // 'beside': the label of the version in input_judgment_id. It is not
    // this row's own label (sensitivity_label below), which is the label of
    // the version that records it.
    inputLabel: text("input_label").references(() => labels.name),
    // 'source': the source, and its content hash then when it had one.
    sourceId: uuid("source_id"),
    contentHash: text("content_hash"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Who may read this row (src/labels.ts), stamped from the usage context
    // when it is written.
    sensitivityLabel: sensitivityLabelColumn(),
    // Which graph the row belongs to (the origin column, above).
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_judgment_inputs_origin", table.origin),
    index("idx_judgment_inputs_judgment").on(table.judgmentKind, table.judgmentId),
    check(
      "ck_judgment_inputs_judgment_kind",
      sql`${table.judgmentKind} IN ('assessment', 'quantity_estimate', 'question_assessment', 'artifact_assessment', 'argument_evaluation', 'left_standing')`
    ),
    check("ck_judgment_inputs_input_kind", sql`${table.inputKind} IN ('premise', 'source', 'beside')`),
    check(
      "ck_judgment_inputs_shape",
      sql`(${table.inputKind} = 'premise' AND ${table.nodeId} IS NOT NULL AND ${table.relationType} IS NOT NULL AND ${table.sourceId} IS NULL)
        OR (${table.inputKind} = 'source' AND ${table.sourceId} IS NOT NULL AND ${table.nodeId} IS NULL)
        OR (${table.inputKind} = 'beside' AND ${table.inputJudgmentId} IS NOT NULL AND ${table.inputLabel} IS NOT NULL AND ${table.nodeId} IS NULL AND ${table.sourceId} IS NULL)`
    ),
    // The upkeep that finds versions made beside one that has since been
    // replaced reads these rows by the version they name.
    index("idx_judgment_inputs_beside")
      .on(table.inputJudgmentId)
      .where(sql`${table.inputKind} = 'beside'`),
  ]
);

// ---------------------------------------------------------------------------
// The mirror feed (services/mirror-feed-service.ts, docs/mirror.md)
//
// A deployment that publishes keeps the batches it has cut and, for every
// row it has published, the hash of the replicated columns as last
// published. The next cut compares the tables with those hashes: a row whose
// hash is new or different is sent again whole, and a row that is gone or no
// longer public is sent as a deletion or a retraction. Both tables are empty
// on a deployment that does not publish.
// ---------------------------------------------------------------------------
export const mirrorFeedBatches = pgTable(
  "mirror_feed_batches",
  {
    // Starts at 1 and never repeats or skips: the primary key refuses a
    // repeat, and a batch is written only by a cut that holds the feed's lock
    // and numbers it one past the last.
    sequence: bigint("sequence", { mode: "number" }).primaryKey(),
    // The feed this deployment publishes, minted with its first batch.
    feedId: uuid("feed_id").notNull(),
    // 'snapshot' (every published row) or 'changes'.
    kind: text("kind").notNull(),
    // A cut too large for one batch is split; these name the first batch of
    // the cut and say whether this is its last.
    partFirst: bigint("part_first", { mode: "number" }).notNull(),
    partLast: boolean("part_last").notNull(),
    // The schema the batch was cut from: the number and tag of the newest
    // migration the publisher's code carried.
    migrationNumber: integer("migration_number").notNull(),
    migrationTag: text("migration_tag").notNull(),
    // The hash of the mirrored tables' shape the rows were cut in
    // (replicatedShape in services/mirror-manifest.ts). When it differs from
    // the last batch's, the next cut is a snapshot.
    shape: text("shape").notNull(),
    cutAt: timestamp("cut_at", { withTimezone: true }).notNull(),
    previousHash: text("previous_hash").notNull(),
    batchHash: text("batch_hash").notNull(),
    keyId: text("key_id").notNull(),
    rowCount: integer("row_count").notNull(),
    removalCount: integer("removal_count").notNull(),
    // The batch as signed and served, byte for byte.
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("uq_mirror_feed_batches_hash").on(table.batchHash),
    check("ck_mirror_feed_batches_kind", sql`${table.kind} IN ('snapshot', 'changes')`),
  ]
);

export const mirrorFeedRows = pgTable(
  "mirror_feed_rows",
  {
    tableName: text("table_name").notNull(),
    // The row's key as text; a composite key is joined with '/'.
    rowKey: text("row_key").notNull(),
    // sha256 of the replicated columns as last published.
    rowHash: text("row_hash").notNull(),
    // The batch that last carried the row.
    sequence: bigint("sequence", { mode: "number" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.tableName, table.rowKey] })]
);

// ---------------------------------------------------------------------------
// The mirror, applied (services/mirror-apply-service.ts)
//
// A deployment that mirrors keeps one row per batch it has applied: the
// newest is where its mirror stands ("the public graph as of ..."), and the
// chain of hashes is what the next batch must follow. A batch it refused is
// recorded with the reason, and nothing of a refused batch is applied.
// ---------------------------------------------------------------------------
export const mirrorAppliedBatches = pgTable("mirror_applied_batches", {
  sequence: bigint("sequence", { mode: "number" }).primaryKey(),
  feedId: uuid("feed_id").notNull(),
  kind: text("kind").notNull(),
  partFirst: bigint("part_first", { mode: "number" }).notNull(),
  partLast: boolean("part_last").notNull(),
  migrationNumber: integer("migration_number").notNull(),
  // When the publisher cut the batch: the mirror shows the public graph as
  // of the newest of these.
  cutAt: timestamp("cut_at", { withTimezone: true }).notNull(),
  previousHash: text("previous_hash").notNull(),
  batchHash: text("batch_hash").notNull(),
  keyId: text("key_id").notNull(),
  // Where the public graph's pages are, as the batch stated it, so that a
  // mirrored judgment's run can be linked to where its transcript is.
  publisherWebBaseUrl: text("publisher_web_base_url"),
  // Rows written and removed, by table.
  counts: jsonb("counts").notNull().default({}),
  // What the batch left for someone to look at: local rows that hang off a
  // claim the public graph merged away, mirrored claims kept as deprecated
  // because local rows reference them, local rows a deletion took with it.
  notes: jsonb("notes").notNull().default({}),
  // Where the batch came from: the feed's address or a file's name.
  receivedFrom: text("received_from"),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
});

// The rows a snapshot has written so far, kept only while the snapshot is
// being applied. A snapshot holds every public row, so when its last batch
// is in, a mirrored row that is not listed here is one the public graph no
// longer has, and it is removed; then the table is emptied. This is what
// lets a mirror start again from a later snapshot when it cannot apply the
// batches in between.
export const mirrorSnapshotRows = pgTable(
  "mirror_snapshot_rows",
  {
    tableName: text("table_name").notNull(),
    rowKey: text("row_key").notNull(),
  },
  (table) => [primaryKey({ columns: [table.tableName, table.rowKey] })]
);

export const mirrorRefusals = pgTable(
  "mirror_refusals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // What the batch said of itself; null where it could not be read.
    sequence: bigint("sequence", { mode: "number" }),
    batchHash: text("batch_hash"),
    // One of MIRROR_REFUSAL_CODES (services/mirror-batch.ts).
    code: text("code").notNull(),
    message: text("message").notNull(),
    receivedFrom: text("received_from"),
    refusedAt: timestamp("refused_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_mirror_refusals_at").on(table.refusedAt)]
);

// Following the public graph, set up and kept in the app
// (docs/organizations.md, "The mirror"; services/mirror-following.ts).
//
// One row, written when an administrator starts or pauses following. The
// settings (MIRROR_FEED_URL, MIRROR_FEED_DIR) stay the operator's
// overrides: where one is set, the mirror follows it whatever this row says.
export const mirrorFollowing = pgTable(
  "mirror_following",
  {
    id: text("id").primaryKey().default("this"),
    // 'following' or 'paused'.
    state: text("state").notNull(),
    startedBy: uuid("started_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    pausedBy: uuid("paused_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    // Set by Check now; the applier checks at its next look and clears it.
    checkRequestedAt: timestamp("check_requested_at", { withTimezone: true }),
    // When the applier last asked the feed, and what stopped it short of the
    // feed itself (the feed could not be read), where something did.
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastCheckError: text("last_check_error"),
  },
  (table) => [
    check("ck_mirror_following_one", sql`${table.id} = 'this'`),
    check("ck_mirror_following_state", sql`${table.state} IN ('following', 'paused')`),
  ]
);

// The keys the public graph's feed says it signs with, as this deployment
// read them (GET /mirror/feed/key), and which an administrator accepted
// after comparing it with the key Minerval publishes. A batch is applied
// only under an accepted key (or one MIRROR_FEED_PUBLIC_KEYS names); the key
// a batch carries is never trusted.
export const mirrorFeedKeys = pgTable("mirror_feed_keys", {
  keyId: text("key_id").primaryKey(),
  publicKey: text("public_key").notNull(),
  feedId: uuid("feed_id"),
  // Where it was read from.
  readFrom: text("read_from").notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  acceptedBy: uuid("accepted_by").references((): AnyPgColumn => contributors.id, { onDelete: "set null" }),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
});

// ---------------------------------------------------------------------------
// node_changes: what the layer below changed on a node, kept for the work
// above it (docs/architecture.md, "Word from the layer below")
//
// A judgment at a label rests on nodes that belong to the layer below it: a
// version at a private label beside the public assessment, a version at one
// label beside the judgment at a label it reads, a node with a premise at
// either. When such a node is reworded, has an argument added, rewritten,
// retired or removed, has its kind corrected, is merged away or is
// withdrawn, the judgments that rest on it were made against the node as it
// was. Edges, sources and judgments are compared from the record a judgment
// keeps of its inputs (judgment_inputs); a wording, an argument, a kind and
// a withdrawal leave no such trace once the row is overwritten, so what was
// replaced is written here, in the transaction that replaced it.
//
// There are two writers and one reader. For a node the public graph holds,
// the mirror's applier writes the row as each batch is applied, with the
// batch's sequence and when the public graph cut it
// (services/mirror-apply-service.ts). For a node of the deployment's own,
// the database writes it (minerval_note_node_change, migration 0164), and
// only where the deployment has a label besides `public`: with one label
// there is no layer above to tell. Either way the row is a fact about the
// node, the same whoever looks, so it carries the node's label (the
// argument's, for an argument) and says nothing of what any other label
// holds. The Steward's note of what has changed since a judgment reads it
// (llm/agents/changes-below-note.ts), and a read of a mirrored node says
// when the public graph merged or withdrew it.
// ---------------------------------------------------------------------------
export const nodeChanges = pgTable(
  "node_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The node. No foreign key: the row is history, and outlives a node the
    // public graph deleted outright.
    claimId: uuid("claim_id").notNull(),
    // For a mirrored node: the batch that carried the change, and when the
    // public graph cut it. Null for a change made in this deployment.
    sequence: bigint("sequence", { mode: "number" }),
    cutAt: timestamp("cut_at", { withTimezone: true }),
    // 'reworded' | 'argument_added' | 'argument_rewritten' |
    // 'argument_retired' | 'argument_removed' | 'kind_corrected' |
    // 'merged' | 'withdrawn'
    change: text("change").notNull(),
    // What the change was, in the words of the layer that made it: the
    // wording before and after, an argument's id and name, the kind before
    // and after, the node it was merged into, how it was withdrawn.
    detail: jsonb("detail").notNull().default({}),
    // When the change was made here: applied, for a batch.
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
    // Who may read this row (src/labels.ts): whoever reads the row it
    // describes. `public` for a mirrored node, named by the applier.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_node_changes_claim").on(table.claimId, table.appliedAt),
    check(
      "ck_node_changes_change",
      sql`${table.change} IN ('reworded', 'argument_added', 'argument_rewritten', 'argument_retired', 'argument_removed', 'kind_corrected', 'merged', 'withdrawn')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// overlays: what a label holds over a row of a layer below it
// (services/overlay-service.ts; docs/architecture.md, "A label's overlay on
// the structure below")
//
// A graph at a label is that label's own rows over the graph of the labels
// it reads. What a label adds is a row of its own in the table the thing
// lives in. What a label says about a row below, where it judges
// differently for its own readers, is a row at its own label keyed by the
// row below, and the row below is not touched. For a judgment that row is a
// version (assessments and the three tables beside it); for a cut or a
// reading it is the label's own row under the same key, which each layer
// has had since identity became per layer. This table holds the cases with
// no table of their own, because the thing diverged from is a column of the
// row below or whether the row counts at all:
//
//   importance, contestation   the label's own value for a node below
//                              (`value`, 0..1)
//   set_aside                  an edge or an argument below that does not
//                              bear for this label (`value` 1, with the
//                              Steward's `reason`), or that a label this one
//                              reads set aside and this one counts
//                              (`value` 0)
//
// One rule composes them, the same that says which judgment is in force: a
// reader, or work at a label, goes by the live row of the nearest layer
// among those it reads, its own first; two labels that do not read each
// other never see each other's. A row is replaced by ending it and writing
// the next, so the table is its own history. When the layer below removes,
// retypes, retires or merges away the row, the database ends the overlay
// with the reason (minerval_overlay_follows_below) and the Steward at the
// overlay's label is told on its next pass (llm/agents/changes-below-note.ts).
// ---------------------------------------------------------------------------
export const overlays = pgTable(
  "overlays",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The row below: its table and id. No foreign key, because the tables
    // differ and the overlay outlives an edge the layer below deletes.
    targetTable: text("target_table").notNull(),
    targetId: uuid("target_id").notNull(),
    // The node whose page it is read on: the node itself, an edge's parent,
    // an argument's claim. Kept so that an overlay on a deleted edge can
    // still be told to that node's Steward.
    claimId: uuid("claim_id").notNull(),
    kind: text("kind").notNull(),
    value: real("value").notNull(),
    reason: text("reason"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Set when the overlay stops: taken back or replaced at its own label,
    // or ended because the row below changed (`ended_because` says which,
    // and `ended_detail` what the layer below did).
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBecause: text("ended_because"),
    endedDetail: jsonb("ended_detail"),
    // The label that holds it (src/labels.ts): the run's that recorded it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_overlays_live")
      .on(table.targetTable, table.targetId, table.kind, table.sensitivityLabel)
      .where(sql`${table.endedAt} IS NULL`),
    index("idx_overlays_claim").on(table.claimId, table.sensitivityLabel),
    index("idx_overlays_target").on(table.targetId, table.kind),
    check(
      "ck_overlays_kind",
      sql`(${table.kind} IN ('importance', 'contestation') AND ${table.targetTable} = 'claims')
          OR (${table.kind} = 'set_aside' AND ${table.targetTable} IN ('claim_relationships', 'arguments'))`
    ),
    check(
      "ck_overlays_value",
      sql`${table.value} >= 0 AND ${table.value} <= 1
          AND (${table.kind} <> 'set_aside' OR (${table.value} IN (0, 1) AND (${table.value} = 0 OR ${table.reason} IS NOT NULL)))`
    ),
    check(
      "ck_overlays_ended",
      sql`${table.endedBecause} IS NULL OR ${table.endedBecause} IN ('taken_back', 'replaced', 'removed_below', 'retyped_below', 'retired_below', 'merged_below', 'withdrawn_below')`
    ),
  ]
);

// ---------------------------------------------------------------------------
// steward_slots: the Steward's pending slot for work on a node at a label
// other than the node's own (src/labels.ts, "A judgment at each label")
//
// A node's own row is its queue for work at its own label
// (claims.steward_state and the columns beside it). Work at another label
// that reads the node, such as an internal assessment of a public claim,
// keeps its slot here, one row per node and label, with the same columns
// and the same lifecycle (services/steward-lease.ts says which of the two a
// piece of work uses). So a pass at one label neither waits on nor shows
// itself to a pass at another, and no run writes its bookkeeping into a row
// at a label that is not its own. A row is made the first time work at its
// label is asked for on the node, as 'done' (nothing waiting), and the
// statement that asks then moves it.
//
// The public graph has one label, every piece of work is at its node's own,
// and the table stays empty there.
// ---------------------------------------------------------------------------
export const stewardSlots = pgTable(
  "steward_slots",
  {
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    stewardState: text("steward_state").notNull().default("done"),
    stewardTrigger: text("steward_trigger"),
    stewardError: text("steward_error"),
    stewardErrorReason: text("steward_error_reason"),
    stewardedAt: timestamp("stewarded_at", { withTimezone: true }),
    stewardRequeued: boolean("steward_requeued").notNull().default(false),
    stewardAttempts: integer("steward_attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // The label of the work the slot is for, stamped from the run or the
    // request that first asked for it.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.claimId, table.sensitivityLabel] }),
    index("idx_steward_slots_pending")
      .on(table.sensitivityLabel, table.updatedAt)
      .where(sql`steward_state = 'pending'`),
  ]
);

// ---------------------------------------------------------------------------
// The judgment in force (#566), and a version at each label
//
// A node may carry one current judgment at each label: the current row, for
// that label, of the table its kind keeps (a proposition's verdict in
// `assessments`, a quantity's estimate in `quantity_estimates`, a question's
// standing in `question_assessments`, an artifact's fidelity in
// `artifact_assessments`), and the current evaluation of an
// argument in `argument_evaluations`. Each is a version, written by work at
// its label and replaced only by it.
//
// Which versions are in force depends on who is reading. Among the current
// versions a connection's clearance reads, a version is in force unless
// another of them was made at a label that reads its label: that other one
// was made with sight of everything this one saw, and more. A reader who
// holds two labels that do not read each other, each with a version, has
// both in force. Nothing is merged. That rule is written once, in the
// database (minerval_version_standing, in the migration that brought it),
// and everything here reads through it:
//
//   - `<table>_in_force` is the version a reader goes by, one row for each
//     node at most: the version in force, and where several are in force
//     the one made most recently. Every read of "the current judgment" that
//     wants one row for a node goes through one of these views.
//   - `<table>_versions` is every current version the reader may read, each
//     with its label and whether it is in force for this reader. A read that
//     shows a node's versions side by side, or that wants the version at
//     one label (a run's own), reads these.
//
// On the public graph there is one label and one version, and both
// functions the views call are the constant true, which the planner folds
// away: each view is planned as the plain "where is_current" it was. The
// step that turns enforcement on (minerval_enforcement_sync) points the two
// functions at the rule when a second label is defined.
//
// Read a view to learn what a node's judgment is. Read the table for
// history (every row, current or not) and for the write seam that supersedes
// a current row; nothing writes through a view. A file that mentions
// is_current has to say why (tests/unit/db/judgment-in-force.test.ts).
//
// drizzle-kit writes the views into migrations with their columns spelled
// out, so adding a column to one of the tables regenerates its views: run
// `npm run db:generate` as for any schema change.
// ---------------------------------------------------------------------------
// Each reads its table with its caller's rights (security_invoker): a view
// otherwise reads as its owner, whom the label policies do not bind
// (db/clearance.ts), and would show a cleared connection every label. It is
// said here so that a regenerated view is created with it.
const callersRights = { securityInvoker: true };

/** The version a one-row read takes, as a condition on a judgment table's row. */
const goneBy = (judgments: string, node: AnyPgColumn, label: AnyPgColumn): SQL =>
  sql`minerval_version_gone_by(${sql.raw(`'${judgments}'`)}, ${node}, ${label})`;
/** Whether a current version is in force for the connection reading it. */
const inForce = (judgments: string, node: AnyPgColumn, label: AnyPgColumn): SQL<boolean> =>
  sql<boolean>`minerval_version_in_force(${sql.raw(`'${judgments}'`)}, ${node}, ${label})`;

export const assessmentsInForce = pgView("assessments_in_force").with(callersRights).as((qb) =>
  qb
    .select()
    .from(assessments)
    .where(and(eq(assessments.isCurrent, true), goneBy("assessments", assessments.claimId, assessments.sensitivityLabel)))
);

export const argumentEvaluationsInForce = pgView("argument_evaluations_in_force").with(callersRights).as((qb) =>
  qb
    .select()
    .from(argumentEvaluations)
    .where(
      and(
        eq(argumentEvaluations.isCurrent, true),
        goneBy("argument_evaluations", argumentEvaluations.argumentId, argumentEvaluations.sensitivityLabel)
      )
    )
);

export const quantityEstimatesInForce = pgView("quantity_estimates_in_force").with(callersRights).as((qb) =>
  qb
    .select()
    .from(quantityEstimates)
    .where(
      and(
        eq(quantityEstimates.isCurrent, true),
        goneBy("quantity_estimates", quantityEstimates.claimId, quantityEstimates.sensitivityLabel)
      )
    )
);

export const questionAssessmentsInForce = pgView("question_assessments_in_force").with(callersRights).as((qb) =>
  qb
    .select()
    .from(questionAssessments)
    .where(
      and(
        eq(questionAssessments.isCurrent, true),
        goneBy("question_assessments", questionAssessments.claimId, questionAssessments.sensitivityLabel)
      )
    )
);

export const artifactAssessmentsInForce = pgView("artifact_assessments_in_force").with(callersRights).as((qb) =>
  qb
    .select()
    .from(artifactAssessments)
    .where(
      and(
        eq(artifactAssessments.isCurrent, true),
        goneBy("artifact_assessments", artifactAssessments.claimId, artifactAssessments.sensitivityLabel)
      )
    )
);

export const assessmentVersions = pgView("assessments_versions").with(callersRights).as((qb) =>
  qb
    .select({
      ...getTableColumns(assessments),
      inForce: inForce("assessments", assessments.claimId, assessments.sensitivityLabel).as("in_force"),
    })
    .from(assessments)
    .where(eq(assessments.isCurrent, true))
);

export const argumentEvaluationVersions = pgView("argument_evaluations_versions").with(callersRights).as((qb) =>
  qb
    .select({
      ...getTableColumns(argumentEvaluations),
      inForce: inForce(
        "argument_evaluations",
        argumentEvaluations.argumentId,
        argumentEvaluations.sensitivityLabel
      ).as("in_force"),
    })
    .from(argumentEvaluations)
    .where(eq(argumentEvaluations.isCurrent, true))
);

export const quantityEstimateVersions = pgView("quantity_estimates_versions").with(callersRights).as((qb) =>
  qb
    .select({
      ...getTableColumns(quantityEstimates),
      inForce: inForce("quantity_estimates", quantityEstimates.claimId, quantityEstimates.sensitivityLabel).as(
        "in_force"
      ),
    })
    .from(quantityEstimates)
    .where(eq(quantityEstimates.isCurrent, true))
);

export const questionAssessmentVersions = pgView("question_assessments_versions").with(callersRights).as((qb) =>
  qb
    .select({
      ...getTableColumns(questionAssessments),
      inForce: inForce(
        "question_assessments",
        questionAssessments.claimId,
        questionAssessments.sensitivityLabel
      ).as("in_force"),
    })
    .from(questionAssessments)
    .where(eq(questionAssessments.isCurrent, true))
);

export const artifactAssessmentVersions = pgView("artifact_assessments_versions").with(callersRights).as((qb) =>
  qb
    .select({
      ...getTableColumns(artifactAssessments),
      inForce: inForce(
        "artifact_assessments",
        artifactAssessments.claimId,
        artifactAssessments.sensitivityLabel
      ).as("in_force"),
    })
    .from(artifactAssessments)
    .where(eq(artifactAssessments.isCurrent, true))
);

// ---------------------------------------------------------------------------
// Releasing a node's page below its label (services/release-service.ts,
// docs/releasing-a-page.md)
//
// A page written at one label can be shown to readers who may not read that
// label: at another label inside the deployment, or outside it. It is one
// act at every boundary. What is shown is the ordinary page, read from the
// rows the Steward's ordinary work wrote, less what a Redactor removed under
// the boundary's policy and less the parts the holders of `consent` hold.
//
// Two sets of readers need rows about one release, and they may share no
// label: the people and runs at the page's label, who see the page whole,
// and the readers on the destination side, who see what was released. So the
// tables come in two families, and a row's sensitivity_label says which side
// it is for.
//
//   At the page's label:        releases, release_pages, release_parts,
//                               release_removals, gate_settings
//   At the destination's label: received_releases, received_nodes, received_pages,
//                               received_parts, release_acts, gates
//   One row on each side:       redaction_policies
//
// The destination side's tables are named for what that side holds
// (`received_*`): a held part as well as a released one, with its text
// null, so they are not named for what was released.
//
// These tables are the gate's (docs/the-gate.md). They were built for a
// node's page and keep those names. A row of `releases` is one thing
// offered across one boundary, or a flow of pages, and `releases.kind`
// says which kind of thing; a row of `release_pages` is one version of an
// item of any kind, with its parts.
//
// A release outside the deployment keeps its destination-side rows at
// `public`: what is released to anyone may be read by every member.
//
// The rows on the destination side are written by the release service as
// the tables' owner, once the route has checked the permission of the
// person acting, or by the step that follows an agent's run. They are the
// one way text reaches a label that does not read the label it was written
// at, and they hold only what was released, with fixed words for the rest.
// A destination-side row does not name the page's label: a label's name is
// not shown to people who may not read it.
//
// The public graph has one label, nothing can be shown below it, and every
// table here stays empty there.
// ---------------------------------------------------------------------------

// A request to release a node's page, as the page's side holds it.
export const releases = pgTable(
  "releases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // What kind of thing goes down (GATE_KINDS in services/gate-kinds.ts):
    // a node's page, an answer to a request, the fact that a request was
    // taken up, a mandate's funding of work below, that a mandate exists,
    // an answer to a message. One row is one subject offered across one
    // boundary; each version of it is a row of release_pages.
    kind: text("kind").notNull().default("page"),
    // The node, for a page asked for by node. Null for every other kind and
    // for a flow of pages set for a mandate or for the whole boundary.
    nodeId: uuid("node_id").references(() => claims.id, { onDelete: "cascade" }),
    // The row at this label the item is about, by kind: a request, a
    // mandate, a message, a ledger row. For a flow of scope 'mandate', the
    // mandate whose work flows.
    subjectRef: uuid("subject_ref"),
    // The row on the destination side that asked, where one did.
    replyRef: uuid("reply_ref"),
    // The mandate whose budget pays the Redactor's run,
    // where the offer named one.
    payerGrantId: uuid("payer_grant_id"),
    // The destination: a label, or outside the deployment (to_label null).
    toLabel: text("to_label").references(() => labels.name),
    toOutside: boolean("to_outside").notNull().default(false),
    // The boundary is the pair (the page's label, the destination). Its id
    // is what the destination side knows it by (redaction_policies).
    boundaryId: uuid("boundary_id").notNull(),
    // 'once': the page as it stood when asked. 'standing': each later
    // version follows.
    form: text("form").notNull(),
    // 'node': this node alone. 'under': with what sits under it. 'mandate':
    // every node a mandate's work assessed at this label. 'boundary': every
    // node assessed at this label. 'item': the one subject named.
    scope: text("scope").notNull(),
    askedBy: uuid("asked_by").references((): AnyPgColumn => contributors.id),
    // The permissions the person held when they asked, as the record shows
    // them ("direct", "consent for <party>", ...). Rows made before the
    // permission was called consent say "release for <party>".
    askedHolding: text("asked_holding").array().notNull().default([]),
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBy: uuid("ended_by").references((): AnyPgColumn => contributors.id),
    endedHolding: text("ended_holding").array(),
    // One of END_REASONS in services/release-service.ts.
    endReason: text("end_reason"),
    // The page's label.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    check("ck_releases_destination", sql`(${table.toLabel} IS NULL) = ${table.toOutside}`),
    check("ck_releases_form", sql`${table.form} IN ('once', 'standing')`),
    check("ck_releases_scope", sql`${table.scope} IN ('node', 'under', 'mandate', 'boundary', 'item')`),
    check("ck_releases_kind", sql`${table.kind} IN ('page', 'answer', 'taken_up', 'funding', 'mandate', 'message', 'petition', 'statement', 'report', 'proposal', 'selection', 'view')`),
    check(
      "ck_releases_subject",
      sql`CASE WHEN ${table.scope} IN ('node', 'under') THEN ${table.nodeId} IS NOT NULL AND ${table.kind} = 'page'
               WHEN ${table.scope} = 'boundary' THEN ${table.nodeId} IS NULL AND ${table.kind} = 'page'
               ELSE ${table.nodeId} IS NULL AND ${table.subjectRef} IS NOT NULL END`
    ),
    check("ck_releases_not_own_label", sql`${table.toLabel} IS NULL OR ${table.toLabel} <> ${table.sensitivityLabel}`),
    index("idx_releases_node").on(table.nodeId),
    // One live release of a node across a boundary in each form and scope:
    // asking again for what already stands is refused, not stacked.
    uniqueIndex("uq_releases_live")
      .on(table.nodeId, table.boundaryId, table.form, table.scope)
      .where(sql`ended_at IS NULL AND form = 'standing'`),
    // One live flow for a mandate or a whole boundary, and one row for each
    // subject of another kind across a boundary.
    uniqueIndex("uq_releases_live_subject")
      .on(table.sensitivityLabel, table.boundaryId, table.kind, table.scope, sql`COALESCE(subject_ref, '00000000-0000-0000-0000-000000000000'::uuid)`, sql`COALESCE(payer_grant_id, '00000000-0000-0000-0000-000000000000'::uuid)`)
      .where(sql`ended_at IS NULL AND node_id IS NULL`),
  ]
);

// One version of one node's page under a release: the page as recorded when
// the version was found, and where its redaction and gate stand.
export const releasePages = pgTable(
  "release_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    releaseId: uuid("release_id")
      .notNull()
      .references(() => releases.id, { onDelete: "cascade" }),
    // Null for an item that is not a node's page.
    nodeId: uuid("node_id").references(() => claims.id, { onDelete: "cascade" }),
    // The version of the node's judgment at the page's label this page
    // carries: one of the three judgment tables by kind, so no foreign key.
    // Null for an item that is not a node's page.
    judgmentKind: text("judgment_kind"),
    judgmentId: uuid("judgment_id"),
    // For an item that is not a node's page: the hash of what it was
    // composed from, so that offering the same thing again opens nothing.
    versionKey: text("version_key"),
    // Set when the budget that pays for this item's redaction could not
    // pay; cleared when the work is paid for.
    fundsWantedAt: timestamp("funds_wanted_at", { withTimezone: true }),
    // For a `funding` item that has come through: whether the mandate's
    // money was placed on the pass at the other label, or the pass was
    // opened there for that label's own funders because it could not be.
    fundingPlaced: boolean("funding_placed"),
    judgedAt: timestamp("judged_at", { withTimezone: true }).notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
    // to_redact | at_gate | cannot_cross | overtaken
    stage: text("stage").notNull().default("to_redact"),
    // How many times the redaction has been done. More than 1 only on a
    // version whose redaction Audit's check returned, when the gate had
    // that check.
    round: integer("round").notNull().default(1),
    redactActionId: uuid("redact_action_id"),
    // The Audit run that checked the redaction, on a version checked when
    // the gate had that check. Null on every version since.
    auditRunId: uuid("audit_run_id"),
    policyId: uuid("policy_id"),
    // What is always shown when the page is shown: the verdict with its
    // confidence and any credence or estimate, coverage, the sources that
    // exist, the gaps recorded, how the page was made, the removals counted
    // by category. Canonical JSON, hashed as the tree's first leaf.
    header: text("header"),
    headerSalt: text("header_salt"),
    root: text("root"),
    // The construction the root is made under (services/page-fingerprint.ts).
    // A page recorded before the construction was renamed keeps the old one.
    fingerprintFormat: text("fingerprint_format").notNull().default("minerval-released-page/4"),
    // The parties whose consent the verdict takes: every party whose
    // material the version read. Empty means the organization's own.
    restsOn: uuid("rests_on").array().notNull().default([]),
    // Every source the page and its parts rest on, as worked out when the
    // page was opened: the sources the parties above were read from, before
    // any is left out because the destination already reads it. The
    // Redactor opens these and no others, so that what it can read and what
    // the gate asks about are one set. Null on a page opened before this
    // was kept.
    sourceIds: uuid("source_ids").array(),
    // The Redactor's own words, which stay at the page's label.
    leastSure: jsonb("least_sure"),
    cannotCrossCategory: text("cannot_cross_category"),
    cannotCrossNote: text("cannot_cross_note"),
    // Audit's answers, on a version checked when the gate had that check;
    // null on every version since. `audit_answer` is one of the three fixed
    // answers (FIDELITY_ANSWERS); its reasons stay at the page's label.
    auditAnswer: text("audit_answer"),
    auditReasons: text("audit_reasons"),
    redactorModel: text("redactor_model"),
    redactorRunId: uuid("redactor_run_id"),
    redactedAt: timestamp("redacted_at", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_release_pages_version").on(table.releaseId, table.nodeId, table.judgmentId),
    uniqueIndex("uq_release_pages_item_version").on(table.sensitivityLabel, table.releaseId, table.versionKey).where(sql`node_id IS NULL`),
    index("idx_release_pages_stage").on(table.stage),
    check(
      "ck_release_pages_stage",
      sql`${table.stage} IN ('to_redact', 'at_gate', 'cannot_cross', 'overtaken')`
    ),
    check(
      "ck_release_pages_kind",
      sql`CASE WHEN ${table.nodeId} IS NULL THEN ${table.judgmentKind} IS NULL AND ${table.versionKey} IS NOT NULL
               ELSE ${table.judgmentKind} IN ('assessment', 'quantity_estimate', 'question_assessment', 'artifact_assessment') AND ${table.judgmentId} IS NOT NULL END`
    ),
  ]
);

// One part of a page: a paragraph, an argument, a source's reading, a
// subclaim with its bearing. The page is divided mechanically from its
// structure when it is recorded (services/page-parts.ts).
export const releaseParts = pgTable(
  "release_parts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pageId: uuid("page_id")
      .notNull()
      .references(() => releasePages.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    // One of PART_KINDS in services/page-parts.ts.
    kind: text("kind").notNull(),
    // The kind as a held part is named: "argument:against", "reasoning".
    descriptor: text("descriptor").notNull(),
    // The row the part was read from (an argument, an instance, an edge, a
    // request), where it has one.
    refId: uuid("ref_id"),
    // The nodes the part cites that the public graph holds, by their public
    // ids: a subclaim's child, an argument's premises (#1157). Fixed when the
    // page is recorded, covered by the part's commitment, and the only ids
    // of this part that may cross: a node at a private label is never named.
    publicRefs: uuid("public_refs").array().notNull().default([]),
    // The nodes the part cites that the public graph does not hold, by the
    // publisher's ref for each (services/outside-ref.ts), the same ref the
    // node's own page carries outside (#1334). Fixed when the page is
    // recorded and covered by the part's commitment after `public_refs`:
    // the ref says nothing of the node, and lets the public graph join the
    // node's page to the pages that cite it.
    ownRefs: text("own_refs").array().notNull().default([]),
    // The part as written. Never changed.
    original: text("original").notNull(),
    salt: text("salt").notNull(),
    // The parties whose consent the part takes. Empty means the
    // organization's own.
    restsOn: uuid("rests_on").array().notNull().default([]),
    // Set when the Redactor finishes: the part as it left it, and its hash.
    redacted: text("redacted"),
    marks: jsonb("marks"),
    commitment: text("commitment"),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [uniqueIndex("uq_release_parts_position").on(table.pageId, table.position)]
);

// One removal the Redactor made inside a part, by its place in the part as
// written. The note is the Redactor's and stays at the page's label.
export const releaseRemovals = pgTable(
  "release_removals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partId: uuid("part_id")
      .notNull()
      .references(() => releaseParts.id, { onDelete: "cascade" }),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    category: text("category").notNull(),
    note: text("note").notNull(),
    policyId: uuid("policy_id").notNull(),
    madeInRound: integer("made_in_round").notNull().default(1),
    // The person who made the removal at the gate; null for the Redactor's.
    madeBy: uuid("made_by").references((): AnyPgColumn => contributors.id),
    // A removal the Redactor took back, after the check returned the work.
    takenBackAt: timestamp("taken_back_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_release_removals_part").on(table.partId),
    check("ck_release_removals_span", sql`${table.startOffset} >= 0 AND ${table.endOffset} > ${table.startOffset}`),
  ]
);

// The same release as its destination side reads it. Same id as `releases`.
export const receivedReleases = pgTable(
  "received_releases",
  {
    id: uuid("id").primaryKey(),
    kind: text("kind").notNull().default("page"),
    nodeId: uuid("node_id"),
    // The row at this label that asked, where one did. The row the item is
    // about is at the other label and is not named here.
    replyRef: uuid("reply_ref"),
    toOutside: boolean("to_outside").notNull().default(false),
    boundaryId: uuid("boundary_id").notNull(),
    form: text("form").notNull(),
    scope: text("scope").notNull(),
    askedBy: uuid("asked_by").references((): AnyPgColumn => contributors.id),
    askedHolding: text("asked_holding").array().notNull().default([]),
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBy: uuid("ended_by").references((): AnyPgColumn => contributors.id),
    endedHolding: text("ended_holding").array(),
    endReason: text("end_reason"),
    // For a release outside: whether the person who asked chose, then, that
    // each package is sent to the public graph as it is released, with no
    // person sending each one (services/outbound-service.ts). False means a
    // person sends each package.
    sendAsReleased: boolean("send_as_released").notNull().default(false),
    // The destination's label; `public` for a release outside.
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_received_releases_node").on(table.nodeId)]
);

// Each node a release covers, from when it came under it until it left.
// A node with no page yet is "not yet assessed".
export const receivedNodes = pgTable(
  "received_nodes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    releaseId: uuid("release_id").notNull(),
    nodeId: uuid("node_id").notNull(),
    // The node it sits under in this release; null for the node asked for.
    placeParentId: uuid("place_parent_id"),
    enteredAt: timestamp("entered_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    // One of LEFT_REASONS in services/release-service.ts.
    leftReason: text("left_reason"),
    // When the node was first assessed at the page's label, so a reader can
    // see whether the release began before or after.
    firstAssessedAt: timestamp("first_assessed_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_received_nodes_release").on(table.releaseId),
    index("idx_received_nodes_node").on(table.nodeId),
  ]
);

// One version of a node's page as the destination side reads it. Same id as
// `release_pages`. The header and its salt are null until the page is shown.
export const receivedPages = pgTable(
  "received_pages",
  {
    id: uuid("id").primaryKey(),
    releaseId: uuid("release_id").notNull(),
    kind: text("kind").notNull().default("page"),
    nodeId: uuid("node_id"),
    judgedAt: timestamp("judged_at", { withTimezone: true }).notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    // True while the budget that pays for its redaction cannot pay.
    waitingForFunds: boolean("waiting_for_funds").notNull().default(false),
    // Where the page stands, in the fixed words of PAGE_STAGES.
    stage: text("stage").notNull().default("to_redact"),
    round: integer("round").notNull().default(1),
    // The tree's root, recorded when the Redactor finished and before
    // anyone decided anything. An earlier round's root stays in `roots`.
    root: text("root"),
    roots: jsonb("roots").notNull().default([]),
    // The construction its roots are made under, the same as on the page's side.
    fingerprintFormat: text("fingerprint_format").notNull().default("minerval-released-page/4"),
    headerCommitment: text("header_commitment"),
    header: text("header"),
    headerSalt: text("header_salt"),
    // The parties whose consent the verdict takes, by id.
    needs: uuid("needs").array().notNull().default([]),
    // Audit's answer, on a version checked when the gate had that check.
    auditAnswer: text("audit_answer"),
    // When the page went through to this side: its verdict and what is
    // always released with it. Null while it is held.
    releasedAt: timestamp("released_at", { withTimezone: true }),
    // The source this page arrived as at the destination label, once released.
    sourceId: uuid("source_id"),
    // How the gate was set for the item when it was let through, for each
    // party it rests on, in the gate's fixed vocabulary:
    // [{ for_party, the_gate, scope, set_on }]. Stamped when it is shown
    // and again when more of it is released. It names no node, mandate or
    // request. A page shown outside carries it in its package.
    releasedUnder: jsonb("released_under"),
    // For an item that leaves the deployment by a call to the public graph
    // and not in a page's package (gate-outside.ts): when the public graph
    // took it, and the id it has there.
    sentOutsideAt: timestamp("sent_outside_at", { withTimezone: true }),
    outsideRef: text("outside_ref"),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [index("idx_received_pages_release").on(table.releaseId, table.nodeId)]
);

// One part of a shown page as the destination side reads it. Same id as
// `release_parts`. The text, its marks and its salt are null while held.
export const receivedParts = pgTable(
  "received_parts",
  {
    id: uuid("id").primaryKey(),
    pageId: uuid("page_id").notNull(),
    position: integer("position").notNull(),
    kind: text("kind").notNull(),
    descriptor: text("descriptor").notNull(),
    commitment: text("commitment").notNull(),
    needs: uuid("needs").array().notNull().default([]),
    text: text("text"),
    marks: jsonb("marks"),
    salt: text("salt"),
    // The public ids the part cites (release_parts.public_refs), released
    // with its text. Null while the part is held.
    publicRefs: uuid("public_refs").array(),
    // The publisher's refs it cites (release_parts.own_refs), released with
    // its text. Null while the part is held.
    ownRefs: text("own_refs").array(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [uniqueIndex("uq_received_parts_position").on(table.pageId, table.position)]
);

// The wording of one node of a private graph, offered to the graph its host
// serves as a proposal (#1535; docs/private-graphs.md, "What leaves a
// graph"). The row is at the node's label. `item_id` is the item at the
// gate it is a part of (release_pages.id): one item carries the wordings
// found on one look, and is null until that look. `state`: 'offered' until
// it is through, 'proposed' once it is filed as a contribution, then
// 'admitted' with the node it became or 'not_admitted'. `grant_id` is the
// mandate that pays for its review, and `from_node_id` the node whose
// Steward offered it, who is told what became of it.
export const graphProposals = pgTable(
  "graph_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    graphId: uuid("graph_id")
      .notNull()
      .references((): AnyPgColumn => privateGraphs.id),
    nodeId: uuid("node_id")
      .notNull()
      .references((): AnyPgColumn => claims.id, { onDelete: "cascade" }),
    // 'claim', 'quantity' or 'question'.
    nodeKind: text("node_kind").notNull().default("claim"),
    // The node's wording when it was offered.
    text: text("text").notNull(),
    // The look that offered it: the wordings of one look are one item.
    batchId: uuid("batch_id").notNull(),
    itemId: uuid("item_id"),
    state: text("state").notNull().default("offered"),
    // The contribution it was filed as, and the node that became.
    contributionId: uuid("contribution_id"),
    publicNodeId: uuid("public_node_id"),
    grantId: uuid("grant_id"),
    fromNodeId: uuid("from_node_id"),
    // Why it was not proposed, where it was not.
    note: text("note"),
    offeredAt: timestamp("offered_at", { withTimezone: true }).notNull().defaultNow(),
    proposedAt: timestamp("proposed_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    // A node is offered once at a time, and again only where it was not taken.
    uniqueIndex("uq_graph_proposals_node").on(table.nodeId).where(sql`${table.state} IN ('offered', 'proposed', 'admitted')`),
    index("idx_graph_proposals_batch").on(table.batchId),
    index("idx_graph_proposals_contribution").on(table.contributionId),
    check("ck_graph_proposals_state", sql`${table.state} IN ('offered', 'proposed', 'admitted', 'not_admitted', 'not_proposed')`),
  ]
);

// A payment from a private graph for work on the graph its host serves
// (constitution §VIII.5; services/public-funding-service.ts), as the graph
// keeps it, at the label of the mandate or run that made it. With words of
// its own (a brief, or the terms of a new mandate), or where a person
// decides at the gate, it waits there first (`item_id`), and nothing is held
// for it until it is placed. One for a node of the graph that is proposed
// and not yet admitted (`pending_node_id`) waits for that first.
export const graphFundings = pgTable(
  "graph_fundings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    graphId: uuid("graph_id")
      .notNull()
      .references((): AnyPgColumn => privateGraphs.id),
    // The mandate that pays, or that pays for the run that did.
    grantId: uuid("grant_id"),
    // The node whose Steward made it, who is told what became of it.
    fromNodeId: uuid("from_node_id"),
    // 'node': a pass on a node. 'mandate': money behind a mandate there.
    // 'new_mandate': a mandate started there.
    kind: text("kind").notNull(),
    nodeId: uuid("node_id"),
    pendingNodeId: uuid("pending_node_id"),
    toGrantId: uuid("to_grant_id"),
    amountMicroUsd: bigint("amount_micro_usd", { mode: "number" }).notNull(),
    tier: text("tier"),
    // The words that go with it.
    brief: text("brief"),
    title: text("title"),
    objective: text("objective"),
    // Why it was paid for, which stays in the graph.
    reason: text("reason"),
    agent: text("agent"),
    itemId: uuid("item_id"),
    state: text("state").notNull().default("waiting"),
    // Why it was not placed, or what the gate did with its words.
    note: text("note"),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_graph_fundings_graph").on(table.graphId, table.madeAt),
    index("idx_graph_fundings_grant").on(table.grantId),
    check("ck_graph_fundings_kind", sql`${table.kind} IN ('node', 'mandate', 'new_mandate')`),
    check("ck_graph_fundings_state", sql`${table.state} IN ('waiting', 'held', 'placed', 'not_placed')`),
  ]
);

// A contribution an agent of a private graph makes on the graph its host
// serves (constitution §VIII.6; services/public-contribution-service.ts),
// as the graph keeps it, at the label of the run that made it. `input` is
// what was submitted; its words go through the graph's gate (`item_id`), and
// once they are through as written it is filed there as a contribution like
// any other.
export const graphContributions = pgTable(
  "graph_contributions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    graphId: uuid("graph_id")
      .notNull()
      .references((): AnyPgColumn => privateGraphs.id),
    contributionType: text("contribution_type").notNull(),
    // The public node it bears on, where it bears on one.
    nodeId: uuid("node_id"),
    input: jsonb("input").notNull(),
    // The mandate that pays for its review.
    grantId: uuid("grant_id"),
    // The node whose Steward made it, who is told what became of it.
    fromNodeId: uuid("from_node_id"),
    agent: text("agent"),
    itemId: uuid("item_id"),
    state: text("state").notNull().default("offered"),
    contributionId: uuid("contribution_id"),
    // The node a proposal became, or was found to be.
    publicNodeId: uuid("public_node_id"),
    note: text("note"),
    madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_graph_contributions_graph").on(table.graphId, table.madeAt),
    index("idx_graph_contributions_item").on(table.itemId),
    check("ck_graph_contributions_state", sql`${table.state} IN ('offered', 'filed', 'accepted', 'rejected', 'not_filed')`),
  ]
);

// A selection of rows offered to a gate to go down as themselves (#1363;
// docs/the-gate.md, "A selection"). It names nodes; each goes with its
// wording, its arguments, the edges among the selected nodes and to nodes
// the destination already reads, and its judgment at this label. The
// selection is the subject of its release (releases.subject_ref), and
// offering it again composes it again from the rows as they now stand.
export const gateSelections = pgTable("gate_selections", {
  id: uuid("id").primaryKey().defaultRandom(),
  nodeIds: uuid("node_ids").array().notNull(),
  madeBy: uuid("made_by").references((): AnyPgColumn => contributors.id),
  // The permissions the person held when they made it.
  madeHolding: text("made_holding").array().notNull().default([]),
  madeAt: timestamp("made_at", { withTimezone: true }).notNull().defaultNow(),
  // The label the rows are at.
  sensitivityLabel: sensitivityLabelColumn(),
});

// A row that came through a gate as itself, written at the destination
// label (#1363). `origin_key` is the key the item's header gave the row:
// a hash of the release and the row it came from, which names nothing on
// the other side and lets a later version of the same row update what
// arrived. `held` counts, by kind of part, what of the row was held back.
export const gateArrivals = pgTable(
  "gate_arrivals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    releaseId: uuid("release_id").notNull(),
    // The version of the item that last wrote it (received_pages.id).
    receivedPageId: uuid("received_page_id").notNull(),
    originKey: text("origin_key").notNull(),
    rowTable: text("row_table").notNull(),
    rowId: uuid("row_id").notNull(),
    held: jsonb("held").notNull().default({}),
    // How the label it came from is named here (label_faces), or null where it shows no face.
    fromFace: text("from_face"),
    firstArrivedAt: timestamp("first_arrived_at", { withTimezone: true }).notNull().defaultNow(),
    lastArrivedAt: timestamp("last_arrived_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    check("ck_gate_arrivals_table", sql`${table.rowTable} IN ('claims', 'arguments', 'claim_relationships')`),
    uniqueIndex("uq_gate_arrivals_origin").on(table.releaseId, table.originKey, table.sensitivityLabel),
    index("idx_gate_arrivals_row").on(table.rowTable, table.rowId),
  ]
);

// A node's judgment at a label the destination does not read, come through
// a gate with the node (#1363; constitution §VIII.4, §VIII.6). It is that
// label's judgment and never this one's: it is not a row of the judgment
// tables, is never in force for a reader here, and is listed beside the
// versions a reader reads. An argument's evaluation arrives the same way,
// with the argument. One per node and release is current; an earlier
// one is kept with when it was replaced.
export const arrivedJudgments = pgTable(
  "arrived_judgments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    // For an argument's evaluation: the argument it came with, as it arrived here.
    argumentId: uuid("argument_id").references(() => arguments_.id, { onDelete: "cascade" }),
    releaseId: uuid("release_id").notNull(),
    receivedPageId: uuid("received_page_id").notNull(),
    // assessment, quantity_estimate, question_assessment, artifact_assessment, argument_evaluation.
    judgmentKind: text("judgment_kind").notNull(),
    // The verdict as the item's header gave it, always released with it.
    verdict: jsonb("verdict").notNull(),
    // The summary and reasoning as released: each held paragraph named in its place.
    summary: text("summary"),
    reasoning: text("reasoning"),
    heldParts: integer("held_parts").notNull().default(0),
    fromFace: text("from_face"),
    judgedAt: timestamp("judged_at", { withTimezone: true }).notNull(),
    arrivedAt: timestamp("arrived_at", { withTimezone: true }).notNull().defaultNow(),
    replacedAt: timestamp("replaced_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    check(
      "ck_arrived_judgments_kind",
      sql`${table.judgmentKind} IN ('assessment', 'quantity_estimate', 'question_assessment', 'artifact_assessment', 'argument_evaluation')
          AND (${table.argumentId} IS NOT NULL) = (${table.judgmentKind} = 'argument_evaluation')`
    ),
    uniqueIndex("uq_arrived_judgments_current")
      .on(table.claimId, sql`COALESCE(argument_id, '00000000-0000-0000-0000-000000000000'::uuid)`, table.releaseId, table.sensitivityLabel)
      .where(sql`replaced_at IS NULL`),
  ]
);

// Everything a person, a rule or the process did on a release, in order.
// Rows are added and never changed or removed: a hold stays on the record
// after it is lifted, and a release is not taken back.
export const releaseActs = pgTable(
  "release_acts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    releaseId: uuid("release_id").notNull(),
    // The page the act is on, and the part; a page with no part is the act
    // on the page itself (its verdict).
    pageId: uuid("page_id"),
    partId: uuid("part_id"),
    // One of ACTS in services/release-service.ts.
    act: text("act").notNull(),
    // The party the act was made for, where it was made under `consent`.
    partyId: uuid("party_id").references(() => parties.id),
    // Who acted; null for an act of the process, of the Redactor or of the gate's setting.
    actorId: uuid("actor_id").references((): AnyPgColumn => contributors.id),
    // The permissions the actor held when they acted.
    holding: text("holding").array().notNull().default([]),
    // The gate setting an act of the gate itself was made under.
    ruleId: uuid("rule_id"),
    // Which kind of actor: 'person', 'redactor' (with its run), 'setting'
    // (the gate's setting let it through), 'process'.
    by: text("by").notNull().default("process"),
    // The Redactor's run, for an act it made.
    runId: uuid("run_id"),
    // For a delay: until when.
    until: timestamp("until", { withTimezone: true }),
    // A category from a fixed list, never free text.
    reason: text("reason"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_release_acts_release").on(table.releaseId, table.at),
    index("idx_release_acts_item").on(table.pageId, table.partId),
  ]
);

// The standing rules a party's holders of `consent` could set before a gate
// had settings (two fixed conditions). Nothing sets or applies one now: each
// live rule was made into a row of gate_settings, which names it. The rows
// stay because consents given under a rule name the rule (release_acts.rule_id).
export const consentRules = pgTable(
  "consent_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id),
    boundaryId: uuid("boundary_id").notNull(),
    condition: text("condition").notNull(),
    // Whether the rule also releases the page itself, with its verdict.
    coversVerdict: boolean("covers_verdict").notNull().default(false),
    setBy: uuid("set_by").references((): AnyPgColumn => contributors.id),
    setHolding: text("set_holding").array().notNull().default([]),
    setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBy: uuid("ended_by").references((): AnyPgColumn => contributors.id),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_consent_rules_boundary").on(table.boundaryId),
    check("ck_consent_rules_condition", sql`${table.condition} IN ('nothing_removed_and_only_ours', 'only_ours')`),
  ]
);

// One gate for each boundary: the pair (the label a thing was produced at,
// where it goes). The row holds what is set for the gate as a whole. It is
// kept on the destination side, like the acts, and names no label the
// destination does not read: the pair itself is on redaction_policies.
export const gates = pgTable(
  "gates",
  {
    boundaryId: uuid("boundary_id").notNull(),
    // 'asked': what was asked for from the other side flows, and what a
    // flow was set for. 'everything': every page at the label is offered.
    flow: text("flow").notNull().default("asked"),
    // Whether the destination's readers are shown the backlog. False keeps
    // it to the gate's authorities.
    backlogVisible: boolean("backlog_visible").notNull().default(true),
    // For the boundary to outside: whether what is released is sent to the
    // public graph as it is released, with no person sending each package.
    sendAsReleased: boolean("send_as_released").notNull().default(true),
    // Keeping the other side's version of a node current: when a version
    // here changes on a node the other side holds, this mandate is asked to
    // pay for a fresh assessment of the node there, as a `funding` item at
    // this gate. Between two labels it is a mandate at the label things
    // come from, and `keep_current_micro_usd` is what it pays each time.
    // For the gate to outside it is a public mandate the organization funds
    // on the public graph, which pays there in public owls. Null: nothing
    // is asked. Versions made before `keep_current_since` are not noticed.
    keepCurrentMandate: uuid("keep_current_mandate"),
    keepCurrentMicroUsd: bigint("keep_current_micro_usd", { mode: "number" }).notNull().default(0),
    keepCurrentSince: timestamp("keep_current_since", { withTimezone: true }),
    setBy: uuid("set_by").references((): AnyPgColumn => contributors.id),
    setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    primaryKey({ columns: [table.sensitivityLabel, table.boundaryId] }),
    check("ck_gates_flow", sql`${table.flow} IN ('asked', 'everything')`),
  ]
);

// How a gate treats what reaches it (GATE_MODES in services/gate-kinds.ts):
// 'open' (it goes as written), 'redactor' (the Redactor decides), 'person'
// (the Redactor proposes and the people who hold consent decide). A row is
// for one kind of thing or every kind ('*'), for one scope, and for one
// party's material or, with no party, for every party that has not said.
// Rows are ended and never changed, so the record shows what stood when.
export const gateSettings = pgTable(
  "gate_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    boundaryId: uuid("boundary_id").notNull(),
    kind: text("kind").notNull().default("*"),
    // 'boundary' | 'mandate' | 'under' | 'request'; scope_ref is the
    // mandate, the node or the request (a row on the side things come from).
    scope: text("scope").notNull().default("boundary"),
    scopeRef: uuid("scope_ref"),
    partyId: uuid("party_id").references(() => parties.id),
    mode: text("mode").notNull(),
    // A standing delay: what this setting covers is kept back this many
    // hours from when it was produced, and then to the next multiple of
    // `batch_hours`, so that items go together and when one was made is not
    // told by when it arrived. Zero: no delay.
    delayHours: integer("delay_hours").notNull().default(0),
    batchHours: integer("batch_hours").notNull().default(0),
    setBy: uuid("set_by").references((): AnyPgColumn => contributors.id),
    setHolding: text("set_holding").array().notNull().default([]),
    setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedBy: uuid("ended_by").references((): AnyPgColumn => contributors.id),
    // The release rule this row was made from, for a deployment that had rules.
    fromRule: text("from_rule"),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_gate_settings_boundary").on(table.boundaryId),
    check("ck_gate_settings_mode", sql`${table.mode} IN ('open', 'redactor', 'person')`),
    check("ck_gate_settings_scope", sql`${table.scope} IN ('boundary', 'mandate', 'under', 'request') AND ((${table.scope} = 'boundary') = (${table.scopeRef} IS NULL))`),
    check("ck_gate_settings_kind", sql`${table.kind} IN ('*', 'page', 'answer', 'taken_up', 'funding', 'mandate', 'message', 'petition', 'statement', 'report', 'proposal', 'selection', 'view')`),
    check("ck_gate_settings_delay", sql`${table.delayHours} >= 0 AND ${table.batchHours} >= 0`),
  ]
);

// The policy for one boundary, versioned. Each version is two rows with the
// same text: one at the page's label, which the Redactor, Audit and the
// assessing Steward read, and one on the destination side, which names no
// label the destination does not read.
export const redactionPolicies = pgTable(
  "redaction_policies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    boundaryId: uuid("boundary_id").notNull(),
    // 'page' or 'destination'.
    side: text("side").notNull(),
    version: integer("version").notNull(),
    // The categories as saved: [{ name, covers, examples }].
    categories: jsonb("categories").notNull(),
    // When the Redactor asks a person rather than deciding alone, even
    // where the gate is set to its decision: the administrators' own
    // guidelines, as a list of sentences. Part of the policy's text.
    referWhen: jsonb("refer_when").notNull().default([]),
    // The whole policy as a reader is given it.
    body: text("body").notNull(),
    // sha256 of `body`.
    hash: text("hash").notNull(),
    // The pair, on the page's side only.
    fromLabel: text("from_label").references(() => labels.name),
    toLabel: text("to_label").references(() => labels.name),
    toOutside: boolean("to_outside").notNull().default(false),
    // Null for the version every boundary starts from.
    savedBy: uuid("saved_by").references((): AnyPgColumn => contributors.id),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_redaction_policies_version").on(table.boundaryId, table.side, table.version),
    check("ck_redaction_policies_side", sql`${table.side} IN ('page', 'destination')`),
    check(
      "ck_redaction_policies_pair",
      sql`(${table.side} = 'page') = (${table.fromLabel} IS NOT NULL)`
    ),
  ]
);

// ---------------------------------------------------------------------------
// A shown page leaves the deployment and is published beside the public graph
// (docs/published-pages.md).
//
// Two sides, in one codebase, and a deployment uses one of them.
//
//   In a deployment that shows pages outside: outbound_packages,
//   outbound_sends, outbound_proposals. They are built from the
//   destination-side rows of a release outside, which are at `public`, by a
//   connection cleared for `public` alone, and they are at `public`
//   themselves: what is released to anyone may be read by every member.
//
//   On a graph that admits published pages: publishers, published_pages,
//   published_page_packages. The public graph has one label and these are
//   at it.
// ---------------------------------------------------------------------------

// One signed package: the state of one node under one release outside, as
// the outside reads it, at the moment it was built. A node's packages are
// numbered and each names the one before.
export const outboundPackages = pgTable(
  "outbound_packages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    releaseId: uuid("release_id").notNull(),
    nodeId: uuid("node_id").notNull(),
    // The node's id on the public graph: its own for a mirrored node, and
    // for a node that exists only here the node its proposal became. Null
    // while the public graph holds no such node: the package is then the
    // organization's page of a node of its own, on its publisher's record
    // there and submitted to no node (docs/published-pages.md).
    publicNodeId: uuid("public_node_id"),
    sequence: integer("sequence").notNull(),
    // The hash of what the package says apart from its place in the
    // sequence and when it was built: a new package is built when this
    // differs from the last one's.
    contentHash: text("content_hash").notNull(),
    hash: text("hash").notNull(),
    package: jsonb("package").notNull(),
    builtAt: timestamp("built_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_outbound_packages_sequence").on(table.releaseId, table.nodeId, table.sequence),
    uniqueIndex("uq_outbound_packages_hash").on(table.hash),
  ]
);

// Every time a package or a proposal left, or was handed to a person to
// carry: who did it, how, and what came back. Rows are added and never
// changed.
export const outboundSends = pgTable(
  "outbound_sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    packageId: uuid("package_id"),
    proposalId: uuid("proposal_id"),
    // Who sent it; null when it went under a standing choice.
    sentBy: uuid("sent_by").references((): AnyPgColumn => contributors.id),
    holding: text("holding").array().notNull().default([]),
    underStandingChoice: boolean("under_standing_choice").notNull().default(false),
    // 'https' or 'file'.
    how: text("how").notNull(),
    // 'admitted', 'refused', 'failed' or 'handed_over'.
    result: text("result").notNull(),
    // What the public graph answered, or why it could not be reached.
    detail: text("detail"),
    // The publication's id on the public graph, as its answer to an
    // admitted package gave it. A contribution made there through the page
    // names this id, which is how it is known to be about a page of ours.
    publicPageId: uuid("public_page_id"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_outbound_sends_package").on(table.packageId),
    check("ck_outbound_sends_how", sql`${table.how} IN ('https', 'file')`),
    check("ck_outbound_sends_result", sql`${table.result} IN ('admitted', 'refused', 'failed', 'handed_over')`),
  ]
);

// A node that exists only in this deployment, proposed to the public graph
// so that its page has a node to appear on. The words are a person's, who
// holds `direct`, and each party the node's wording rests on releases them.
export const outboundProposals = pgTable(
  "outbound_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    releaseId: uuid("release_id").notNull(),
    nodeId: uuid("node_id").notNull(),
    // 'claim', 'quantity' or 'question'.
    nodeKind: text("node_kind").notNull().default("claim"),
    // The words to be proposed.
    text: text("text").notNull(),
    writtenBy: uuid("written_by").references((): AnyPgColumn => contributors.id),
    writtenHolding: text("written_holding").array().notNull().default([]),
    writtenAt: timestamp("written_at", { withTimezone: true }).notNull().defaultNow(),
    // The parties whose consent the words take, and the consents given:
    // [{ party_id, by, holding, at }].
    needs: uuid("needs").array().notNull().default([]),
    consents: jsonb("consents").notNull().default([]),
    // 'waiting_for_consent', 'ready', 'sent', 'on_the_public_graph',
    // 'not_admitted' or 'replaced'.
    state: text("state").notNull().default("waiting_for_consent"),
    // The contribution the proposal became on the public graph.
    publicContributionId: text("public_contribution_id"),
    publicNodeId: uuid("public_node_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_outbound_proposals_node").on(table.releaseId, table.nodeId),
    check(
      "ck_outbound_proposals_state",
      sql`${table.state} IN ('waiting_for_consent', 'ready', 'sent', 'on_the_public_graph', 'not_admitted', 'replaced')`
    ),
  ]
);

// An account that has registered a deployment's signing key. The row is a
// public record: who registered it, the key, and where the deployment is
// said to run, in fixed words. A registration is never changed: a new one
// for the same key retires the one before.
export const publishers = pgTable(
  "publishers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id),
    keyId: text("key_id").notNull(),
    publicKey: text("public_key").notNull(),
    // One of HOSTING_WORDS in src/published-page/verify.ts.
    hosting: text("hosting").notNull(),
    // What the publisher says of its own interest in what it publishes, in
    // its own words; null where it said nothing.
    declaredInterest: text("declared_interest"),
    // The connected deployment that registered this key over its connection
    // (docs/organizations.md, "Publishing"), so a page names the deployment as
    // well as the organization; null for a key registered by an account key.
    deploymentId: uuid("deployment_id"),
    // The key this one continues, where the registration carried a statement
    // signed by that key naming this one, and that key was registered to the
    // same account (docs/published-pages.md, "A new key"). Null where the key
    // starts a record of its own.
    continuesKeyId: text("continues_key_id"),
    registeredAt: timestamp("registered_at", { withTimezone: true }).notNull().defaultNow(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_publishers_live_key").on(table.keyId).where(sql`${table.retiredAt} IS NULL`),
    index("idx_publishers_account").on(table.accountId),
    check("ck_publishers_hosting", sql`${table.hosting} IN ('own_machines', 'minerval', 'third_party')`),
  ]
);

// One node's page under one release of one publisher: what the packages
// received for it add up to. The contribution is the publisher's
// submission of it to the node, reviewed as any contribution is.
export const publishedPages = pgTable(
  "published_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // The account that submitted it, and the key its packages are signed with.
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id),
    keyId: text("key_id").notNull(),
    // The release's id in the publisher's deployment.
    releaseId: uuid("release_id").notNull(),
    // The node on this graph the page is a page of. Null while its packages
    // name no node this graph holds: the page is then its publisher's own,
    // on its record, and submitted to no node. Set when a package first
    // names a node here, which submits the page to it.
    nodeId: uuid("node_id").references((): AnyPgColumn => claims.id),
    // The publisher's own reference for the node (the package's `node.ref`),
    // which every package of the page carries from format /3. Null for a
    // publication all of whose packages were signed before that format.
    nodeRef: text("node_ref"),
    contributionId: uuid("contribution_id").references((): AnyPgColumn => contributions.id),
    latestSequence: integer("latest_sequence").notNull().default(0),
    firstReceivedAt: timestamp("first_received_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    // One publication for a node under a release: by the publisher's reference where its packages carry one,
    // and by the public node where none of them has.
    uniqueIndex("uq_published_pages_release_ref").on(table.keyId, table.releaseId, table.nodeRef).where(sql`node_ref IS NOT NULL`),
    uniqueIndex("uq_published_pages_release_node").on(table.keyId, table.releaseId, table.nodeId).where(sql`node_ref IS NULL`),
    check("ck_published_pages_names_a_node", sql`node_id IS NOT NULL OR node_ref IS NOT NULL`),
    index("idx_published_pages_node").on(table.nodeId),
  ]
);

// A mandate a publisher's deployment let through its gate to outside: that
// it exists, its name and terms, and how the publisher's gate is set for
// its work. Each row is one signed package as received; nothing is
// replaced, so a changed term or setting is a later, dated row. The face a
// request is addressed to (label_faces, publisher_account_id) carries the
// latest. `ref` is the publisher's own id for the offer.
export const publishedMandates = pgTable(
  "published_mandates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    faceId: uuid("face_id")
      .notNull()
      .references((): AnyPgColumn => labelFaces.id),
    accountId: uuid("account_id")
      .notNull()
      .references((): AnyPgColumn => contributors.id),
    keyId: text("key_id").notNull(),
    ref: uuid("ref").notNull(),
    sequence: integer("sequence").notNull(),
    hash: text("hash").notNull(),
    package: jsonb("package").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_published_mandates_sequence").on(table.keyId, table.ref, table.sequence),
    uniqueIndex("uq_published_mandates_hash").on(table.hash),
    index("idx_published_mandates_account").on(table.accountId),
  ]
);

// Every package received, as signed. Nothing is replaced: a later package
// is a later row.
export const publishedPagePackages = pgTable(
  "published_page_packages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    publishedPageId: uuid("published_page_id")
      .notNull()
      .references((): AnyPgColumn => publishedPages.id),
    sequence: integer("sequence").notNull(),
    hash: text("hash").notNull(),
    // The state the package states: one of the four.
    state: text("state").notNull(),
    package: jsonb("package").notNull(),
    // What the check confirmed and could not show when the package arrived.
    checked: jsonb("checked").notNull(),
    // The package as a source, where it carries a shown page.
    sourceId: uuid("source_id").references((): AnyPgColumn => sources.id),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_published_page_packages_sequence").on(table.publishedPageId, table.sequence),
    uniqueIndex("uq_published_page_packages_hash").on(table.hash),
  ]
);

// ---------------------------------------------------------------------------
// Outward acts, and what comes back (docs/outward-acts.md)
//
// Releasing a page (above) is one way a private graph reaches the public one.
// These tables are the rest: what the public says back about a page it was
// shown, public requests taken up, public mandates and funding from inside,
// keeping the public version of a node current, and an agent's report sent
// to Minerval's maintainers. Every act is a call to a route any account on
// the public graph could call, under the organization's own account.
// ---------------------------------------------------------------------------

// The public graph's contribution record and its requests, as the mirror's
// feed carries them (services/mirror-manifest.ts). On a graph that
// publishes a feed these are filled from `contributions` and `requests`
// just before each cut (mirror-feed-service.ts, refreshFeedRecords), with
// the public columns and no account. On a deployment that mirrors they
// hold what the feed brought. They are tables of their own, and not
// mirrored rows in `contributions` and `requests`, because those tables are
// working state: a mirrored contribution there would be picked up by this
// deployment's own review, and a mirrored request by its own Researcher.
export const feedContributions = pgTable(
  "feed_contributions",
  {
    id: uuid("id").primaryKey(),
    // The node the contribution was made on. Null for a challenge made through a published page of a node the
    // public graph does not hold, which is made on the page alone (about_published_page_id).
    claimId: uuid("claim_id").references(() => claims.id, { onDelete: "cascade" }),
    contributionType: text("contribution_type").notNull(),
    content: text("content").notNull(),
    evidenceUrls: text("evidence_urls").array().notNull().default([]),
    aboutPublishedPageId: uuid("about_published_page_id"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull(),
    reviewStatus: text("review_status").notNull(),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_feed_contributions_origin", table.origin),
    index("idx_feed_contributions_claim").on(table.claimId),
    index("idx_feed_contributions_page").on(table.aboutPublishedPageId),
  ]
);

export const feedRequests = pgTable(
  "feed_requests",
  {
    id: uuid("id").primaryKey(),
    ask: text("ask").notNull(),
    why: text("why").notNull(),
    satisfiedBy: text("satisfied_by").notNull(),
    whoCould: text("who_could"),
    addressedTo: text("addressed_to"),
    bearsOnText: text("bears_on_text"),
    state: text("state").notNull(),
    stateNote: text("state_note"),
    filedAt: timestamp("filed_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    // The face the request is addressed to, where it is addressed to one
    // (requests.asked_of_face_id). A deployment that mirrors this graph
    // finds here the requests addressed to a mandate it published.
    askedOfFaceId: uuid("asked_of_face_id"),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [originCheck("ck_feed_requests_origin", table.origin), index("idx_feed_requests_asked_of").on(table.askedOfFaceId)]
);

export const feedRequestTargets = pgTable(
  "feed_request_targets",
  {
    id: uuid("id").primaryKey(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => feedRequests.id, { onDelete: "cascade" }),
    claimId: uuid("claim_id")
      .notNull()
      .references(() => claims.id, { onDelete: "cascade" }),
    sensitivityLabel: sensitivityLabelColumn(),
    origin: originColumn(),
  },
  (table) => [
    originCheck("ck_feed_request_targets_origin", table.origin),
    index("idx_feed_request_targets_request").on(table.requestId),
    index("idx_feed_request_targets_claim").on(table.claimId),
  ]
);

// Every act of this deployment on the public graph other than sending a
// package (outbound_sends has those): who did it, holding what, or the
// standing choice it went under, what was sent, and what the public graph
// answered. Rows are added and never changed. `sent` holds exactly what
// left, so that the log is also the check on what crossed. At `public`:
// each act is public on the public graph, so every member may read that it
// was made.
export const outwardActs = pgTable(
  "outward_acts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // 'take_up_request' | 'decline_request' | 'open_public_mandate' |
    // 'public_mandate_message' | 'fund_public_mandate' | 'back_public_mandate' |
    // 'fund_public_node' | 'raise_public_node' | 'keep_current' | 'publish_mandate' | 'send_report' | 'send_failure_facts'.
    kind: text("kind").notNull(),
    actedBy: uuid("acted_by").references((): AnyPgColumn => contributors.id),
    holding: text("holding").array().notNull().default([]),
    // When nobody acted: "the gate" for what the gate to outside sent under its setting, or, on rows written
    // before that, the key of the standing choice it went under.
    underStandingChoice: text("under_standing_choice"),
    // The public graph's id for what was acted on: a request, a node, a mandate, a conversation, a report.
    publicRef: text("public_ref"),
    sent: jsonb("sent").notNull().default({}),
    // 'done' | 'refused' | 'failed'.
    result: text("result").notNull(),
    publicGraphSaid: text("public_graph_said"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    index("idx_outward_acts_at").on(table.at),
    check("ck_outward_acts_result", sql`${table.result} IN ('done', 'refused', 'failed')`),
  ]
);

// Public requests this deployment has passed on (docs/outward-acts.md,
// "Passing on one"): set aside from the list of requests that wait on
// somebody here, and said to nobody outside. The public request is the
// mirror's row and is not written to; this is the deployment's own note
// about it, one for the whole deployment, kept at `public` where every
// member reads the list it tidies. Putting a request back deletes the row.
export const passedPublicRequests = pgTable("passed_public_requests", {
  publicRequestId: uuid("public_request_id").primaryKey(),
  passedBy: uuid("passed_by").references((): AnyPgColumn => contributors.id),
  passedAt: timestamp("passed_at", { withTimezone: true }).notNull().defaultNow(),
  sensitivityLabel: sensitivityLabelColumn(),
});

// A contribution made on the public graph through a page this deployment
// published, as it came in with the mirror. The contribution's own text is
// in feed_contributions, at `public`, and is given as written to the node's
// Steward at the label the page came from (`delivered_at`). `repeats` names
// an earlier row on the node with the same text: a repeat is counted once
// and opens nothing. The reassessment a contribution opens is at the label
// the page came from, so what became of it is copied here in fixed words
// for the package that tells the outside ('not_funded', 'funded', 'made').
export const inboundContributions = pgTable(
  "inbound_contributions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    publicContributionId: uuid("public_contribution_id").notNull(),
    publicPageId: uuid("public_page_id").notNull(),
    releaseId: uuid("release_id").notNull(),
    nodeId: uuid("node_id").notNull(),
    contributionType: text("contribution_type").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    // 'received' | 'repeat'.
    state: text("state").notNull().default("received"),
    repeats: uuid("repeats"),
    // When it was given to the node's Steward at the page's label.
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    // What became of the reassessment it opened, for the outside.
    reassessment: text("reassessment"),
    reassessmentAt: timestamp("reassessment_at", { withTimezone: true }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_inbound_contributions_public").on(table.publicContributionId),
    index("idx_inbound_contributions_node").on(table.releaseId, table.nodeId),
    check("ck_inbound_contributions_state", sql`${table.state} IN ('received', 'repeat')`),
    check(
      "ck_inbound_contributions_reassessment",
      sql`${table.reassessment} IS NULL OR ${table.reassessment} IN ('not_funded', 'funded', 'made')`
    ),
  ]
);

// A request from the layer below, taken up at a label that reads it
// (docs/architecture.md, "Word from the layer below"). The layer below is
// the public graph, whose requests the mirror brings (public_request_id),
// or a label this row's label reads (from_request_id); one of the two is
// set. The request worked on is an ordinary request here (request_id), at
// the label of this row, so it is funded, done and answered at that label
// like any other, with what that label reads. This row links it to the one
// it was taken up from, and is the record a later answer downward starts
// from: nothing here is shown to readers of the label below. For a public
// request, `taken_up_at` is set when a person said in public, in the
// organization's name, that the graph is taking it up.
export const adoptedRequests = pgTable(
  "adopted_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id, { onDelete: "cascade" }),
    publicRequestId: uuid("public_request_id"),
    fromRequestId: uuid("from_request_id").references((): AnyPgColumn => requests.id, { onDelete: "cascade" }),
    adoptedBy: uuid("adopted_by").references((): AnyPgColumn => contributors.id),
    adoptedAt: timestamp("adopted_at", { withTimezone: true }).notNull().defaultNow(),
    takenUpAt: timestamp("taken_up_at", { withTimezone: true }),
    declinedAt: timestamp("declined_at", { withTimezone: true }),
    declineReason: text("decline_reason"),
    // Where the request below asked for a mandate and paid for one: the
    // mandate created for it at this label (services/ask-above-service.ts).
    grantId: uuid("grant_id").references((): AnyPgColumn => grants.id, { onDelete: "set null" }),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_adopted_requests_request").on(table.requestId),
    index("idx_adopted_requests_grant").on(table.grantId),
    index("idx_adopted_requests_public").on(table.publicRequestId),
    index("idx_adopted_requests_from").on(table.fromRequestId),
    check(
      "ck_adopted_requests_from",
      sql`(${table.publicRequestId} IS NULL) <> (${table.fromRequestId} IS NULL)`
    ),
  ]
);

// An agent's report that went to Minerval's maintainers: what became of it
// there. The report leaves as an item at the gate to outside, like anything
// else written at a label (gate-service.ts, kind `report`); this row is
// made when the public graph has taken it, at the report's label, and keeps
// the id it has there and what the maintainers' record of it says since.
export const reportSendings = pgTable(
  "report_sendings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    reportId: uuid("report_id")
      .notNull()
      .references(() => agentReports.id, { onDelete: "cascade" }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    publicReportId: uuid("public_report_id"),
    // How many times the report had been seen when it went.
    seen: integer("seen"),
    cameBack: jsonb("came_back"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [uniqueIndex("uq_report_sendings_report").on(table.reportId)]
);

// The addresses this deployment has been given from outside, at each label:
// what a search returned, what the text of a fetched page, a listing or a
// feed carries, what a fixed resolver answers for an identifier, what a
// person wrote to their Assistant (services/given-addresses.ts). Where a
// run reads material that is not public, a tool that takes an address takes
// one only if it is here or is a recorded source's, and uses it as it is
// written here, so that no address a model composed is fetched. One row for
// a page at a label (`page_url_hash`, services/page-url.ts); `url` is the
// address as it was given. Rows are added and never changed. Empty on the
// public graph, where nothing writes it.
export const givenAddresses = pgTable(
  "given_addresses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    url: text("url").notNull(),
    pageUrlHash: text("page_url_hash").notNull(),
    // 'search' | 'page' | 'listing' | 'feed' | 'identifier' | 'person'.
    givenBy: text("given_by").notNull(),
    givenAt: timestamp("given_at", { withTimezone: true }).notNull().defaultNow(),
    sensitivityLabel: sensitivityLabelColumn(),
  },
  (table) => [
    uniqueIndex("uq_given_addresses_page_label").on(table.pageUrlHash, table.sensitivityLabel),
    check(
      "ck_given_addresses_given_by",
      sql`${table.givenBy} IN ('search', 'page', 'listing', 'feed', 'identifier', 'person')`
    ),
  ]
);
