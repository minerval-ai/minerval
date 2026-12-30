import { readFileSync, readdirSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";

/**
 * Where a deployment has more than one label, the database holds every read
 * and write to a clearance (src/db/clearance.ts), and work with nothing in
 * context reads `public` alone. Some work must see every label: migrations,
 * the workers that find work at any label before running each piece at its
 * own, retention, the step that turns enforcement on. It says so through
 * one seam, withSystemClearance(reason, fn), which puts it on the tables'
 * owner's connection, past the policies.
 *
 * Every call of that seam under src/ and scripts/ is listed here with the
 * reason written at the call, and with what the work writes while it sees
 * every label. A failure means a call was added, moved or
 * reworded without that list changing: decide whether the work really has
 * to see every label (most work does not; a run sees what its label reads,
 * and a sweep can run each piece with runAtLabel), and if it does, add it
 * here with its reason.
 *
 * The same goes for the other ways past the policies: a file that opens a
 * database connection of its own is listed below, with whose connection it
 * is.
 */
/**
 * Each call: the reason written at the call, and what the work writes or
 * sends while it sees every label, with why that is safe.
 *
 * The rule the second column is held to: system clearance may find work at
 * any label, but what it writes for a recipient (a lookout, a correspondent,
 * a node's Steward, a mandate, anything outside the deployment) names a row
 * only where the recipient's label reads that row's label. The way to keep
 * it is to find with every label in sight and then put each recipient's
 * piece together inside runAtLabel(recipient's label), from rows read
 * there, so that the database decides what the recipient is shown. Passing
 * rows that were read here into a write at another label is the mistake.
 */
type SystemCall = [reason: string, writes: string];

const SYSTEM_CALLERS: Record<string, SystemCall[]> = {
  "src/db/prepare-database.ts": [
    [
      "Migrations change tables, which only their owner may do, and a migration that updates rows must see every one.",
      "What each migration says. A migration that inserts into a labelled table names the label (tests/unit/db/migration-label-stamps.test.ts).",
    ],
    [
      "Creating and updating read-only SQL's login roles is the owner's to do.",
      "Roles and their passwords. No rows.",
    ],
    [
      "Deciding whether a failed enforcement check may be passed over reads the label table as the owner.",
      "Nothing.",
    ],
  ],
  "src/index.ts": [
    [
      "The page-hash fill writes a hash into every source's own row, whatever its label.",
      "A hash of the source's own URL into the source's own row. Nothing moves between rows.",
    ],
    [
      "Shutdown hands back every claim this process holds a lease on, whatever its label.",
      "The lease columns of rows this process leased. No content.",
    ],
  ],
  "src/preflight.ts": [
    [
      "The preflight reads the migrator's own record of what has been applied, which belongs to the tables' owner and holds no row of the graph.",
      "Nothing. It reads the date of each applied migration.",
    ],
  ],
  "src/preflight-deployment.ts": [
    [
      "The preflight asks about the whole deployment, whoever reads it: counts over every label of releases, mandates, connections and file sets.",
      "Nothing. What it reports to the operator, and to an administrator through the setup checklist, is counts and the names of labels: how many releases outside are open, whether a General mandate is set up at each label that holds material, how many connections at each label name a credential variable that is not set, how many file sets are on. No row's text is read.",
    ],
  ],
  "src/db/enforcement.ts": [
    [
      "The step that turns enforcement on changes every labelled table, which only their owner may do.",
      "Policies, triggers and grants in the catalog. No rows.",
    ],
    [
      "The step that turns enforcement on changes every labelled table, which only their owner may do.",
      "Policies, triggers and grants in the catalog. No rows.",
    ],
    [
      "Checking enforcement reads the catalog and the label table as the owner, to compare with what a cleared connection sees.",
      "Nothing. The facts go to the startup check and name tables and roles, not rows.",
    ],
  ],
  "src/services/api-key-service.ts": [
    [
      "An API key says who a request is, so keys are written on the owner's connection. The caller has checked whose key it is.",
      "A key for the account the caller was checked to be, its revocation, and the time it was last used. Nothing read from another row.",
    ],
  ],
  "src/services/deployment-service.ts": [
    [
      "A deployment's key and grants say who a signed request is, so they are written on the owner's connection, as API keys are. The caller has checked the signature, or the admin approving it.",
      "A connect request, the deployment an admin approved with its grants and the organization's log entry for it, the nonces of signed writes, and the record of those writes: all for a key whose signature was checked or an admin of the organization. Nothing that carries a label.",
    ],
  ],
  "src/services/email-service.ts": [
    [
      "An account's verified email address is read to send it the correspondents it follows by email.",
      "Nothing: it reads sign_in_identities, which carries no label, for one account's own verified addresses. The subscription it starts is written afterwards, at the correspondent's label, outside this clearance.",
    ],
  ],
  "src/services/event-webhook-service.ts": [
    [
      "A webhook subscription is the account's own record, kept on the owner's connection as an API key is; making one reads the account's standing and its other subscriptions, none of which carries a label.",
      "event_webhooks, api_keys and permission_grants for one account: none carries a label. What the subscription will deliver is not read here; the one read of the graph (that the Correspondent exists) and the router's row are made at the published label, inside runAtLabel.",
    ],
    [
      "Ending a webhook subscription removes the account's own record and its row for the router, found by id.",
      "One row of event_webhooks, matched on the account's id, and the subscriptions row it names.",
    ],
    [
      "An account's webhook subscriptions are its own records and carry no label.",
      "Rows of event_webhooks for one account. No secret is returned.",
    ],
    [
      "The delivery tick finds every due webhook subscription, whoever holds it, and checks each account's standing; what it sends is read at the published label.",
      "event_webhooks at large, and standing for each account. Every read of the graph for a delivery is inside runAtLabel at the published label, which leaves this clearance, so nothing but what anyone may read can reach a callback address.",
    ],
  ],
  "src/services/public-graph-client.ts": [
    [
      "The deployment's connection key is the owner's alone; it is read to sign a request to the public graph and goes nowhere else.",
      "Nothing: it reads the one row of public_graph_connection, which carries no label.",
    ],
  ],
  "src/services/public-graph-connection.ts": [
    [
      "The deployment's connection key is the owner's alone; it is written when an administrator connects and read to sign requests to the public graph.",
      "The one row of public_graph_connection: the key made here and what minerval.ai said of it. Nothing that carries a label.",
    ],
  ],
  "src/services/outside-ref.ts": [
    [
      "The secret a node's ref outside is made from is the owner's alone; it is made once, the first time a page is recorded for outside or a node is named there, and read to make refs.",
      "The one row of outside_ref_salt. Nothing that carries a label.",
    ],
  ],
  "src/services/publish-signing-key.ts": [
    [
      "The deployment's own signing key is the owner's alone; it is made once when an administrator registers the deployment as a publisher, and read to sign what is released outside.",
      "The one row of publish_signing_key: the key made here. Nothing that carries a label.",
    ],
  ],
  "src/services/organization-service.ts": [
    [
      "Organizations say who acts for an account, so their rows are written on the owner's connection, as API keys are. The caller has been checked against the organization's members.",
      "An organization's account row, its members, invitations and log, a converted account's own row and OAuth tokens, and the revocation of its old keys: all for the organization the caller was checked to belong to. Nothing that carries a label.",
    ],
  ],
  "src/services/oauth-service.ts": [
    [
      "OAuth clients, authorizations and tokens say who a request is, so they are written on the owner's connection. The flow has verified the client, the code or the token.",
      "A client's registration, a pending authorization, and tokens for the account that approved it. Nothing read from a labelled table.",
    ],
  ],
  "src/services/label-admin-service.ts": [
    [
      "A label and what it reads are the wall itself, so they are written on the owner's connection. The caller has checked that the actor may administer.",
      "A label, a pair in label_reads, and the administrators' log entry for each: what the administrator asked for and nothing read from elsewhere.",
    ],
  ],
  "src/services/first-administrator-code.ts": [
    [
      "The first administrator's code is the owner's alone: its hash is read and written on the owner's connection, and the grants it leads to say what an account may read.",
      "The hash of a code the API printed, and the first administrator's grants for the account that gave the code. Nothing read from a labelled table.",
    ],
  ],
  "src/services/product-release-service.ts": [
    [
      "The list of Minerval's releases and the record of upgrade steps done are the deployment's own: they carry no label and name no row of the graph.",
      "Signed entries of the list of releases, when the list was last read, and that a step of an upgrade was done with its entry in the administrators' log. Nothing read from a labelled table.",
    ],
  ],
  "src/services/versions-service.ts": [
    [
      "The record of which versions of the software this deployment has run is the deployment's own: it carries no label and names no row of the graph.",
      "A row for the version the API started as, with the time. Nothing read from a labelled table.",
    ],
  ],
  "src/services/support-service.ts": [
    [
      "A supporter reads the facts of an account's rows (ids, status, money, times) at every label, and none of their text.",
      "Nothing. The reads return ids, statuses, money and times to a supporter, never a row's text (docs/support.md); a mandate's name is left out on a members-only deployment.",
    ],
    [
      "A supporter cancels an account's job or order at whatever label it is, as its owner could: the row's status and the refund, nothing else.",
      "The job's or order's own status, its mandate's, and the refund on the owl ledger, which carries no label: what the owner's own cancel writes. Nothing moves between rows.",
    ],
  ],
  "src/services/help-request-service.ts": [
    [
      "Whose a row is, read from its owner column alone, to check that a request for help names a row of the person's own.",
      "Nothing. It compares one owner column with the person asking.",
    ],
    [
      "A conversation its person shared in an open request for help, read for a supporter, whatever label it was at; the reading is a support act the person is shown.",
      "One support_acts row, which carries no label, naming the conversation by id. The text goes to the supporter alone, by the person's leave.",
    ],
  ],
  "src/services/supporter-grants.ts": [
    [
      "Removing a grant is written on the owner's connection. The route has checked the operator key, or the permission to operate.",
      "The grant's own row, marked removed. Nothing read from a labelled table.",
    ],
  ],
  "src/services/settings-service.ts": [
    [
      "The deployment's settings are the owner's alone, sealed keys among them, so they are read and written on the owner's connection. A write's caller has checked that the actor administers the deployment.",
      "A setting's row and the administrators' log entry for the change: what the administrator asked for and nothing read from elsewhere. The guards before a change count rows at every label (accounts that hold owls, proof attempts running, prize claims open) and return the counts alone, to an administrator.",
    ],
  ],
  "src/services/label-split.ts": [
    [
      "The split restamps every row that was at `public` with the label that says which of three things it is, in every labelled table, and defines the two labels: the owner's to do, once.",
      "The two labels, the label of each row that was at `public` and is not the mirror's, the pairs, grants and keys that named `public`, the providers cleared for the two labels, and the log entry. It returns names and counts and no row's content.",
    ],
  ],
  "src/services/provider-clearance-service.ts": [
    [
      "Which providers may be sent a label's text is part of the wall, so it is written on the owner's connection. The caller has checked that the actor may clear providers.",
      "A row for each provider cleared for the label, and the administrators' log entry for the change: what the person asked for and nothing read from elsewhere.",
    ],
  ],
  "src/services/permission-service.ts": [
    [
      "The groups a verified sign-in carried decide what the account may read, so they are written on the owner's connection.",
      "The account's own group names, as its verified sign-in carried them.",
    ],
    [
      "The email domain a verified sign-in carried decides what the account may read, so it is written on the owner's connection.",
      "The account's own email domain, as its verified sign-in carried it, or none.",
    ],
    [
      "The first administrator's grants say what that account may read, so they are written on the owner's connection.",
      "Grants to the one account the deployment's setting names, once, when no administrator has ever existed.",
    ],
    [
      "A grant says who may read a label, so it is written on the owner's connection. The caller has checked that the actor may administer.",
      "One grant, as the administrator asked for it.",
    ],
    [
      "Removing a grant changes who may read a label, so it is written on the owner's connection. The caller has checked that the actor may administer.",
      "The removal mark on one grant.",
    ],
    [
      "The log names a source by its title to a reader cleared for the source's label, and withholds it from the rest.",
      "The title of each source a log entry names, kept only where the reader's own clearance holds the source's label; every other reader is told it is withheld.",
    ],
  ],
  "src/services/reading-service.ts": [
    [
      "A connection's rate protects the organization's system from every run together, so the count of calls in the last minute is of calls at every label.",
      "Nothing. It returns how many calls were made through one connection in the last minute and when the oldest was: a number and a time, which the calling run is told as the rate's state, all runs together. No row's content is read.",
    ],
  ],
  "src/services/connection-service.ts": [
    [
      "An administrator is told how many connections, and how many of a connection's calls, their clearance leaves out of a list; the count is of rows at every label.",
      "Nothing. It returns a count, which the route gives the administrator as how many rows the list leaves out. No row's content is read.",
    ],
    [
      "Moving every credential kept sealed to the current key reads the connections at every label; each is sealed again and written at its own label.",
      "Nothing to a person. It is run by whoever runs the deployment (scripts/reseal-connection-credentials.ts), which prints how many credentials were sealed again and the names and ids of any that did not open. Each credential is opened and sealed again in the process and written back at its connection's own label; none is printed or returned.",
    ],
  ],
  "src/services/file-set-service.ts": [
    [
      "A person is told how many of the commands run against a file set their clearance leaves out of the list; the count is of rows at every label.",
      "Nothing. It returns a count, which the route gives the person as how many commands the list leaves out. No row's content is read.",
    ],
  ],
  "src/services/owl-creation-service.ts": [
    [
      "Every member is told how many owls the deployment's runs have spent in all, which is a sum over the meter's rows at every label.",
      "Nothing. It returns one total and the date of the first metered call, which every member is shown. No row's content is read.",
    ],
  ],
  "src/services/graph-layout-service.ts": [
    [
      "The map's positions are made at every label: each node's place is written at its own label, from neighbours its label reads.",
      "Positions in graph_positions, each at its own node's label. The joint layout is made from the nodes at the labels every label holding nodes reads, and a node at any other label is placed only among neighbours at labels its own label reads, so no place is made from what its readers cannot read.",
    ],
    [
      "The map's positions are made at every label: each node's place is written at its own label, from neighbours its label reads.",
      "Positions in graph_positions, each at its own node's label. The joint layout is made from the nodes at the labels every label holding nodes reads, and a node at any other label is placed only among neighbours at labels its own label reads, so no place is made from what its readers cannot read.",
    ],
    [
      "The map's positions are made at every label: each node's place is written at its own label, from neighbours its label reads.",
      "Nothing. It asks whether any position exists.",
    ],
  ],
  "src/services/usage-report-service.ts": [
    [
      "The usage report counts the owls every run spent in a day, whatever the run's label, so the sum is over the meter's rows at every label.",
      "Usage reports, in a table that carries no label: for each closed day a total of owls spent, a revision number and the deployment's own id. The total is over every label and names none; the report is made to leave the deployment and says nothing of which run, node or label the spend was for.",
    ],
  ],
  "src/services/setup-checklist-service.ts": [
    [
      "The setup checklist tells an administrator how much material the whole deployment holds, which is a count of rows at every label.",
      "Nothing. It returns counts: sources by the party each belongs to, submitted sources waiting for review, and nodes. Party names are the administrators' own list; no row's content or label is read out.",
    ],
    [
      "The setup checklist tells an administrator whether pages are released outside under a signing key that is not registered, and the key signs pages at every label.",
      "Nothing. It returns one count, of releases outside that are open, at every label; no row's content or label is read out.",
    ],
  ],
  "src/services/setup-service.ts": [
    [
      "A setup part is stored once for every label and numbered across all of them, so storing one must see them all.",
      "A prompt part's text, which comes from files in the repository and is the same for every label, at the label of the run that first used it.",
    ],
  ],
  "src/services/sql-service.ts": [
    ["The key that signs read-only SQL's clearance is readable by the tables' owner alone.", "Nothing. The key is read and never returned."],
  ],
  "src/services/trace-service.ts": [
    [
      "A run's log is written at the run's label whatever the work in progress may read, so a step is never refused by the clearance of the moment.",
      "The run's own steps, at the run's own label. The recipient of a log is the run it is the log of.",
    ],
  ],
  "src/workers/allocation-scheduler.ts": [
    [
      "The scheduler reconciles the ledger and looks for stale or pending work at every label; each piece it starts runs at its own row's label.",
      "Ledger rows, each opened inside runAtLabel at the label of the claim, mandate, lookout or correspondent it is for, from that row alone. " +
        "A mandate's plan is materialized at the mandate's label and reads the nodes it names there. Money is placed at the label of the row it pays for. " +
        "A follow-up is commissioned at its petition's label and an expired session's answer goes to its node at the session's label, each from its own row. " +
        "The reconcile-candidate scan finds a pair with every label in sight, and raises the request through requestCuration at the label that reads both nodes, " +
        "anchored on that label's own node: the scan started from that node, or from the other and that node's label reads it. requestCuration reads both claims there, " +
        "and a pair at two labels that do not read each other raises nothing. Nothing is written at the lower node's label. Queue priorities are numbers.",
    ],
  ],
  "src/workers/candidate-embedding-backfill.ts": [
    [
      "The backfill gives a vector to the accounts and mandates of every label that lack one. It writes into the candidate's own row.",
      "A vector into the candidate's own row. A mandate's is made from its own terms and note; an account's from its note and the nodes of its accepted contributions at labels every member reads, since the vector is searched at every label. That text goes to the embedding provider and nowhere else.",
    ],
  ],
  "src/services/steward-lease.ts": [
    [
      "A process that exits mid-run hands back the leases it holds, which were taken by runs at any label.",
      "A time, moved back, on the slot each of this process's own runs was holding (a node's own row, or its label's row in steward_slots), and the status of that run's own ledger row. No text, and nothing for another recipient.",
    ],
  ],
  "src/services/graph-export-service.ts": [
    [
      "Loading an exported graph writes rows at labels the operator named, with ids and judgments no run here made, in one transaction that must see a row at any label with the same id. The operator runs it by hand (scripts/graph-export.ts).",
      "The rows of the file the operator loads, each as the deployment's own at the label the operator named for it, never a label anyone may read. Nothing is read from one label and written at another: an existing row is only checked for its id.",
    ],
  ],
  "src/services/mirror-apply-service.ts": [
    [
      "The mirror's applier writes the public graph's rows, which belong to no run, and must see a row at any label that points to one it removes.",
      "Mirrored rows, each named as `public` and as the mirror's, copied from a batch whose signature was checked; its own bookkeeping; and, in node_changes at `public`, what the batch replaced on a mirrored node (a wording, an argument's name), which is the public graph's own text. " +
        "Of this deployment's own rows it changes one thing: a judgment recorded at a mirrored node's own label, which is `public`, is retired. The batch's notes count local rows by table and name no text from them. Nothing read at a private label is written anywhere.",
    ],
  ],
  "src/services/mirror-upkeep.ts": [
    [
      "After a batch of the mirror, finding what of this deployment's own rests on the nodes the batch touched means reading every label; each Steward's piece is then written at its own label, from rows read there.",
      "Nothing while it sees every label: it reads the node a merge ended in, the labels that recorded something on the merged node, and the nodes that have it under them by an edge of this deployment's own. Each message, slot and ledger row is then written inside runAtLabel at that label, and what the message names is read there.",
    ],
    [
      "After a batch of the mirror, finding what of this deployment's own rests on the nodes the batch touched means reading every label; each Steward's piece is then written at its own label, from rows read there.",
      "Nothing while it sees every label: it reads which nodes have the withdrawn node under them by an edge of this deployment's own, and that edge's label. Each message is then written inside runAtLabel at that label, from rows read there.",
    ],
  ],
  "src/services/contributor-service.ts": [
    [
      "Which account a sign-in reaches is as good as the account itself, so it is written on the owner's connection.",
      "The row of the sign-in the web tier's service key vouched for: the account it reaches, which this sign-in made or which both its provider and the account's own sign-in vouched for by one address. Nothing that carries a label.",
    ],
  ],
  "src/services/curation-service.ts": [
    [
      "Pairing each of this deployment's own nodes with a public node that has just arrived means reading nodes at every label; each request is then raised at the deployment's node's label.",
      "Nothing while it sees every label: it pairs each of the deployment's own nodes with the nearest node that arrived, by their vectors. The request to the Curator is then raised inside runAtLabel at the deployment's node's label, through requestCuration, and names the public node's id and a similarity, in fixed words.",
    ],
    [
      "Pairing nodes that came through a gate with what their destination label already reads means reading at that label and every label it reads; each request is raised at the destination.",
      "Nothing while it sees every label: it pairs each arrival with the nearest node its destination reads, by their vectors. The request is then raised at the destination, through requestCuration inside runAtLabel or through raiseConvergence, and names the other node's id and a similarity, in fixed words.",
    ],
  ],
  "src/services/reconciliation-service.ts": [
    [
      "A merge moves what every label recorded on the merged node, and finding which labels did means reading every label; each label's rows are then moved, and its Steward told, at that label.",
      "Nothing while it sees every label: it reads which labels, other than the merge's own, have a row that names the merged node. Each such label's rows are then moved to the surviving node inside runAtLabel at that label, by the merge's own statements kept to that label's rows; the record of the move and the message to the surviving node's Steward are written there, and the message names what moved and that label's own version, read there.",
    ],
    [
      "A merge moves what every label recorded on the merged node, and finding which labels did means reading every label; each label's rows are then moved, and its Steward told, at that label.",
      "Nothing while it sees every label: when a merge is undone it reads the ids and labels of the records of what the merge carried to other labels. Each is then undone inside runAtLabel at its label, from that label's own record, and the restored node's Steward at that label is told in fixed words that name the other node.",
    ],
  ],
  "src/services/redactor-trial-service.ts": [
    [
      "A trial reads the policy in force at its boundary to start a draft from.",
      "The route has checked that the person is an authority of the gate and reads the label its pages are written at. It reads the boundary's newest policy version, whose text everyone on both sides reads, to try it or a draft of the next.",
    ],
  ],
  "src/services/graph-gate-service.ts": [
    [
      "A private graph's gate keeps rows on both sides of its boundary, the graph's label and the label everyone here reads, and the two share no reader but the graph's own. The caller has checked that the actor administers the graph, or is the scheduler's look at every graph's gate.",
      "At the graph's label: how its gate is set, the wordings it offered and where each stands. At the label everyone reads: the boundary's policy, the fixed record of an item at the gate, and a proposal carrying a wording only once the Redactor, or the Redactor and the graph's administrators, let it through as written (the gate's own settle writes the text; this file files it as a contribution by the graph's contributor, whose name gives a handle and nothing of the graph). A node is joined to the node its proposal became inside runAtLabel at the graph's label. What a run is told of the setting is fixed words and the mode.",
    ],
  ],
  "src/services/public-funding-service.ts": [
    [
      "A private graph's payment for work on the graph its host serves reads the paying mandate at its own label and writes the commission or the regrant at the other, and no label reads both for writing. The graph's owner has allowed its agents to act there.",
      "At the graph's label: the payment with its reason and where it stands, and the notice to the mandate that pays, written inside runAtLabel at that label. At the label everyone reads: a commission, a regrant or a mandate, whose words are fixed sentences of this file, or a brief or a new mandate's terms the gate let through whole and as written; its money row names the paying mandate by id, as every payer is named. What a reader there is shown of the funder is the owner's choice for the graph: its name or that it is a private graph, and the stake it declared.",
    ],
  ],
  "src/services/graph-acts.ts": [
    [
      "What an agent of a private graph does on the graph its host serves is kept at its own label and done at the other, and no label writes both. The graph's owner has allowed its agents to act there.",
      "At the graph's label: the graph's own settings, how its gate is set, and the notice of what became of an act, written inside runAtLabel at that label. At the label everyone reads: the contributor made for the graph, whose name gives a handle and nothing of the graph, and whatever the two services below do through onTheOtherSide, each of which says what it writes there.",
    ],
  ],
  "src/services/public-contribution-service.ts": [
    [
      "A private graph's contribution to the graph its host serves is kept at its own label and filed at the other, and no label writes both. The graph's owner has allowed its agents to act there.",
      "At the graph's label: the contribution as its agent wrote it, where it stands, and the notice of what review made of it, written inside runAtLabel at that label. At the label everyone reads: a contribution by the graph's contributor, whose name gives a handle and nothing of the graph, carrying words the gate let through whole and as written, checked against what that label reads.",
    ],
  ],
  "src/services/view-release-service.ts": [
    [
      "A view's release keeps rows on both sides of a private graph's boundary. The caller has checked that the actor administers the graph, or is the gate or the scheduler's look at it.",
      "One fact for the item offered at the gate: whether the release began before the view was first assessed, and the contributor's name the graph acts under, a handle that says nothing of whose graph it is. The view itself is read inside runAtLabel at the graph's label and what everyone reads inside runAtLabel at theirs, and a released view is served from rows at that label alone.",
    ],
  ],
  "src/services/graph-upkeep-service.ts": [
    [
      "A private graph's upkeep mandate is at the graph's label and is paid from its owner's balance. The caller has checked that the actor is the graph's owner, or belongs to the graph for a read.",
      "The mandate, its job and its lookout are rows at the graph's label, read and written for a request that arrives at the label everyone reads. A read is given only to an account that belongs to the graph (requireGraph); the writes only to the person whose graph it is, and the owls are that person's own. The mandate is made inside runAtLabel at the graph's label.",
    ],
  ],
  "src/services/private-graph-service.ts": [
    [
      "A private graph's labels and what they read are the wall itself, so they are written on the owner's connection. The caller has checked that the actor administers the graph.",
      "A private graph, its labels, the pairs between them and its own log: written for an actor the service has checked administers the graph, and read back for an account it has checked belongs to it, filtered to the labels that account reads.",
    ],
  ],
  "src/services/redaction-policy.ts": [
    [
      "A boundary's policy is kept as one row on each side of the boundary, and the two sides may share no label.",
      "refusePrivateGraphBoundary: whether either label of a boundary belongs to a private graph, read from the labels table to refuse the boundary. Nothing is returned but the refusal.",
    ],
    [
      "A boundary's policy is kept as one row on each side of the boundary, and the two sides may share no label.",
      "isGraphGate: whether a boundary runs from a private graph's label, read from the labels table to choose the starting policy. Nothing is written.",
    ],
    [
      "A boundary's policy is kept as one row on each side of the boundary, and the two sides may share no label.",
      "One version of a boundary's policy, as two rows with the same text: one at the label pages are written at and one at the label they are shown to. The text is categories an administrator saved, or the starting text in the repository, and the destination's row names no label of origin.",
    ],
    [
      "A boundary's policy is kept as one row on each side of the boundary, and the two sides may share no label.",
      "keptReferWhen: the guidelines for asking a person in a boundary's version in force, kept by a save that leaves them out. The route has checked that the caller administers; the guidelines are part of the policy's text, which everyone on both sides of the boundary reads.",
    ],
    [
      "A boundary's policy is kept as one row on each side of the boundary, and the two sides may share no label.",
      "Nothing: it reads whether the boundary has a policy yet. The starting text is then saved by the call above.",
    ],
  ],
  "src/services/outward-acts-service.ts": [
    [
      "The log of acts on the public graph is kept at `public`, where every member reads it, and is written once the route has checked the person or the gate has let a thing through.",
      "Rows at `public` and nowhere else, each naming that label: one row for each act on the public graph, holding exactly what was sent there (ids the public graph already holds, amounts, a reason from a fixed list, words a person wrote for the outside from a signed-in session, or an item as the gate to outside let it through).",
    ],
    [
      "That this deployment passed on a public request is its own note about a row of the mirror, one for the whole deployment. It is kept at `public`, where every member reads the list of public requests, and written once the route has checked that the person directs the graph.",
      "One row at `public`, naming that label, holding the public request's id, who passed on it and when; or that row's removal when the request is put back. It reads whether any label has adopted the request, and tells the person only that one has.",
    ],
  ],
  "src/services/inbound-service.ts": [
    [
      "A contribution made on the public graph about a published page is public text, read at `public`, and is delivered to the node's Steward at the label the page came from, which `public` does not read; and where that label's reassessment stands is copied back in fixed words for the outside.",
      "Upward: a message in the node's inbox at the page's label, whose words are the contribution as it was made on the public graph (its text, type, date, cited addresses and public id, all at `public`, which that label reads) inside fixed sentences. Downward, onto the `public` row of the contribution: the time it was given, one of three fixed words for where the reassessment at the page's label stands (not paid for, paid for, made) and a date. That a reassessment was paid for or made is what the published page's record says outside by design; no text written at the page's label is read or copied.",
    ],
    [
      "A request on the public graph is public text, read at `public`, and one addressed to a mandate this deployment published is put in front of that mandate, at the mandate's label, which `public` does not read.",
      "Upward only: an item in the mandate's inbox at the mandate's label, whose words are the public request as it was filed on the public graph (at `public`, which that label reads) inside fixed sentences. It reads which mandates were offered outside and whether one is already in the inbox or taken up; nothing is written at `public`.",
    ],
  ],
  "src/services/release-gate-service.ts": [
    [
      "A mandate's funding of a pass at a label that does not read the mandate's own is placed, once the gate has let it through, by a step that reads the mandate's budget at its label and writes the commission at the label of the pass.",
      "One commission at the destination label, for the amount the gate let through, naming the mandate above as payer, made by commissionNodePass inside runAtLabel at the destination. It reads the mandate's escrow and pace. No text from above is written: the pass's brief is fixed words.",
    ],
    [
      "A mandate's funding of a pass at a label that does not read the mandate's own is placed, once the gate has let it through, by a step that reads the mandate's budget at its label and writes the commission at the label of the pass.",
      "One boolean on the item's row on the side it came from: whether the money was placed or the pass was only opened.",
    ],
  ],
  "src/services/report-sending-service.ts": [
    [
      "Agents' reports about Minerval's machinery are offered to the gate to outside from every label, each at its own, and what the maintainers' record says of one that was sent is written back at its label.",
      "It reads which reports Audit found to be about Minerval's machinery and have not been offered, and offers each to the gate at its own label (offerToGate composes the item inside runAtLabel there). It writes what the maintainers' record said of a report that was sent onto that report's sending row, at the report's own label. What leaves is decided by the gate, not here.",
    ],
  ],
  "src/services/outbound-service.ts": [
    [
      "A person's act on what leaves the deployment is recorded at `public`, where the record of a release outside is kept, once the route has checked the person.",
      "Rows at `public` and nowhere else, each naming that label: the words of a proposal a person wrote, a party's release of them, and the log of each send. It reads the destination-side rows of releases outside, which are at `public`. The package itself is not built here: it is built by work at `public` (runAtLabel), which leaves this clearance and can read no other label.",
    ],
  ],
  "src/services/gate-face.ts": [
    [
      "A published mandate's stamp is read from the settings of the gates to outside, which are kept at the labels things come from.",
      "Nothing: it reads the gates' setting rows for the organization's own party and the labels a mandate's work may come from, and returns the settings in the gate's fixed words, the scope's name, the day each was set, and the ids of public nodes the mandate's settings are scoped under. No label, mandate, request or private node is named in what it returns. It also lists the mandates offered to the gate to outside and offers each again, which offerToGate composes at the mandate's own label.",
    ],
  ],
  "src/services/gate-outside.ts": [
    [
      "What the gate to outside has let through is read where it was released, at `public`, and the row that records its sending is at the label of the work it came from.",
      "It reads items the gate to outside has released, at `public`, as the gate released them, and sends each to the public graph. It marks each item sent at `public`, and records that a request was said to be taken up or declined, or that a report was sent, on the row at the label of the work it came from, inside runAtLabel there. Every send is logged at `public` with exactly what went. When a published mandate is withdrawn it sends a package saying so, built from the last item released.",
    ],
  ],
  "src/services/keep-current.ts": [
    [
      "Keeping the other side current looks, at each label a gate's things come from, for versions that have been replaced, and offers each to that gate at its own label.",
      "Nothing directly: it reads, for each gate that names a mandate, the versions made at the gate's label since then of nodes the other side holds, and offers each to the gate, which composes the item in fixed words (a node id the other side holds and an amount) at that label. It also counts the gates to outside that name a public mandate, for the setup checklist.",
    ],
  ],
  "src/services/gate-trust-service.ts": [
    [
      "How often a gate's people approved the Redactor's proposals as they stood is counted from acts on the destination side and removals at the page's label, which may share no label. Counts only.",
      "It returns counts by kind of how many items a person decided at a gate and how many of those were let through as the Redactor proposed. It reads acts and removals to count them and returns no text, no id and no label of any row.",
    ],
  ],
    "src/services/gate-settings-service.ts": [
    [
      "A gate's settings are read and written for both sides of a boundary, which may share no label.",
      "A gate's authorities are administrators and holders of release for a party, who may read neither side's label; the route checks the permission and this reads and writes the gate's own rows: the setting rows at the label things come from, which can name a mandate, a node or a request there and are returned only to a person with a say over the gate, and the one row for the gate as a whole on the destination side, which names nothing. It writes no text of any item, and what it returns to a person is the settings and the two labels' names.",
    ],
  ],
  "src/services/release-service.ts": [
    [
      "Releasing a page to readers who do not read its label keeps rows on both sides of a boundary, the page's label and the destination's, and the two may share no label.",
      "This is the one path by which text reaches a label that does not read the label it was written at, so it is the exception to the rule above and is held to its own: on the destination side it writes fixed words, ids, dates, hashes, counts and party names, and the text of a part only once every party the part rests on has released it, with the Redactor's removals already made (settle in release-gate-service.ts, which is the only statement that writes text there). The page is read inside runAtLabel at the page's label, and the reassessment that follows an arrival is opened inside runAtLabel at the destination's.",
    ],
  ],
  "src/services/version-upkeep.ts": [
    [
      "The upkeep of versions finds, at every label, the versions made beside one that has since been replaced; each node's reassessment is then opened at its own version's label.",
      "Nothing while it sees every label: it reads ids and labels. Each node's message, slot and ledger row are then written inside runAtLabel at the label of the version that is out of date, and the message names only labels that label reads (the versions it was made beside), in fixed words.",
    ],
    [
      "The upkeep of versions finds, at every label, the records of a judgment left standing whose judgment has since been replaced; each node's reassessment is then opened at the record's own label.",
      "Nothing while it sees every label: it reads ids and labels. Each node's message, slot and ledger row are then written inside runAtLabel at the label of the record, and the message names only that label and the labels of the judgments it left standing, which that label reads, in fixed words.",
    ],
  ],
  "src/workers/correspondent-triggers.ts": [
    [
      "Readers' votes are copied onto every posted note, whatever its label.",
      "Three counts from Common Notes onto the row of the note they are about, matched by Common Notes' id for it. Nothing is read from one note into another, and only the public graph posts notes.",
    ],
    [
      "The change scan checks every correspondent, whatever its label, and wakes each at its own.",
      "One wake for each correspondent, written inside runAtLabel at its label, naming a change that was looked for at that label. A change it does not read is not found and not named.",
    ],
  ],
  "src/workers/session-harness.ts": [
    [
      "A container session worker finds commissioned sessions at every label and claims one; the session then runs at the label of its own row.",
      "The claim of the one ledger row it found (its status, nothing else); the session is served inside runAtLabel at that row's label.",
    ],
  ],
  "src/workers/local-runner.ts": [
    [
      "The runner finds waiting work at every label (queued jobs, covered ledger rows, pending claims); each piece then runs at the label of its own row.",
      "Nothing of its own across labels: every lane claims a row and runs it inside runAtLabel at that row's label, and what the run writes is the run's. " +
        "A mandate's events are collected inside runAtLabel at the mandate's label, by statements that read the judgments and flags there. " +
        "Settlement reads and updates money through the whole views (src/db/money.ts), which hold no text.",
    ],
    [
      "The ledger's housekeeping reads and moves work at every label (events to route, holds to release, rows to fund); each delivery runs at its subscriber's label.",
      "The same housekeeping the engine lane runs under the clearance above, on a timer of its own (#1028): each subscription is delivered inside runAtLabel at its subscriber's label, " +
        "a mandate's events are collected inside runAtLabel at the mandate's label, and holds, fault markers and funding move status and money through the whole views, which hold no text.",
    ],
  ],
  "src/workers/lookout-triggers.ts": [
    [
      "The retraction poll matches notices against sources at every label and queues each lookout's input at that lookout's label.",
      "A source event at the source's own label. Each lookout's event is put together inside runAtLabel at the lookout's label, from the matched sources and nodes read there. " +
        "Each Steward's letter is written at its node's label and says only how the notice reaches the node as read there. Crossref is asked for a window of dates, never for a document.",
    ],
    [
      "The graph feed wakes every lookout that watches the graph, whatever its label; each then runs at its own.",
      "One wake for each lookout, inside runAtLabel at its label, when a change it reads is waiting. The payload is the kind of that change.",
    ],
    [
      "The feed poll finds every due feed, whatever its lookout's label, and polls each at that label.",
      "Feed items and a wake, inside the lookout's label, from the feed's own URL. Nothing read from another row.",
    ],
  ],
  "src/workers/poller.ts": [
    [
      "A queue handler loads the row its message names, at whatever label, and then runs the work at that row's label.",
      "Nothing of its own: the handler runs the work inside runAtLabel at the row's label. A message carries ids and a label, no content.",
    ],
  ],
  "src/workers/queue-depth-sampler.ts": [
    [
      "The sampler counts waiting work at every label. It stores counts and no content.",
      "Counts of waiting work, into a table with no label. A reader of it learns how much is waiting in all, not what or at which label.",
    ],
  ],
  "src/workers/recovery-sweep.ts": [
    [
      "The recovery sweep finds stalled reviews and orders at every label and re-enqueues each at its own.",
      "Queue messages that name a row by id. The handler that takes one reads the row and runs at its label.",
    ],
    [
      "The ingest sweep finds extractions that stopped at every label and returns each one's ledger row to open, or cancels it.",
      "The job's own status and error, and its ledger row's status. No row is added, and nothing moves between rows; the executor submits the source again at the row's label.",
    ],
  ],
  "src/workers/node-embedding-backfill.ts": [
    [
      "The backfill finds nodes, tags, findings and requests at every label that lack a vector and embeds each at its own label.",
      "Nothing at this clearance: it reads which labels have such rows, and each row is read, sent to the embedder and written inside runAtLabel at the row's own label, only where the embedder is cleared for it. What is written is a vector into the row's own column.",
    ],
  ],
  "src/workers/report-embedding-backfill.ts": [
    [
      "The backfill gives a vector to reports at every label that lack one. It writes into the report's own row.",
      "A vector into the report's own row. The report's text goes to the embedding provider, as the text of any run at that label does; it goes nowhere else.",
    ],
  ],
  "src/workers/source-backfill.ts": [
    [
      "The backfill finds sources at every label that lack facts or segments and fills each at the source's label.",
      "A source's facts, segments and notices, inside runAtSourceLabel, from that source's own document. The fetch asks the source's own address.",
    ],
  ],
  "src/workers/tagging-pipeline.ts": [
    [
      "The tagging drain leases untagged claims at every label and tags each at the claim's label.",
      "A lease on the claim's own row; the tagging itself runs inside runAtLabel at the claim's label.",
    ],
  ],
  "src/workers/trace-retention.ts": [["Retention deletes expired runs at every label.", "Nothing: it deletes."]],
  "scripts/graph-layout.ts": [
    [
      "The operator reads the map's layout at every label: counts only.",
      "Nothing. It prints a layout version and two counts.",
    ],
  ],
  "scripts/refund-audit.ts": [
    [
      "The operator audits what closed mandates refunded, at every label: money only.",
      "Ids of closed mandates, their funders' accounts and regrants, and amounts of money, printed to the operator who runs it. No title, brief, reason or note.",
    ],
  ],
  "scripts/backfill-run-work.ts": [
    [
      "Filling in runs' work counts reads and writes runs at every label; it shows nothing to anyone.",
      "Nothing but counts: it prints how many runs' work it counted and how many kept no steps. What it writes to a run's row is five numbers taken from that run's own steps and usage.",
    ],
  ],
  "scripts/enforcement-plans.ts": [["Measuring plans reads the seeded rows as the owner.", "Nothing: it explains statements."]],
  "scripts/bench-label-reads.ts": [["The benchmark seeds nodes and labels.", "Nothing to a person: it prints timings of reads in a scratch database it seeded, and refuses a database that already defines a label besides public."]],
  "scripts/published-page.ts": [
    [
      "An operator exports the packages of pages shown outside, which are at `public`.",
      "Nothing in the database: it reads outbound_packages, whose rows are at `public`, and writes each as a file for a person to carry.",
    ],
  ],
};

/** Files that open a connection themselves, and whose it is. */
const OWN_CONNECTIONS: Record<string, string> = {
  "src/db/client.ts":
    "The pools themselves: the owner's, and one per session, each connection opened with its clearance.",
  "src/services/sql-service.ts":
    "Read-only SQL's own login roles, which hold nothing but the public_read views; their clearance is signed.",
  "scripts/enforcement-plans.ts":
    "Explains statements as the owner and as cleared connections, to compare their plans. Read-only.",
  "scripts/judgment-plans.ts":
    "Explains the hot reads of the judgment in force as the owner, to compare their plans before and after a change. Read-only.",
  "scripts/corpus/agreement.ts": "The corpus harness, on its own evaluation database (CORPUS_DATABASE_URL).",
  "scripts/corpus/cascade-load.ts": "The corpus harness, on its own evaluation database.",
  "scripts/corpus/graph-load.ts": "The corpus harness, on its own evaluation database.",
  "scripts/corpus/replay.ts": "The corpus harness, on its own evaluation database.",
  "scripts/corpus/reset.ts": "The corpus harness: drops and rebuilds its own evaluation database.",
  "scripts/corpus/snapshot-core.ts": "The corpus harness: creates and drops its own snapshot databases.",
};

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const files = [...sourceFiles(join(repo, "src")), ...sourceFiles(join(repo, "scripts"))];
const rel = (path: string) => relative(repo, path).split("\\").join("/");

/** The reason of each withSystemClearance call in a file, in order: the literal, or the constant's value. */
function systemReasons(text: string): string[] {
  const constants = new Map(
    [...text.matchAll(/const ([A-Z_]+) =\s*"((?:[^"\\]|\\.)*)";/g)].map((m) => [m[1]!, m[2]!])
  );
  return [...text.matchAll(/withSystemClearance\(\s*(?:"((?:[^"\\]|\\.)*)"|([A-Z_]+))\s*,/g)].map((m) =>
    m[1] !== undefined ? m[1].replace(/\\"/g, '"') : (constants.get(m[2]!) ?? `the constant ${m[2]}`)
  );
}

describe("work that sees every label", () => {
  it("sees the source tree", () => {
    expect(files.length).toBeGreaterThan(400);
  });

  it("says so through withSystemClearance, and every caller is listed here with its reason", () => {
    const found: Record<string, string[]> = {};
    for (const path of files) {
      const file = rel(path);
      // The seam's own file defines it; it calls it nowhere.
      if (file === "src/db/clearance.ts") continue;
      const text = readFileSync(path, "utf-8");
      const calls = (text.match(/withSystemClearance\(/g) ?? []).length;
      if (calls === 0) continue;
      const reasons = systemReasons(text);
      // A call whose reason is not a literal or a constant in the same file cannot be listed.
      expect(reasons.length, `${file}: each call gives its reason as a string or a constant of the file`).toBe(calls);
      found[file] = reasons;
    }
    expect(found).toEqual(
      Object.fromEntries(Object.entries(SYSTEM_CALLERS).map(([file, calls]) => [file, calls.map(([reason]) => reason)]))
    );
  });

  it("gives a reason that is a sentence, and says what each caller writes", () => {
    for (const calls of Object.values(SYSTEM_CALLERS)) {
      for (const [reason, writes] of calls) {
        expect(reason.length, reason).toBeGreaterThan(30);
        expect(reason, reason).toMatch(/\.$/);
        expect(writes.length, reason).toBeGreaterThan(5);
        expect(writes, reason).toMatch(/\.$/);
      }
    }
  });

  it("sends nothing to a tracker outside the deployment under system clearance", () => {
    // Only public reports are ever filed, so the sync needs to see no other.
    expect(readFileSync(join(repo, "src/workers/github-issue-sync.ts"), "utf-8")).not.toContain("withSystemClearance(");
  });

  it("opens no connection of its own outside the files listed here", () => {
    const opening = files
      .filter((path) => /new (?:pg\.)?(?:Pool|Client)\(\{/.test(readFileSync(path, "utf-8")))
      .map(rel)
      // An MCP client is not a database connection.
      .filter((file) => !/assistant-tools|elicit-tools|connection-client/.test(file))
      .sort();
    expect(opening).toEqual(Object.keys(OWN_CONNECTIONS).sort());
  });

  it("is never the session of a test helper outside a test run", async () => {
    const { setNoContextSessionForTests } = await import("../../../src/db/clearance.js");
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect(() => setNoContextSessionForTests({ role: "owner" })).toThrow(/test runs only/);
    } finally {
      process.env.VITEST = vitest;
    }
    const callers = files
      .filter((path) => rel(path) !== "src/db/clearance.ts")
      .filter((path) => readFileSync(path, "utf-8").includes("setNoContextSessionForTests"))
      .map(rel);
    expect(callers).toEqual([]);
  });
});
