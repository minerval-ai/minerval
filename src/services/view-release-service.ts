/**
 * Releasing a view of a private graph to the graph its host serves (#1807;
 * constitution §VIII.6, §VIII.7; docs/private-graphs.md, "Releasing a
 * view"). The gate is the graph's own (graph-gate-service.ts): the same
 * boundary, policy, Redactor, acts and record. What is particular to a view:
 *
 *  - An administrator of the graph starts it for one view and ends it.
 *    While it lasts, each version the view's Steward has judged is an item
 *    at the gate (`offerViews`), and so is each change in a node of the
 *    graph's own that the view shows.
 *  - A view goes whole or not at all. Its content matches its schema, and a
 *    program relies on that; a mark where a passage was would not match, and
 *    a part held would leave a hole nothing in the content shows. So a
 *    version with a passage removed or a part held is not released
 *    (viewGoesWhole, asked by release-gate-service.ts before it writes
 *    anything on the other side), and the record says that it was offered.
 *  - A node that readers on the other side already read, and of which this
 *    graph holds no judgment of its own, goes as its id. They are shown it
 *    as their graph holds it when they read the view, so a change in it
 *    needs no new version. Every other node goes as a part: its words and
 *    this graph's judgment, as they stood.
 *  - The id of a node only this graph holds is not told: its ref stands in
 *    its place (outside-ref.ts), as in a page released outside.
 *  - What was released is served to anyone at GET /released-views/:id, from
 *    the rows the gate writes at the destination and nothing else, as this
 *    graph's own assessment and never as the public graph's.
 */
import { baseLabel } from "../labels.js";
import { loadConfig } from "../config.js";
import { withSystemClearance } from "../db/clearance.js";
import { rawQuery } from "../db/client.js";
import { runAtLabel } from "../llm/usage-context.js";
import type { ArtifactFidelity } from "../schemas/kinds.js";
import { mapNodes, nodesIn, servedSchema, NODE_DEF, NODE_REF_KEY, type Json, type JsonObject, type ViewNode } from "../schemas/view-schema.js";
import { nodeRefs } from "./outside-ref.js";
import { getViewDetail, getViewSource, loadNodes } from "./view-service.js";

const REASON =
  "A view's release keeps rows on both sides of a private graph's boundary. The caller has checked that the actor administers the graph, or is the gate or the scheduler's look at it.";
const asOwner = <T>(fn: () => Promise<T>): Promise<T> => withSystemClearance(REASON, fn);

/** What becomes of a view once it is through, in the item's header where the Redactor and both sides read it. */
export const VIEW_ARRIVES =
  "Anyone will read this view at an address of its own, as this private graph's assessment. A program relies on its content " +
  "matching its schema, so the parts go together or not at all: a version from which a passage was removed, or of which a part is " +
  'held, is not released. The content is one JSON text, over as many parts as it takes. Each {"$node": ...} in it is a node: one ' +
  "that has a part here goes as that part gives it, and any other is a node those readers already read, which they are shown as " +
  "their own graph holds it.";

/** How much text one part of a long JSON text carries, so that a hold or a person's question can name the place it is about. */
const PART_CHARS = 6_000;

/** A JSON text as parts: whole lines, which joined by a line break are the text again. */
function inParts(value: Json): string[] {
  const out: string[] = [];
  let part = "";
  for (const line of JSON.stringify(value, null, 1).split("\n")) {
    if (part && part.length + line.length > PART_CHARS) {
      out.push(part);
      part = line;
    } else part = part ? `${part}\n${line}` : line;
  }
  return [...out, part];
}

/** Whose judgment a node in a released view carries. */
const JUDGED_BY = { publisher: "the private graph that released the view", here: "the graph everyone here reads" } as const;
type JudgedBy = keyof typeof JUDGED_BY;

/** A node that goes with the view: as it is served, less its address, under the id the content names it by. */
type ReleasedNode = Omit<ViewNode, "url"> & { named: string; judged_by: JudgedBy };

export interface ViewParts {
  at: Date;
  header: Record<string, unknown>;
  parts: Array<{ kind: string; descriptor: string; text: string }>;
}

const ANY_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** What the readers on the other side would be shown of a node, to compare with what is shown here. */
const shown = (n: ViewNode | undefined): string =>
  JSON.stringify(n ? [n.id, n.kind, n.text, n.state, n.status, n.credence, n.estimate, n.unit, n.standing, n.fidelity] : null);

/**
 * A view as its release offers it, read at the graph's label (the caller
 * runs this there). Null while there is no version to offer: nothing
 * written, not judged since it was last written, or no longer active.
 */
export async function composeView(viewId: string): Promise<ViewParts | null> {
  const [node] = await rawQuery<{ text: string; state: string }>(`SELECT text, state FROM claims WHERE id = $1`, [viewId]);
  if (!node || node.state !== "active") return null;
  const [source, detail] = [await getViewSource(viewId), await getViewDetail(viewId)];
  if (!source || !source.written_at || !detail.assessment || !detail.spec) return null;
  const judgedAt = new Date(detail.assessment.assessed_at);
  if (judgedAt < source.written_at) return null;

  const named = nodesIn(source.content);
  const here = await loadNodes(rawQuery, named);
  const survivors = [...new Set([...here.values()].map((n) => n.id))];
  const there = await runAtLabel(baseLabel(), `the nodes view ${viewId} shows, as everyone reads them`, () => loadNodes(rawQuery, survivors));
  const theyRead = (id: string) => there.get(id)?.state !== "unavailable";
  const own: ReleasedNode[] = [];
  const content = mapNodes(source.content, (id) => {
    const n = here.get(id)!;
    const same = shown(n) === shown(there.get(n.id));
    // A node merged with its negation says so (resolved_from), and only a part can.
    const asTheirs = theyRead(n.id) && same && n.resolved_from?.stance_relation !== "opposed";
    if (asTheirs) return { [NODE_REF_KEY]: n.id };
    if (!own.some((o) => o.named === id)) {
      const { url: _url, ...rest } = n;
      own.push({ named: id, ...rest, judged_by: same ? "here" : "publisher" });
    }
    return { [NODE_REF_KEY]: id };
  });

  const [began] = await asOwner(() =>
    rawQuery<{ before: boolean; publisher: string | null }>(
      `SELECT s.asked_at < (SELECT min(a.assessed_at) FROM artifact_assessments a WHERE a.claim_id = $1) AS before,
              (SELECT c.display_name FROM labels l JOIN private_graphs g ON g.id = l.graph_id JOIN contributors c ON c.id = g.contributor_id
                WHERE l.name = s.sensitivity_label) AS publisher
         FROM releases s WHERE s.kind = 'view' AND s.subject_ref = $1 AND s.ended_at IS NULL ORDER BY s.asked_at LIMIT 1`,
      [viewId]
    )
  );
  const parts: ViewParts["parts"] = [
    { kind: "title", descriptor: "view_title", text: node.text },
    { kind: "specification", descriptor: "view_specification", text: detail.spec.statement },
    ...inParts(source.schema).map((text) => ({ kind: "schema", descriptor: "view_schema", text })),
    ...inParts(content).map((text) => ({ kind: "content", descriptor: "view_content", text })),
    ...own.map((n) => ({ kind: "node", descriptor: "view_node", text: JSON.stringify(n, null, 1) })),
    ...(detail.assessment.summary ? [{ kind: "judgment", descriptor: "view_judgment", text: detail.assessment.summary }] : []),
    ...(detail.assessment.gaps ? [{ kind: "gaps", descriptor: "view_gaps", text: detail.assessment.gaps }] : []),
  ];

  // An id only this graph holds is replaced by its ref wherever it stands, in the content or in a sentence that cites it.
  const ids = [...new Set(parts.flatMap((p) => p.text.match(ANY_UUID) ?? []).map((id) => id.toLowerCase()))];
  const readHere = new Set((await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = ANY($1::uuid[])`, [ids])).map((r) => r.id));
  const readThere = new Set(
    (await runAtLabel(baseLabel(), `which nodes view ${viewId} names everyone reads`, () => rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = ANY($1::uuid[])`, [ids]))).map((r) => r.id)
  );
  const hidden = ids.filter((id) => readHere.has(id) && !readThere.has(id));
  const refs = await nodeRefs(hidden);
  const refOf = new Map(hidden.map((id, i) => [id, refs[i]!]));
  for (const p of parts) p.text = p.text.replace(ANY_UUID, (id) => refOf.get(id.toLowerCase()) ?? id);

  return {
    at: judgedAt,
    header: {
      arrives: VIEW_ARRIVES,
      publisher: began?.publisher ?? "A private graph",
      schema_version: source.version,
      schema_made_at: source.created_at.toISOString(),
      revision: source.revision,
      written_at: source.written_at.toISOString(),
      fidelity: detail.assessment.fidelity,
      assessed_at: judgedAt.toISOString(),
      judged_by_model: detail.assessment.model ?? null,
      release_began: began?.before ? "before the view was first assessed" : "after the view was first assessed",
      nodes_with_a_part: own.length,
    },
    parts,
  };
}

/** Whether a version can go: every part as it was written. release-gate-service.ts asks before it consents to or writes anything. */
export const viewGoesWhole = (parts: readonly { marks: readonly unknown[] | null }[]): boolean => parts.every((p) => (p.marks ?? []).length === 0);

// ---- the flow -----------------------------------------------------------------------

/**
 * Offer each released view's version where it is not yet at the gate. The
 * scheduler's look (followGraphGates), and called when a release starts.
 * Called as the owner; returns how many versions were offered.
 *
 * A version a person had not yet decided when a later one was offered gives
 * way to it, so that nobody is asked about a view as it no longer stands.
 * One that is let through and only waits out the gate's delay goes when its
 * time comes: otherwise a view that changes more often than the delay is
 * long would never be released.
 */
export async function offerViews(only?: string): Promise<number> {
  const live = await rawQuery<{ id: string; view_id: string; label: string; to_label: string }>(
    `SELECT id, subject_ref AS view_id, sensitivity_label AS label, to_label FROM releases
      WHERE kind = 'view' AND ended_at IS NULL AND NOT to_outside AND ($1::uuid IS NULL OR id = $1) ORDER BY asked_at`,
    [only ?? null]
  );
  if (live.length === 0) return 0;
  const { offerToGate } = await import("./gate-service.js");
  let offered = 0;
  for (const r of live) {
    try {
      const before = await latestItem(r.id);
      const item = await offerToGate({ kind: "view", fromLabel: r.label, toLabel: r.to_label, subject: { viewId: r.view_id } });
      if (!item || item.item_id === before?.id) continue;
      const after = await latestItem(r.id);
      // An earlier version offered again, because the view was put back as it was, is not a new one.
      if (after?.id === before?.id) continue;
      offered++;
      if (before && before.stage === "at_gate" && (await standingOfItem(before.id)).standing !== "waiting_to_go") {
        const gone = await rawQuery<{ id: string }>(
          `UPDATE release_pages p SET stage = 'overtaken' WHERE p.id = $1 AND p.stage = 'at_gate'
             AND NOT EXISTS (SELECT 1 FROM received_pages r WHERE r.id = p.id AND r.released_at IS NOT NULL) RETURNING id`,
          [before.id]
        );
        if (gone.length > 0) await rawQuery(`UPDATE received_pages SET stage = 'overtaken' WHERE id = $1`, [before.id]);
      }
    } catch (err) {
      console.error(`[view-release] offering view ${r.view_id} at its gate failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return offered;
}

/** How many views are being released, at every gate or at one. Called as the owner. */
export async function viewsBeingReleased(boundaryId?: string): Promise<number> {
  const [row] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM releases WHERE kind = 'view' AND ended_at IS NULL AND NOT to_outside AND ($1::text IS NULL OR boundary_id::text = $1)`,
    [boundaryId ?? null]
  );
  return row?.n ?? 0;
}

const latestItem = async (releaseId: string): Promise<{ id: string; stage: string; opened_at: Date } | null> =>
  (await rawQuery<{ id: string; stage: string; opened_at: Date }>(`SELECT id, stage, opened_at FROM release_pages WHERE release_id = $1 ORDER BY opened_at DESC, id LIMIT 1`, [releaseId]))[0] ?? null;

// ---- what the graph's own people are shown -------------------------------------------

/** Where the version last offered stands, in the words the graph's people are shown. */
export const VIEW_STANDINGS = {
  nothing_offered: "Nothing is offered yet: the view has no version its Steward has judged since writing it.",
  waiting_for_funds: "Waiting for funds: the Redactor's run at the gate is paid from your balance, which does not cover it.",
  with_the_redactor: "With the Redactor, which has not finished.",
  waiting_on_you: "Waiting for you to decide.",
  referred_to_you: "The Redactor asks you to decide.",
  passages_removed: "Not released: the Redactor removed a passage, and a view goes whole or not at all.",
  held: "Held at the gate, and not released.",
  waiting_to_go: "Let through at the gate. It is released when its waiting time is over, unless you hold it.",
  released: "Released: anyone can read it.",
  overtaken: "A later version took its place at the gate.",
} as const;
export type ViewStanding = keyof typeof VIEW_STANDINGS;

interface ItemStanding {
  standing: ViewStanding;
  /** What the Redactor removed, held or asked about, and what it said of each. */
  notes: Array<{ part: string; what: string; passage: string | null }>;
  goes_at: string | null;
}

async function standingOfItem(itemId: string): Promise<ItemStanding> {
  const { partStandings, itemStanding } = await import("./release-gate-service.js");
  const { HOLD_REASONS } = await import("./gate-kinds.js");
  const { kindWords } = await import("./page-parts.js");
  const item = await itemStanding(itemId);
  const parts = await partStandings([itemId]);
  const removals = await rawQuery<{ part_id: string; passage: string; category: string; note: string | null }>(
    `SELECT r.part_id, substr(p.original, r.start_offset + 1, r.end_offset - r.start_offset) AS passage, r.category, r.note
       FROM release_removals r JOIN release_parts p ON p.id = r.part_id WHERE p.page_id = $1 AND r.taken_back_at IS NULL ORDER BY p.position, r.start_offset`,
    [itemId]
  );
  const descriptors = new Map((await rawQuery<{ id: string; descriptor: string }>(`SELECT id, descriptor FROM release_parts WHERE page_id = $1`, [itemId])).map((p) => [p.id, kindWords(p.descriptor)]));
  const held = (h: { by: string; reason: string | null }) =>
    `held ${h.by === "redactor" ? "by the Redactor" : "by you"}: ${HOLD_REASONS[(h.reason ?? "no_reason_given") as keyof typeof HOLD_REASONS] ?? h.reason}`;
  const notes: ItemStanding["notes"] = [
    ...(item.held ? [{ part: "the whole view", what: held(item.held), passage: null }] : []),
    ...(item.referred ? [{ part: "the whole view", what: item.referred.why ?? "The Redactor asks you to decide.", passage: null }] : []),
    ...parts.flatMap((p) => [
      ...(p.held ? [{ part: descriptors.get(p.part_id)!, what: held(p.held), passage: null }] : []),
      ...(p.referred ? [{ part: descriptors.get(p.part_id)!, what: p.referred.why ?? "The Redactor asks you to decide.", passage: null }] : []),
    ]),
    ...removals.map((r) => ({ part: descriptors.get(r.part_id)!, what: `${r.category}${r.note ? `: ${r.note}` : ""}`, passage: r.passage })),
  ];
  const until = parts.find((p) => p.delayed_until)?.delayed_until ?? null;
  const standing: ViewStanding = item.released
    ? "released"
    : item.stage === "overtaken"
      ? "overtaken"
      : item.stage === "to_redact"
        ? item.waiting_for_funds
          ? "waiting_for_funds"
          : "with_the_redactor"
        : item.held || parts.some((p) => p.held)
          ? "held"
          : removals.length > 0
            ? "passages_removed"
            : item.referred || parts.some((p) => p.referred)
              ? "referred_to_you"
              : until && !item.waits_on_a_person
                ? "waiting_to_go"
                : "waiting_on_you";
  return { standing, notes, goes_at: standing === "waiting_to_go" ? until!.toISOString() : null };
}

export interface ViewReleaseView {
  view_id: string;
  title: string;
  label: string;
  /** Where anyone reads what was released: the page, and the address a program reads. */
  page_url: string;
  api_url: string;
  /** Whether later versions still go to the gate. */
  releasing: boolean;
  began_at: string;
  ended_at: string | null;
  /** The version last offered. */
  standing: ViewStanding;
  in_words: string;
  notes: ItemStanding["notes"];
  goes_at: string | null;
  offered_at: string | null;
  /** The version readers are given now, if any. */
  serving: { schema_version: number; revision: number; released_at: string } | null;
}

const base = (url: string): string => url.replace(/\/$/, "");
const pageUrl = (id: string): string => `${base(loadConfig().publicWebBaseUrl)}/released-views/${id}`;
const apiUrl = (id: string): string => `${base(loadConfig().publicApiBaseUrl)}/released-views/${id}`;

/** The views of these labels that are being released or were, newest first. Called as the owner. */
export async function viewReleasesAt(labels: readonly string[], viewId?: string): Promise<ViewReleaseView[]> {
  const rows = await rawQuery<{ id: string; view_id: string; title: string; label: string; asked_at: Date; ended_at: Date | null }>(
    `SELECT DISTINCT ON (s.subject_ref) s.id, s.subject_ref AS view_id, c.text AS title, s.sensitivity_label AS label, s.asked_at, s.ended_at
       FROM releases s JOIN claims c ON c.id = s.subject_ref
      WHERE s.kind = 'view' AND NOT s.to_outside AND s.sensitivity_label = ANY($1::text[]) AND ($2::uuid IS NULL OR s.subject_ref = $2)
      ORDER BY s.subject_ref, s.asked_at DESC`,
    [[...labels], viewId ?? null]
  );
  const out: ViewReleaseView[] = [];
  for (const r of rows.sort((a, b) => b.asked_at.getTime() - a.asked_at.getTime())) {
    const latest = await latestItem(r.id);
    const at = latest ? await standingOfItem(latest.id) : { standing: "nothing_offered" as const, notes: [], goes_at: null };
    const served = (await releasedVersions(r.id)).find((v) => v.header !== null);
    out.push({
      view_id: r.view_id,
      title: r.title,
      label: r.label,
      page_url: pageUrl(r.id),
      api_url: apiUrl(r.id),
      releasing: r.ended_at === null,
      began_at: r.asked_at.toISOString(),
      ended_at: r.ended_at?.toISOString() ?? null,
      standing: at.standing,
      in_words: VIEW_STANDINGS[at.standing],
      notes: at.notes,
      goes_at: at.goes_at,
      offered_at: latest?.opened_at.toISOString() ?? null,
      serving: served?.header ? { schema_version: served.header.schema_version, revision: served.header.revision, released_at: served.released_at!.toISOString() } : null,
    });
  }
  return out;
}

/** The version of a view that is at its gate and undecided, for a decision. Called as the owner. */
export async function viewItemAtGate(viewId: string): Promise<{ item_id: string; standing: ViewStanding } | null> {
  const [live] = await rawQuery<{ id: string }>(`SELECT id FROM releases WHERE kind = 'view' AND subject_ref = $1 AND ended_at IS NULL AND NOT to_outside`, [viewId]);
  const latest = live ? await latestItem(live.id) : null;
  if (!latest || latest.stage !== "at_gate") return null;
  const { standing } = await standingOfItem(latest.id);
  return standing === "released" ? null : { item_id: latest.id, standing };
}

// ---- what anyone is shown ------------------------------------------------------------

interface ReleasedHeader {
  publisher: string;
  schema_version: number;
  schema_made_at: string;
  revision: number;
  written_at: string;
  fidelity: ArtifactFidelity;
  assessed_at: string;
  judged_by_model: string | null;
  release_began: string;
  made?: { policy?: { version: number | null; hash: string | null } };
}

interface VersionRow {
  id: string;
  opened_at: Date;
  released_at: Date | null;
  stage: string;
  root: string | null;
  fingerprint_format: string;
  released_under: Array<{ the_gate: string; in_words: string; set_on: string | null }> | null;
  header: ReleasedHeader | null;
}

/** Every version offered in a release, newest first, as the destination side records it. */
async function releasedVersions(releaseId: string): Promise<VersionRow[]> {
  const rows = await rawQuery<Omit<VersionRow, "header"> & { header: string | null }>(
    `SELECT id, opened_at, released_at, stage, root, fingerprint_format, released_under, header FROM received_pages WHERE release_id = $1 ORDER BY opened_at DESC, id`,
    [releaseId]
  );
  return rows.map((r) => ({ ...r, header: r.released_at && r.header ? (JSON.parse(r.header) as ReleasedHeader) : null }));
}

export interface ReleasedView {
  id: string;
  page_url: string;
  /** Null until a version has been released. */
  title: string | null;
  specification: string | null;
  /** Whose assessment this is. */
  publisher: string;
  note: string;
  schema_version: number | null;
  superseded: { by_version: number; current_version: number } | null;
  revision: number | null;
  written_at: string | null;
  /** The publisher's judgment of the view as an account of what its title names. */
  fidelity: ArtifactFidelity | null;
  assessed_at: string | null;
  assessment: string | null;
  gaps: string | null;
  released_at: string | null;
  data: Json;
  /** Whether later versions go on being offered at the publisher's gate, and since when. */
  release: { began_at: string; began: string | null; ended_at: string | null };
  /** Every version offered, newest first. */
  history: Array<{
    offered_at: string;
    outcome: "released" | "not_released" | "replaced";
    in_words: string;
    released_at: string | null;
    schema_version: number | null;
    revision: number | null;
    /** How the gate was set when it went: whether the Redactor or a person decided. */
    decided: Array<{ the_gate: string; in_words: string; set_on: string | null }>;
    /** Who let this version go: a person, the Redactor, or the gate's setting, where it was open. */
    let_go_by: "person" | "redactor" | "setting" | null;
    /** What was done to it at the gate besides, and by whom. */
    acts: Array<{ act: string; by: string; in_words: string; at: string }>;
    policy_version: number | null;
    fingerprint: { format: string; root: string } | null;
  }>;
}

const OUTCOMES = {
  released: "Released.",
  not_released: "Offered at the publisher's gate, and not released.",
  replaced: "A later version took its place at the publisher's gate before it was released.",
} as const;

/**
 * What was done to each version at the publisher's gate beyond consenting to
 * it, with who did it, and who let it go: the setting says what a gate does
 * as a rule, and a person may have decided otherwise.
 */
const ACT_WORDS: Record<string, string> = {
  restored: "put back a passage the Redactor had removed",
  held: "held a part of it, or the whole",
  lifted: "lifted a hold",
  delayed: "delayed it",
  referred: "asked a person to decide",
};
const ACTOR_WORDS: Record<string, string> = { person: "A person", redactor: "The Redactor", setting: "The gate's setting" };
interface VersionActs {
  person_let_it_go: boolean;
  acts: Array<{ act: string; by: string; in_words: string; at: string }>;
}
async function actsOn(itemIds: readonly string[]): Promise<Map<string, VersionActs>> {
  const rows = await rawQuery<{ page_id: string; act: string; by: string; at: Date }>(
    `SELECT page_id, act, by, min(at) AS at FROM release_acts WHERE page_id = ANY($1::uuid[]) GROUP BY page_id, act, by ORDER BY min(at), act`,
    [[...itemIds]]
  );
  const out = new Map<string, VersionActs>(itemIds.map((id) => [id, { person_let_it_go: false, acts: [] }]));
  for (const r of rows) {
    const v = out.get(r.page_id)!;
    if (r.by === "person" && ["consented", "restored", "lifted"].includes(r.act)) v.person_let_it_go = true;
    const words = ACT_WORDS[r.act];
    if (words) v.acts.push({ act: r.act, by: r.by, in_words: `${ACTOR_WORDS[r.by] ?? "The gate"} ${words}.`, at: r.at.toISOString() });
  }
  return out;
}

const note = (publisher: string): string =>
  `This view is the assessment of ${publisher}, which released it. A node whose judged_by is "publisher" carries that graph's judgment, ` +
  `as it stood when the version was released; one whose judged_by is "here" carries the judgment of the graph everyone here reads, as it is now.`;

const partsOf = (itemId: string) =>
  rawQuery<{ kind: string; text: string }>(`SELECT kind, text FROM received_parts WHERE page_id = $1 AND released_at IS NOT NULL ORDER BY position`, [itemId]);

const joined = (parts: ReadonlyArray<{ kind: string; text: string }>, kind: string): Json =>
  JSON.parse(parts.filter((p) => p.kind === kind).map((p) => p.text).join("\n")) as Json;

/** The release and the version asked for: the last released, or the last released with that schema version. Read at the label everyone reads. */
async function find(id: string, version?: number) {
  const [release] = await rawQuery<{ id: string; asked_at: Date; ended_at: Date | null }>(
    `SELECT id, asked_at, ended_at FROM received_releases WHERE id = $1 AND kind = 'view' AND NOT to_outside`,
    [id]
  );
  if (!release) return null;
  const versions = await releasedVersions(id);
  const served = versions.find((v) => v.header && (version === undefined || v.header.schema_version === version)) ?? null;
  if (version !== undefined && !served) return null;
  return { release, versions, served };
}

const asEveryoneReads = <T>(fn: () => Promise<T>): Promise<T> => runAtLabel(baseLabel(), "a released view, as everyone reads it", fn);

/** A released view, whole, or null where there is none with that id (or none released at that schema version). */
export async function getReleasedView(id: string, version?: number): Promise<ReleasedView | null> {
  return asEveryoneReads(async () => {
    const found = await find(id, version);
    if (!found) return null;
    const { release, versions, served } = found;
    const h = served?.header ?? null;
    const parts = served ? await partsOf(served.id) : [];
    const text = (kind: string) => parts.find((p) => p.kind === kind)?.text ?? null;
    const publisher = h?.publisher ?? "a private graph";
    const acts = await actsOn(versions.map((v) => v.id));
    const later = h ? versions.filter((v) => v.header && v.header.schema_version > h.schema_version).map((v) => v.header!.schema_version) : [];
    return {
      id,
      page_url: pageUrl(id),
      title: text("title"),
      specification: text("specification"),
      publisher,
      note: note(publisher),
      schema_version: h?.schema_version ?? null,
      superseded: later.length > 0 ? { by_version: Math.min(...later), current_version: Math.max(...later) } : null,
      revision: h?.revision ?? null,
      written_at: h?.written_at ?? null,
      fidelity: h?.fidelity ?? null,
      assessed_at: h?.assessed_at ?? null,
      assessment: text("judgment"),
      gaps: text("gaps"),
      released_at: served?.released_at?.toISOString() ?? null,
      data: served ? await filledIn(id, parts) : null,
      release: { began_at: release.asked_at.toISOString(), began: h?.release_began ?? null, ended_at: release.ended_at?.toISOString() ?? null },
      history: versions.map((v) => {
        const outcome = v.header ? "released" : v.stage === "overtaken" ? "replaced" : "not_released";
        return {
          offered_at: v.opened_at.toISOString(),
          outcome,
          in_words: OUTCOMES[outcome],
          released_at: v.released_at?.toISOString() ?? null,
          schema_version: v.header?.schema_version ?? null,
          revision: v.header?.revision ?? null,
          // The party's name would say the graph's key; whose gate it was is said by `publisher`.
          decided: v.header ? (v.released_under ?? []).map(({ the_gate, in_words, set_on }) => ({ the_gate, in_words, set_on })) : [],
          let_go_by: !v.header
            ? null
            : acts.get(v.id)!.person_let_it_go
              ? "person"
              : (v.released_under ?? []).some((u) => u.the_gate === "open")
                ? "setting"
                : "redactor",
          acts: acts.get(v.id)!.acts,
          policy_version: v.header?.made?.policy?.version ?? null,
          fingerprint: v.root ? { format: v.fingerprint_format, root: v.root } : null,
        };
      }),
    };
  });
}

/** The content with each node in it: the publisher's as its part gives it, any other as the reader's graph holds it now. */
async function filledIn(id: string, parts: ReadonlyArray<{ kind: string; text: string }>): Promise<Json> {
  const content = joined(parts, "content");
  const own = new Map(parts.filter((p) => p.kind === "node").map((p) => JSON.parse(p.text) as ReleasedNode).map((n) => [n.named, n]));
  const isNode = (v: JsonObject): string | null => (typeof v[NODE_REF_KEY] === "string" && Object.keys(v).length === 1 ? (v[NODE_REF_KEY] as string) : null);
  const theirs = new Set<string>();
  const look = (v: Json, each: (name: string) => Json): Json => {
    if (Array.isArray(v)) return v.map((x) => look(x, each));
    if (typeof v !== "object" || v === null) return v;
    const name = isNode(v);
    return name !== null ? each(name) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, look(x, each)]));
  };
  look(content, (name) => (own.has(name) || theirs.add(name), null));
  const now = await loadNodes(rawQuery, [...theirs]);
  return look(content, (name) => {
    const n = own.get(name);
    if (!n) return { ...now.get(name)!, judged_by: "here" } as unknown as Json;
    const { named: _named, ...node } = n;
    // A node everyone reads has its own page; one only the publisher holds is found here, in the view.
    return { ...node, url: ANY_UUID_WHOLE.test(node.id) ? `${base(loadConfig().publicWebBaseUrl)}/claims/${node.id}` : pageUrl(id) } as unknown as Json;
  });
}
const ANY_UUID_WHOLE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The JSON Schema a released view's `data` matches, or null where there is none. */
export async function getReleasedViewSchema(id: string, version?: number): Promise<JsonObject | null> {
  return asEveryoneReads(async () => {
    const found = await find(id, version);
    if (!found?.served) return null;
    const schema = servedSchema(joined(await partsOf(found.served.id), "schema") as JsonObject);
    const node = (schema.$defs as Record<string, JsonObject> | undefined)?.[NODE_DEF];
    if (node) {
      node.required = [...(node.required as string[]), "judged_by"];
      node.properties = {
        ...(node.properties as JsonObject),
        judged_by: { enum: Object.keys(JUDGED_BY), description: `Whose judgment it carries. ${Object.entries(JUDGED_BY).map(([k, v]) => `${k}: ${v}`).join("; ")}.` },
      };
    }
    return schema;
  });
}
