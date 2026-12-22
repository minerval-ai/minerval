/**
 * The Lookout run — a mandate's standing watch, woken by a trigger.
 *
 * A Lookout is the agent with the narrowest question: has anything
 * happened, in the scope its brief describes, that warrants work on the
 * graph? Its Grantmaker wrote the brief (scope in words, where to look,
 * what to look out for), chose its triggers (a heartbeat, the retraction
 * poller, the graph feed, a manual poke) and may have put a budget in its
 * charge with guidance on spending it (lookout-budget-service.ts). That
 * budget pays for each run (`lookout_run`) and for whatever the run buys;
 * a lookout whose budget cannot pay for a run pauses until it can
 * (fundLookoutRuns), and the engine executor runs this agent with the
 * affordances a watcher needs —
 *
 *  - its brief, its own durable workspace, and the inputs queued for it;
 *  - the graph reads (search, open, walk down, walk up) and a scope survey;
 *  - the retraction record (Crossref: check_doi, recent_retractions) and
 *    the sources behind the claims in scope;
 *  - the open web (web_search, and read_page for one page in full);
 *  - its feeds (#305): an inbox of new items from the RSS/Atom feeds it
 *    follows, read at whatever depth it judges right (read_item), triaged
 *    many at a time (triage_items), and its own feeds' wake rules
 *    (set_feed_rule); read_listing for an archive or index;
 *  - the graph feed: what changed in its territory since its last run, and
 *    query_sql over the public views;
 *  - where the deployment is connected to an organization's systems and
 *    the lookout's label reads a connection's: that connection's reading
 *    tools, the ones its administrator picked, under the limits every run
 *    is told (tools/connection-tools.ts). Nothing else tells the graph that
 *    data behind a connection changed. It keeps no reading as a source;
 *  - ways to pass on what it finds without paying for it:
 *    flag_reassessment (a pass) and propose_ingest (a source), raised to
 *    whoever posted it with the budget it suggests; notify_steward (a note
 *    to any node's Steward); leave_note (for its poster);
 *  - ways to pay for work from its run's budget, as every agent with a
 *    budget does (spend-tools.ts): commission (passes, research, ingests,
 *    curation, sessions, the work on a request), notify_steward with a
 *    budget, and petition_mandate to ask the mandate behind its money for
 *    more;
 *  - note_finding and search_findings, and get_research_run to read the
 *    research it commissioned;
 *  - the instance tools (record_claim_instance, record_question_instance,
 *    record_argument_instance, instance-tools.ts), to record where a
 *    source it read states a node. What it records is not yet reviewed by
 *    the node's Steward, who is told (§VII.4; instance-review-service.ts).
 *
 * What it cannot do is the point: it writes no assessment and sets no
 * importance. Its flags are recorded so its precision can be read
 * (lookout-service.ts).
 *
 * A node's Steward may post a lookout too. It runs the same way, feeds
 * included, with these differences, each said in its briefing and tools.
 * Its budget comes from the node's fund. What it passes on goes to its
 * Steward's inbox, not to
 * program officers. It is the node's, not a mandate's, so §VI.3's "a
 * mandate's agents ... write nothing to the graph directly" and §VII.3's "A
 * mandate's agents do not file requests directly" do not bind it: it has
 * propose_node and file_request, which a mandate's lookout does not, and it
 * notes findings of its own where a mandate's only cites records. It has no
 * paid contribution review, which a mandate's escrow pays for (§VI.3); a
 * node's lookout records what a contribution would carry directly.
 *
 * Not offered: the session tools (wait_for_answers), since a lookout run
 * has no session to pause and resume in, so what it asks for returns to
 * whoever posted it or to the node it bears on.
 */
import { keepGrantmakingPromise } from "../private-grantmaking.js";
import { RUN_TURN_GUARD, runBudgetSentence } from "../prompts/turn-budget.js";
import type Anthropic from "@anthropic-ai/sdk";
type Tool = Anthropic.Tool;
import { toolUseLoop } from "../client.js";
import { GRAPH_CHANGE_KINDS, listGraphChanges, messageStandings } from "../../services/graph-change-service.js";
import { getSqlToolDefinition, executeSqlTool } from "../tools/sql-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeSessionFilesTool, getSessionFilesToolDefinition } from "../tools/session-files-tool.js";

/** How many change-stream entries one run reads; the rest wait for the next. */
const GRAPH_FEED_PER_RUN = 60;
import { rawQuery } from "../../db/client.js";
import { loadConfig } from "../../config.js";
import { STANDING_ORDER_RETRY_MINUTES } from "../../services/standing-order-service.js";
import { createWebSearch, WEB_SEARCH_TOOL_NAME } from "../tools/web-search-tool.js";
import { withAgent, withSkills } from "../usage-context.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { createGrantContributionTools } from "../tools/grant-contribution-tools.js";
import { getLookoutSystemPromptBlocks } from "../prompts/lookout.js";
import { listSkills } from "../prompts/skills.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import { executeSkillTool, getActiveSkillToolDefinitions, isSkillTool } from "../tools/skill-tools.js";
import {
  executeGraphReadTool,
  getGraphReadToolDefinitions,
} from "../tools/graph-read-tools.js";
import { DOCUMENT_MAX_DOWNLOAD_MB } from "../../services/url-guard.js";
import { createMandateTools } from "../tools/mandate-tools.js";
import { connectionsHeading, createConnectionTools } from "../tools/connection-tools.js";
import {
  consumeLookoutEvents,
  countPendingLookoutEvents,
  flagIngest,
  flagNote,
  flagReassessment,
  listLookoutFlags,
  lookoutFeedSummaries,
  pendingLookoutEvents,
  updateLookoutWorkspace,
  LOOKOUT_BOUNDS,
  type LookoutEventRow,
  LOOKOUT_COLUMNS,
  type LookoutRow,
} from "../../services/lookout-service.js";
import { createLookoutFeedTools, executeReadListing, getReadListingToolDefinition } from "../tools/feed-tools.js";
import { giveBackFromRun, lookoutBudgetSentence, lookoutBudgetState } from "../../services/lookout-budget-service.js";
import { debitRunBudget, runBudgetLeft } from "../run-funding.js";
import { executeSpendTool, getSpendToolDefinitions } from "../tools/spend-tools.js";
import { executeNotifySteward, getNotifyStewardToolDefinition } from "../tools/notify-steward.js";
import { executeNodeProposalTool, getNodeProposalToolDefinition } from "../tools/node-proposal-tools.js";
import { executeKindTool, getRequestToolDefinitions } from "../tools/kind-tools.js";
import { executeInstanceTool, getInstanceToolDefinitions } from "../tools/instance-tools.js";
import { createFindingTools } from "../tools/finding-tools.js";
import { createResearchTools } from "../tools/research-tools.js";
import { getUsageContext } from "../usage-context.js";
import {
  checkDoi,
  claimsRestingOnSources,
  recentRetractionsPage,
  scopeSources,
} from "../../services/source-watch-service.js";

/** Events read per run; the rest wait for the next run, and the briefing says how many. */
const EVENTS_PER_RUN = 50;
/** Recent flags shown in the briefing, with the total beside them. */
const RECENT_FLAGS_SHOWN = 20;
/** How much of the Steward's answer to a flag the briefing carries; the whole is on the node's record. */
const FLAG_ANSWER_CHARS = 300;
/**
 * Queued inputs are shown in full in the briefing up to about this many
 * characters; past it the rest are listed one line each and read_event
 * reads any of them in full (#685). Nothing is withheld: this only keeps a
 * burst of large events from filling the briefing before the brief is read.
 */
const EVENTS_FULL_CHARS = 40_000;

const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

/**
 * One queued input as text, every field shown (#685). A retraction event
 * lists the claims that assert the source and, one per line, the claims
 * that rest on it through recorded provenance; it used to be a JSON string
 * cut at 1,500 characters, which on any well-cited source dropped the
 * second list entirely.
 */
export function renderLookoutEvent(e: LookoutEventRow): string {
  const when = new Date(e.created_at).toISOString().slice(0, 16);
  const head = `- [${e.kind}] ${when} (event ${e.id})`;
  const p = e.payload ?? {};
  if (e.kind === "retraction") {
    const claimIds = Array.isArray(p.claim_ids) ? p.claim_ids.map(str) : [];
    const resting = Array.isArray(p.resting_claims)
      ? (p.resting_claims as Array<Record<string, unknown>>)
      : [];
    const lines = [
      `${head}: ${str(p.notice_type) || "retraction"} notice` +
        (p.notice_doi ? ` ${str(p.notice_doi)}` : "") +
        (p.notice_title ? ` "${str(p.notice_title)}"` : "") +
        (p.notice_source ? ` (${str(p.notice_source)})` : ""),
      `  against DOI ${str(p.doi)}: source ${str(p.source_id)} "${str(p.source_title)}" ${str(p.source_url)}`,
      `  claims asserting it (${claimIds.length}): ${claimIds.join(", ") || "none"}`,
      `  claims resting on it through provenance (${resting.length}):` + (resting.length ? "" : " none"),
      ...resting.map(
        (r) =>
          `    - ${str(r.claim_id)} via ${str(r.via)}` +
          (r.relation_type ? ` (${str(r.relation_type)})` : "") +
          ` through source ${str(r.through_source_id)} "${str(r.through_source_title)}"`
      ),
    ];
    if (p.note) lines.push(`  ${str(p.note)}`);
    return lines.join("\n");
  }
  if (e.kind === "manual" && typeof p.note === "string") {
    return `${head} from ${str(p.from) || "your Grantmaker"}: ${p.note}`;
  }
  return `${head}: ${JSON.stringify(p)}`;
}

/** One line for an event the briefing does not show in full. */
function summarizeLookoutEvent(e: LookoutEventRow): string {
  const when = new Date(e.created_at).toISOString().slice(0, 16);
  const p = e.payload ?? {};
  const what =
    e.kind === "retraction"
      ? `${str(p.notice_type) || "retraction"} against "${str(p.source_title)}" ` +
        `(${Array.isArray(p.claim_ids) ? p.claim_ids.length : 0} asserting, ` +
        `${Array.isArray(p.resting_claims) ? p.resting_claims.length : 0} resting)`
      : e.kind;
  return `- [${e.kind}] ${when} (event ${e.id}): ${what}`;
}

export interface LookoutRunResult {
  note: string;
  flagsRaised: number;
  ingestsProposed: number;
  notesLeft: number;
  eventsConsumed: number;
}


export function runLookout(
  input: Parameters<typeof runLookoutImpl>[0]
): ReturnType<typeof runLookoutImpl> {
  return withAgent("lookout", () => runLookoutImpl(input));
}

async function runLookoutImpl(input: {
  lookoutId: string;
  model?: string;
}): Promise<LookoutRunResult> {
  const config = loadConfig();
  const [lookout] = await rawQuery<
    LookoutRow & {
      grant_skills: string[] | null;
      mandate_title: string | null;
      mandate_objective: string | null;
      owner_active: boolean;
      node_text: string | null;
      node_kind: string | null;
    }
  >(
    `SELECT ${LOOKOUT_COLUMNS.map((c) => `l.${c}`).join(", ")},
            g.skills AS grant_skills,
            COALESCE(g.status = 'active', n.state = 'active', false) AS owner_active,
            COALESCE(g.mandate->>'title', g.name) AS mandate_title,
            g.mandate->>'objective' AS mandate_objective,
            n.text AS node_text, n.kind AS node_kind
       FROM lookouts l
       LEFT JOIN grants g ON g.id = l.grant_id
       LEFT JOIN claims n ON n.id = l.node_id
      WHERE l.id = $1`,
    [input.lookoutId]
  );
  if (!lookout || lookout.status !== "active" || !lookout.owner_active) {
    throw new Error(`lookout ${input.lookoutId} not found, not active, or whoever posted it is not active`);
  }
  // A node's lookout or a mandate's: who it answers to.
  const grantId = lookout.grant_id;
  // A mandate made before grantmaking was public keeps its promise
  // (private-grantmaking.ts); any other lookout's run is public.
  await keepGrantmakingPromise({ grantId });
  const stewardNode = grantId ? null : lookout.node_id;

  // Skills load on demand; the mandate's skills point the lookout to the
  // ones its watch may need, as they do the review pass.
  const skillLoader = createSkillLoadTools("lookout", { names: lookout.grant_skills ?? [] });
  // The tools a skill declares for this role: cost_sheet, which flag_reassessment
  // and propose_ingest send it to before it sets a budget.
  const skillTools = getActiveSkillToolDefinitions(listSkills(), "lookout");
  const system = getLookoutSystemPromptBlocks();

  // Model: the lookout's own pin, else LOOKOUT_MODEL. Web search comes
  // with either (tools/web-search-tool.ts).
  const model = input.model ?? lookout.model ?? config.lookoutModel;
  const webSearch = createWebSearch(model);

  const events = await pendingLookoutEvents(lookout.id, EVENTS_PER_RUN);
  const pendingEvents =
    events.length < EVENTS_PER_RUN ? events.length : await countPendingLookoutEvents(lookout.id);
  const recentFlags = await listLookoutFlags(lookout.id, { limit: RECENT_FLAGS_SHOWN });
  const reportTools = createReportTools({ model });
  const candidateTools = createCandidateTools();
  const feeds = await lookoutFeedSummaries(lookout.id);
  // The graph feed: what changed in the lookout's territory since it last
  // read the change stream, every kind (graph-change-service.ts).
  const graphFeed = (lookout.triggers ?? []).includes("graph")
    ? await listGraphChanges({
        after: lookout.changes_cursor,
        since: lookout.changes_cursor ? null : lookout.last_run_at ?? new Date(Date.now() - 86_400_000),
        scope: { under: lookout.territory_claim_ids ?? [], tagIds: lookout.territory_tag_ids ?? [] },
        kinds: [...GRAPH_CHANGE_KINDS],
        materialOnly: true,
        limit: GRAPH_FEED_PER_RUN,
      })
    : null;
  // A message that arrived is shown with where it stands now (#1391): whether
  // a pass has read and answered it, and whether the node's judgment in force
  // came before or after it, so a point already taken in is not raised again.
  const standings = graphFeed
    ? await messageStandings(graphFeed.changes.filter((c) => c.kind === "message_arrived").map((c) => c.change_id))
    : new Map<string, string>();
  const graphFeedText = graphFeed
    ? graphFeed.changes.length === 0
      ? "(nothing new in your territory)"
      : graphFeed.changes
          .map(
            (c, i) =>
              `[c${i + 1}] ${c.kind} · ${c.claim_id} ("${c.claim_text.slice(0, 100)}") · ${c.at.slice(0, 16).replace("T", " ")}` +
              (c.summary ? ` · ${c.summary}` : c.status ? ` · ${c.prev_status ? `${c.prev_status} → ` : ""}${c.status}` : "") +
              (standings.has(c.change_id) ? ` · ${standings.get(c.change_id)}` : "")
          )
          .join("\n") +
        (graphFeed.has_more ? `\n(more changes wait; the next run reads on from the last one here)` : "")
    : "";
  // What bounds a run is its metered cost against the budget its action
  // carries; the turn cap only halts a loop that has stopped spending.
  const maxIterations = RUN_TURN_GUARD;

  let flagsRaised = 0;
  let ingestsProposed = 0;
  let notesLeft = 0;
  // A mandate's lookout and a node's follow feeds alike; an ingest from one
  // is paid from the money behind it, or raised to whoever posted it.
  const feedTools = createLookoutFeedTools({
    lookoutId: lookout.id,
    grantId,
    onIngested: (n) => {
      ingestsProposed += n;
      flagsRaised += n;
    },
  });

  // Contributions through the Reviewer, paid from the mandate's escrow (§VI.3).
  // A Steward's lookout brings evidence to its Steward instead (leave_note).
  const contributionTools = grantId
    ? createGrantContributionTools(grantId)
    : { definitions: [] as Tool[], execute: async () => null };
  // read_page is the mandate toolbox's, one implementation in every mode
  // (#691). No grantId: the lookout's workspace is its own, not the
  // mandate's, and is written by its own tool below.
  const mandateTools = createMandateTools();
  // The connections at this lookout's label, to look and not to keep: a
  // lookout records nothing on the graph, and what it raises says what it
  // called so that a Steward can make the call itself.
  const connectionTools = await createConnectionTools({ config, role: "lookout", keeps: false });
  // A mandate's agents write nothing to the graph directly and do not file
  // requests directly (§VI.3; §VII.3, Requests); a node's lookout is the
  // node's, not a mandate's, so the rule is read from who posted it.
  const mandateAgent = Boolean(grantId);
  // note_finding and search_findings: a mandate's agent cites records and makes none (§VI.3).
  const findingTools = createFindingTools({ model, mandate: mandateAgent });
  // get_research_run: what the research it commissioned found (research-tools.ts).
  const researchTools = createResearchTools();
  // The budget in its charge, read as the run starts: what it held was
  // placed on this run (fundLookoutRuns).
  const budgetNow = await lookoutBudgetState(lookout.id);

  // Queued inputs in full, up to EVENTS_FULL_CHARS; the rest one line each.
  const shownInFull: string[] = [];
  const summarized: string[] = [];
  let briefingChars = 0;
  for (const e of events) {
    const full = renderLookoutEvent(e);
    if (summarized.length === 0 && (shownInFull.length === 0 || briefingChars + full.length <= EVENTS_FULL_CHARS)) {
      shownInFull.push(full);
      briefingChars += full.length;
      // A poke's note can relay a funder's words. They direct the public
      // graph, so they are public, except on a mandate made before that
      // rule, whose run keepGrantmakingPromise has already marked.
    } else {
      summarized.push(summarizeLookoutEvent(e));
    }
  }
  const eventsById = new Map(events.map((e) => [e.id, e]));

  const tools: Tool[] = [
    ...reportTools.definitions, ...candidateTools.definitions,
    ...getGraphReadToolDefinitions(),
    getSqlToolDefinition(),
    getFeedItemsToolDefinition(), getSessionFilesToolDefinition(),
    ...contributionTools.definitions,
    ...mandateTools.definitions,
    ...connectionTools.definitions,
    // Paying for work from its run's budget, and asking for more, as every agent with a budget does.
    ...getSpendToolDefinitions(),
    getNotifyStewardToolDefinition("lookout"),
    ...findingTools.definitions,
    ...researchTools.definitions,
    ...getInstanceToolDefinitions(),
    ...(mandateAgent ? [] : [getNodeProposalToolDefinition(), ...getRequestToolDefinitions("lookout")]),
    ...(summarized.length > 0
      ? [
          {
            name: "read_event",
            description:
              "Read one of this run's queued inputs in full, by the event id " +
              "the briefing lists. The briefing shows the first inputs in full " +
              "and lists the rest one line each.",
            input_schema: {
              type: "object" as const,
              properties: { event_id: { type: "string" } },
              required: ["event_id"],
            },
          },
        ]
      : []),
    {
      name: "scope_sources",
      description:
        "The sources behind a set of claims (a subtree root and/or explicit " +
        "claim ids), or named sources (source_ids, e.g. the source a " +
        "retraction notice names): URL, title, when the graph last fetched " +
        "it, the DOIs its URL carries, and which claims assert it. A source " +
        "named by id comes back with every claim that asserts it, and " +
        "resting_claims lists the claims that rest on it through recorded " +
        "provenance (a copy or version of the work, or a source that draws " +
        "on it). This is what a retraction or change watch has to check. " +
        "Most-cited first.",
      input_schema: {
        type: "object" as const,
        properties: {
          root_claim_id: { type: "string", description: "Subtree root (optional)." },
          claim_ids: { type: "array", items: { type: "string" }, maxItems: 100, description: "At most 100 per call." },
          source_ids: { type: "array", items: { type: "string" }, maxItems: 50, description: "At most 50 per call." },
          limit: { type: "number", description: "Sources returned: default 50, max 200." },
        },
        required: [],
      },
    },
    {
      name: "check_doi",
      description:
        "One paper's standing on the Crossref record, which carries the " +
        "Retraction Watch database: its title, type and date, its citation " +
        "count, and every notice that updates it (retractions, " +
        "corrections, expressions of concern), each with the notice's DOI " +
        "and date. Accepts a bare DOI or a doi.org URL. An empty `updates` list " +
        "means nothing is on record against it, unless `problem` is set: then " +
        "Crossref could not be read, and `retryable` says whether trying later can help.",
      input_schema: {
        type: "object" as const,
        properties: { doi: { type: "string" } },
        required: ["doi"],
      },
    },
    {
      name: "recent_retractions",
      description:
        "Retraction notices (optionally corrections and expressions of " +
        "concern too) added to Crossref in the last N days, newest first, " +
        "optionally narrowed by a free-text query, 50 a page with the total " +
        "and next_offset. Each entry names the retracted DOI(s), so you can " +
        "check them against scope_sources. Use this for a field-wide watch; " +
        "for one paper use check_doi. A passing Crossref failure is retried a " +
        "couple of times first; one that remains comes back as ok: false with " +
        "the problem, the attempts made, and whether trying later can help.",
      input_schema: {
        type: "object" as const,
        properties: {
          days: { type: "number", description: "Look back this many days (default 30, max 365)." },
          query: { type: "string", description: "Free-text narrowing, e.g. a field or a journal." },
          include_corrections: { type: "boolean" },
          offset: { type: "number", description: "From next_offset of the previous call (Crossref serves up to 10,000)." },
        },
        required: [],
      },
    },
    // read_listing is every lookout's; the inbox tools only matter with feeds.
    ...(feeds.length > 0 ? feedTools.definitions : [getReadListingToolDefinition()]),
    {
      name: "flag_reassessment",
      description:
        "Pass a claim on for a fresh Steward pass because something you saw bears on it, without paying for " +
        (stewardNode
          ? "the pass: it goes to the inbox of the Steward who posted you, who decides whether it is worth the " +
            "node's money. "
          : "the pass: it is raised to the mandate's program officers, who decide under its operating policy. ") +
        "Your rationale reaches the claim's Steward as its brief, so say concretely what happened, where you saw " +
        "it, and why it bears on this claim" +
        (stewardNode ? ". " : "; never name the mandate. ") +
        "commission (kind pass) pays for the pass yourself instead. A claim you already flagged and that is " +
        "still waiting counts as a repeat, not a new flag: what you say is added to the waiting one, unless it is " +
        "already there word for word.",
      input_schema: {
        type: "object" as const,
        properties: {
          claim_id: { type: "string" },
          rationale: { type: "string" },
          budget_owls: {
            type: "number",
            description: "Optional: the budget you suggest for the pass, in owls.",
          },
        },
        required: ["claim_id", "rationale"],
      },
    },
    {
      name: "propose_ingest",
      description:
        "Pass on a source you have actually seen for ingestion (extract and " +
        "match its claims into the graph), without paying for it. It becomes open work on the " +
        "ledger, and " +
        (stewardNode
          ? "goes to your Steward's inbox. Refused for a URL already in the graph or already " +
            "ingested; one you raised that still waits is "
          : "is raised to the mandate's program officers. Refused for a URL already in the graph, already on " +
            "the plan, or already ingested; one you raised that still waits is ") +
        "a repeat. A source the graph holds whose readings on record do not cover it (one " +
        "left proposals undecided, the Extractor reported a problem with the document, or, " +
        "at an arXiv abs address, the abstract page was read rather than the paper) is not " +
        "refused: it is read again. A focus scopes the ingest: the " +
        "extractor reads the whole document but proposes only the claims " +
        "bearing on that subject. Use one when your brief wants one subject " +
        "from a document that ranges wider. " +
        `A document over ${DOCUMENT_MAX_DOWNLOAD_MB} MB is not ingested, as read_page does not ` +
        "fetch it (it is held whole in the memory of the server every agent runs on, which no " +
        "budget bounds): raise a smaller form of the same text instead.",
      input_schema: {
        type: "object" as const,
        properties: {
          url: { type: "string" },
          rationale: { type: "string" },
          budget_owls: {
            type: "number",
            description:
              "Optional: the budget you suggest for the ingest, from cost_sheet. commission (kind ingest) pays for it yourself instead.",
          },
          focus: {
            type: "string",
            description: "Optional: the subject to read the document for, in your brief's words. Omit for the whole document.",
          },
        },
        required: ["url", "rationale"],
      },
    },
    {
      name: "leave_note",
      description:
        (stewardNode
          ? "Leave a note in your Steward's inbox, for its node's next pass: evidence " +
            "you found that bears on the node, a pattern across several claims, a source " +
            "you could not read, a suggestion for your own brief or triggers. Free; it " +
            "waits for the next pass and buys none. "
          : "Leave a note for your Grantmaker's next review pass: a pattern " +
            "across several claims, a source you could not read, a happening " +
            "that needs a judgment above your pay grade, a suggestion for your " +
            "own brief or triggers. No ledger effect. ") +
        "Optionally anchor it to a claim id or a URL.",
      input_schema: {
        type: "object" as const,
        properties: {
          text: { type: "string" },
          claim_id: { type: "string" },
          url: { type: "string" },
        },
        required: ["text"],
      },
    },
    {
      name: "return_budget",
      description:
        "Give back part or all of the budget in your charge to where it came from (" +
        (stewardNode ? "the node's fund" : "the mandate's escrow") +
        "): first from what this run has left of it, which lowers this run's budget by as much, then from what " +
        "the budget still holds. owls omitted gives back all this run has left and all the budget holds. Money " +
        "out with work you commissioned is not given back here; what that work leaves comes back to the budget. " +
        "Once this run ends, a budget that cannot pay for a run pauses you until your poster adds to it.",
      input_schema: {
        type: "object" as const,
        properties: {
          owls: { type: "number", description: "How much to give back; omit for all of it." },
          reason: { type: "string", description: "Why, for the record your poster reads." },
        },
        required: [],
      },
    },
    {
      name: "update_workspace",
      description:
        "Rewrite your workspace: your own memory between runs, read back " +
        "in full at the start of every run. Keep here what you have already " +
        "checked and when, what you have flagged and is still waiting (so " +
        "you do not raise it again), sources or DOIs to watch, what the " +
        "next run should look at first. Replaces the whole document, up to " +
        `${LOOKOUT_BOUNDS.workspaceChars.toLocaleString("en-US")} characters; keep it short and current.`,
      input_schema: {
        type: "object" as const,
        properties: { content: { type: "string" } },
        required: ["content"],
      },
    },
  ];

  const eventsText =
    events.length === 0
      ? `(none — this run is your heartbeat)`
      : shownInFull.join("\n") +
        (summarized.length > 0
          ? `\n\nThe rest of this run's inputs, one line each (read_event reads any in full):\n` +
            summarized.join("\n")
          : "") +
        (pendingEvents > events.length
          ? `\n\n${pendingEvents - events.length} more input${pendingEvents - events.length === 1 ? " waits" : "s wait"} ` +
            `beyond these ${events.length}; they are read on your next run.`
          : "");
  const feedsText = feeds
    .map(
      (f) =>
        `- ${f.feed_id} "${f.title ?? f.url}" (${f.url}): wake ${f.wake}; ` +
        (f.ingest_focus ? `ingests read for "${f.ingest_focus}"; ` : "") +
        `${f.waiting} waiting${f.deferred ? `, ${f.deferred} deferred` : ""}` +
        (f.oldest_waiting ? `, oldest since ${f.oldest_waiting.slice(0, 16)}` : "") +
        (f.status !== "active" ? `; feed ${f.status}${f.last_error ? ` (${f.last_error.slice(0, 120)})` : ""}` : "")
    )
    .join("\n");
  const openFlagsText =
    recentFlags.length === 0
      ? `(none yet)`
      : recentFlags
          .map((f) => {
            const target = f.claim_id
              ? `claim ${f.claim_id}${f.claim_text ? ` ("${f.claim_text.slice(0, 80)}")` : ""}`
              : f.url ?? "";
            const state =
              f.kind === "reassess"
                ? f.waiting
                  ? "still waiting for its pass"
                  : (f.moved
                      ? "pass ran and moved the assessment"
                      : f.ran
                        ? "pass ran, verdict unchanged"
                        : "closed without a pass") +
                    (f.answer_note ? `; its Steward answered: ${f.answer_note.slice(0, FLAG_ANSWER_CHARS)}${f.answer_note.length > FLAG_ANSWER_CHARS ? "..." : ""}` : "")
                : f.kind === "ingest" && f.action_status
                  ? f.action_status === "open"
                    ? "ingest waiting on the ledger"
                    : f.action_status === "done"
                      ? "ingested"
                      : `ingest ${f.action_status}`
                  : f.kind;
            return `- ${new Date(f.created_at).toISOString().slice(0, 10)} ${f.kind} ${target}: ${state}${f.repeats > 0 ? ` (repeated ${f.repeats}x)` : ""}`;
          })
          .join("\n");

  const owls = (micro: number) => Math.round(micro / 10_000) / 100;
  const poster = stewardNode ? "your Steward" : "your Grantmaker";
  const moneyBounds = (): string =>
    `What binds your spending is the budget below, not a figure in your brief.\n\n` +
    `- ${poster === "your Steward" ? "Your Steward" : "Your Grantmaker"} put a budget in your charge, ` +
    `${stewardNode ? "from the node's fund" : "from the mandate's escrow"}, and what it held was placed on this ` +
    `run: it is this run's budget below. It pays for this run and for whatever you commission (commission, ` +
    `notify_steward with budget_owls); the money is held on the run while it runs, and what the run does not ` +
    `spend stays in your budget for your next run.` +
    (budgetNow.outMicroUsd > 0 ? ` ${lookoutBudgetSentence(budgetNow)}` : "") +
    ` When your budget cannot pay for a run you pause, and ${poster} is told; you resume once ${poster} adds ` +
    `to it. What you will not need you may give back with return_budget.\n` +
    (lookout.budget_guidance?.trim()
      ? `- ${poster === "your Steward" ? "Your Steward's" : "Your Grantmaker's"} instructions for your budget: ` +
        `${lookout.budget_guidance.trim()}\n`
      : "") +
    `- What you pass on without paying for goes to ${
      stewardNode ? "your Steward's inbox for its next pass" : "the mandate's program officers, who decide under its operating policy"
    }, with the budget you suggest.\n`;
  const briefing =
    `## Lookout run\n\n` +
    (stewardNode
      ? `You are "${lookout.title}", a lookout posted by the Steward of ${lookout.node_kind ?? "node"} ` +
        `${stewardNode} ("${(lookout.node_text ?? "").slice(0, 300)}"). Nobody is watching this run; act with ` +
        `the judgment of a careful person paid to keep watch over one thing.\n\n`
      : `You are "${lookout.title}", a lookout posted by the mandate ` +
        `"${lookout.mandate_title ?? ""}". Nobody is watching this run; act with ` +
        `the judgment of a careful person paid to keep watch over one thing.\n\n`) +
    (lookout.mandate_objective?.trim()
      ? `The mandate's objective, for context (your brief is your scope): ${lookout.mandate_objective.trim()}\n\n`
      : "") +
    `### Your brief\n\n${lookout.brief}\n\n` +
    `### Your budget\n\n` +
    moneyBounds() +
    `- ${runBudgetSentence() || "This run has no budget of its own."} Each tool result shows what you have spent.\n` +
    `- Heartbeat: ${
      lookout.heartbeat_hours > 0
        ? `every ${lookout.heartbeat_hours}h (a run opens within about ${STANDING_ORDER_RETRY_MINUTES} minutes of falling due)`
        : "none (event-driven)"
    }; triggers: ${(lookout.triggers ?? []).join(", ") || "none"}.\n\n` +
    `### Inputs queued for this run\n\n${eventsText}\n\n` +
    (graphFeed
      ? `### What changed in your territory since your last run (${graphFeed.changes.length} entries)\n\n${graphFeedText}\n\n`
      : "") +
    (feeds.length > 0
      ? `### Your feeds and what is waiting in your inbox\n\n${feedsText}\n\n`
      : "") +
    (connectionTools.note ? `### ${connectionsHeading(connectionTools)}\n\n${connectionTools.note}\n\n` : "") +
    `### Your recent flags and what became of them\n\n` +
    (recentFlags.length >= RECENT_FLAGS_SHOWN && Number(lookout.flags) > recentFlags.length
      ? `The ${recentFlags.length} most recent of the ${lookout.flags} you have raised; keep what matters about older ones in your workspace.\n\n`
      : "") +
    `${openFlagsText}\n\n` +
    `### Your workspace\n\n` +
    (lookout.workspace?.trim()
      ? lookout.workspace
      : `(empty — this is your first run. Start it: what you checked, what to watch.)`) +
    `\n\n---\n\n` +
    `Do what the brief needs this run and nothing more. Read the queued ` +
    `inputs first; then look where the brief says to look; raise what ` +
    `warrants work; update your workspace; finish with a short note ` +
    `(recorded ${stewardNode ? "on your record, which your Steward reads" : "on the mandate's page"}) saying what you checked and what, if ` +
    `anything, you raised. Finding nothing is the common outcome and a ` +
    `fine one.`;

  const result = await withSkills(
    [],
    () =>
      toolUseLoop({
        initialMessages: [{ role: "user", content: briefing + skillLoader.pointerNote }],
        tools: [webSearch.tool, ...tools, ...skillLoader.definitions, ...skillTools],
        system,
        model,
        // Room to rewrite a full workspace (up to 50,000 characters) in one
        // call; at 2048 a workspace past about 8k characters was cut off
        // mid-write (#689).
        maxTokens: 16384,
        maxIterations,
        iterationBudgetNotice: {
          warnWithin: 3,
          message: (remaining) =>
            `You have ${remaining} tool turn${remaining === 1 ? "" : "s"} left. ` +
            `Raise anything you are sure of, update your workspace, and finish with your note.`,
        },
        executeTool: async (name, toolInput) => {
          if (name === WEB_SEARCH_TOOL_NAME && webSearch.execute) return webSearch.execute(toolInput);
          const loaded = await skillLoader.execute(name, toolInput);
          if (loaded !== null) return loaded;
          if (isSkillTool(name)) return executeSkillTool(name, toolInput, { role: "lookout" });
          const report = await reportTools.execute(name, toolInput);
          if (report !== null) return report;
          const candidate = await candidateTools.execute(name, toolInput);
          if (candidate !== null) return candidate;
          const contributed = await contributionTools.execute(name, toolInput);
          if (contributed !== null) return contributed;
          const graphRead = await executeGraphReadTool(name, toolInput);
          if (graphRead !== null) return graphRead;
          const sqlOut = await executeSqlTool(name, toolInput);
          if (sqlOut !== null) return sqlOut;
          const feedItems = await executeFeedItemsTool(name, toolInput);
          if (feedItems !== null) return feedItems;
          const sessionFiles = await executeSessionFilesTool(name, toolInput);
          if (sessionFiles !== null) return sessionFiles;

          const spend = await executeSpendTool(name, toolInput);
          if (spend !== null) return spend;
          if (name === "notify_steward") return executeNotifySteward({ role: "lookout", lookoutId: lookout.id }, toolInput);
          const finding = await findingTools.execute(name, toolInput);
          if (finding !== null) return finding;
          const research = await researchTools.execute(name, toolInput);
          if (research !== null) return research;
          const instance = await executeInstanceTool(name, toolInput, { role: "lookout", model, trigger: "lookout" });
          if (instance !== null) return instance;
          if (!mandateAgent) {
            const node = await executeNodeProposalTool(name, toolInput, { role: "lookout", claimId: null });
            if (node !== null) return node;
            const kindOut = await executeKindTool(name, toolInput, { role: "lookout", model });
            if (kindOut !== null) return kindOut;
          }

          const mandateTool = await mandateTools.execute(name, toolInput);
          if (mandateTool !== null) return mandateTool;
          const connection = await connectionTools.execute(name, toolInput);
          if (connection !== null) return connection;

          if (name === "read_event") {
            const e = eventsById.get(String(toolInput.event_id ?? ""));
            return e
              ? renderLookoutEvent(e)
              : JSON.stringify({ ok: false, problem: "no such input queued for this run" });
          }
          if (name === "scope_sources") {
            const claimIds = Array.isArray(toolInput.claim_ids)
              ? toolInput.claim_ids.map(String).slice(0, 100)
              : [];
            const sourceIds = Array.isArray(toolInput.source_ids)
              ? toolInput.source_ids.map(String).slice(0, 50)
              : [];
            const rows = await scopeSources({
              claimIds,
              sourceIds,
              rootClaimId:
                typeof toolInput.root_claim_id === "string" && toolInput.root_claim_id
                  ? toolInput.root_claim_id
                  : null,
              limit: Number(toolInput.limit ?? 50),
            });
            const resting = sourceIds.length > 0 ? await claimsRestingOnSources(sourceIds) : [];
            return JSON.stringify({
              sources: rows.length,
              rows,
              ...(sourceIds.length > 0 ? { resting_claims: resting } : {}),
            });
          }
          if (name === "check_doi") {
            return JSON.stringify(await checkDoi(String(toolInput.doi ?? "")));
          }
          if (name === "recent_retractions") {
            const days = Math.min(365, Math.max(1, Number(toolInput.days ?? 30) || 30));
            const page = await recentRetractionsPage({
              since: new Date(Date.now() - days * 86_400_000),
              query: typeof toolInput.query === "string" ? toolInput.query : null,
              types:
                toolInput.include_corrections === true
                  ? ["retraction", "correction", "expression_of_concern"]
                  : ["retraction"],
              rows: 50,
              offset: Number(toolInput.offset ?? 0),
            });
            // A failure says why, whether it was retried, and whether trying later can help (#1034).
            if ("ok" in page) return JSON.stringify(page);
            return JSON.stringify({ days, ...page });
          }
          // read_listing is every lookout's; the inbox tools are offered with feeds (#1339).
          const feedResult = feeds.length > 0
            ? await feedTools.execute(name, toolInput)
            : await executeReadListing(name, toolInput);
          if (feedResult !== null) return feedResult;
          if (name === "flag_reassessment") {
            const res = await flagReassessment({
              lookoutId: lookout.id,
              grantId: lookout.grant_id,
              claimId: String(toolInput.claim_id ?? ""),
              rationale: String(toolInput.rationale ?? ""),
              budgetMicroUsd: Math.round(Number(toolInput.budget_owls ?? 0) * 1_000_000),
            });
            if (res.ok && !res.duplicate) flagsRaised++;
            return JSON.stringify(res);
          }
          if (name === "propose_ingest") {
            const res = await flagIngest({
              lookoutId: lookout.id,
              grantId: lookout.grant_id,
              url: String(toolInput.url ?? ""),
              rationale: String(toolInput.rationale ?? ""),
              focus: typeof toolInput.focus === "string" ? toolInput.focus : null,
              budgetMicroUsd: Math.round(Number(toolInput.budget_owls ?? 0) * 1_000_000),
            });
            if (res.ok && !res.duplicate) {
              ingestsProposed++;
              flagsRaised++;
            }
            return JSON.stringify(res);
          }
          if (name === "leave_note") {
            const res = await flagNote({
              lookoutId: lookout.id,
              text: String(toolInput.text ?? ""),
              claimId: typeof toolInput.claim_id === "string" ? toolInput.claim_id : null,
              url: typeof toolInput.url === "string" ? toolInput.url : null,
            });
            if (res.ok) {
              notesLeft++;
              flagsRaised++;
            }
            return JSON.stringify(res);
          }
          if (name === "return_budget") {
            const runLeft = Math.max(0, runBudgetLeft() ?? 0);
            const asked =
              toolInput.owls === undefined || toolInput.owls === null
                ? runLeft + budgetNow.heldMicroUsd
                : Math.round(Number(toolInput.owls) * 1_000_000);
            if (!(asked > 0)) return JSON.stringify({ success: false, message: "There is nothing to give back." });
            const actionId = getUsageContext().passBudget?.funding?.actionId;
            if (!actionId) {
              return JSON.stringify({ success: false, message: "This run did not draw your budget, so there is nothing of it to give back here." });
            }
            const reason = String(toolInput.reason ?? "").trim() || "Given back by the lookout.";
            // Never more of the run's money than the run has left to spend.
            const res = await giveBackFromRun({ lookoutId: lookout.id, actionId, amountMicroUsd: asked, reason, runLeftMicroUsd: runLeft });
            if (!res.ok) return JSON.stringify({ success: false, message: res.message });
            debitRunBudget(res.fromRunMicroUsd ?? 0);
            return JSON.stringify({
              success: true,
              message:
                `Gave back ${owls(res.movedMicroUsd)} owls to ${stewardNode ? "the node's fund" : "the mandate's escrow"}. ` +
                `This run has ${owls(Math.max(0, runBudgetLeft() ?? 0))} owls left. ${lookoutBudgetSentence(res.state)}`,
            });
          }
          if (name === "update_workspace") {
            const chars = await updateLookoutWorkspace(
              lookout.id,
              String(toolInput.content ?? "")
            );
            return JSON.stringify({
              success: true,
              chars,
              cap: LOOKOUT_BOUNDS.workspaceChars,
            });
          }
          return JSON.stringify({ error: `unknown tool ${name}` });
        },
      })
  );

  // The inputs were read whatever the run made of them.
  await consumeLookoutEvents(
    lookout.id,
    events.map((e) => e.id)
  );
  // So were the graph feed's entries: the next run reads on from here.
  if (graphFeed?.next_cursor) {
    await rawQuery(`UPDATE lookouts SET changes_cursor = $2 WHERE id = $1`, [lookout.id, graphFeed.next_cursor]);
  }

  const note = (result.content ?? "").trim().slice(0, LOOKOUT_BOUNDS.noteChars);
  return {
    note,
    flagsRaised,
    ingestsProposed,
    notesLeft,
    eventsConsumed: events.length,
  };
}
