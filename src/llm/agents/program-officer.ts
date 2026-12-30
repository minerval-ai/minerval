/**
 * Program officers, and the Grantmaker deciding what they escalate.
 *
 * A sitting works one mandate's inbox (petition-service.ts holds the lease):
 * a program officer on the cheap tier decides what the operating policy
 * settles and escalates the rest; then, when anything was escalated, the
 * Grantmaker decides it on the strong tier. Each run is commissioned from the
 * mandate on its own ledger row (officer:<grant>, escalation:<grant>), so it
 * counts against the mandate's rate and escrow like any of its work and
 * returns what it does not spend.
 *
 * Both runs read the same brief: the mandate (its approved terms, then its
 * operating policy), where its money stands, its recent decisions, and the
 * items in front of them, each petition with the chain of runs that led to
 * it and how similar petitions went. Tool descriptions and system prompts are
 * fixed per role; everything that varies is in the task message.
 */
import { keepGrantmakingPromise } from "../private-grantmaking.js";
import type Anthropic from "@anthropic-ai/sdk";
import { toolUseLoop } from "../client.js";
import { rawQuery } from "../../db/client.js";
import { loadConfig } from "../../config.js";
import { currentLabel, getUsageContext, runBudget, runWithUsageContext, withAgent, withPassBudget, withSkills } from "../usage-context.js";
import { NOT_A_PUBLIC_PASS } from "../tools/public-payments.js";
import { fundPublicWork } from "../../services/public-funding-service.js";
import { commissionKinds, evalSessionSentence, experimentSessionSentence, sessionKindsDescription } from "../tools/spend-tools.js";
import { commissionEvalSession } from "../../services/eval-session-service.js";
import { commissionExperimentSession } from "../../services/experiment-session-service.js";
import { getProgramOfficerSystemPromptBlocks } from "../prompts/program-officer.js";
import { getGraphReadToolDefinitions, executeGraphReadTool } from "../tools/graph-read-tools.js";
import { getSqlToolDefinition, executeSqlTool } from "../tools/sql-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeSessionFilesTool, getSessionFilesToolDefinition } from "../tools/session-files-tool.js";
import { executeLookoutTool, getLookoutToolDefinitions } from "../tools/lookout-tools.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { createWebTools } from "../tools/web-tools.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import { createConnectionTools, withConnectionsBlock } from "../tools/connection-tools.js";
import { listSkills } from "../prompts/skills.js";
import { executeSkillTool, getActiveSkillToolDefinitions } from "../tools/skill-tools.js";
import { RUN_TURN_GUARD } from "../prompts/turn-budget.js";
import { LABEL_ON_REOPEN_SQL, claimAction, completeAction, releaseAction } from "../../services/action-service.js";
import { commissionAction, commissionNodePass, commissionNoteText, placeCommission } from "../../services/commission-service.js";
import { describePace, paceRoom, parsePace, validatePace } from "../../services/pace-service.js";
import { grantCommittedMicroUsd } from "../../services/regrant-service.js";
import { refreshCurationInboxItems } from "../../services/maintenance-funding.js";
import { closeItemsAnsweredBy, itemWorkState, judgedAt } from "../../services/mandate-inbox-service.js";
import {
  holdPetition,
  latestHold,
  decidePetition,
  escalatePetition,
  getPetition,
  inboxWaiting,
  type DecisionKind,
  PETITION_COLUMNS,
  type PetitionRow,
} from "../../services/petition-service.js";
import { runAtMandateLabel } from "../../services/label-service.js";
import {
  getOperatingPolicy,
  officerLimit,
  renderOperatingPolicy,
  writeOperatingPolicy,
  describeLimit,
  type PolicySection,
} from "../../services/operating-policy-service.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import { contestationSql, importanceSql } from "../../services/overlay-service.js";
import { outcomeClause, type PassOutcome } from "./pass-outcome.js";

type Tool = Anthropic.Tool;
type Role = "officer" | "grantmaker";

const OFFICER_GROUP = (grantId: string) => `officer:${grantId}`;

/**
 * Inbox items one sitting reads, oldest first. A cap on what fits one brief,
 * not on what is decided: the rest wait for the next sitting, which starts
 * as soon as this one ends while anything is left, and the brief says how
 * many wait.
 */
const ITEMS_PER_SITTING = 60;

// ---------------------------------------------------------------------------
// Tools (fixed per role)
// ---------------------------------------------------------------------------

const DECIDE_PETITIONS: Tool = {
  name: "decide_petitions",
  description:
    "Answer petitions in your inbox. For each: grant (all or part, in owls), " +
    "refuse, or follow_up (fund a fresh pass with the petitioner's plan as its " +
    "brief, at the budget you set). reason is shown to the petitioner and on " +
    "the mandate's public record: say what about the work made the " +
    "difference. What you grant or fund is paid from the mandate's escrow, " +
    "not this run's own budget. Officers: a decision above the limit your " +
    "task message states is refused here; escalate it.",
  input_schema: {
    type: "object" as const,
    properties: {
      decisions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            petition: { type: "string", description: "Its label from your brief (p1, p2, …), or the petition's id." },
            decision: { type: "string", enum: ["grant", "refuse", "follow_up"] },
            owls: {
              type: "number",
              description: "For grant, how much (at most what was asked). For follow_up, the follow-up pass's budget.",
            },
            reason: { type: "string", description: "What made the difference, for the petitioner and the record." },
          },
          required: ["petition", "decision", "reason"],
        },
      },
    },
    required: ["decisions"],
  },
};

/**
 * The Grantmaker's and officers' commission, built per run: the
 * eval_session and experiment_session kinds are offered only where the
 * deployment runs them, and research and work on a request only while the
 * Researcher, which carries them out, is switched on (#1338; commissioning
 * either is refused while it is off).
 */
export function commissionForMandate(): Tool {
  const evalSessions = loadConfig().evalSessionsEnabled;
  const experimentSessions = loadConfig().experimentSessionsEnabled;
  const researcher = loadConfig().researcherEnabled;
  return {
  name: "commission",
  description:
    "Pay for runs from your mandate's money: one entry or many, paid from the " +
    "mandate's escrow, not this run's own budget. Each entry is " +
    "a Steward pass on a node (target); " +
    (researcher
      ? "research (kind research, Grantmaker " +
        "only: a Researcher run on a question the mission needs answered, its " +
        "brief the whole task, its report returned into your session, optionally " +
        "with contribution_budget_owls so it submits what the graph should hold " +
        "as contributions, reviewed like anyone's); "
      : "") +
    "or any open row on the ledger by its " +
    `action_id (an ingest, a curation, an audit${researcher ? ", work on a request" : ""}; an inbox ` +
    "item names its row), with a budget from the operating policy and the " +
    "costing skill, " +
    "a tier, a brief for the Steward, and your reason for the public record. " +
    "The brief reaches the node's Steward as a message; it may not name the " +
    "mandate or describe its mission. Runs count against the mandate's pace as they " +
    "spend and are released as they finish; an entry the pace, the reserve or the escrow " +
    "can't cover is refused and named. Work is paid for once: where a run " +
    "is already commissioned or under way, on any variant of the same work " +
    "(a node's standard and strong pass, a sweep's two readers), nothing " +
    "more is spent. A node that already has a pass paid for gets your " +
    "brief in its inbox, at no cost. A pass named by its row's action_id " +
    "is commissioned on that row's tier and queues its node, like one " +
    "named by target; an entry that also asks for another tier is refused." +
    (researcher
      ? ""
      : " The Researcher is switched off in this deployment, so research and work on requests cannot be commissioned here.") +
    (evalSessions
      ? " An entry of kind eval_session is paid from the mandate's money like the rest, its brief the session's " +
        "whole task, with target the node it bears on if there is one. " + evalSessionSentence().trim()
      : "") +
    (experimentSessions
      ? " An entry of kind experiment_session is paid from the mandate's money like the rest, its brief the " +
        "session's whole task, with target the node it bears on if there is one. " + experimentSessionSentence().trim()
      : ""),
  input_schema: {
    type: "object" as const,
    properties: {
      entries: {
        type: "array",
        items: {
          type: "object",
          properties: {
            item: { type: "string", description: "Optional: the inbox item this answers (i1, i2, …, or its id); it is marked handled. Other open items of the mandate that ask for the same work are marked handled with it, and the result names them." },
            kind: {
              type: "string",
              enum: commissionKinds().filter((k) => k !== "research" || researcher),
              description:
                `pass (the default, with target or action_id)${researcher ? " or research" : ""}.` + sessionKindsDescription(),
            },
            research_tier: { type: "string", enum: ["cheap", "standard", "strong"], description: "For research: the Researcher's tier." },
            contribution_budget_owls: {
              type: "number",
              description: "For research: owls of the mandate's money for reviewing the contributions it submits (default 0: it only reports).",
            },
            target: {
              type: "string",
              description:
                "For a Steward pass: the node's id." +
                (evalSessions ? " For an eval session, optional: the node it bears on, where its report is filed as a source." : ""),
            },
            action_id: { type: "string", description: "For any other work: the ledger row's id." },
            budget_owls: { type: "number" },
            tier: { type: "string", enum: ["standard", "strong"], description: "For a Steward pass named by target (default standard)." },
            brief: {
              type: "string",
              description:
                "What the Steward should look at: the question, never the answer wanted, and never the mandate or its mission." +
                (evalSessions ? " For an eval session, its whole task: what to measure about Minerval and why." : ""),
            },
            reason: { type: "string", description: "Why this is worth the mandate's money, in a line." },
          },
          required: ["budget_owls", "brief", "reason"],
        },
      },
    },
    required: ["entries"],
  },
  };
}

const HOLD: Tool = {
  name: "hold",
  description:
    "Hold a petition or an item undecided until a time, or until named runs on the ledger settle, whichever comes " +
    "first. It comes back to you then, with your criteria and, for each run named, how it ended, what it spent and " +
    "what came of it (for an ingest, its extraction and the nodes its source now carries). The time passing is " +
    "never a ground of refusal. The asking run is told at once, without being woken, that its answer will come " +
    "later and why. Where a run waits on the petition, the hold must end before that run's session stops " +
    "waiting; the brief gives that latest time for each petition. The hold is recorded as a decision, with " +
    "your criteria. The result gives the id of what was held. By it, a held petition or item can be decided, " +
    "commissioned, declined or escalated before the hold ends, or held again, which replaces the hold.",
  input_schema: {
    type: "object" as const,
    properties: {
      item: { type: "string", description: "The petition or item: its label from your brief (p1, i1, …) or its id." },
      in_hours: { type: "number", description: "Hold at most this many hours." },
      until: { type: "string", description: "Or: hold at most until this time (ISO 8601, UTC)." },
      until_runs: { type: "array", items: { type: "string" }, description: "Optional: action ids of runs to wait on; the item comes back when they settle, with what they came to." },
      criteria: { type: "string", description: "What you are waiting to learn, and what would decide it." },
    },
    required: ["item", "criteria"],
  },
};

const DECLINE: Tool = {
  name: "decline",
  description:
    "Record that this mandate will not fund an item now, and why. The item is " +
    "handled; the work stays on the ledger for anyone else, and comes back to " +
    "you only if something about it changes.",
  input_schema: {
    type: "object" as const,
    properties: {
      item: { type: "string", description: "Its label from your brief (i1, i2, …), or the item's id." },
      reason: { type: "string" },
    },
    required: ["item", "reason"],
  },
};

const ESCALATE: Tool = {
  name: "escalate",
  description:
    "Send a petition or an item to the Grantmaker with what you found and why " +
    "you can't settle it: the operating policy is silent or ambiguous, the " +
    "decision is beyond your limit, or it bears on the mandate's direction. " +
    "Escalating a petition an officer refused takes the refusal back. A " +
    "petition with a run waiting goes to the Grantmaker at once; other items " +
    "wait for its next sitting.",
  input_schema: {
    type: "object" as const,
    properties: {
      item: { type: "string", description: "The petition or item: its label from your brief (p1, i1, …) or its id." },
      note: { type: "string", description: "What you found, and why it needs the Grantmaker." },
    },
    required: ["item", "note"],
  },
};

const LOG_NOTE: Tool = {
  name: "log_note",
  description:
    "Add a line to the mandate's decision log for the Grantmaker's next " +
    "review: a pattern you noticed, a gap in the operating policy, an item " +
    "you are leaving and why.",
  input_schema: {
    type: "object" as const,
    properties: { note: { type: "string" } },
    required: ["note"],
  },
};

export const WRITE_OPERATING_POLICY: Tool = {
  name: "write_operating_policy",
  description:
    "Rewrite your mandate's operating policy, or one section of it. The " +
    "operating policy is your standing instructions to the program officers " +
    "who carry the mandate out day to day, and the public statement of how it " +
    "spends. Write it as you would brief a capable colleague: what the mission " +
    "covers and doesn't; what kinds of work it pays for and how much each is " +
    "usually worth; how to set budgets (the costing skill's figures are the " +
    "base, so say where in the range and when to go higher); how to answer " +
    "petitions; and what to send to you. Be specific where it matters. Each " +
    "version is kept with your note and shown on the mandate's page. The " +
    "mandate's terms bind the operating policy, and it may not steer " +
    "verdicts. This tool can't change the title or objective: those are what " +
    "your funder approved, and they change only with amend_objective, in your " +
    "funder's chat.",
  input_schema: {
    type: "object" as const,
    properties: {
      section: {
        type: "string",
        enum: ["current", "mission", "priorities", "budgets", "petitions", "delegation"],
        description:
          "current (your direction for now, beside the standing policy: which branches look promising, what to " +
          "grant and what to hold until which work reports; rewrite it as often as things change, and your officers " +
          "read it first, dated), mission (how you read the mandate's words), priorities, budgets, petitions, or " +
          "delegation. Leave it out to replace the whole operating policy.",
      },
      content: {
        type: "string",
        description:
          "The section's new text, or the whole operating policy. An empty string with officer_limit_owls or " +
          "review_pass_owls changes that figure alone.",
      },
      officer_limit_owls: {
        type: "number",
        description: "Delegation only: the most a program officer may commit in one decision without you. It is stated to the officers, with your note as its reason.",
      },
      review_pass_owls: {
        type: "number",
        description:
          "The budget each of your own sittings works to, in owls, from the next one. It is yours to set " +
          "because your mandate pays for it: the whole figure is held against the mandate's pace while a pass runs, and " +
          "what the pass does not spend is freed when it ends. Each pass first pays for its opening turn (your " +
          "instructions, tool list and briefing), so set it to what a pass of yours actually needs on top of that. " +
          "Your note is recorded as its reason and stated in each pass's briefing. To set it and leave the text as " +
          "it is, send content as an empty string.",
      },
      note: { type: "string", description: "What you learned that justifies the change, for the public record." },
    },
    required: ["content", "note"],
  },
};

export function getOfficerToolDefinitions(role: Role): Tool[] {
  const costing = getActiveSkillToolDefinitions(listSkills(), "program-officer");
  // The lookout tools (lookout-tools.ts), on the mandate's own lookouts,
  // whose raises the officers work: posting, changing and reading them, as
  // the Grantmaker does.
  const base = [DECIDE_PETITIONS, commissionForMandate(), HOLD, DECLINE, LOG_NOTE, ...getGraphReadToolDefinitions(), getSqlToolDefinition(), getFeedItemsToolDefinition(), getSessionFilesToolDefinition(), ...getLookoutToolDefinitions(), ...costing];
  return role === "officer" ? [...base, ESCALATE] : [...base, WRITE_OPERATING_POLICY];
}

/**
 * The tools every agent has that the officer's own set does not carry
 * (CLAUDE.md, "Constraints on agents"): web_search, read_page and
 * load_skill. The operating policy may ask an officer to open a source and
 * see that it is the named work, whole, before commissioning its ingest,
 * and a sitting had no way to (#1389, #1406): read_page, the reader every
 * mandate agent has, and web_search to find a fuller copy (web-tools.ts).
 * Both are metered against the sitting's budget, as the rest of its
 * reading is. The role
 * prompt's Skills section and query_sql's description send the officer to
 * load_skill, which it lacked (#1412); the mandate's own skills
 * (grants.skills) are pointed to in the brief, as for its lookouts. The
 * mandate's workspace (update_workspace) is the Grantmaker's own working
 * memory, read back to it whole each pass, and is not offered here.
 */
export function createOfficerGenericTools(
  model: string,
  mandateSkills: readonly string[] | null
): {
  definitions: Anthropic.Messages.ToolUnion[];
  execute: (name: string, input: Record<string, unknown>) => Promise<string | null>;
  pointerNote: string;
} {
  const web = createWebTools(model);
  const skillLoader = createSkillLoadTools("program-officer", { names: mandateSkills ?? [] });
  return {
    definitions: [...web.definitions, ...skillLoader.definitions],
    pointerNote: skillLoader.pointerNote,
    async execute(name, input) {
      const loaded = await skillLoader.execute(name, input);
      if (loaded !== null) return loaded;
      return web.execute(name, input);
    },
  };
}

// ---------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------

interface GrantRow {
  id: string;
  title: string | null;
  objective: string | null;
  budget_job_id: string;
  funder_user_id: string;
  escrow: number;
  /** The skills the mandate names (grants.skills): pointed to, never loaded, in the brief. */
  skills: string[] | null;
}

interface InboxItem {
  id: string;
  kind: string;
  target_node_id: string | null;
  target_ref: string | null;
  source: string;
  summary: string;
  detail: Record<string, unknown>;
  created_at: string;
  escalation_note: string | null;
  node_text: string | null;
  importance: number | null;
  contestation: number | null;
  /** The runs a hold named (until_runs), kept when the item comes back. */
  hold_refs?: string[] | null;
  escalated_at?: string | null;
  handled_at?: string | null;
  handled_by?: string | null;
}

const owls = (micro: number | string | null | undefined) => microUsdToOwls(Number(micro ?? 0));

function ago(iso: string): string {
  const h = Math.round((Date.now() - new Date(iso).getTime()) / 3_600_000);
  return h < 48 ? `${Math.max(0, h)}h ago` : `${Math.round(h / 24)} days ago`;
}

async function loadGrant(grantId: string): Promise<GrantRow | null> {
  const [g] = await rawQuery<GrantRow>(
    `SELECT g.id, g.mandate->>'title' AS title, g.mandate->>'objective' AS objective,
            g.budget_job_id, g.funder_user_id, g.skills,
            j.budget_micro_usd AS escrow
       FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id
      WHERE g.id = $1`,
    [grantId]
  );
  return g ?? null;
}

/**
 * What a sitting works: the petitions and inbox items of the label it runs
 * at, which is its mandate's (workMandateInbox). One raised at another label
 * is left where it is: read here, it would be decided, and answered, by a
 * run at this label.
 */
async function petitionsFor(grantId: string, role: Role): Promise<PetitionRow[]> {
  return rawQuery<PetitionRow>(
    `SELECT ${PETITION_COLUMNS} FROM petitions
      WHERE grant_id = $1 AND status = $2 AND sensitivity_label = $3
      ORDER BY waiting DESC, created_at`,
    [grantId, role === "officer" ? "pending" : "escalated", currentLabel()]
  );
}

const itemSelect = () =>
  `SELECT i.id, i.kind, i.target_node_id, i.target_ref, i.source, i.summary, i.detail,
            i.created_at, i.escalated_at, i.escalation_note, i.hold_refs, i.handled_at, i.handled_by,
            c.text AS node_text, ${importanceSql("c")} AS importance, ${contestationSql("c")} AS contestation
       FROM mandate_inbox i LEFT JOIN claims c ON c.id = i.target_node_id`;

async function itemsFor(grantId: string, role: Role): Promise<InboxItem[]> {
  return rawQuery<InboxItem>(
    `${itemSelect()}
      WHERE i.grant_id = $1 AND i.handled_at IS NULL AND i.held_until IS NULL
        AND (i.escalated_at IS ${role === "officer" ? "NULL" : "NOT NULL"})
        AND i.sensitivity_label = $2
      ORDER BY i.created_at
      LIMIT ${ITEMS_PER_SITTING}`,
    [grantId, currentLabel()]
  );
}

async function describePetition(p: PetitionRow, label: string): Promise<string> {
  const [node] = p.requester_node_id
    ? await rawQuery<{ text: string; importance: number | null; contestation: number | null }>(
        `SELECT c.text, ${importanceSql("c")} AS importance, ${contestationSql("c")} AS contestation FROM claims c WHERE c.id = $1`,
        [p.requester_node_id]
      )
    : [];
  // What granting asks like this one bought (information gained, never a
  // verdict): of the granted petitions of this kind from this agent to this
  // mandate, how many were followed by an assessment of the node, and in how
  // many that assessment moved the status or the confidence by a tenth or more.
  const [returns] = await rawQuery<{ n: number; refused: number; granted: number; concluded: number; moved: number; granted_owls: number }>(
    `WITH done AS (
       SELECT p.id, p.status, p.requester_node_id AS node, p.created_at, p.decided_at, p.granted_micro_usd
         FROM petitions p
        WHERE p.grant_id = $1 AND p.kind = $2 AND p.requester_agent IS NOT DISTINCT FROM $3
          AND p.status IN ('granted', 'refused', 'follow_up') AND p.id <> $4
     ), granted AS (
       SELECT d.*,
              (SELECT a.status FROM assessments a WHERE a.claim_id = d.node AND a.assessed_at < d.created_at ORDER BY a.assessed_at DESC LIMIT 1) AS s0,
              (SELECT a.confidence FROM assessments a WHERE a.claim_id = d.node AND a.assessed_at < d.created_at ORDER BY a.assessed_at DESC LIMIT 1) AS c0,
              (SELECT a.status FROM assessments a WHERE a.claim_id = d.node AND a.assessed_at > d.decided_at ORDER BY a.assessed_at LIMIT 1) AS s1,
              (SELECT a.confidence FROM assessments a WHERE a.claim_id = d.node AND a.assessed_at > d.decided_at ORDER BY a.assessed_at LIMIT 1) AS c1
         FROM done d WHERE d.status IN ('granted', 'follow_up') AND d.node IS NOT NULL
     )
     SELECT (SELECT count(*) FROM done)::int AS n,
            (SELECT count(*) FROM done WHERE status = 'refused')::int AS refused,
            (SELECT count(*) FROM done WHERE status IN ('granted', 'follow_up'))::int AS granted,
            (SELECT COALESCE(SUM(granted_micro_usd), 0) FROM done)::bigint AS granted_owls,
            (SELECT count(*) FROM granted WHERE s1 IS NOT NULL)::int AS concluded,
            (SELECT count(*) FROM granted WHERE s1 IS NOT NULL
               AND (s1 IS DISTINCT FROM s0 OR abs(COALESCE(c1, 0) - COALESCE(c0, 0)) >= 0.1))::int AS moved`,
    [p.grant_id, p.kind, p.requester_agent, p.id]
  );
  // What the run has already paid for from its own budget, and how that went.
  const bought = p.requester_action_id
    ? await rawQuery<{ kind: string; status: string; amount: number; spent: number }>(
        `SELECT a.kind, a.status, al.amount_micro_usd AS amount, al.spent_micro_usd AS spent
           FROM minerval_whole.allocation_money al JOIN actions a ON a.id = al.action_id
          WHERE al.parent_action_id = $1 ORDER BY al.created_at`,
        [p.requester_action_id]
      )
    : [];
  // The node's neighbourhood: its parents, and its siblings' standing, with
  // what is asked or held on them, so asks on one branch are seen together.
  const siblings = p.requester_node_id
    ? await rawQuery<{ id: string; text: string; status: string | null; asks: number }>(
        `SELECT DISTINCT c.id, left(c.text, 80) AS text, f.status,
                (SELECT count(*) FROM petitions q WHERE q.requester_node_id = c.id AND q.grant_id = $2
                   AND q.status IN ('pending', 'held', 'escalated'))::int AS asks
           FROM claim_relationships up
           JOIN claim_relationships sib ON sib.parent_claim_id = up.parent_claim_id AND sib.child_claim_id <> $1
           JOIN claims c ON c.id = sib.child_claim_id AND c.state = 'active'
           LEFT JOIN assessments_in_force f ON f.claim_id = c.id
          WHERE up.child_claim_id = $1
          LIMIT 8`,
        [p.requester_node_id, p.grant_id]
      )
    : [];
  const chain = (p.chain ?? []) as Array<{ kind: string; node_id: string | null; budget_micro_usd: number; spent_micro_usd?: number }>;
  const self = chain.at(-1);
  const chainText =
    chain.length > 1
      ? chain
          .map((c, i) => `${i === chain.length - 1 ? "this run" : `${c.kind} on ${c.node_id ?? "-"}`} (${owls(c.budget_micro_usd)} owls)`)
          .join(" → ")
      : self
        ? `commissioned directly at ${owls(self.budget_micro_usd)} owls`
        : "not a ledger run";
  const latest = await latestHold(p);
  const r = returns ?? { n: 0, refused: 0, granted: 0, concluded: 0, moved: 0, granted_owls: 0 };
  return [
    `[${label}] ${p.kind} · ${owls(p.asked_micro_usd)} owls${p.waiting ? " · run waiting" : ""} · from ` +
      `${p.requester_agent ?? "an agent"}` +
      (p.requester_node_id
        ? ` on ${p.requester_node_id} ("${(node?.text ?? "").slice(0, 120)}", importance ${node?.importance ?? "?"}, contestation ${node?.contestation ?? "?"})`
        : ""),
    `  How it was funded: ${chainText}.` +
      (self?.spent_micro_usd != null ? ` Spent so far: ${owls(self.spent_micro_usd)} owls.` : ""),
    ...(p.done_so_far ? [`  What it has established so far: ${p.done_so_far}`] : []),
    ...(bought.length
      ? [
          `  What it has already commissioned: ` +
            bought.map((b) => `${b.kind} (${owls(b.spent)} of ${owls(b.amount)} owls, ${b.status})`).join("; ") +
            `.`,
        ]
      : []),
    `  Plan: ${p.plan}`,
    ...(p.why ? [`  Why: ${p.why}`] : []),
    ...(p.if_refused ? [`  If refused: ${p.if_refused}`] : []),
    ...(p.status === "escalated" && p.reason ? [`  The officer's note: ${p.reason}`] : []),
    ...(p.status === "pending" && p.reason?.startsWith("Held until") ? [`  ${p.reason}`] : []),
    ...(p.reason?.startsWith("Held until") ? [(await heldRunsText(p.hold_refs)).replace(/^\n/, "")].filter(Boolean) : []),
    ...(siblings.length
      ? [
          `  Its neighbours (other premises of the same parent): ` +
            siblings
              .map((x) => `${x.id} ("${x.text}", ${x.status ?? "unassessed"}${x.asks ? `, ${x.asks} ask(s) open here` : ""})`)
              .join("; ") +
            `.`,
        ]
      : []),
    `  Past asks like this (${p.kind} from ${p.requester_agent ?? "agents"} to this mandate): ` +
      (r.n > 0
        ? `${r.n} decided, ${r.granted} granted (${owls(r.granted_owls)} owls) and ${r.refused} refused. Of the granted, ` +
          `${r.concluded} have been assessed since, and in ${r.moved} of those the status or the confidence moved; ` +
          `a move is information gained, not a verdict the money bought.`
        : "none decided yet."),
    ...(latest
      ? [`  A run waits on this: hold it, if at all, no later than ${latest.toISOString().slice(0, 16).replace("T", " ")} UTC.`]
      : []),
  ].join("\n");
}

/**
 * What the runs a hold waited on came to, for a petition or item back from
 * its hold (#1412). The hold named them (until_runs) because their results
 * would decide it, and the returned item carried only the criteria: an
 * officer deciding a held item after its ingest settled could not see what
 * the ingest produced. For each run: what it was, how it ended, what it
 * spent, and what came of it (a Steward pass's outcome, a cancelled row's
 * reason). For an ingest, its extraction: the source, how many claims it
 * drew and matched, any problem the Extractor reported with the document
 * (an abstract only, a partial copy), and the nodes the source now carries,
 * most important first, by id for get_claim. "" when the hold named no run.
 */
export async function heldRunsText(refs: readonly string[] | null | undefined): Promise<string> {
  const ids = [...new Set((refs ?? []).map(String))].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (ids.length === 0) return "";
  const runs = await rawQuery<{
    id: string; kind: string; label: string; status: string; claim_id: string | null; target_ref: string | null;
    metered_cost_micro_usd: number | null; outcome: PassOutcome | null; closed_reason: string | null; node_text: string | null;
  }>(
    `SELECT a.id, a.kind, a.label, a.status, a.claim_id, a.target_ref, a.metered_cost_micro_usd, a.outcome,
            a.closed_reason, left(c.text, 120) AS node_text
       FROM actions a LEFT JOIN claims c ON c.id = a.claim_id
      WHERE a.id = ANY($1::uuid[])`,
    [ids]
  );
  const lines: string[] = [];
  for (const id of ids) {
    const a = runs.find((r) => r.id === id);
    if (!a) {
      lines.push(`  - ${id}: no run with this id is on the ledger at this label.`);
      continue;
    }
    const what =
      `${a.label} (${a.kind}` +
      (a.claim_id ? ` on ${a.claim_id}${a.node_text ? ` "${a.node_text}"` : ""}` : a.target_ref ? ` · ${a.target_ref}` : "") +
      `, ${a.id})`;
    const ended =
      a.status === "done"
        ? `done, spending ${owls(a.metered_cost_micro_usd)} owls`
        : a.status === "cancelled"
          ? `cancelled${a.closed_reason ? `: ${a.closed_reason}` : ""}`
          : a.status;
    lines.push(`  - ${what}: ${ended}.` + (a.outcome ? ` It ${outcomeClause(a.outcome)}` : ""));
    if (a.kind === "ingest") lines.push(...(await ingestResultLines(a.id)));
  }
  return `\n  What the runs it was held for came to:\n${lines.join("\n")}`;
}

/** An ingest run's extraction, as heldRunsText reports it. */
async function ingestResultLines(actionId: string): Promise<string[]> {
  const [x] = await rawQuery<{
    job_status: string; source_id: string | null; title: string | null; url: string | null;
    claims_extracted: number | null; claims_created: number | null; claims_matched: number | null;
    claims_undecided: number | null; document_problem: string | null; document_problem_note: string | null;
  }>(
    `SELECT j.status AS job_status, s.id AS source_id, s.title, s.url,
            e.claims_extracted, e.claims_created, e.claims_matched, e.claims_undecided,
            e.document_problem, e.document_problem_note
       FROM jobs j
       LEFT JOIN sources s ON s.id::text = j.input->>'sourceId'
       LEFT JOIN source_extractions e ON e.job_id = j.id
      WHERE j.action_id = $1
      ORDER BY j.created_at DESC LIMIT 1`,
    [actionId]
  );
  if (!x) return ["    No extraction was submitted for it."];
  const out = [
    `    Source ${x.source_id ?? "?"}${x.title ? ` ("${x.title.slice(0, 120)}")` : ""}${x.url ? ` at ${x.url}` : ""}; ` +
      `extraction ${x.job_status}` +
      (x.claims_extracted != null
        ? `: ${x.claims_extracted} proposition(s) drawn, ${x.claims_created ?? 0} new node(s), ${x.claims_matched ?? 0} matched to nodes ` +
          `the graph held${x.claims_undecided ? `, ${x.claims_undecided} left undecided by the Matcher` : ""}.`
        : "."),
  ];
  if (x.document_problem) {
    out.push(`    The Extractor reported a problem with the document (${x.document_problem})${x.document_problem_note ? `: ${x.document_problem_note}` : "."}`);
  }
  if (x.source_id) {
    const nodes = await rawQuery<{ id: string; text: string; importance: number | null }>(
      `SELECT c.id, left(c.text, 100) AS text, ${importanceSql("c")} AS importance
         FROM claims c
        WHERE c.state = 'active'
          AND c.id IN (SELECT ci.claim_id FROM claim_instances ci WHERE ci.source_id = $1 AND ci.detached_at IS NULL)
        ORDER BY ${importanceSql("c")} DESC NULLS LAST
        LIMIT ${HELD_INGEST_NODES_SHOWN}`,
      [x.source_id]
    );
    if (nodes.length) {
      out.push(
        `    Nodes the source now carries, most important first (open any with get_claim): ` +
          nodes.map((n) => `${n.id} ("${n.text}", importance ${n.importance ?? "?"})`).join("; ") +
          `.`
      );
    }
  }
  return out;
}

/** How many of an ingested source's nodes a returned hold lists; query_sql reads the rest. */
const HELD_INGEST_NODES_SHOWN = 10;

async function describeItem(i: InboxItem, label: string): Promise<string> {
  const detail = Object.entries(i.detail ?? {})
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("; ");
  const work = await itemWorkState(i);
  return (
    `[${label}] ${i.kind} · from ${i.source} · ${ago(i.created_at)}` +
    (i.target_node_id
      ? ` · ${i.target_node_id} ("${(i.node_text ?? "").slice(0, 120)}", importance ${i.importance ?? "?"}, contestation ${i.contestation ?? "?"})`
      : i.target_ref
        ? ` · ${i.target_ref}`
        : "") +
    `\n  ${i.summary}` +
    (detail ? `\n  ${detail}` : "") +
    (work ? `\n  ${work}` : "") +
    (i.escalation_note ? `\n  The officer's note: ${i.escalation_note}` : "") +
    (await heldRunsText(i.hold_refs))
  );
}

/**
 * What the sitting's own budget is, said apart from what the officer may
 * commit (#1049). They are different money: the sitting's budget
 * (withPassBudget, OFFICER_RUN_BUDGET_OWLS) meters only this run's model
 * tokens, while a commission, grant or follow-up is paid from the mandate's
 * escrow (commissionNodePass, payer grant), bounded by the per-decision
 * limit, the pace and what the escrow holds uncommitted. The generic
 * run-budget sentence spoke of paying "from your mandate's money" and of
 * declining what "the remaining budget cannot cover", and an officer read a
 * 1-owl sitting budget as a cap on a 5.5-owl pass its 6-owl limit allowed,
 * and escalated it. Both figures are in owls; the dollars beside the
 * sitting's match the spend line after each turn (an owl covers a dollar of
 * metered cost). limitMicroUsd is null for a run with no delegated limit.
 */
export function sittingBudgetSentence(sittingMicroUsd: number | null, limitMicroUsd: number | null): string {
  if (sittingMicroUsd == null) return "";
  const sitting = owls(sittingMicroUsd);
  return (
    `This sitting has a budget of ${sitting} owl${sitting === 1 ? "" : "s"} ` +
    `($${(sittingMicroUsd / 1_000_000).toFixed(2)}) from the mandate's money. It pays only for your own reading ` +
    `and deciding here, model tokens and any paid tool at real cost, and it is what the spend line after each ` +
    `turn counts; what it does not spend goes back to the mandate. It is not a limit on what you commit: ` +
    `commissions, grants and follow-ups are paid from the mandate's escrow, not this sitting's budget` +
    (limitMicroUsd != null ? `, up to ${owls(limitMicroUsd)} owls in one decision` : "") +
    `, within the pace and what the escrow holds uncommitted.`
  );
}

async function buildBrief(
  grant: GrantRow,
  role: Role,
  petitions: PetitionRow[],
  items: InboxItem[],
  labels: Map<string, { petition?: PetitionRow; item?: InboxItem }>
): Promise<string> {
  const policy = await getOperatingPolicy(grant.id);
  const limit = officerLimit(policy);
  // Officers commit from outside the reserve; the Grantmaker may draw on it.
  const pace = await paceRoom(grant.id, role === "officer" ? "delegated" : "grantmaker");
  const [deciding] = await rawQuery<{ deciding: number; spent: number }>(
    `SELECT COALESCE(SUM(al.spent_micro_usd) FILTER (WHERE al.exclusion_group LIKE 'officer:%' OR al.exclusion_group LIKE 'escalation:%'), 0)::bigint AS deciding,
            COALESCE(SUM(al.spent_micro_usd), 0)::bigint AS spent
       FROM minerval_whole.allocation_money al
      WHERE al.grant_id = $1 AND al.created_at > now() - interval '7 days'`,
    [grant.id]
  );
  const decidingShare =
    Number(deciding?.spent ?? 0) > 0 ? Math.round((100 * Number(deciding!.deciding)) / Number(deciding!.spent)) : 0;
  // The mandate's recent decisions, and every decision ever made on the
  // nodes in front of the officer now, so a branch is judged as a branch.
  const targets = [
    ...petitions.map((p) => p.requester_node_id),
    ...items.map((i) => i.target_node_id),
  ].filter((x): x is string => Boolean(x));
  const decisions = await rawQuery<{ created_at: string; decided_by: string; item_kind: string; decision: string; target: string | null; owls_micro_usd: number | null; reason: string | null }>(
    `(SELECT created_at, decided_by, item_kind, decision, target, owls_micro_usd, reason
        FROM mandate_decisions WHERE grant_id = $1 AND created_at > now() - interval '14 days'
       ORDER BY created_at DESC LIMIT 40)
     UNION
     (SELECT created_at, decided_by, item_kind, decision, target, owls_micro_usd, reason
        FROM mandate_decisions WHERE grant_id = $1 AND target = ANY($2::text[])
       ORDER BY created_at DESC LIMIT 20)
     ORDER BY created_at DESC`,
    [grant.id, targets]
  );
  // What else the money could buy now: work waiting in front of the mandate
  // beyond this brief, and open work on the nodes it has paid for before.
  const [elsewhere] = await rawQuery<{ held: number; more_items: number; orders: number }>(
    `SELECT (SELECT count(*) FROM petitions WHERE grant_id = $1 AND status = 'held')::int AS held,
            GREATEST(0, (SELECT count(*) FROM mandate_inbox WHERE grant_id = $1 AND handled_at IS NULL
                          AND escalated_at IS NULL AND held_until IS NULL) - $2)::int AS more_items,
            (SELECT count(*) FROM jsonb_array_elements(COALESCE((SELECT plan->'items' FROM grants WHERE id = $1), '[]'::jsonb)) it
              WHERE it->'ledger'->>'status' = 'waiting')::int AS orders`,
    [grant.id, items.length]
  );
  // What is held on the nodes in front of this sitting, by id: what is here
  // may settle what a hold was waiting for (#1816). Only the officers' own.
  const heldHere = await rawQuery<{ id: string; what: string; node: string; until: string; reason: string | null }>(
    `SELECT id, kind || ' petition' AS what, requester_node_id AS node, held_until::text AS until, hold_reason AS reason
       FROM petitions
      WHERE grant_id = $1 AND status = 'held' AND decided_by = 'officer' AND sensitivity_label = $3
        AND requester_node_id = ANY($2::uuid[])
     UNION ALL
     SELECT id, kind || ' item', target_node_id, held_until::text, hold_reason
       FROM mandate_inbox
      WHERE grant_id = $1 AND handled_at IS NULL AND held_until IS NOT NULL AND escalated_at IS NULL
        AND sensitivity_label = $3 AND target_node_id = ANY($2::uuid[])
      ORDER BY until`,
    [grant.id, targets, currentLabel()]
  );
  const openWork = await rawQuery<{ id: string; kind: string; claim_id: string; text: string; importance: number | null; est: number }>(
    `SELECT DISTINCT ON (a.claim_id) a.id, a.kind, a.claim_id, left(c.text, 80) AS text, ${importanceSql("c")} AS importance,
            a.cost_est_micro_usd AS est
       FROM actions a JOIN claims c ON c.id = a.claim_id
      WHERE a.status = 'open' AND a.kind IN ('assess', 'reassess')
        AND c.id IN (SELECT al.claim_id FROM minerval_whole.allocation_money al WHERE al.grant_id = $1 AND al.claim_id IS NOT NULL
                     UNION SELECT cr.child_claim_id FROM claim_relationships cr
                            WHERE cr.parent_claim_id IN (SELECT al.claim_id FROM minerval_whole.allocation_money al
                                                          WHERE al.grant_id = $1 AND al.claim_id IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM minerval_whole.allocation_money x WHERE x.exclusion_group = a.exclusion_group
                         AND x.released_at IS NULL AND x.commissioned_by IS NOT NULL)
      ORDER BY a.claim_id, ${importanceSql("c")} DESC NULLS LAST
      LIMIT 30`,
    [grant.id]
  ).then((rows) => rows.sort((x, y) => Number(y.importance ?? 0) - Number(x.importance ?? 0)).slice(0, 8));

  const petitionText: string[] = [];
  for (const [i, p] of petitions.entries()) {
    const label = `p${i + 1}`;
    labels.set(label, { petition: p });
    petitionText.push(await describePetition(p, label));
  }
  const itemText: string[] = [];
  for (const [i, it] of items.entries()) {
    const label = `i${i + 1}`;
    labels.set(label, { item: it });
    itemText.push(await describeItem(it, label));
  }
  const waiting = petitions.filter((p) => p.waiting).length;

  const head =
    `## Inbox for ${grant.title ?? "this mandate"}\n\n` +
    `${petitions.length + items.length} item(s)` +
    (waiting > 0 ? `; ${waiting} have a run waiting on your answer: decide those first` : "") +
    `. ${describeLimit(limit)}`;

  return [
    head,
    `## Position\n\n` +
      (pace ? `${pace.sentence} ` : "") +
      `Deciding has cost ${decidingShare}% of the mandate's spend over the last seven days. ` +
      sittingBudgetSentence(runBudget()?.ceilingMicroUsd ?? null, role === "officer" ? limit.microUsd : null),
    `## What else the money could buy\n\n` +
      `Beyond this brief: ${elsewhere?.more_items ?? 0} more inbox item(s) waiting for the next sitting, ` +
      `${elsewhere?.held ?? 0} petition(s) held, ${elsewhere?.orders ?? 0} plan order(s) waiting for room. ` +
      (openWork.length
        ? `Open, unpaid work on nodes this mandate has paid for before or their premises, most important first ` +
          `(an estimate beside each): ` +
          openWork.map((w) => `${w.kind} on ${w.claim_id} ("${w.text}", importance ${w.importance ?? "?"}, about ${owls(w.est)} owls)`).join("; ") +
          `. Weigh each ask against these as well as on its own.`
        : `No open, unpaid work on the nodes this mandate has paid for before.`),
    `## The mandate\n\nTerms, as its funder approved them: ${grant.title ?? "(untitled)"}. ${grant.objective ?? ""}\n\n` +
      `Operating policy:\n\n${renderOperatingPolicy(policy)}`,
    `## Decisions (${decisions.length}: the last fourteen days', and every one on the nodes in front of you; newest first)\n\n` +
      (decisions.length
        ? decisions
            .map(
              (d) =>
                `- ${d.created_at.toString().slice(0, 10)} · ${d.decided_by} · ${d.item_kind} · ${d.decision}` +
                (d.target ? ` · ${d.target}` : "") +
                (d.owls_micro_usd ? ` · ${owls(d.owls_micro_usd)} owls` : "") +
                (d.reason ? ` · ${d.reason}` : "")
            )
            .join("\n")
        : "(none yet)"),
    ...(petitionText.length ? [`## Petitions\n\n${petitionText.join("\n\n")}`] : []),
    ...(itemText.length ? [`## Items\n\n${itemText.join("\n\n")}`] : []),
    ...(heldHere.length
      ? [
          `## Held, on the nodes in front of you\n\nEach comes back when its hold ends, and can be decided before then by its id.\n\n` +
            heldHere
              .map((h) => `- ${h.id} · ${h.what} on ${h.node} · held until ${new Date(h.until).toISOString().slice(0, 16).replace("T", " ")} UTC to learn: ${h.reason ?? ""}`)
              .join("\n"),
        ]
      : []),
    role === "officer"
      ? "Act on every item: commission, decide, hold, decline, escalate, or log why you are leaving it. " +
        "Record petition decisions with decide_petitions first, because runs are waiting on them. A petition " +
        "with a run waiting that you neither decide nor hold goes to the Grantmaker when this sitting ends, so " +
        "the run is not left without an answer. " +
        `A sitting reads at most ${ITEMS_PER_SITTING} items; more wait for the next sitting, which follows this one.`
      : "Decide each on its merits and against what else today's money could do. Where an escalation " +
        "shows the operating policy is silent or wrong, fix the operating policy now with " +
        "write_operating_policy, so the officers settle the next one themselves.",
  ].join("\n\n");
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/**
 * Open (or reopen) a sitting's ledger row and commission it from the mandate.
 *
 * The sitting runs here, as soon as the row is claimed: no executor picks
 * this row up later. So the row records the label the sitting runs at
 * (src/labels.ts), which is the mandate's (workMandateInbox). A row left
 * open by a sitting that could not be funded already has it: every sitting
 * of a mandate is at the mandate's label, so the common rule for a reused
 * row (an open one keeps its label, a finished one takes the reopener's)
 * says the same here.
 */
async function commissionSitting(grant: GrantRow, role: Role): Promise<string | null> {
  const config = loadConfig();
  void role;
  const group = OFFICER_GROUP(grant.id);
  const kind = "officer_run";
  const budget = owlsToMicroUsd(config.officerRunBudgetOwls);
  const [row] = await rawQuery<{ id: string; status: string }>(
    `INSERT INTO actions (kind, exclusion_group, variant, target_ref, label, cost_est_micro_usd, sensitivity_label)
     VALUES ($1, $2, 'standard', $3, $4, $5, $6)
     ON CONFLICT (exclusion_group, variant) DO UPDATE
       SET status = CASE WHEN actions.status = 'running' THEN actions.status ELSE 'open' END,
           ${LABEL_ON_REOPEN_SQL},
           updated_at = now()
     RETURNING id, status`,
    [kind, group, grant.id, "Program officer sitting", budget, currentLabel()]
  );
  if (!row || row.status === "running") return null;
  const placed = await placeCommission({
    group,
    actionId: row.id,
    claimId: null,
    payer: { kind: "grant", grantId: grant.id },
    budget,
    commissionedBy: "system",
    brief: null,
    reason: "Working the mandate's inbox",
  });
  if (!placed.ok) return null;
  if (!(await claimAction(row.id))) return null;
  return row.id;
}

async function runRole(grant: GrantRow, role: Role): Promise<{ ran: boolean }> {
  const config = loadConfig();
  const petitions = await petitionsFor(grant.id, role);
  const items = await itemsFor(grant.id, role);
  if (petitions.length + items.length === 0) return { ran: false };
  const actionId = await commissionSitting(grant, role);
  if (!actionId) return { ran: false };

  const policy = await getOperatingPolicy(grant.id);
  const limit = officerLimit(policy);
  const labels = new Map<string, { petition?: PetitionRow; item?: InboxItem }>();
  const decidedBy = "officer" as const;
  const model = config.programOfficerModel;
  const system = getProgramOfficerSystemPromptBlocks();
  const budget = owlsToMicroUsd(config.officerRunBudgetOwls);

  let billed = 0;
  try {
    const metered = await runWithUsageContext({ userId: grant.funder_user_id, jobId: grant.budget_job_id, claimId: null }, () =>
      withPassBudget({ microUsd: budget, source: "your mandate's money", funding: { actionId, grantId: grant.id } }, () =>
        withAgent("program_officer", async () => {
          // A mandate made before grantmaking was public keeps its promise
          // (private-grantmaking.ts); any other sitting is public.
          await keepGrantmakingPromise({ grantId: grant.id });
          const brief = await buildBrief(grant, role, petitions, items, labels);
          // Every agent carries the report channel (#366): a sitting that meets a
          // broken tool or an impossible result says so, as every other agent can.
          const reportTools = createReportTools({ model });
          const candidateTools = createCandidateTools();
          // The systems this deployment is connected to, where an
          // administrator offered them to program officers: a petition or
          // an item may turn on what they hold. Read, never kept.
          const connectionTools = await createConnectionTools({ config, role: "program_officer", keeps: false });
          const generic = createOfficerGenericTools(model, grant.skills);
          await withSkills([], () =>
            toolUseLoop({
              initialMessages: [{ role: "user", content: brief + generic.pointerNote }],
              tools: [
                ...getOfficerToolDefinitions(role),
                ...generic.definitions,
                ...reportTools.definitions, ...candidateTools.definitions,
                ...connectionTools.definitions,
              ],
              system: withConnectionsBlock(system, connectionTools),
              model,
              maxIterations: RUN_TURN_GUARD,
              executeTool: async (name, input) => {
                const general = await generic.execute(name, input);
                if (general !== null) return general;
                const report = await reportTools.execute(name, input);
                if (report !== null) return report;
                const candidate = await candidateTools.execute(name, input);
                if (candidate !== null) return candidate;
                const connection = await connectionTools.execute(name, input);
                if (connection !== null) return connection;
                return executeOfficerTool(name, input, { grant, role, labels, limitMicroUsd: limit.microUsd, decidedBy });
              },
            })
          );
        })
      )
    );
    billed = metered.billedMicroUsd;
  } catch (err) {
    await releaseAction(actionId).catch(() => {});
    throw err;
  }
  await completeAction(actionId, billed, { meteredJobId: grant.budget_job_id });

  // A waiting run is owed an answer: what the officer left undecided goes to
  // the Grantmaker now, into its session (the officer's brief says so).
  if (role === "officer") {
    const left = await rawQuery<{ id: string; kind: string; requester_node_id: string | null }>(
      `UPDATE petitions SET status = 'escalated',
              reason = COALESCE(reason, 'The officer did not decide it; a run is waiting.')
        WHERE grant_id = $1 AND status = 'pending' AND waiting AND sensitivity_label = $2
        RETURNING id, kind, requester_node_id`,
      [grant.id, currentLabel()]
    );
    const { recordEvent } = await import("../../services/event-service.js");
    for (const p of left) {
      await recordEvent({
        kind: "escalated",
        grantId: grant.id,
        nodeId: p.requester_node_id,
        refs: { petition: p.id },
        summary: `A ${p.kind} petition with a run waiting was left undecided by your officer, so it comes to you.`,
        payload: { waiting: true },
      });
    }
  }
  return { ran: true };
}

/**
 * One sitting on a mandate's inbox, by its program officer. What the officer
 * escalates reaches the Grantmaker in its own session, as an event it is
 * subscribed to (mandate-review.ts), not in a sitting of its own.
 *
 * A sitting is the mandate's work and runs at the mandate's label
 * (src/labels.ts), whoever holds it: the scheduler's sweep, a note raised to
 * the mandate, or a petitioner's own run waiting for its answer. It works
 * the petitions and items of that label and no others: the count below is
 * of everything waiting, and a role that finds nothing of its own label to
 * read opens no run (runRole).
 */
export async function workMandateInbox(grantId: string): Promise<void> {
  const config = loadConfig();
  if (config.officerBatchMs > 0) await new Promise((r) => setTimeout(r, config.officerBatchMs));
  const grant = await loadGrant(grantId);
  if (!grant) return;
  // Curation items are snapshots; the sitting reads them as the ledger has
  // them now, with what opened each row, and none whose row has closed (#955).
  await refreshCurationInboxItems(grantId).catch((err) =>
    console.warn(`[officer] refreshing curation items for ${grantId} failed:`, err instanceof Error ? err.message : err)
  );
  await runAtMandateLabel(grant.id, async () => {
    const waiting = await inboxWaiting(grantId);
    if (waiting.officer > 0) await runRole(grant, "officer");
  });
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

interface ToolCtx {
  grant: GrantRow;
  role: Role;
  labels: Map<string, { petition?: PetitionRow; item?: InboxItem }>;
  limitMicroUsd: number;
  decidedBy: "officer" | "grantmaker";
}

async function logDecision(ctx: ToolCtx, input: { itemKind: string; decision: string; target?: string | null; owls?: number | null; reason?: string | null; actionId?: string | null }) {
  await rawQuery(
    `INSERT INTO mandate_decisions (grant_id, decided_by, item_kind, decision, target, owls_micro_usd, reason, action_id, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [ctx.grant.id, ctx.decidedBy, input.itemKind, input.decision, input.target ?? null, input.owls ?? null, input.reason ?? null, input.actionId ?? null, currentLabel()]
  );
}

async function markHandled(ctx: ToolCtx, item: InboxItem | undefined) {
  if (!item) return;
  await rawQuery(`UPDATE mandate_inbox SET handled_at = now(), handled_by = $2 WHERE id = $1`, [item.id, ctx.decidedBy]);
}

/** How much of each item closed with a commission its result repeats. */
const CLOSED_ITEM_CHARS = 300;

/**
 * After a commission on a ledger row: the item it names is handled, and so is
 * every other open item asking for the same work (closeItemsAnsweredBy).
 * Returns what the decider is told of it: those others, whose words its brief
 * may not carry, and, for a node's pass newly bought, that the node was
 * assessed after the work was asked for.
 */
async function markAnswered(
  ctx: ToolCtx,
  input: { item: InboxItem | undefined; actionId: string; nodeId: string | null; bought: boolean }
): Promise<string> {
  await markHandled(ctx, input.item);
  const closed = await closeItemsAnsweredBy({ grantId: ctx.grant.id, actionId: input.actionId, handledBy: ctx.decidedBy });
  const labelOf = (id: string) => [...ctx.labels].find(([, e]) => e.item?.id === id)?.[0] ?? id;
  let note = "";
  const asked = [...closed.map((c) => c.created_at), ...(input.item ? [input.item.created_at] : [])].map((t) => new Date(t).getTime());
  if (input.nodeId && input.bought && asked.length) {
    const judged = await judgedAt(input.nodeId);
    if (judged && judged.getTime() > Math.min(...asked)) {
      note += ` The node was last assessed ${judged.toISOString().slice(0, 16).replace("T", " ")} UTC, after this work was asked for; this is a further pass.`;
    }
  }
  const others = closed.filter((c) => c.id !== input.item?.id);
  if (others.length) {
    note +=
      ` Also marked handled, asking for the same work: ` +
      others.map((c) => `${labelOf(c.id)} from ${c.source} ("${c.summary.slice(0, CLOSED_ITEM_CHARS)}")`).join("; ") +
      `.` +
      (input.nodeId ? ` Commissioning the node again while the pass is paid for adds a brief to its inbox at no cost.` : "");
  }
  return note;
}

const NOT_FOUND = "No petition or inbox item of this mandate has that label or id.";

/**
 * The petition or item a tool call names: by its label in the brief, or by
 * id, any of the mandate's at this run's label, whether or not the brief
 * listed it (held, escalated during a sitting, or past what one brief
 * reads). Read afresh, so a call acts on it as it stands now (#1816).
 */
async function findAsk(ctx: ToolCtx, ref: unknown): Promise<{ petition?: PetitionRow; item?: InboxItem } | null> {
  const named = String(ref ?? "").trim();
  const entry = ctx.labels.get(named);
  const id = entry?.petition?.id ?? entry?.item?.id ?? named;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
  const [mine] = await rawQuery<{ id: string }>(
    `SELECT id FROM petitions WHERE id = $1 AND grant_id = $2 AND sensitivity_label = $3`,
    [id, ctx.grant.id, currentLabel()]
  );
  const petition = mine ? await getPetition(mine.id) : null;
  if (petition) return { petition };
  const [item] = await rawQuery<InboxItem>(
    `${itemSelect()} WHERE i.id = $1 AND i.grant_id = $2 AND i.sensitivity_label = $3`,
    [id, ctx.grant.id, currentLabel()]
  );
  return item ? { item } : null;
}

const alreadyHandled = (item: InboxItem) =>
  item.handled_at
    ? `That item was already handled (${new Date(item.handled_at).toISOString().slice(0, 16).replace("T", " ")} UTC, by the ${item.handled_by ?? "mandate"}); nothing was changed.`
    : null;

/**
 * The entries of a call that takes a list of them, or, for a call with no
 * list or an empty one, what the caller is told instead (#1820).
 */
function entriesOf(input: Record<string, unknown>, field: string, each: string): { entries: Array<Record<string, unknown>> } | { refusal: string } {
  const given = input[field];
  const wanted = `${field} must be a list with at least one entry, each an object with ${each}. Nothing was done.`;
  if (!Array.isArray(given)) {
    return { refusal: JSON.stringify({ success: false, message: `${given === undefined ? `${field} is missing` : `${field} is not a list`}: ${wanted}` }) };
  }
  if (given.length === 0) return { refusal: JSON.stringify({ success: false, message: `${field} is empty: ${wanted}` }) };
  if (given.some((x) => typeof x !== "object" || x === null || Array.isArray(x))) {
    return { refusal: JSON.stringify({ success: false, message: `${field} holds an entry that is not an object: ${wanted}` }) };
  }
  return { entries: given as Array<Record<string, unknown>> };
}

export async function executeOfficerTool(name: string, input: Record<string, unknown>, ctx: ToolCtx): Promise<string> {
  const graph = await executeGraphReadTool(name, input);
  if (graph !== null) return graph;
  const sqlOut = await executeSqlTool(name, input);
  if (sqlOut !== null) return sqlOut;
  const feedItems = await executeFeedItemsTool(name, input);
  if (feedItems !== null) return feedItems;
  const sessionFiles = await executeSessionFilesTool(name, input);
  if (sessionFiles !== null) return sessionFiles;
  const lookout = await executeLookoutTool(name, input, {
    poster: { kind: "mandate", grantId: ctx.grant.id },
    createdBy: ctx.decidedBy,
  });
  if (lookout !== null) return lookout;
  if (name === "cost_sheet") return executeSkillTool(name, input, { role: "program-officer" });

  if (name === "decide_petitions") {
    const given = entriesOf(input, "decisions", "petition, decision and reason");
    if ("refusal" in given) return given.refusal;
    const results: Array<{ petition: string; ok: boolean; message: string }> = [];
    for (const d of given.entries) {
      const label = String(d.petition ?? "");
      const p = (await findAsk(ctx, label))?.petition;
      if (!p) {
        results.push({ petition: label, ok: false, message: "No petition to this mandate has that label or id." });
        continue;
      }
      const decision = String(d.decision ?? "") as DecisionKind;
      if (!["grant", "refuse", "follow_up"].includes(decision)) {
        results.push({ petition: label, ok: false, message: "decision must be grant, refuse or follow_up." });
        continue;
      }
      const amount = d.owls != null ? owlsToMicroUsd(Number(d.owls)) : undefined;
      const effective = decision === "refuse" ? 0 : amount ?? Number(p.asked_micro_usd);
      if (ctx.role === "officer" && effective > ctx.limitMicroUsd) {
        results.push({
          petition: label,
          ok: false,
          message: `That is more than your limit of ${owls(ctx.limitMicroUsd)} owls in one decision. Escalate it.`,
        });
        continue;
      }
      const r = await decidePetition({
        petitionId: p.id,
        decision,
        owlsMicroUsd: amount,
        reason: String(d.reason ?? ""),
        decidedBy: ctx.decidedBy,
      });
      results.push({ petition: label, ok: r.ok, message: r.message });
    }
    return JSON.stringify({ success: results.some((r) => r.ok), results });
  }

  if (name === "commission") {
    const given = entriesOf(input, "entries", "budget_owls, brief and reason, and what it pays for (target, action_id or kind)");
    if ("refusal" in given) return given.refusal;
    const results: Array<{ target: string; ok: boolean; message: string }> = [];
    for (const e of given.entries) {
      const target = String(e.target ?? "").trim();
      const budget = owlsToMicroUsd(Number(e.budget_owls ?? 0));
      if (ctx.role === "officer" && budget > ctx.limitMicroUsd) {
        results.push({ target, ok: false, message: `More than your limit of ${owls(ctx.limitMicroUsd)} owls in one decision. Escalate it.` });
        continue;
      }
      const named = e.item ? await findAsk(ctx, e.item) : null;
      const item = named?.item;
      if (e.item && !item) {
        results.push({
          target,
          ok: false,
          message:
            (named?.petition ? "`item` takes an inbox item, and that is a petition, which decide_petitions answers." : NOT_FOUND) +
            " Nothing was commissioned.",
        });
        continue;
      }
      if (e.public === true) {
        // Done on the public graph and paid from here (public-funding-service.ts).
        const kind = String(e.kind ?? "pass");
        if (kind !== "pass" || e.action_id) {
          results.push({ target, ok: false, message: NOT_A_PUBLIC_PASS });
          continue;
        }
        const res = await fundPublicWork({
          payer: { kind: "grant", grantId: ctx.grant.id },
          target: { kind: "node", nodeId: target, tier: e.tier === "strong" ? "strong" : "standard", brief: String(e.brief ?? "") },
          budgetMicroUsd: budget,
          reason: String(e.reason ?? ""),
          agent: ctx.decidedBy === "officer" ? "program_officer" : "grantmaker",
        });
        if (res.ok) {
          await markHandled(ctx, item);
          await logDecision(ctx, {
            itemKind: "commission",
            decision: res.state === "placed" ? "paid for work on the public graph" : "offered to pay for work on the public graph",
            target,
            owls: budget,
            reason: String(e.reason ?? ""),
          });
        }
        results.push({ target, ok: res.ok, message: res.ok ? res.note : res.message });
        continue;
      }
      if (e.kind === "eval_session") {
        // An officer may commission one too: the report goes to the
        // mandate's inbox, so no session needs to wait for it.
        const r = await commissionEvalSession({
          payer: { kind: "grant", grantId: ctx.grant.id },
          brief: String(e.brief ?? ""),
          budgetMicroUsd: budget,
          requestedBy: ctx.decidedBy === "officer" ? "program_officer" : "grantmaker",
          requesterRunId: getUsageContext().runId ?? null,
          grantId: ctx.grant.id,
          deliverToNode: null,
          claimIds: target ? [target] : [],
        });
        if (r.ok) {
          await markHandled(ctx, item);
          await logDecision(ctx, { itemKind: "commission", decision: "commissioned an eval session", target: r.sessionId, owls: budget, reason: String(e.reason ?? ""), actionId: r.actionId });
          results.push({
            target: `eval session ${r.sessionId}`,
            ok: true,
            message:
              `Commissioned eval session ${r.sessionId} at ${owls(budget)} owls. It runs on its own for hours; its report ` +
              `comes to the mandate's inbox` + (target ? `, filed as a source on ${target}` : "") +
              `, and its code changes go to a branch a person reviews.`,
          });
        } else {
          results.push({ target: "eval session", ok: false, message: r.message });
        }
        continue;
      }
      if (e.kind === "experiment_session") {
        // Like an eval session: the report goes to the mandate's inbox.
        const r = await commissionExperimentSession({
          payer: { kind: "grant", grantId: ctx.grant.id },
          brief: String(e.brief ?? ""),
          budgetMicroUsd: budget,
          requestedBy: ctx.decidedBy === "officer" ? "program_officer" : "grantmaker",
          requesterRunId: getUsageContext().runId ?? null,
          grantId: ctx.grant.id,
          deliverToNode: null,
          claimIds: target ? [target] : [],
        });
        if (r.ok) {
          await markHandled(ctx, item);
          await logDecision(ctx, { itemKind: "commission", decision: "commissioned an experiment session", target: r.sessionId, owls: budget, reason: String(e.reason ?? ""), actionId: r.actionId });
          results.push({
            target: `experiment session ${r.sessionId}`,
            ok: true,
            message:
              `Commissioned experiment session ${r.sessionId} at ${owls(budget)} owls. It runs on its own for hours; its ` +
              `report and pre-registration come to the mandate's inbox` + (target ? `, filed as a source on ${target}` : "") + `.`,
          });
        } else {
          results.push({ target: "experiment session", ok: false, message: r.message });
        }
        continue;
      }
      if (e.kind === "research") {
        // Research is the Grantmaker's: its report returns into its
        // session, which an officer's sitting does not have.
        if (ctx.role !== "grantmaker") {
          results.push({ target: "research", ok: false, message: "Research is commissioned by the Grantmaker; escalate the item if it needs research." });
          continue;
        }
        const brief = String(e.brief ?? "").trim();
        if (brief.length < 80) {
          results.push({ target: "research", ok: false, message: "A research brief is the Researcher's whole task: the question, the context, what a good answer looks like, where to start (at least 80 characters)." });
          continue;
        }
        const { commissionResearch } = await import("../../services/research-commission-service.js");
        const tierRaw = String(e.research_tier ?? "standard");
        const r = await commissionResearch({
          payer: { kind: "grant", grantId: ctx.grant.id },
          nodeId: null,
          task: brief,
          budgetMicroUsd: budget,
          tier: tierRaw === "strong" || tierRaw === "cheap" ? tierRaw : "standard",
          requestedBy: "grantmaker",
          wait: true,
          grantId: ctx.grant.id,
          contributionBudgetMicroUsd: owlsToMicroUsd(Number(e.contribution_budget_owls ?? 0)),
        });
        if (r.ok) {
          await markHandled(ctx, item);
          await logDecision(ctx, { itemKind: "commission", decision: "commissioned research", target: r.runId, owls: budget, reason: String(e.reason ?? ""), actionId: r.actionId });
          results.push({
            target: `research ${r.runId}`,
            ok: true,
            message: (r.waits
              ? `Commissioned research run ${r.runId} at ${owls(budget)} owls. It runs on its own; its report arrives in your session (in a tool result, or waking you if you have paused).`
              : `Commissioned research run ${r.runId} at ${owls(budget)} owls; this run has no session to receive the report, so read it later with get_research_run.`) +
              (r.note ? ` ${r.note}` : ""),
          });
        } else {
          results.push({ target: "research", ok: false, message: r.message });
        }
        continue;
      }
      const actionId = typeof e.action_id === "string" && e.action_id.trim() ? e.action_id.trim() : null;
      if (actionId) {
        const r = await commissionAction({
          payer: { kind: "grant", grantId: ctx.grant.id },
          actionId,
          budgetMicroUsd: budget,
          ...(e.tier === "strong" || e.tier === "standard" ? { tier: e.tier } : {}),
          brief: String(e.brief ?? ""),
          reason: String(e.reason ?? ""),
          commissionedBy: ctx.decidedBy === "officer" ? "program_officer" : "grantmaker",
          // A Steward pass named by its row reaches the node as one named by target does.
          message: { trigger: "mandate_plan", sender: { kind: "mandate" } },
        });
        if (r.ok) {
          const answered = await markAnswered(ctx, { item, actionId, nodeId: r.nodeId, bought: r.status === "commissioned" });
          await logDecision(ctx, {
            itemKind: "commission",
            decision: r.status === "commissioned" ? "commissioned" : "already paid for",
            target: actionId,
            owls: r.status === "commissioned" ? budget : null,
            reason: String(e.reason ?? ""),
            actionId,
          });
          results.push({
            target: actionId,
            ok: true,
            message:
              (r.status === "commissioned"
                ? `Commissioned the ${r.kind}${r.tier ? ` on the ${r.tier} tier` : ""} at ${owls(budget)} owls.` + (r.quote ? ` ${r.quote.note}` : "") + (r.waiting ? ` ${r.waiting.note}` : "")
                : `That work already has a ${r.tier ? `${r.tier} pass` : "run"} paid for or underway; nothing more was spent.`) + answered,
          });
        } else {
          results.push({ target: actionId, ok: false, message: r.message });
        }
        continue;
      }
      const res = await commissionNodePass({
        payer: { kind: "grant", grantId: ctx.grant.id },
        claimId: target,
        budgetMicroUsd: budget,
        tier: e.tier === "strong" ? "strong" : "standard",
        brief: String(e.brief ?? ""),
        reason: String(e.reason ?? ""),
        commissionedBy: ctx.decidedBy === "officer" ? "program_officer" : "grantmaker",
        message: { trigger: "mandate_plan", sender: { kind: "mandate" } },
      }).catch((err) => ({ ok: false as const, code: "NOT_FOUND" as const, message: err instanceof Error ? err.message : String(err) }));
      if (res.ok) {
        const answered = await markAnswered(ctx, { item, actionId: res.actionId, nodeId: target, bought: res.status === "commissioned" });
        await logDecision(ctx, {
          itemKind: "commission",
          decision: res.status === "commissioned" ? "commissioned" : "joined a paid pass",
          target,
          owls: res.status === "commissioned" ? budget : null,
          reason: String(e.reason ?? ""),
          actionId: res.actionId,
        });
        results.push({
          target,
          ok: true,
          message:
            (res.status === "commissioned"
              ? `Commissioned a ${res.tier} pass at ${owls(budget)} owls.`
              : `That node already had a ${res.tier} pass paid for; your brief joined its inbox, at no cost.`) +
            commissionNoteText(res) +
            answered,
        });
      } else {
        results.push({ target, ok: false, message: res.message });
      }
    }
    return JSON.stringify({ success: results.some((r) => r.ok), results });
  }

  if (name === "decline") {
    const named = await findAsk(ctx, input.item);
    const item = named?.item;
    if (!item) {
      return JSON.stringify({
        success: false,
        message: named?.petition ? "That is a petition; refuse it with decide_petitions." : NOT_FOUND,
      });
    }
    const handled = alreadyHandled(item);
    if (handled) return JSON.stringify({ success: false, message: handled });
    await markHandled(ctx, item);
    await logDecision(ctx, { itemKind: "decline", decision: "declined", target: item.target_node_id ?? item.target_ref, reason: String(input.reason ?? "") });
    return JSON.stringify({ success: true, message: "Declined and recorded." });
  }

  if (name === "hold") {
    const entry = await findAsk(ctx, input.item);
    if (!entry) return JSON.stringify({ success: false, message: NOT_FOUND });
    const handled = entry.item ? alreadyHandled(entry.item) : null;
    if (handled) return JSON.stringify({ success: false, message: handled });
    const until =
      input.until !== undefined
        ? new Date(String(input.until))
        : new Date(Date.now() + Number(input.in_hours ?? 0) * 3_600_000);
    if (Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) {
      return JSON.stringify({ success: false, message: "Give a time in the future to hold it to: in_hours above zero, or until." });
    }
    const refs = Array.isArray(input.until_runs) ? (input.until_runs as unknown[]).map(String) : [];
    const criteria = String(input.criteria ?? "");
    if (entry.petition) {
      const r = await holdPetition({ petitionId: entry.petition.id, until, refs, criteria, decidedBy: ctx.decidedBy });
      return JSON.stringify({ success: r.ok, message: r.message, ...(r.ok ? { id: entry.petition.id } : {}) });
    }
    if (!criteria.trim()) return JSON.stringify({ success: false, message: "criteria is required." });
    await rawQuery(
      `UPDATE mandate_inbox SET held_until = $2, hold_refs = $3::jsonb, hold_reason = $4 WHERE id = $1`,
      [entry.item!.id, until.toISOString(), JSON.stringify(refs), criteria.trim()]
    );
    await logDecision(ctx, { itemKind: "hold", decision: "held", target: entry.item!.target_node_id ?? entry.item!.target_ref, reason: criteria });
    return JSON.stringify({ success: true, id: entry.item!.id, message: `Held until ${until.toISOString().slice(0, 16).replace("T", " ")} UTC${refs.length ? " or until the named runs settle" : ""}.` });
  }

  if (name === "escalate" && ctx.role === "officer") {
    const entry = await findAsk(ctx, input.item);
    const note = String(input.note ?? "").trim();
    if (!entry) return JSON.stringify({ success: false, message: NOT_FOUND });
    if (!note) return JSON.stringify({ success: false, message: "note is required." });
    if (entry.petition) {
      const sent = await escalatePetition(entry.petition.id, note);
      if (!sent.ok) return JSON.stringify({ success: false, message: sent.message });
      // As it stands now: a refusal taken back has no run waiting on it.
      entry.petition = (await getPetition(entry.petition.id)) ?? entry.petition;
    } else if (entry.item) {
      const handled = alreadyHandled(entry.item);
      if (handled) return JSON.stringify({ success: false, message: handled });
      if (entry.item.escalated_at) return JSON.stringify({ success: false, message: "That item is already with the Grantmaker; nothing was sent." });
      // A held item is the Grantmaker's to decide now, not when the hold ends.
      await rawQuery(`UPDATE mandate_inbox SET escalated_at = now(), escalation_note = $2, held_until = NULL WHERE id = $1`, [entry.item.id, note]);
    }
    await logDecision(ctx, { itemKind: "escalation", decision: "escalated", target: entry.petition?.requester_node_id ?? entry.item?.target_node_id ?? null, reason: note });
    const { recordEvent } = await import("../../services/event-service.js");
    await recordEvent({
      kind: "escalated",
      grantId: ctx.grant.id,
      nodeId: entry.petition?.requester_node_id ?? entry.item?.target_node_id ?? null,
      refs: { petition: entry.petition?.id ?? null, item: entry.item?.id ?? null },
      summary: `Your officer sent you ${entry.petition ? `a ${entry.petition.kind} petition${entry.petition.waiting ? " with a run waiting" : ""}` : "an inbox item"}: ${note}`,
      payload: { waiting: Boolean(entry.petition?.waiting) },
    });
    return JSON.stringify({ success: true, message: "Sent to the Grantmaker." });
  }

  if (name === "log_note") {
    const note = String(input.note ?? "").trim();
    if (!note) return JSON.stringify({ success: false, message: "note is required." });
    await logDecision(ctx, { itemKind: "note", decision: "noted", reason: note });
    return JSON.stringify({ success: true, message: "Logged; the Grantmaker reads it." });
  }

  if (name === "write_operating_policy" && ctx.role === "grantmaker") {
    const res = await writeOperatingPolicy({
      grantId: ctx.grant.id,
      section: (input.section as PolicySection | undefined) ?? null,
      content: String(input.content ?? ""),
      note: String(input.note ?? ""),
      author: "grantmaker",
      officerLimitOwls: input.officer_limit_owls != null ? Number(input.officer_limit_owls) : null,
      reviewPassOwls: input.review_pass_owls != null ? Number(input.review_pass_owls) : null,
    });
    if (!res.ok) return JSON.stringify({ success: false, message: res.message });
    const figuresOnly = !String(input.content ?? "").trim();
    await logDecision(ctx, {
      itemKind: "policy",
      decision: figuresOnly ? "set the policy's figures" : input.section ? `rewrote ${String(input.section)}` : "rewrote the policy",
      reason: String(input.note ?? ""),
    });
    return JSON.stringify({
      success: true,
      message:
        "The operating policy is updated; the officers read it from their next sitting." +
        (input.review_pass_owls != null ? await reviewPassSetNote(ctx.grant.id, Number(input.review_pass_owls)) : ""),
    });
  }

  return JSON.stringify({ success: false, message: `Unknown tool: ${name}` });
}

/**
 * What the Grantmaker is told on setting its review-pass budget: when it
 * applies, and, with figures, when the pace or the escrow cannot fund
 * a pass that size, so the shortfall is known when the figure is chosen.
 */
async function reviewPassSetNote(grantId: string, owls: number): Promise<string> {
  const [g] = await rawQuery<{ pace: unknown; escrow: string; budget_job_id: string }>(
    `SELECT g.pace, j.budget_micro_usd AS escrow, g.budget_job_id
       FROM grants g JOIN budget_jobs j ON j.id = g.budget_job_id WHERE g.id = $1`,
    [grantId]
  ).catch(() => []);
  let note = ` Review passes opened from now on work to ${owls} owls; a pass already running keeps the budget it has.`;
  if (!g) return note;
  const micro = owlsToMicroUsd(owls);
  const floor = loadConfig().reviewPassFloorOwls ?? 1;
  const pace = parsePace(g.pace);
  const window = pace.kind === "steady" ? owlsToMicroUsd(pace.owls) : 0;
  const short = (bound: string) =>
    ` That is more than ${bound}, so a pass will start with what can be found, when that is at least ${floor} owls, ` +
    `and its briefing will say so.`;
  if (window > 0 && micro > window) note += short(`the mandate's whole pace window (${microUsdToOwls(window)} owls)`);
  else {
    const committed = await grantCommittedMicroUsd({ id: grantId, budgetJobId: g.budget_job_id }).catch(() => null);
    const free = committed == null ? null : Math.max(0, Number(g.escrow) - committed);
    if (free != null && micro > free) note += short(`the escrow holds uncommitted (${microUsdToOwls(free)} owls)`);
  }
  return note;
}

/**
 * Hold a sitting for every mandate with something in its inbox that no run
 * is waiting on (what lookouts raised, outcomes, funder notes): the
 * scheduler's sweep. A petition with a run waiting never waits for this; its
 * petitioner holds the sitting itself.
 */
export async function workWaitingInboxes(limit = 20): Promise<number> {
  const { takeInboxLease, releaseInboxLease } = await import("../../services/petition-service.js");
  const grants = await rawQuery<{ id: string }>(
    `SELECT DISTINCT g.id FROM grants g
      WHERE g.status = 'active'
        AND (g.officer_lease_until IS NULL OR g.officer_lease_until < now())
        AND (EXISTS (SELECT 1 FROM mandate_inbox i WHERE i.grant_id = g.id AND i.handled_at IS NULL
                                                     AND i.sensitivity_label = g.sensitivity_label)
             OR EXISTS (SELECT 1 FROM petitions p WHERE p.grant_id = g.id AND p.status IN ('pending', 'escalated')
                                                    AND p.sensitivity_label = g.sensitivity_label))
      LIMIT $1`,
    [limit]
  );
  let n = 0;
  for (const g of grants) {
    if (!(await takeInboxLease(g.id))) continue;
    try {
      await workMandateInbox(g.id);
      n++;
    } catch (err) {
      console.error(`[officer] sitting for ${g.id} failed:`, err instanceof Error ? err.message : err);
    } finally {
      await releaseInboxLease(g.id);
    }
  }
  return n;
}

export const AMEND_OBJECTIVE: Tool = {
  name: "amend_objective",
  description:
    "Change the mandate's title or objective: what its funder approved by funding it. Use it only in " +
    "conversation with the funder, when they ask for the change or agree to one you proposed, and only " +
    "once they have seen the new text. Apply the same duties you had when the mandate was drafted: " +
    "decline a change that tries to steer the graph's conclusions, exactly as you would decline such a " +
    "mandate. The change takes effect at once. Every other funder (users who contributed, and mandates " +
    "that regranted to this one) is told immediately, with the old and new text and your note, and may " +
    "withdraw their unspent share. Afterwards, revise the operating policy so it serves the new " +
    "objective. A platform mandate's terms are re-approved the way it was funded: this records the " +
    "amended draft for that approval instead of applying it. Outside your funder's chat, propose a change to your " +
    "funder with note_to_funder.",
  input_schema: {
    type: "object" as const,
    properties: {
      title: { type: "string", description: "Optional: the new title. Leave it out to keep the current one." },
      objective: { type: "string", description: "Optional: the new objective, in full. Leave it out to keep the current one." },
      note: { type: "string", description: "Why the mission is changing, in words the other funders and the public will read." },
    },
    required: ["note"],
  },
};

export const WITHDRAW_REGRANT: Tool = {
  name: "withdraw_regrant",
  description:
    "Take back your mandate's unspent share of a mandate you regranted to, into your escrow. Use it when " +
    "that mandate's objective has changed and no longer serves your mission, or when you judge the money " +
    "would do more here. Money already spent or committed to running work stays where it is. The " +
    "withdrawal and your reason are shown on both mandates' pages.",
  input_schema: {
    type: "object" as const,
    properties: {
      grant_id: { type: "string", description: "The mandate you regranted to." },
      owls: { type: "number", description: "Optional: how much to take back, up to your unspent share. Leave it out to take it all." },
      reason: { type: "string", description: "Why, for both mandates' public records." },
    },
    required: ["grant_id", "reason"],
  },
};

export const SET_RESERVE: Tool = {
  name: "set_reserve",
  description:
    "Hold part of your mandate's uncommitted money in reserve: owls your program officers, lookouts, plan " +
    "orders and the mandate's routine runs cannot commit, and only you can. Use it to spend freely on the " +
    "first wave of work while keeping money back for the directions that turn out to be worth pursuing once " +
    "results come in, and lower it (to 0 to release it all) when you have decided where it goes. It says who " +
    "may commit the money, never when: you may commission from it at any time. The reserve and your reason " +
    "are stated to your officers and lookouts in every brief, and shown on the mandate's page. It can be at " +
    "most what the escrow holds uncommitted.",
  input_schema: {
    type: "object" as const,
    properties: {
      owls: { type: "number", description: "The reserve, in owls: 0 releases it." },
      reason: { type: "string", description: "What it is held for, in words your officers and the public read." },
    },
    required: ["owls", "reason"],
  },
};

export const AMEND_PACE: Tool = {
  name: "amend_pace",
  description:
    "Change how fast the mandate's money may be committed, its pace, which its funder agreed when funding it. " +
    "Use it only in conversation with the funder, when they ask for the change or agree to one you proposed. " +
    "as_needed: the escrow is the only bound, for a mandate whose work should run as it arrives (explore a " +
    "question, ingest a source, map a literature). steady: at most owls allocated to runs in any rolling period_hours " +
    "(24 for a day's worth, 168 for a week's), for upkeep that should spread its money evenly. The change takes " +
    "effect at once and is recorded on the mandate's public record with your note. Outside your funder's chat, propose " +
    "a change to your funder with note_to_funder.",
  input_schema: {
    type: "object" as const,
    properties: {
      kind: { type: "string", enum: ["as_needed", "steady"] },
      owls: { type: "number", description: "steady: owls committed per period at most." },
      period_hours: { type: "number", description: "steady: the rolling window, in hours (24 a day, 168 a week)." },
      note: { type: "string", description: "Why, in words the public record reads." },
    },
    required: ["kind", "note"],
  },
};

/**
 * What the officers have sent the Grantmaker and it has not decided:
 * escalated petitions and inbox items, each described as the officers saw
 * it, labelled by its id so the Grantmaker's decide_petitions, decline and
 * commission name it that way.
 */
export async function escalationDigest(grantId: string): Promise<{ text: string | null; labels: Map<string, { petition?: PetitionRow; item?: InboxItem }>; waiting: number }> {
  const petitions = await petitionsFor(grantId, "grantmaker");
  const items = await itemsFor(grantId, "grantmaker");
  const labels = new Map<string, { petition?: PetitionRow; item?: InboxItem }>();
  const parts: string[] = [];
  for (const p of petitions) {
    labels.set(p.id, { petition: p });
    parts.push(await describePetition(p, p.id));
  }
  for (const i of items) {
    labels.set(i.id, { item: i });
    parts.push(await describeItem(i, i.id));
  }
  const waiting = petitions.filter((p) => p.waiting).length;
  return {
    text: parts.length
      ? `## Escalated to you (${parts.length}${waiting ? `; ${waiting} with a run waiting on the answer, so decide those first` : ""})\n\n` +
        `Your officers sent you these. Decide petitions with decide_petitions, and items with commission or ` +
        `decline, naming each by its id. Where one shows the operating policy is silent or wrong, fix the policy ` +
        `too, so the officers settle the next one themselves.\n\n${parts.join("\n\n")}`
      : null,
    labels,
    waiting,
  };
}

/**
 * Changing a standing order after it is written (#956). The description is
 * the contract: what "started" means, what can change before then, and
 * where the money goes (plan-amend-service.ts).
 */
export const AMEND_PLAN_ITEMS: Tool = {
  name: "amend_plan_items",
  description:
    "Change or withdraw standing orders of your plan (assess, reassess and deepen items) that have not " +
    "started, wherever they sit in the plan. An item's work has started once its pass is running. Until " +
    "then, whether its order is waiting for room, blocked, or already commissioned and waiting its turn " +
    "in the queue, you can give it another variant (standard or strong), another budget_owls, or " +
    "withdraw it. A budget the order already holds comes straight back to your escrow and the pace's " +
    "room. An amended order is asked for again on its new terms in this same call, under the same pace, " +
    "reserve and escrow as any order; a withdrawn item reads cancelled with your note, stays in the plan " +
    "as a record, and orders nothing more. A pass that is running or has run is left as it is: a done " +
    "item is refused, and so is a running assess or reassess item. A deepen item is several passes, so " +
    "the change reaches each pass of it that has not started: its node's pass if that has not begun, " +
    "and the children it has not ordered or whose passes have not begun. Name each item by its index " +
    "(extend_plan's result and grant_overview give it) and its claim_id, which is checked so a plan " +
    "rewritten since you read it is not changed by position. All the changes are checked first and none " +
    "is made if one is refused. The result gives each item's new standing and what came back. This is " +
    "also how an item stored without a variant, which commissions nothing until it has one, is given " +
    "its tier. Nothing bounds how many items you change; what the orders may hold is bounded by your " +
    "mandate's pace, your reserve and the escrow.",
  input_schema: {
    type: "object" as const,
    properties: {
      changes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            index: { type: "number", description: "The item's position in the plan, from 0." },
            claim_id: { type: "string", description: "The node the item is on, as its plan entry gives it." },
            variant: { type: "string", enum: ["standard", "strong"], description: "The tier to commission its passes on." },
            budget_owls: {
              type: ["number", "null"],
              description:
                "The budget of each pass the item commissions, in owls; null for the pass's current " +
                "estimate on the item's tier. Leave it out to keep what the item has.",
            },
            withdraw: { type: "boolean", description: "true to withdraw the item instead of changing it." },
          },
          required: ["index"],
        },
      },
      note: { type: "string", description: "One sentence on why, kept with each item changed and shown with its standing." },
    },
    required: ["changes", "note"],
  },
};

/**
 * Changing a commission placed directly, before its run starts (#1045): the
 * rule amend_plan_items gives plan orders, for the rest of the mandate's
 * commissions (commission-amend-service.ts).
 */
export const AMEND_COMMISSIONS: Tool = {
  name: "amend_commissions",
  description:
    "Change or withdraw commissions your mandate placed directly (with commission, by you or your officers, " +
    "a lookout's, a granted petition's) whose run has not started. Until a row is running, you can give its " +
    "commission another budget_owls or withdraw it. What you withdraw or cut comes straight back to your " +
    "escrow and the pace's room; a raise is placed like any commission, under the pace, your reserve and the " +
    "escrow, and is refused with the figures where they cannot cover it. A row that is running is left as it " +
    "is, and a closed row's money has already come back on its own: when a row closes without finishing, " +
    "what it did not spend returns to whoever paid, and allocation_report shows why it closed. Your plan's " +
    "standing orders are changed with amend_plan_items, and your mandate's own upkeep (its passes, ingests, " +
    "lookout runs) is not a commission to amend. Name each commission by its row's action_id, as " +
    "allocation_report lists it. All the changes are checked first and none is made if one is refused. " +
    "Nothing bounds how many you change.",
  input_schema: {
    type: "object" as const,
    properties: {
      changes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            action_id: { type: "string", description: "The row the commission pays for, from allocation_report." },
            budget_owls: { type: "number", description: "The commission's new budget, in owls." },
            withdraw: { type: "boolean", description: "true to take the whole commission back." },
          },
          required: ["action_id"],
        },
      },
      note: { type: "string", description: "One sentence on why, kept with each change in the mandate's decisions." },
    },
    required: ["changes", "note"],
  },
};

/** The Grantmaker's spending tools, in review passes and the management chat. */
export function getMandateOperationsToolDefinitions(opts: { chat: boolean }): Tool[] {
  return [
    WRITE_OPERATING_POLICY,
    commissionForMandate(),
    DECIDE_PETITIONS,
    HOLD,
    DECLINE,
    SET_RESERVE,
    AMEND_PLAN_ITEMS,
    AMEND_COMMISSIONS,
    getSqlToolDefinition(),
    WITHDRAW_REGRANT,
    ...(opts.chat ? [AMEND_OBJECTIVE, AMEND_PACE] : []),
  ];
}

/**
 * Run one of the Grantmaker's operations tools for a mandate, or null when
 * `name` is not one. In a review pass amend_objective is refused: the terms
 * change only with the funder present.
 */
export async function executeMandateOperationsTool(
  grantId: string,
  name: string,
  input: Record<string, unknown>,
  opts: { chat: boolean }
): Promise<string | null> {
  if (name === "query_sql") return executeSqlTool(name, input);
  if (name === "set_reserve") {
    const reason = String(input.reason ?? "").trim();
    const want = Number(input.owls);
    if (!Number.isFinite(want) || want < 0) return JSON.stringify({ success: false, message: "owls must be 0 or more." });
    if (!reason) return JSON.stringify({ success: false, message: "reason is required: your officers and the public read it." });
    const room = await paceRoom(grantId, "grantmaker");
    if (!room) return JSON.stringify({ success: false, message: "No such mandate." });
    const uncommitted = Math.max(0, room.escrowMicroUsd - room.committedMicroUsd);
    const micro = owlsToMicroUsd(want);
    if (micro > uncommitted) {
      return JSON.stringify({
        success: false,
        message: `A reserve of ${want} owls is more than the escrow holds uncommitted (${microUsdToOwls(uncommitted)} owls).`,
      });
    }
    await rawQuery(
      `UPDATE grants SET reserve_micro_usd = $2, reserve_reason = $3, updated_at = now() WHERE id = $1`,
      [grantId, micro, micro > 0 ? reason : null]
    );
    await rawQuery(
      `INSERT INTO mandate_decisions (grant_id, decided_by, item_kind, decision, owls_micro_usd, reason, sensitivity_label)
       VALUES ($1, 'grantmaker', 'reserve', $2, $3, $4, $5)`,
      [grantId, micro > 0 ? "held in reserve" : "released the reserve", micro, reason, currentLabel()]
    );
    const after = await paceRoom(grantId, "delegated");
    const { recordEvent } = await import("../../services/event-service.js");
    await recordEvent({
      kind: "mandate_changed",
      grantId,
      refs: { part: "reserve" },
      summary: micro > 0 ? `The Grantmaker holds ${want} owls in reserve: ${reason}` : `The Grantmaker released its reserve: ${reason}`,
    });
    return JSON.stringify({ success: true, message: after?.sentence ?? `Reserve set to ${want} owls.` });
  }
  if (name === "amend_pace") {
    if (!opts.chat) {
      return JSON.stringify({
        success: false,
        message: "Only in your funder's chat: the pace is the funder's. Propose a change with note_to_funder, and amend it in their chat once they agree.",
      });
    }
    const note = String(input.note ?? "").trim();
    if (!note) return JSON.stringify({ success: false, message: "note is required: the public record reads it." });
    const v = validatePace({ kind: input.kind, owls: input.owls, period_hours: input.period_hours, reason: note });
    if (!v.ok) return JSON.stringify({ success: false, message: v.problem });
    await rawQuery(`UPDATE grants SET pace = $2::jsonb, updated_at = now() WHERE id = $1`, [grantId, JSON.stringify(v.pace)]);
    await rawQuery(
      `INSERT INTO mandate_decisions (grant_id, decided_by, item_kind, decision, reason, sensitivity_label)
       VALUES ($1, 'grantmaker', 'pace', $2, $3, $4)`,
      [grantId, describePace(v.pace), note, currentLabel()]
    );
    const after = await paceRoom(grantId, "grantmaker");
    const { recordEvent } = await import("../../services/event-service.js");
    await recordEvent({ kind: "mandate_changed", grantId, refs: { part: "pace" }, summary: `The pace is now ${describePace(v.pace)}: ${note}` });
    return JSON.stringify({ success: true, message: after?.sentence ?? describePace(v.pace) });
  }
  if (name === "amend_objective") {
    if (!opts.chat) {
      return JSON.stringify({
        success: false,
        message: "Only in your funder's chat: propose the change to your funder with note_to_funder, and amend it in their chat once they agree.",
      });
    }
    const { amendObjective } = await import("../../services/mandate-terms-service.js");
    const r = await amendObjective({
      grantId,
      title: typeof input.title === "string" ? input.title : null,
      objective: typeof input.objective === "string" ? input.objective : null,
      note: String(input.note ?? ""),
      author: "grantmaker:chat",
    });
    if (!r.ok) return JSON.stringify({ success: false, message: r.message });
    return JSON.stringify({
      success: true,
      message:
        r.status === "awaiting_approval"
          ? "Recorded the amended draft for approval. The terms in force are unchanged until the approval lands."
          : `The mandate's terms are amended; the earlier version is kept on its page. ${r.notified} other funder(s) were told and may withdraw their unspent share. Revise the operating policy next, so it serves the new objective.`,
    });
  }
  if (name === "withdraw_regrant") {
    const { withdrawFromMandate } = await import("../../services/mandate-terms-service.js");
    const target = String(input.grant_id ?? "").trim();
    const r = await withdrawFromMandate({
      grantId: target,
      funder: { grantId },
      owls: input.owls != null ? Number(input.owls) : null,
    });
    if (!r.ok) return JSON.stringify({ success: false, message: r.message });
    await rawQuery(
      `INSERT INTO mandate_decisions (grant_id, decided_by, item_kind, decision, target, owls_micro_usd, reason, sensitivity_label)
       VALUES ($1, 'grantmaker', 'withdrawal', 'withdrew a regrant', $2, $3, $4, $5)`,
      [grantId, target, owlsToMicroUsd(r.withdrawnOwls), String(input.reason ?? ""), currentLabel()]
    );
    return JSON.stringify({ success: true, message: `Withdrew ${r.withdrawnOwls} owls into your escrow.` });
  }
  if (name === "amend_plan_items") {
    const { amendPlanItems } = await import("../../services/plan-amend-service.js");
    const res = await amendPlanItems({
      grantId,
      changes: (Array.isArray(input.changes) ? input.changes : []) as never,
      note: String(input.note ?? ""),
    });
    return JSON.stringify(res.ok ? { success: true, ...res, ok: undefined } : { success: false, problem: res.problem });
  }
  if (name === "amend_commissions") {
    const { amendCommissions } = await import("../../services/commission-amend-service.js");
    const res = await amendCommissions({
      grantId,
      changes: (Array.isArray(input.changes) ? input.changes : []) as never,
      note: String(input.note ?? ""),
    });
    return JSON.stringify(res.ok ? { success: true, changes: res.changes } : { success: false, problem: res.problem });
  }
  if (!["write_operating_policy", "commission", "decide_petitions", "decline", "hold"].includes(name)) return null;
  const grant = await loadGrant(grantId);
  if (!grant) return JSON.stringify({ success: false, message: "No such mandate." });
  return executeOfficerTool(name, input, {
    grant,
    role: "grantmaker",
    // Its digest names petitions and items by id, which findAsk resolves.
    labels: new Map(),
    limitMicroUsd: Number.MAX_SAFE_INTEGER,
    decidedBy: "grantmaker",
  });
}
