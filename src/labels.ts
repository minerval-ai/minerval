/**
 * Labels: who may read a row.
 *
 * A private deployment of this code is the public graph with redaction: the
 * same tables and the same agents, where a row carries a label and a reader
 * or an agent run reads only the labels it is cleared for. A judgment, a
 * source, an agent run and each row of the graph's own content (a node, an
 * edge, an argument, a tag, a definition, a formal statement, the record of
 * what a judgment rested on) carry one, in the `sensitivity_label` column.
 * So does everything read from a source or written about one: a passage
 * recorded from it, a reading of that passage, the document's segments, a
 * notice against it, the edges that say what draws on what, an examination
 * and its findings, a recorded stake, a page analysis kept for the next
 * reader, a feed item waiting to be read.
 * And so does what a run writes about itself: each step of its transcript,
 * the usage row of each model call, the parts of its setup, an
 * investigation it launches, a report or a finding it files and each later
 * sighting of one, an audit it asks for.
 * And so do the rows that work is asked for and governed with: a request
 * and the work recorded on it, a message in a node's inbox, a petition, a
 * mandate with its decisions, its events and its policy, the conversations
 * a mandate is drafted in and the ones a user holds with their Assistant, a
 * page kept for a user, a review and a ruling, an audit's findings and the
 * audit trail on a claim, a sweep and its flags, a bounty and a prize
 * claim, a lookout and a correspondent with what each queues, flags and
 * publishes. And so do the rows of a connection to an organization's own
 * system (src/connections.ts): the connection, the tools its server lists,
 * and each call a run makes through it. The connection's label is named by
 * the administrator who adds it and says which runs are offered it. A tool's
 * definition is the system describing itself, the same whoever looks, so it
 * carries the connection's label, and so does what any run finds out about
 * the connection (that its server answered, that a tool changed). A call,
 * and the source kept from one, are the run's: its arguments are the run's
 * own words. A set of files (src/file-sets.ts) is the same: the set's
 * label is named by the person who adds it, its manifest and a file kept
 * from it are the set's own material and carry the set's label whichever
 * run keeps the file, and a command a run runs against it, with the
 * analysis kept from one, is the run's. The tables that carry none are the accounts and their keys,
 * the owl ledger and what is paid from it, the platform's own switches and
 * counters, and the labels themselves.
 * The column is not simply `label` because that name is already a display
 * name on tables that will need a label too (actions.label,
 * source_segments.label), and one name has to be free on every table.
 * Everywhere else the concept keeps its short name: the `labels` table, the
 * run context's `label`, the `label` in a run's logged setup.
 *
 * A label is a row in the `labels` table, not a value in a list here. A
 * deployment defines its own, and may define several restricted ones that
 * have nothing to do with each other, so labels have no order: no code may
 * assume which labels exist or compare two of them by rank. Which labels a
 * holder of one label may also read is data as well, the pairs in
 * `label_reads` (cleared for `label`, may also read `reads`). A label always
 * reads itself, which needs no pair.
 *
 * A row gets its label in one of two ways, and an agent never chooses it.
 *
 * What a run writes carries the run's label: the label of the run or the
 * request that writes the row (currentLabel in llm/usage-context.ts), the
 * way an assessment gets its funder and its model. Nothing is inherited
 * from the row a new row hangs from: an argument written at a restricted
 * label on a public claim is restricted, and so is the edge that joins a
 * restricted subclaim to a public parent. A reading of a source is the
 * reader's in the same way: a passage a restricted run records from a
 * public document is restricted, and so are its reading of it, the
 * examination it opens and the stake it records. A row's label never
 * changes, and a row is changed or deleted only by work at its own label:
 * a write that would land on a row at another label (an upsert, a plain
 * update) writes nothing and says so, because what it wrote would be read
 * by that row's readers as their own label's work (the database's
 * own_label_guard behind every write). What a label has to say about a
 * row at another label is a row of its own.
 *
 * Each layer keeps its own identity. A graph at a label is that label's
 * own rows over the graph of the labels it reads, down to the public
 * graph's rows in the mirror. A key a labelled table has besides its id
 * (an edge's two nodes and relation, a source's address, a tag's slug, a
 * claim's cut, an instance's reading) holds the label, so a row at one
 * label and a row for the same thing at another are two rows. Work at a
 * label is never stopped by a row at a label it does not read, and is
 * told nothing of it. Work at a label that does read a row for the thing
 * goes by that row: it is handed it, or refused where it would revise it,
 * and records no second one. Where the higher label recorded the thing
 * first and the lower one later, both stay, and a read gives the thing
 * once (services/layer-service.ts has the rule, for every table and for
 * the mirror alike).
 *
 * A label's overlay. What a label says about a row below, where it judges
 * differently for its own readers, is a row at its own label keyed by the
 * row below: a version of a judgment, its own cut or reading under the
 * same key, and in `overlays` its own importance and contestation for a
 * node and an edge or argument it sets aside (services/overlay-service.ts).
 * The row below is not touched. A reader, or work at a label, goes by the
 * nearest layer's among those it reads, its own first. The text and the facts a fetch writes into a source's own row are
 * the same whoever fetches, and are written at the source's label.
 *
 * A judgment at each label. A node may carry one current judgment at each
 * label: a version, in the table its kind keeps, and so may an argument's
 * evaluation. A run writes its own label's version and no other, made
 * without sight of anything its label does not read, and a version is
 * replaced only by work at its own label, so each stays current for the
 * readers and runs that go by it. On a node that carries another label,
 * the Steward at a label records its own version or leaves the one it
 * reads standing for its readers, and that it did so is recorded
 * (services/left-standing-service.ts). Nothing tests what its label has
 * attached to the node: whether that bears is its judgment.
 * A reader, like a run, goes by the versions in force for it: among the
 * current versions it may read, every one that no other was made at a
 * label reading its own. Two labels that do not read each other may each
 * have one in force for a reader who holds both, and nothing is merged.
 * Each version records the versions it was made beside, and when one of
 * those is replaced it is shown as made against an earlier one and its
 * reassessment is opened on the ledger at its own label. The rule is the
 * database's (db/schema.ts, the *_in_force and *_versions views), and
 * services/judgment-version-service.ts is the application's side of it.
 *
 * A step of a run's transcript is the run's in the strictest sense: it
 * carries the label the run was opened at, which the run's handle keeps
 * (AgentTrace.label in services/trace-service.ts), and not the label in the
 * air when it is written. Steps are written from a queue, later than they
 * are claimed, and a step can be recorded from inside work that set another
 * label; it is a step of its run either way. The transcript is the most
 * sensitive thing a run leaves, so its label does not depend on timing.
 *
 * A part of a run's setup (the constitution, a role prompt, a tool's
 * descriptor) is stored once, under the hash of its text, and shared by
 * every run that used the same text. It carries the label of the run that
 * stored it first (storeSetupParts in services/setup-service.ts). It is
 * not derived from any row whose label it could take, and nothing tells
 * the repository's own text, the same whoever asks, from text a deployment
 * wrote for itself. So a text first used by a restricted run stays
 * restricted for the public runs that use it afterwards. Telling those
 * apart takes a key with the label in it, which is later work.
 *
 * What is derived mechanically from a row, with no judgment of the run in
 * it, carries that row's label. A document's segments are computed from
 * its text, and a notice against it (a correction, a retraction) is looked
 * up about it. Both are the same whoever asks, so `source_segments` and
 * `source_events` carry the source's label, whichever run or worker
 * produced them (segmentSource in services/source-segment-service.ts,
 * recordSourceEvent in services/source-facts-service.ts). A document has
 * one segmentation and a notice is recorded once. Stamped with the label
 * of whoever asked first, a restricted run that opened a public document
 * would leave it with restricted segments, and the notice it recorded
 * would keep the same notice from being recorded for everyone else. The
 * test for this rule is that the row would be the same whoever produced
 * it. A row that says what a run concluded, chose or was asked to do is a
 * judgment and takes the first rule: an instance, a reading, a provenance
 * edge, an examination and its findings, a recorded stake, and the record
 * of an extraction, which holds what that run proposed and whose focus it
 * read for.
 *
 * A run works at the label of the work that started it. Most runs are not
 * opened by the code that decided they should happen: a job is enqueued and
 * a worker picks it up, a ledger action is funded and an executor runs it, a
 * paused session is resumed. So the rows that stand for work waiting to be
 * done carry a label too (jobs, actions, assessment_orders, budget_jobs,
 * contributions, appeals, agent_sessions, assistant_held_actions, and the
 * claim pipeline's queue message). Each is stamped from currentLabel when
 * it is created, and whatever picks it up opens its run at the row's label
 * (runAtLabel in llm/usage-context.ts). Work that a run enqueues therefore
 * keeps the run's label, and so does the work that work enqueues, with no
 * code of its own for the hand-over.
 *
 * Some work has no row of its own to wait in. A sweep finds a claim that is
 * pending, stale or untagged and starts work on it there and then: the
 * scheduler's reconcile sweep and its staleness check, the Steward's
 * fallback lane, the Tagger, the reconcile-candidate scan, the monitor's
 * audits. That work runs at the claim's label (runAtClaimLabel in
 * services/label-service.ts), so work on a restricted claim is never
 * written as public. So does the letter that tells a node's Steward of a
 * notice against a source the node rests on
 * (services/source-notice-service.ts), whether the retraction poll found
 * the notice or a run's fetch of the document did: the letter is the same
 * whoever found it and is sent once, so it goes at the node's label and
 * not the finder's. That is the node's own work. Work on a node at another
 * label that reads it (an internal assessment of a public claim) is keyed
 * by that label throughout, so that it neither waits on the node's own
 * work nor shows itself to readers of the node's label: its ledger rows
 * have that label's own key (groupAtLabel in services/ingest-focus-service.ts,
 * for a node's assess, curate and formalize groups, a document's ingest
 * and a partition's sweep), its Steward's slot is a row of its own
 * (steward_slots, services/steward-lease.ts), an order is one for each
 * person, node and label, and a message opens work only at the label it
 * was sent at.
 *
 * Word from the layer below. What a label reads is the layer below it,
 * down to the public graph, and what happens there reaches the work above
 * without anything being written below. A pass on a node is given the
 * messages sent at the labels it reads as well as its own, each marked
 * with its label; that it read one, and what it answered, is a row at the
 * pass's label (node_message_reads, services/inbox-service.ts), so the
 * message stays as it was for the pass at its own label. A request filed
 * below is taken up above as a request of the label that takes it up,
 * linked to it (adopted_requests, services/request-adoption-service.ts),
 * and is funded, done and answered there. What the layer below changes on
 * a node in place (a wording, an argument, a kind, a withdrawal) is
 * written at the node's label as it happens (node_changes) and told to
 * the Steward above on its next pass (llm/agents/changes-below-note.ts).
 * And each label's upkeep is paid by the General mandate at that label
 * (services/allocation-policy-service.ts). The mirror is the bottom case
 * of each: a public request adopted, a mirrored node's changes. Nothing
 * here goes the other way. An answer, a take-up, or a read from above is
 * not shown below, where its readers may not read what it rests on.
 *
 * Work asked for from below. A label cannot be read or named from the
 * labels it reads. Its administrators may give it a face at one of them
 * (label_faces: a name and a line, a row at the label it is shown at), and
 * from there a person who may fund, a mandate or a run can ask for work at
 * it and pay for it (services/ask-above-service.ts). The ask is an ordinary
 * request at the asker's label, which is the asker's record of it. The act
 * takes it up at the label above and attaches the money there: a
 * commission on its ledger row, whose payer is below, or the budget of a
 * new mandate. So an allocation and a regrant may sit at a label above
 * their payer's, and a payer's escrow counts them wherever they are. The
 * run that does the work is at the label above, under that label's posture
 * (src/label-posture.ts). What it finds, and every other account of it,
 * comes down through the gate (services/gate-handoff.ts) or not at all. A
 * petition from such a run names a mandate at a label that does not read
 * its own: it is recorded and nothing waits on it.
 *
 * Other work belongs to a row that carries a label of its own, and runs at
 * that row's label whichever sweep, timer or run happens to start it. A
 * mandate decides for its work: the rows its plan becomes, its planning
 * and review passes, the wake that reopens a review, the events collected
 * for it and the sittings on its inbox are opened at the mandate's label
 * (runAtMandateLabel), not at the label of a claim or a source a plan item
 * names. A lookout and a correspondent decide for theirs: their runs, a
 * lookout's feed poll and what it records, and the inputs a timer queues
 * for either. A request decides for the ledger rows that scope it, take it
 * up and bring it back to its keeper, so the research and the review of a
 * document that a request pays for run at the request's label. A petition
 * decides for its follow-up, and a paused session for the answers it sends
 * on to its node's inbox when it expires.
 *
 * Three places hold work to one label by reading it, because the work
 * would otherwise cross from one label to another by itself. A Steward's
 * pass resumes only a session of the label the pass runs at. An officers'
 * sitting, which runs at its mandate's label, works only the petitions and
 * inbox items of that label, and one raised at another label waits. And a
 * session takes only an answer of its own label: an answer written by work
 * at another goes to the node's inbox as a message at the answer's label,
 * and the session waits on. None of these asks what a label may read.
 * They keep unlike labels apart until something does.
 *
 * A source is the same kind of carrier. The source backfill finds a
 * document with no facts, no text or no segments and fills them in. That
 * work runs at the source's label (runAtSourceLabel in
 * services/label-service.ts), and it is the same floor: what a worker
 * writes about a restricted source is never public. A restricted run that
 * reads a public source is not covered by it. Its judgments carry its
 * label and the document's segments and notices carry the document's. The
 * text it fetches is stored at the document's label, since it is the same
 * whoever fetches it; text a caller hands over with a submission goes
 * into a row only at the caller's own label. An instance has one current
 * reading at each label, and an address has one source at each: work at a
 * label goes by the nearest layer's row, its own first, and a reading of
 * its own beside one below is its divergence from it
 * (services/layer-service.ts).
 *
 * A carrier whose label is missing is not treated as public: the run is
 * refused (MissingLabelError), because writing private work as public is
 * the mistake the labels exist to prevent, and a refusal is seen where a
 * wrong label is not.
 *
 * One carrier could not be given its label by a migration: a claim pipeline
 * message already waiting in the queue when the label field was introduced.
 * A message with no label field is run as public only where `public` is the
 * only label the deployment has (publicIsTheOnlyLabel in
 * services/label-service.ts), and refused everywhere else. The reasons, and
 * when that path can be deleted, are in workers/claim-pipeline.ts. The
 * message is also the one carrier with no foreign key to hold its label to
 * the table, so the worker checks that the label it carries is defined and
 * refuses the message if it is not (UndefinedLabelError).
 *
 * A person's request is the other thing that writes. It has a clearance,
 * the labels its account was granted to read, and no label until it is
 * given one, and it is given one by rule, never by default
 * (server/request-labels.ts): the label of the row it is about (a
 * contribution's node, a message's conversation, the mandate money is put
 * behind), or the label the person names when they start something new. A
 * request made with an API key or an access token does the same within
 * what the label it was made at reads, and naming none works at that label.
 * Each call the Assistant makes for its user works at its conversation's
 * one label: it changes only rows that carry it, and may start work at that
 * label on a node the label reads. A person who starts work on a node that
 * is already there (an order, funding, a decomposition) may name a label
 * they hold that reads the node's, and the work is then at that label. A
 * request that should have a label and has none is refused.
 *
 * The public graph has one label, the one named here, and no pairs, and
 * there nothing is held: every query runs as it always did. Where a
 * deployment defines a second label, the database holds every read and
 * write to a clearance, the set of labels a run or a reader may read
 * (db/clearance.ts): a run reads its own label and the labels it reads, a
 * request reads what its account was granted (and, once it has a label,
 * only what that label reads as well), and work with nothing in context
 * reads `public` alone. An insert that names no label is given
 * the label of the connection it arrives on, so a forgotten stamp inside
 * a run lands at the run's label.
 *
 * A deployment may also hold the public graph's own rows, through a mirror
 * (docs/mirror.md). They are `public`, and they are the public graph's:
 * no run changes one, and the judgment of a mirrored node at `public` is
 * the mirrored row, so a run at `public` records none of its own there and
 * a run at another label records its version beside it
 * (services/mirrored-node-service.ts). A mirrored row and a row of the
 * deployment's own never collide: where a table has a key besides its id,
 * the key is unique within each graph (db/schema.ts, the origin column).
 * The mirror is the lowest layer, and what holds between a label and a
 * label it reads holds between a deployment's own rows and the mirror's.
 *
 * The layers at the bottom. On the public graph, and on an open deployment,
 * `public` is three things at once: the public graph's own rows, what is
 * published, and the bottom layer of the deployment's own work. A
 * members-only deployment holds material nobody outside reads, and there
 * the three are three labels (#1203), each named in `labels.layer`:
 *
 *  - `public` is the public graph's own rows, as the mirror brings them.
 *    Anyone reads it, every label reads it, it reads nothing, and no run
 *    works at it: only the mirror's applier writes there.
 *  - the published label (publishedLabel below) is what the organization
 *    released outside: what passed the gate to outside, the packages and
 *    proposals built from it, what was sent and what came back about it.
 *    Anyone may read it, so every clearance holds it beside `public`. It
 *    is the organization's and not the public graph's.
 *  - the base label (baseLabel below) is the organization's own material
 *    that every member reads: the work of any run, request or key that
 *    names no other label. It reads the two below. A label above reads it
 *    by a pair in `label_reads`, like any other.
 *
 * Until a deployment is split (services/label-split.ts) all three names
 * answer `public`, which is what they are there. Code says which layer it
 * means and never the bare word: tests/unit/labels/layer-names.test.ts
 * fails on a file that names `public` as a label without being listed
 * with its reason.
 *
 * One thing is held to a run's label already: where its text may be sent.
 * A model provider or an outside service receives text only from runs at
 * the labels it is cleared for (src/provider-labels.ts), and one that
 * nobody has cleared for a label other than this one is sent none of it.
 */

/**
 * The public graph's label: its own rows, here by the mirror or because this
 * is the public graph. Anyone reads it. It is not "the bottom of this
 * deployment's own work" (baseLabel) nor "what this deployment released
 * outside" (publishedLabel), though on the public graph and on a deployment
 * that has not been split all three are this one.
 */
export const PUBLIC_LABEL = "public";

/** Which of the bottom layers a label is, as `labels.layer` holds it. */
export type LabelLayer = "public_graph" | "published" | "base";

/** The labels of the layers, as the deployment's `labels` rows name them. */
export interface LabelLayers {
  /** The bottom layer of the deployment's own work. */
  base: string;
  /** What the deployment released outside. */
  published: string;
  /** When the deployment was split; null where it has not been. */
  splitAt: Date | null;
}

const UNSPLIT: LabelLayers = Object.freeze({ base: PUBLIC_LABEL, published: PUBLIC_LABEL, splitAt: null });

// What this process last read from `labels.layer`. The database client
// reads it with its check on enforcement (db/clearance.ts, readEnforcement),
// before the first query a process sends and again at each interval, so
// this is never older than what the process believes about enforcement.
// Before any read it is the unsplit answer, which is right wherever no
// split has happened and is what the database's own functions say there.
let layers: LabelLayers = UNSPLIT;

/**
 * The base label: the bottom layer of this deployment's own work. What a
 * run, a request or a key works at when nothing names another label, what
 * every member reads with no grant, and the label whose ledger keys are
 * bare. `public` on the public graph and wherever no split has happened;
 * the members' label on a members-only deployment that has been split.
 * The database says the same (minerval_base_label()).
 */
export function baseLabel(): string {
  return layers.base;
}

/**
 * The label of what this deployment released outside: where the gate to
 * outside writes, and where the outbound and inbound work runs. `public`
 * wherever no split has happened. The database says the same
 * (minerval_published_label()).
 */
export function publishedLabel(): string {
  return layers.published;
}

/**
 * The labels anyone may read, which every clearance therefore holds: the
 * public graph's, and what was published where that is a label of its own.
 * `public` first.
 */
export function openLabels(): string[] {
  return layers.published === PUBLIC_LABEL ? [PUBLIC_LABEL] : [PUBLIC_LABEL, layers.published];
}

/** Whether anyone may read a label: it is the public graph's, or what was published. */
export function isOpenLabel(label: string): boolean {
  return label === PUBLIC_LABEL || label === layers.published;
}

/**
 * What a member reads with no grant: what anyone may read, and the base
 * label. Lowest layer first.
 */
export function memberLabels(): string[] {
  const open = openLabels();
  return open.includes(layers.base) ? open : [...open, layers.base];
}

/** Whether every member reads a label with no grant (memberLabels). */
export function isMemberLabel(label: string): boolean {
  return isOpenLabel(label) || label === layers.base;
}

/**
 * Where a label stands among the bottom layers, for an order people are
 * shown labels in: the public graph's first, then what was published, then
 * the base, then every label the deployment defines (which share a rank
 * and are told apart by name).
 */
export function layerRank(label: string): number {
  if (label === PUBLIC_LABEL) return 0;
  if (label === layers.published) return 1;
  if (label === layers.base) return 2;
  return 3;
}

/** Labels in the order people are shown them: by layer from the bottom, then by name. */
export function byLayerThenName(a: string, b: string): number {
  return layerRank(a) - layerRank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Whether work can be done at a label: a run opened there, a request given
 * it, a key made for it. Every label, except, on a deployment that has been
 * split, the two anyone may read: the public graph's rows are the mirror's
 * to write and what was published is the gate's, so no person and no
 * agent's run chooses either.
 */
export function isWorkableLabel(label: string): boolean {
  return !layersAreSplit() || !isOpenLabel(label);
}

/** The labels among `labels` that work can be done at (isWorkableLabel). */
export function workableLabels(labels: readonly string[]): string[] {
  return labels.filter(isWorkableLabel);
}

/**
 * The label work is done at when it starts from a row at `label`: the
 * row's own, except that on a deployment that has been split nothing works
 * at the public graph's label, and work that starts from one of its rows
 * (a mirrored node someone orders an assessment of, a message queued
 * before the split that names `public`) is the deployment's own and is
 * done at the base label. What the outbound work does at the published
 * label is unaffected: that label is named by the code that runs it.
 */
export function workLabelFor(label: string): string {
  return label === PUBLIC_LABEL && layersAreSplit() ? layers.base : label;
}

/** Whether this deployment has been split into the three layers. */
export function layersAreSplit(): boolean {
  return layers.base !== PUBLIC_LABEL;
}

/** The layers as this process last read them. */
export function labelLayers(): LabelLayers {
  return layers;
}

/**
 * Tell this process what `labels.layer` holds: the rows that name a layer,
 * or none where the deployment has not been split. Called by the database
 * client's own check and by the split itself.
 */
export function noteLabelLayers(rows: ReadonlyArray<{ name: string; layer: string | null; created_at?: Date | string | null }>): void {
  const base = rows.find((r) => r.layer === "base");
  const published = rows.find((r) => r.layer === "published");
  if (!base || !published) {
    layers = UNSPLIT;
    return;
  }
  const at = base.created_at ? new Date(base.created_at) : null;
  layers = Object.freeze({ base: base.name, published: published.name, splitAt: at && !Number.isNaN(at.getTime()) ? at : null });
}

/** Forget what was read (closeDb, and tests). */
export function resetLabelLayers(): void {
  layers = UNSPLIT;
}

/**
 * Work was picked up from a row or a message that carries no label. Thrown
 * instead of running the work as public.
 */
export class MissingLabelError extends Error {
  constructor(work: string) {
    super(
      `${work} carries no label, so it was not run: work runs at the label of what started it, ` +
        `and a missing label is never read as public (src/labels.ts)`
    );
    this.name = "MissingLabelError";
  }
}

/**
 * Work was picked up from a queue message whose label names no row in
 * `labels`. Thrown instead of running the work. A row cannot be in this
 * state, because its foreign key holds it to the table; a message has no
 * such key, so the worker that reads it asks (workers/claim-pipeline.ts).
 */
export class UndefinedLabelError extends Error {
  constructor(work: string, label: string) {
    super(
      `${work} carries the label "${label}", which this deployment does not define, so it was not run: ` +
        `work runs only at a label that is a row in labels (src/labels.ts)`
    );
    this.name = "UndefinedLabelError";
  }
}
