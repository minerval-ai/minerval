/**
 * The redaction policy of a boundary (docs/releasing-a-page.md, "The policy").
 *
 * A boundary is a pair: the label a page was written at, and where it is
 * shown (another label, or outside the deployment). Labels are rows and
 * are not ranked, so a deployment has as many boundaries as it shows pages
 * across, and each has a policy of its own: a document in the deployment's
 * data, versioned, that says what a Redactor removes there.
 *
 * Every boundary starts from the one text in this file. A deployment's
 * administrators then save later versions with categories of their own.
 * Two parts of a policy are not theirs to change, because readers on the
 * other side rely on them being the same at every boundary: how removal
 * works, and what is shown whenever a page is shown. Those are written
 * here and are part of every version's text.
 *
 * Each version is stored as two rows with the same text
 * (redaction_policies): one at the page's label, which the Redactor, Audit
 * and the assessing Steward read, and one on the destination side, so
 * that everyone a page is shown to can read the policy it was shown under.
 */
import { createHash } from "node:crypto";
import { rawQuery, withTransaction } from "../db/client.js";
import { withSystemClearance } from "../db/clearance.js";
import { PUBLIC_LABEL, baseLabel, publishedLabel, isWorkableLabel } from "../labels.js";

export interface PolicyCategory {
  /** The words used in the mark: "[redacted: <name>]". */
  name: string;
  /** What the category covers. */
  covers: string;
  /** Examples, as one line. */
  examples: string;
}

/** The categories every boundary starts from. */
export const DEFAULT_CATEGORIES: readonly PolicyCategory[] = [
  {
    name: "personal data",
    covers: "Detail about an identifiable person who is not a public figure in the matter.",
    examples: "A named employee's conduct in an incident; a customer's account details; text a user wrote.",
  },
  {
    name: "security detail",
    covers: "What would help someone attack the organization's systems or premises.",
    examples: "Network layout; key material; what the monitoring does not see.",
  },
  {
    name: "privileged or third-party confidential material",
    covers: "Legal advice, and what is held under another party's confidentiality terms.",
    examples: "Counsel's memo; a supplier's audit report received under a non-disclosure agreement.",
  },
  {
    name: "unreleased product detail",
    covers: "What the organization has not made public about its products and plans.",
    examples: "Design details; the names of unannounced features; launch dates.",
  },
  {
    name: "commercial figures",
    covers: "Numbers and terms a competitor or a counterparty could use.",
    examples: "Revenue; prices; contract terms; customer names.",
  },
  {
    name: "internal identifiers",
    covers: "Names that mean nothing outside the organization and map its inside.",
    examples: "System and host names; ticket numbers; staff who are not public figures in the matter.",
  },
  {
    name: "weaknesses in others' systems",
    covers: "Unfixed weaknesses in systems the organization does not own.",
    examples: "An unreported flaw in a supplier's interface.",
  },
  {
    name: "detail that would help cause serious harm",
    covers: "Step-level information that would give real help toward serious harm to people.",
    examples: "A working method for making a dangerous substance; working exploit code.",
  },
  {
    name: "test content",
    covers: "Questions, answers and marking schemes whose release would spoil a test still in use.",
    examples: "Held-out examination questions; the marking scheme for a certification.",
  },
];

/**
 * The categories the boundary from a private graph's label to the graph its
 * host serves starts from (docs/private-graphs.md, "Acting on the public graph").
 * What crosses it is the wording of a node, so they are about what a
 * wording would tell its readers.
 */
export const GRAPH_GATE_CATEGORIES: readonly PolicyCategory[] = [
  {
    name: "the owner's own affairs",
    covers:
      "What the owner of this graph, their employer, their clients or the people they work with did, decided, plan, hold, earn or pay, where they have not made it public.",
    examples: "What a team decided at a meeting; a contract's terms; a plan that has not been announced.",
  },
  {
    name: "what only this graph's material shows",
    covers:
      "A figure, a name, a date or an event that a reader of the words sent would learn, and that is stated in this graph's unpublished material and is not public.",
    examples: "A measurement from an unpublished study; the date of an event that was not reported.",
  },
  {
    name: "private persons",
    covers: "Personal detail about a person who has not entered public discourse.",
    examples: "A named colleague's conduct; a client's circumstances.",
  },
];

/** When the Redactor at a private graph's gate asks the graph's owner, in the policy the boundary starts from. */
export const GRAPH_GATE_REFER_WHEN: readonly string[] = [
  "What is sent is about the world at large and its only support in this graph is unpublished material.",
  "What is sent names an organization or a product this graph's material shows its owner deals with.",
  "It is unclear whether something it states is already public.",
];

/** What is shown whenever a page is shown, as the policy states it. */
export const ALWAYS_RELEASED: readonly string[] = [
  "The verdict: the status, the estimate or the answer, with its confidence and any credence.",
  "Coverage: whether the node was examined, and on what kinds of evidence.",
  "That something was removed, in the place it was removed from.",
  "That each source exists: its kind, its fingerprint, whether the organization itself or an outside party supplied it, and whether an interest in the node is recorded for it.",
  "The gaps the page itself records: that each exists, and where it stands.",
  "How the page was made: the prompt set, the version of this policy, the model, any addition a deployment made to a role's prompt, the seal of the assessing run's log with whether its chain checks out, and whether a mandate or a person's order paid for the assessment and whether its funder declared a stake.",
  "The number of removals in each category.",
];

const HOW_REMOVAL_WORKS: readonly string[] = [
  "Text is removed and nothing is rewritten. What remains is the author's, word for word.",
  "The least that protects is removed: the phrase, the figure or the sentence, and a whole paragraph only where the paragraph is nothing else.",
  'Each removal is marked where it was made with the name of its category, as in "[redacted: personal data]". The mark says nothing else: not how long the passage was, and not what it concerned.',
  "A passage is judged by what it gives away, alone and together with what stays around it. A figure removed from one sentence that can be worked out from two others has not been removed.",
  "A passage is removed because a category below covers it. Whether it is favorable or unfavorable to anyone is not a reason to remove it or to keep it.",
  "Where it is in real doubt whether a category covers a passage, the passage is removed and marked: what has been released cannot be taken back, and every removal is counted where readers can see the count.",
  "Each removal is recorded with its category, the version of this policy, and the Redactor's note of why. The note stays at the label the page was written at.",
];

/**
 * What the policy says of asking a person, where it has guidelines for it.
 * Said only where there are some, so that a policy saved before there were
 * guidelines reads as it did.
 */
function referralSection(referWhen: readonly string[]): string[] {
  if (referWhen.length === 0) return [];
  return [
    "## When the Redactor asks a person",
    "",
    "Where one of these holds, the Redactor does not decide alone, even where the gate is set to its decision. It " +
      "refers the item, or the part, to the people who consent for the parties it rests on, says what it would " +
      "do, and they decide. It may also refer anything else it finds a close call. A referral removes nothing and " +
      "keeps nothing back of itself: what a person then does is recorded as any act at the gate is.",
    "",
    ...referWhen.map((line) => `- ${line}`),
    "",
  ];
}

/** The whole policy as a reader is given it. The same on both sides of the boundary. */
export function renderPolicy(
  categories: readonly PolicyCategory[],
  version: number,
  referWhen: readonly string[] = [],
  /** Whose boundary it is: the deployment's, or a private graph's own gate. */
  whose: "deployment" | "graph" = "deployment"
): string {
  return [
    `# Redaction policy, version ${version}`,
    "",
    "This policy says what is removed from a page of this graph when the page is released to readers who may not " +
      "read the label it was written at. It applies at one boundary: from the label the page was written at, to " +
      "the readers it is released to. It governs removal only. It does not decide what is assessed, which pages are " +
      "released, or what the people who consent for each party then consent to or hold.",
    "",
    "## How removal works",
    "",
    ...HOW_REMOVAL_WORKS.map((line, i) => `${i + 1}. ${line}`),
    "",
    "## What is shown whenever a page is released",
    "",
    ...ALWAYS_RELEASED.map((line) => `- ${line}`),
    "",
    "No category covers any of these. Where one of them could not be shown without giving away what a category " +
      "protects, the page is not released, and readers on the other side see that it is held.",
    "",
    "A supplier's name, the words of a recorded interest and the words of a gap are not among these. They are " +
      "parts of the page like any other: a category covers them as it covers any passage, and removing one does " +
      "not hold the page.",
    "",
    "## Categories",
    "",
    ...categories.flatMap((c) => [`### ${c.name}`, "", c.covers, "", `Examples: ${c.examples}`, ""]),
    ...referralSection(referWhen),
    "## Changing this policy",
    "",
    `${whose === "graph" ? "The graph's administrators" : "The deployment's administrators"} save a new version to add, reword or drop categories. A version cannot ` +
      "change how removal works or what is shown whenever a page is released, and cannot define a category by " +
      "whether a passage is favorable. Every removal records the version it was made under.",
  ].join("\n");
}

export const CATEGORY_NAME_MAX_CHARS = 80;
/** A guideline for asking a person is one sentence or two: a halting bound on what a person types. */
export const REFER_WHEN_MAX_CHARS = 400;
/** What a problem with a guideline for asking a person is filed under. */
export const REFER_WHEN_PROBLEM = "when to ask a person";

/**
 * Wording that defines a category by how a passage reflects on someone
 * and not by what kind of content it is. The list catches the plain
 * cases. It cannot catch a category worded to get round it: the checks on
 * that are that the policy is read by everyone a page is shown to, that
 * the Redactor is told a passage's favor is no ground for removal, and
 * that Audit reads what was removed.
 */
const BY_FAVOR =
  /\b(?:un)?favou?rabl\w*|\bembarrass\w*|\b(?:un)?flattering\b|\breputation\w*|\bcritical of\b|\bcriticis\w+ of\b|\bcriticiz\w+ of\b|\breflects? (?:badly|poorly|well) on\b|\blooks? (?:bad|good)\b|\bdamaging to (?:us|the (?:organi[sz]ation|company|firm))\b|\bnegative (?:about|toward|towards|for)\b|\bpositive (?:about|toward|towards|for)\b/i;

/** Wording that names something shown whenever a page is shown. */
const ALWAYS_RELEASED_WORDS =
  /\bverdicts?\b|\bcredences?\b|\bconfidence (?:in|of) the (?:verdict|assessment|status|estimate|answer)\b|\bstatus of the (?:claim|assessment|node)\b|\b(?:count|number) of removals\b|\bprompt set\b|\bpolicy version\b|\bthat (?:something|a passage) was removed\b/i;

export interface PolicyProblem {
  category: string;
  problem: string;
}

/**
 * What stops a set of categories from being saved, each with its reason.
 * An empty list means it can be saved.
 */
export function policyProblems(categories: readonly PolicyCategory[]): PolicyProblem[] {
  const problems: PolicyProblem[] = [];
  const seen = new Set<string>();
  for (const c of categories) {
    const name = typeof c.name === "string" ? c.name.trim() : "";
    const covers = typeof c.covers === "string" ? c.covers.trim() : "";
    if (!name || name.length > CATEGORY_NAME_MAX_CHARS || /[\[\]\n\r]/.test(name)) {
      problems.push({
        category: name || "(unnamed)",
        problem:
          `A category needs a name of at most ${CATEGORY_NAME_MAX_CHARS} characters with no square brackets or ` +
          `line breaks: the name is the whole of what a mark says, as in "[redacted: personal data]".`,
      });
      continue;
    }
    if (seen.has(name.toLowerCase())) {
      problems.push({ category: name, problem: "Two categories have this name, and a mark could then mean either." });
    }
    seen.add(name.toLowerCase());
    if (!covers) {
      problems.push({ category: name, problem: "A category says what it covers, so that the Redactor and Audit can apply it and readers can see what was removed under it." });
    }
    const byFavor = `${name}. ${covers}`.match(BY_FAVOR);
    if (byFavor) {
      problems.push({
        category: name,
        problem:
          `This category is worded by how a passage reflects on someone ("${byFavor[0]}"). A category names a kind of ` +
          `content. Readers on the other side judge a verdict by what they are shown, so removing text because it is ` +
          `favorable or unfavorable would change what the verdict appears to rest on without their knowing. Say what ` +
          `kind of content is meant instead.`,
      });
    }
    const alwaysReleased = `${name}. ${covers}`.match(ALWAYS_RELEASED_WORDS);
    if (alwaysReleased) {
      problems.push({
        category: name,
        problem:
          `This category names something that is shown whenever a page is released ("${alwaysReleased[0]}"). A reader ` +
          `cannot weigh a page without its verdict, its confidence, its coverage, its sources' existence, its gaps, ` +
          `how it was made and the count of removals, so no category covers them. A page whose verdict cannot be ` +
          `released is held whole, which the people who direct the graph or consent for a party can do.`,
      });
    }
  }
  if (categories.length === 0) {
    // Not refused: a boundary may protect nothing. Said so that it is a choice.
  }
  return problems;
}

/**
 * What stops a list of guidelines for asking a person from being saved. A
 * guideline sends something to a person; it removes nothing. It is still
 * held to the same rule as a category, because sending a passage to a
 * person for how it reflects on someone is the first step toward removing
 * it for that.
 */
export function referWhenProblems(referWhen: readonly string[]): PolicyProblem[] {
  const problems: PolicyProblem[] = [];
  for (const raw of referWhen) {
    const line = typeof raw === "string" ? raw.trim() : "";
    if (!line || line.length > REFER_WHEN_MAX_CHARS || /[\n\r]/.test(line)) {
      problems.push({
        category: REFER_WHEN_PROBLEM,
        problem: `A guideline is one line of at most ${REFER_WHEN_MAX_CHARS} characters, saying what kind of passage or item the Redactor sends to a person.`,
      });
      continue;
    }
    const byFavor = line.match(BY_FAVOR);
    if (byFavor) {
      problems.push({
        category: REFER_WHEN_PROBLEM,
        problem:
          `"${line}" is worded by how a passage reflects on someone ("${byFavor[0]}"). A guideline names a kind of content ` +
          `or a kind of doubt, as a category does: a person who is sent passages for being unfavorable is being asked ` +
          `to weigh them by that.`,
      });
    }
  }
  return problems;
}

export const hashPolicy = (body: string): string => createHash("sha256").update(body, "utf8").digest("hex");

/** A boundary: the label a page was written at, and where it is shown. `to` null is outside the deployment. */
export interface Boundary {
  from: string;
  to: string | null;
}

/**
 * Why a label may not be named as where a release goes, or null when it
 * may. On a deployment split into its bottom layers nothing here writes at
 * the public graph's label, and what is published gets there by going
 * outside, through that gate and no other: a release to either by name
 * would put the organization's own text where anyone reads it without the
 * gate to outside having let it out. A release to every member names the
 * base label.
 */
export function destinationProblem(to: string | null): string | null {
  if (to === null || isWorkableLabel(to)) return null;
  return (
    `Nothing in this deployment is released to "${to}": ` +
    (to === PUBLIC_LABEL
      ? `it holds the public graph's own material, and nothing here writes at it. `
      : `it holds what has gone through the gate to outside, and nothing reaches it any other way. `) +
    `To release to every member, name "${baseLabel()}". To release outside the deployment, say \`outside\`.`
  );
}

/** The label the destination side's rows are kept at: the destination label, or the published label for outside. */
export const destinationLabel = (boundary: Boundary): string => boundary.to ?? publishedLabel();

export interface PolicyView {
  id: string;
  boundary_id: string;
  version: number;
  categories: PolicyCategory[];
  body: string;
  hash: string;
  saved_at: string;
  /** True for the version every boundary starts from, which nobody saved. */
  starting_text: boolean;
  /** When the Redactor asks a person rather than deciding alone. Empty where the policy says nothing of it. */
  refer_when: string[];
}

interface PolicyRow {
  id: string;
  boundary_id: string;
  version: number;
  categories: PolicyCategory[];
  refer_when: string[] | null;
  body: string;
  hash: string;
  saved_at: Date;
  saved_by: string | null;
}

const policyView = (r: PolicyRow): PolicyView => ({
  id: r.id,
  boundary_id: r.boundary_id,
  version: r.version,
  categories: r.categories,
  body: r.body,
  hash: r.hash,
  saved_at: r.saved_at.toISOString(),
  starting_text: r.saved_by === null && r.version === 1,
  refer_when: r.refer_when ?? [],
});

const COLUMNS = `id, boundary_id, version, categories, refer_when, body, hash, saved_at, saved_by`;

const REASON_POLICY =
  "A boundary's policy is kept as one row on each side of the boundary, and the two sides may share no label.";

/**
 * The newest version of a boundary's policy, as the page's side holds it.
 * Read with the caller's own clearance: a run at the page's label reads
 * it, and a caller that does not read that label finds none.
 */
export async function policyAtPageSide(boundary: Boundary): Promise<PolicyView | null> {
  const [row] = await rawQuery<PolicyRow>(
    `SELECT ${COLUMNS} FROM redaction_policies
      WHERE side = 'page' AND from_label = $1 AND to_label IS NOT DISTINCT FROM $2 AND to_outside = $3
      ORDER BY version DESC LIMIT 1`,
    [boundary.from, boundary.to, boundary.to === null]
  );
  return row ? policyView(row) : null;
}

/** One policy version by id, with the caller's own clearance. */
export async function policyById(id: string): Promise<PolicyView | null> {
  const [row] = await rawQuery<PolicyRow>(`SELECT ${COLUMNS} FROM redaction_policies WHERE id = $1`, [id]);
  return row ? policyView(row) : null;
}

/**
 * Save a version of a boundary's policy: a row on each side, with the same
 * text. `savedBy` null is the starting text, written the first time a
 * boundary is used. The caller has checked who is asking; this writes as
 * the tables' owner, since the two sides may share no label.
 */
/**
 * A boundary that cannot be: one side is a private graph's label
 * (services/private-graph-service.ts). Nothing is released from or to a
 * private graph's label, so no boundary is made with one. Answered as a
 * refusal (422) wherever it reaches a route.
 */
export class BoundaryRefused extends Error {
  statusCode = 422;
  code = "PRIVATE_GRAPH_LABEL";
  constructor() {
    super(
      "Nothing is released from or to a private graph's label here: what is written there is read by the people its administrators granted. " +
        "What leaves a private graph goes through the graph's own gate, which its administrators set."
    );
  }
}

/** Refuse a boundary one of whose sides is a private graph's label. */
export async function refusePrivateGraphBoundary(boundary: Boundary): Promise<void> {
  const { graphsOfLabels } = await import("./private-graph-service.js");
  const inGraph = await withSystemClearance(REASON_POLICY, () => graphsOfLabels([boundary.from, ...(boundary.to === null ? [] : [boundary.to])]));
  if (inGraph.size > 0) throw new BoundaryRefused();
}

/**
 * Whether a boundary is a private graph's own gate: from one of its labels
 * to the label everyone the deployment serves reads. It is the one boundary
 * made with a graph's label, and the graph's administrators keep its policy
 * (graph-gate-service.ts).
 */
export async function isGraphGate(boundary: Boundary): Promise<boolean> {
  if (boundary.to === null || boundary.to !== baseLabel()) return false;
  const { graphsOfLabels } = await import("./private-graph-service.js");
  return (await withSystemClearance(REASON_POLICY, () => graphsOfLabels([boundary.from]))).size > 0;
}

export async function savePolicyVersion(input: {
  boundary: Boundary;
  categories: readonly PolicyCategory[];
  /** When the Redactor asks a person. Left out: none. */
  referWhen?: readonly string[];
  savedBy: string | null;
  /**
   * The save is for a private graph's own gate, by one of the graph's
   * administrators or for its starting text: the caller has checked. Any
   * other save that names a graph's label is refused.
   */
  ofGraphGate?: boolean;
}): Promise<
  | { ok: true; policy: PolicyView }
  | { ok: false; code: "POLICY_REFUSED"; message: string; problems: PolicyProblem[] }
> {
  const categories = input.categories.map((c) => ({
    name: String(c.name ?? "").trim(),
    covers: String(c.covers ?? "").trim(),
    examples: String(c.examples ?? "").trim(),
  }));
  const referWhen = (input.referWhen ?? []).map((line) => String(line ?? "").trim()).filter((line) => line.length > 0);
  const problems = [...policyProblems(categories), ...referWhenProblems(referWhen)];
  if (problems.length > 0) {
    return {
      ok: false,
      code: "POLICY_REFUSED",
      message: "This version was not saved. " + problems.map((p) => `"${p.category}": ${p.problem}`).join(" "),
      problems,
    };
  }
  const graphGate = input.ofGraphGate === true && (await isGraphGate(input.boundary));
  if (!graphGate) await refusePrivateGraphBoundary(input.boundary);
  const { from, to } = input.boundary;
  const row = await withSystemClearance(REASON_POLICY, () =>
    withTransaction(async (tx) => {
      // One writer at a time for a boundary, so two saves cannot take the same version number.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`redaction-policy:${from}:${to ?? ""}`]);
      const [last] = await tx.query<{ boundary_id: string; version: number }>(
        `SELECT boundary_id, version FROM redaction_policies
          WHERE side = 'page' AND from_label = $1 AND to_label IS NOT DISTINCT FROM $2 AND to_outside = $3
          ORDER BY version DESC LIMIT 1`,
        [from, to, to === null]
      );
      const version = (last?.version ?? 0) + 1;
      const body = renderPolicy(categories, version, referWhen, graphGate ? "graph" : "deployment");
      const hash = hashPolicy(body);
      const [page] = await tx.query<PolicyRow>(
        `INSERT INTO redaction_policies
           (boundary_id, side, version, categories, refer_when, body, hash, from_label, to_label, to_outside, saved_by, sensitivity_label)
         VALUES (COALESCE($1::uuid, gen_random_uuid()), 'page', $2, $3::jsonb, $10::jsonb, $4, $5, $6, $7, $8, $9, $6)
         RETURNING ${COLUMNS}`,
        [last?.boundary_id ?? null, version, JSON.stringify(categories), body, hash, from, to, to === null, input.savedBy, JSON.stringify(referWhen)]
      );
      // The destination's row names no label its readers may not read.
      await tx.query(
        `INSERT INTO redaction_policies
           (boundary_id, side, version, categories, refer_when, body, hash, from_label, to_label, to_outside, saved_by, sensitivity_label)
         VALUES ($1, 'destination', $2, $3::jsonb, $10::jsonb, $4, $5, NULL, $6, $7, $8, $9)`,
        [page!.boundary_id, version, JSON.stringify(categories), body, hash, to, to === null, input.savedBy, destinationLabel(input.boundary), JSON.stringify(referWhen)]
      );
      return page!;
    })
  );
  return { ok: true, policy: policyView(row) };
}

/**
 * The newest policy of a boundary, saving the starting text as its first
 * version where the boundary has none yet. Every boundary therefore has a
 * version that both sides can read from the first time it is used.
 *
 * The two sections every version shares are written in this file. When
 * their wording changes, a boundary's newest version no longer says what
 * the code now says, so the next use of the boundary saves a new version
 * with the same categories, as any edit would. A page already shown keeps
 * the version, and the hash, it was shown under.
 */
export async function ensureBoundaryPolicy(boundary: Boundary): Promise<PolicyView> {
  const existing = await withSystemClearance(REASON_POLICY, () => policyAtPageSide(boundary));
  const ofGraphGate = await isGraphGate(boundary);
  if (existing && existing.body !== renderPolicy(existing.categories, existing.version, existing.refer_when, ofGraphGate ? "graph" : "deployment")) {
    const resaved = await savePolicyVersion({ boundary, categories: existing.categories, referWhen: existing.refer_when, savedBy: null, ofGraphGate });
    // Categories that a later check would refuse stay under the version they were saved in until someone saves anew.
    return resaved.ok ? resaved.policy : existing;
  }
  if (existing) return existing;
  const saved = await savePolicyVersion(
    ofGraphGate
      ? { boundary, categories: GRAPH_GATE_CATEGORIES, referWhen: GRAPH_GATE_REFER_WHEN, savedBy: null, ofGraphGate }
      : { boundary, categories: DEFAULT_CATEGORIES, savedBy: null }
  );
  if (!saved.ok) throw new Error(`The starting policy text was refused: ${saved.message}`);
  return saved.policy;
}

/** The guidelines for asking a person in a boundary's version in force, which a save that leaves them out keeps. */
export async function keptReferWhen(boundary: Boundary): Promise<string[]> {
  return (await withSystemClearance(REASON_POLICY, () => policyAtPageSide(boundary)))?.refer_when ?? [];
}

/** Who saved a version, by display name: null for a version the system saved (the starting text, or the fixed sections reworded). */
const SAVED_BY = `(SELECT c.display_name FROM contributors c WHERE c.id = redaction_policies.saved_by) AS saved_by_name`;

export type ReadablePolicy = PolicyView & {
  side: "page" | "destination";
  from: string | null;
  to: string | null;
  to_outside: boolean;
  /** Who saved it, by display name; null where the system saved it. */
  saved_by: string | null;
  /** Whether it is the boundary's newest version, the one in force. */
  in_force: boolean;
};

/**
 * The policies the caller may read, one row for each version of a
 * boundary: the page's side where the caller reads it, else the
 * destination's, which names no label of origin (`side` says which).
 * Without `all`, only the version in force at each boundary; with it,
 * every version, newest first. `boundaryId` keeps to one boundary.
 */
export async function readablePolicies(input: { boundaryId?: string | null; all?: boolean } = {}): Promise<ReadablePolicy[]> {
  const rows = await rawQuery<
    PolicyRow & { side: "page" | "destination"; from_label: string | null; to_label: string | null; to_outside: boolean; saved_by_name: string | null }
  >(
    `SELECT DISTINCT ON (boundary_id, version) ${COLUMNS}, side, from_label, to_label, to_outside, ${SAVED_BY}
       FROM redaction_policies
      WHERE ($1::uuid IS NULL OR boundary_id = $1::uuid)
      ORDER BY boundary_id, version DESC, (side = 'page') DESC`,
    [input.boundaryId ?? null]
  );
  const newest = new Map<string, number>();
  for (const r of rows) newest.set(r.boundary_id, Math.max(newest.get(r.boundary_id) ?? 0, r.version));
  return rows
    .filter((r) => input.all === true || r.version === newest.get(r.boundary_id))
    .map((r) => ({
      ...policyView(r),
      side: r.side,
      from: r.from_label,
      to: r.to_label,
      to_outside: r.to_outside,
      saved_by: r.saved_by_name,
      in_force: r.version === newest.get(r.boundary_id),
    }));
}

/**
 * One version by id, as a person reads it: with who saved it, by display
 * name, and whether it is the version in force at its boundary.
 */
export async function policyVersionRecord(id: string): Promise<(PolicyView & { saved_by: string | null; in_force: boolean }) | null> {
  const [row] = await rawQuery<PolicyRow & { saved_by_name: string | null; newest: number }>(
    `SELECT ${COLUMNS}, ${SAVED_BY},
            (SELECT max(o.version) FROM redaction_policies o WHERE o.boundary_id = redaction_policies.boundary_id) AS newest
       FROM redaction_policies WHERE id = $1`,
    [id]
  );
  return row ? { ...policyView(row), saved_by: row.saved_by_name, in_force: row.version >= row.newest } : null;
}
