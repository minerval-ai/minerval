/**
 * commission and petition_mandate: the two tools every agent with a budget
 * has, whatever its role. commission pays for another agent's run from the
 * run's own budget; petition_mandate asks the mandate paying for the run for
 * more, and answers in the run.
 *
 * Descriptions are fixed: who pays, how much is left and the chain of runs
 * vary by run, so they are in the task message and the results, never here,
 * and the agents that judge the graph are not told which mandate pays.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { currentLabel, getUsageContext } from "../usage-context.js";
import { payForPublicPass, NOT_A_PUBLIC_PASS } from "./public-payments.js";
import { debitRunBudget, noPayerMessage, runBudgetLeft, runPayer } from "../run-funding.js";
import { commissionNodePass, commissionNoteText } from "../../services/commission-service.js";
import { filePetition, routePetition, takeInboxLease, releaseInboxLease } from "../../services/petition-service.js";
import { microUsdToOwls, owlsToMicroUsd } from "../../services/owl.js";
import { loadConfig } from "../../config.js";
import { rawQuery } from "../../db/client.js";
import { registerAwait } from "../../services/session-service.js";
import { commissionResearch } from "../../services/research-commission-service.js";
import type { ResearchModelTier } from "../../services/research-run-service.js";
import { figureTiersSentence, researcherToolsSentence, sandboxTiersSentence } from "./research-tools.js";
import { commissionEvalSession } from "../../services/eval-session-service.js";
import { commissionExperimentSession } from "../../services/experiment-session-service.js";
import {
  LEDGER_COMMISSION_KINDS,
  commissionLedgerKind,
  ledgerCommissionKinds,
  ledgerKindProperties,
  ledgerKindsSentence,
  type LedgerCommissionKind,
} from "./commission-ledger.js";

type Tool = Anthropic.Tool;

export const COMMISSION = "commission";
export const PETITION_MANDATE = "petition_mandate";

export function getSpendToolDefinitions(): Tool[] {
  return [
    {
      name: COMMISSION,
      description:
        "Pay for another agent's run from your own budget. kind pass: a Steward pass on a node. " +
        "kind research: a Researcher run on a question this work needs answered, which runs on its " +
        "own while you carry on. " +
        researcherToolsSentence() +
        sandboxTiersSentence() +
        figureTiersSentence() +
        evalSessionSentence() +
        experimentSessionSentence() +
        ledgerKindsSentence() +
        "You set the run's budget; the costing skill's cost_sheet gives the prices to work one " +
        "out from. What the run doesn't spend comes back. The budget leaves yours at once. The run's agent is told its " +
        "budget and your brief, and that a run paid for it, never which mandate; it may petition " +
        "the mandate paying for it if it needs more. A commission buys attention, never a " +
        "conclusion: write the brief as the question you want looked at, not the answer you want.\n\n" +
        "Research comes back to you. With wait (the default), carry on with what you can do " +
        "without it; when that is done, end your turn. Your session then pauses and resumes when " +
        "the report arrives, with everything you have read and reasoned still in front of you; a " +
        "report that arrives while you are still working appears in your next tool result. A " +
        `paused session waits at most ${loadConfig().sessionWaitHours} hours; after that the ` +
        "report goes to this node's inbox for a later pass. The resumption is paid from what this " +
        "run has left, by whoever paid for this run. Without wait, the report goes to this node's " +
        "inbox for its next pass. follow_up_of continues an earlier research run from where it " +
        "stopped, with its notebook.",
      input_schema: {
        type: "object" as const,
        properties: {
          kind: {
            type: "string",
            enum: [...commissionKinds(), ...ledgerCommissionKinds()],
            description:
              "pass: a Steward pass on a node. research: a Researcher run, its report returned to you." +
              sessionKindsDescription(),
          },
          target: { type: "string", description: "For a pass: the node's id. For formalize and proof_attempt: the claim's id." },
          ...ledgerKindProperties(),
          budget_owls: {
            type: "number",
            description:
              "The run's budget in owls: the ceiling it works under. What it does not spend comes back.",
          },
          brief: {
            type: "string",
            description:
              "What you want looked at and why, for the agent that will do it, " +
              "readable without your transcript. For a pass it arrives as a message in the " +
              "node's inbox; for research it is the Researcher's whole task: the question, the " +
              "context, what a good answer looks like, where to start.",
          },
          tier: {
            type: "string",
            enum: ["cheap", "standard", "strong"],
            description: "Optional; standard by default. A pass runs standard or strong; research also cheap.",
          },
          wait: {
            type: "boolean",
            description: "For research: true (the default) to have the report return into this session; false to send it to this node's inbox.",
          },
          follow_up_of: { type: "string", description: "For research: the id of an earlier research run this continues." },
          report_to: {
            type: "string",
            description:
              "For research, eval_session and experiment_session: where the report goes, as an address the graph " +
              "already has: a node's id (its inbox, read on its next pass) or a mandate's id (its inbox, which its " +
              "program officers work). With it, the report goes there and not into this session. Without it, it " +
              "comes back to you as described above, or, from a run with no session and no node of its own, to " +
              "whoever posted the agent: a mandate's inbox or a node's.",
          },
          ...(loadConfig().evalSessionsEnabled
            ? {
                data: {
                  type: "string",
                  enum: ["graph", "fixtures"],
                  description:
                    "For eval_session: what its copy of Minerval starts from. graph (the default): this deployment's own graph at your label, people's names, addresses and every credential left out. fixtures: the small corpus clusters in the repository, for a cheap eval of one thing.",
                },
                run_logs: {
                  type: "boolean",
                  description: "For eval_session with data graph: copy the run log's steps too, which only an eval that replays past runs needs.",
                },
              }
            : {}),
          ask_of: {
            type: "string",
            description:
              "For research: the id of a label above this one that can be asked, where your label note lists one. " +
              "The question is recorded as a request on this node, addressed there and paid for from your budget, " +
              "and an agent that reads what that label reads takes it up. You do not wait for it: what it finds " +
              "comes back through that label's gate, redacted or held as its policy says, as work on the request " +
              "for a later pass to weigh. With ask_of, brief is the request: state it so that it stands on its own.",
          },
          examine_source_id: {
            type: "string",
            description:
              "For research from a Steward: run it as an examination of one document in your node's map, by " +
              "its source id. The Researcher records what it examined and what it found on the document's own " +
              "passages, a record that sits on the document's page for whoever reads it next. A review of a " +
              "document for its own sake, beyond what your node needs, is " +
              "asked for as a request bearing on it (file_request with its source).",
          },
          facets: {
            type: "array",
            items: { type: "string" },
            description:
              "With examine_source_id: what to check, as short labels (\"data\", \"quotation\", \"method\"). " +
              "The Researcher may add one the document turns out to call for.",
          },
        },
        required: ["budget_owls", "brief"],
      },
    },
    {
      name: PETITION_MANDATE,
      description:
        "Ask the mandate paying for this run for more money. The petition goes " +
        "to that mandate along the chain of runs that led " +
        "to this one. Use it when doing the work properly " +
        "needs more than you have, and say so concretely: what you would do " +
        "with the money, why your budget can't cover it, and what you will " +
        "conclude if the answer is no. A program officer reads your petition " +
        "with the mandate's policy, its recent decisions and how this run came " +
        "to be funded. A routine one is usually decided within a minute or two; " +
        "the officer may hold one until related work reports, which can take " +
        "hours, and what is beyond the officer goes to the mandate's Grantmaker, " +
        "which decides when it next sits. Asking " +
        "doesn't stop you: carry on, and the decision appears in a later tool " +
        "result, a grant raising your budget then; with nothing else to do, " +
        "wait_for_answers waits for it briefly, and past that your session " +
        "pauses and resumes with it, a grant decided meanwhile funding the pass " +
        "that resumes you. Asking costs " +
        "you nothing: the mandate pays for its own decision. Its answer is a " +
        "judgment about money, never about your conclusion, and no answer " +
        "obliges you to conclude anything.",
      input_schema: {
        type: "object" as const,
        properties: {
          kind: {
            type: "string",
            enum: ["more_budget", "follow_up"],
            description:
              "more_budget: add to this run's budget, to spend directly or to " +
              "commission work you can't afford now. follow_up: fund a fresh Steward pass " +
              "on this run's node after this run ends, with your plan as its brief, for work that " +
              "won't fit in this run. A run that is on no node has no such pass: its follow_up is " +
              "sent as more_budget and the answer comes back to its session. A run with neither a " +
              "node nor a session (a lookout's) gets what is granted in the budget in its charge, " +
              "for its next run.",
          },
          owls: { type: "number", description: "How much you are asking for: the amount to add, or the follow-up's whole budget." },
          plan: {
            type: "string",
            description:
              "What you would do with the money, concretely enough to judge whether " +
              "it is worth it: the searches, sources, analysis or commissions, and " +
              "the question it settles.",
          },
          done_so_far: {
            type: "string",
            description:
              "What you have established so far and what is still open: the officer weighs the ask against the " +
              "work, and against other work on the same part of the graph.",
          },
          why: { type: "string", description: "Why your current budget can't cover it, and why it matters for this work." },
          if_refused: { type: "string", description: "What you will conclude or record if the answer is no." },
          wait: {
            type: "boolean",
            description:
              "true (the default for more_budget) to have the decision come back to you: it arrives in a later " +
              "tool result while you carry on, or resumes your session if you have paused. false to send it and " +
              "carry on without the answer (a granted follow-up starts its own pass).",
          },
        },
        required: ["kind", "owls", "plan", "done_so_far"],
      },
    },
  ];
}

const owls = (micro: number) => microUsdToOwls(micro);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Where a commissioned run's report goes. report_to names an address the
 * graph already has: a node (its inbox) or a mandate (its inbox). Without
 * it, the commissioner's own node, else its mandate, else, for a run with
 * neither (a lookout's, a Correspondent's), whoever posted the agent: the
 * node or mandate behind the ledger row it is running.
 */
async function reportAddress(
  raw: unknown,
  home: { nodeId: string | null }
): Promise<{ ok: true; nodeId: string | null; grantId: string | null; named: boolean } | { ok: false; message: string }> {
  const named = typeof raw === "string" ? raw.trim() : "";
  if (named) {
    if (!UUID_RE.test(named)) return { ok: false, message: "report_to must be a node's id or a mandate's id. Nothing was commissioned." };
    const [node] = await rawQuery<{ id: string }>(`SELECT id FROM claims WHERE id = $1 AND state = 'active'`, [named]);
    if (node) return { ok: true, nodeId: node.id, grantId: null, named: true };
    const [grant] = await rawQuery<{ id: string }>(`SELECT id FROM grants WHERE id = $1 AND status = 'active'`, [named]);
    if (grant) return { ok: true, nodeId: null, grantId: grant.id, named: true };
    return { ok: false, message: `report_to ${named} is no active node or mandate this run can read. Nothing was commissioned.` };
  }
  const ctx = getUsageContext();
  const grantId = ctx.passBudget?.funding?.grantId ?? null;
  if (home.nodeId || grantId) return { ok: true, nodeId: home.nodeId, grantId: home.nodeId ? null : grantId, named: false };
  const actionId = ctx.passBudget?.funding?.actionId;
  if (actionId) {
    const [poster] = await rawQuery<{ node_id: string | null; grant_id: string | null }>(
      `SELECT COALESCE(l.node_id, NULL) AS node_id, COALESCE(l.grant_id, c.grant_id) AS grant_id
         FROM actions a
         LEFT JOIN lookouts l ON a.kind = 'lookout_run' AND l.id::text = a.target_ref
         LEFT JOIN correspondents c ON a.kind = 'correspondent_run' AND c.id::text = a.target_ref
        WHERE a.id = $1`,
      [actionId]
    );
    if (poster?.node_id || poster?.grant_id) {
      return { ok: true, nodeId: poster.node_id, grantId: poster.node_id ? null : poster.grant_id, named: false };
    }
  }
  return { ok: true, nodeId: null, grantId: null, named: false };
}

/** The address a report went to, in words. */
function reportWords(a: { nodeId: string | null; grantId: string | null }, homeNode: string | null): string {
  if (a.nodeId) return a.nodeId === homeNode ? "this node's inbox" : `the inbox of node ${a.nodeId}`;
  if (a.grantId) return `the inbox of mandate ${a.grantId}`;
  return "nowhere";
}

/** What a run paid for from a label below is told when it petitions. */
export const PETITION_BELOW_MESSAGE =
  "Recorded. This run was asked for and paid for from a label that does not read this one, so the petition reaches " +
  "its payer only through this label's gate, and no answer may come while this run lasts. Carry on with the budget " +
  "you have, and record what you could and could not establish.";

/**
 * Work the deciding mandate's inbox: the program officer, then the
 * Grantmaker on what was escalated. Loaded lazily, since the agents import
 * the tools that import this module.
 */
async function work(grantId: string): Promise<void> {
  const { workMandateInbox } = await import("../agents/program-officer.js");
  await workMandateInbox(grantId);
}

/** Run an inbox sitting in the background for a petition no one waits on. */
function workSoon(grantId: string): void {
  void (async () => {
    if (!(await takeInboxLease(grantId))) return;
    try {
      await work(grantId);
    } catch (err) {
      console.error(`[petition] inbox sitting for ${grantId} failed:`, err instanceof Error ? err.message : err);
    } finally {
      await releaseInboxLease(grantId);
    }
  })();
}

/** The commission description's sentence on eval sessions: said only where the deployment runs them. */
export function evalSessionSentence(): string {
  if (!loadConfig().evalSessionsEnabled) return "";
  return (
    "kind eval_session: a session that evaluates Minerval. It is a Claude Code session in a container of " +
    "its own, with Minerval's code at a commit, a database of its own and the graph to read: it designs and " +
    "runs evals, including ones nobody has written, scoring Minerval's output and comparing what changes when " +
    "its prompts or code do. The Minerval it runs is set as this deployment runs and starts from this " +
    "deployment's own graph at your label (data fixtures for the small corpus clusters instead). Research on anything else is the Researcher's (kind research). A session runs " +
    "for hours and never waits with you: its report comes to this node's inbox, or the mandate's, and is filed " +
    "as a source on the node it serves, and the evals it built are kept as a branch a person reviews. Its " +
    "budget pays its model calls and its container's hours, so give it tens of owls at least. "
  );
}

/** The commission description's sentence on experiment sessions: said only where the deployment runs them. */
export function experimentSessionSentence(): string {
  if (!loadConfig().experimentSessionsEnabled) return "";
  return (
    "kind experiment_session: a session that runs experiments on models. It is a Claude Code session in a " +
    "container of its own with Python, Inspect and its published evals, and the deployment's models to call as " +
    "models under test: it designs and runs an experiment, or replicates a published one, and pre-registers it " +
    "before the gateway relays any call to a model under test. Name in the brief the models to test and what " +
    "the result would bear on. It runs for hours and never waits with you: its report, with its " +
    "pre-registration, comes to this node's inbox, or the mandate's, and is filed as a source on the node it " +
    "serves; its code, logs and data are kept beside it. Its budget pays its own calls, the calls to the models " +
    "under test and its container's hours, so give it tens of owls at least. "
  );
}

/** The commission kinds a run and a mandate share: the sessions only where the deployment runs them. A run's spend tool adds the ledger kinds (commission-ledger.ts). */
export function commissionKinds(): string[] {
  const config = loadConfig();
  return [
    "pass",
    "research",
    ...(config.evalSessionsEnabled ? ["eval_session"] : []),
    ...(config.experimentSessionsEnabled ? ["experiment_session"] : []),
  ];
}

/** What the commission kinds' description adds for the sessions offered. */
export function sessionKindsDescription(): string {
  const config = loadConfig();
  return (
    (config.evalSessionsEnabled ? " eval_session: a Claude Code session that evaluates Minerval." : "") +
    (config.experimentSessionsEnabled ? " experiment_session: a Claude Code session that runs a pre-registered experiment on models." : "")
  );
}

export async function executeSpendTool(name: string, input: Record<string, unknown>): Promise<string | null> {
  if (name === COMMISSION && input.public === true) {
    return input.kind === "pass" ? payForPublicPass(input) : JSON.stringify({ success: false, message: NOT_A_PUBLIC_PASS });
  }
  if (name === COMMISSION && input.kind === "research") return commissionResearchTool(input);
  if (name === COMMISSION && input.kind === "eval_session") return commissionEvalSessionTool(input);
  if (name === COMMISSION && input.kind === "experiment_session") return commissionExperimentSessionTool(input);
  if (name === COMMISSION && (LEDGER_COMMISSION_KINDS as readonly string[]).includes(String(input.kind))) {
    return commissionLedgerKind(input.kind as LedgerCommissionKind, input);
  }
  if (name === COMMISSION) {
    const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
    if (!(budget > 0)) return JSON.stringify({ success: false, message: "budget_owls must be above zero." });
    const payer = runPayer();
    if (!payer) {
      return JSON.stringify({
        success: false,
        message: noPayerMessage("This run isn't paid in a way that can pay for other work. Send a note with notify_steward instead."),
      });
    }
    const left = runBudgetLeft();
    if (left !== null && budget > left) {
      return JSON.stringify({
        success: false,
        message:
          `A budget of ${owls(budget)} owls is more than this run has left (${owls(left)}). Nothing was ` +
          `commissioned. Commission with less, or petition for more and commission once it is granted.`,
      });
    }
    const ctx = getUsageContext();
    const res = await commissionNodePass({
      payer,
      claimId: String(input.target ?? "").trim(),
      budgetMicroUsd: budget,
      tier: input.tier === "strong" ? "strong" : "standard",
      brief: String(input.brief ?? ""),
      commissionedBy: ctx.agent ?? "agent",
      message: {
        trigger: "steward_note",
        sender: ctx.claimId ? { kind: "steward", nodeId: ctx.claimId } : { kind: "system" },
      },
    });
    if (!res.ok) return JSON.stringify({ success: false, message: res.message });
    if (res.status === "already_commissioned") {
      return JSON.stringify({
        success: true,
        message:
          `That node already has a pass commissioned or underway (${res.ageMinutes} minutes ago). Your brief ` +
          `went to its inbox instead, at no cost. Commission again after it finishes if it doesn't cover what you need.` +
          commissionNoteText(res),
      });
    }
    debitRunBudget(budget);
    const after = runBudgetLeft();
    // An agent in a session hears how the pass it paid for went, on its next
    // turn, without being woken for it (subscription-service.ts).
    let told = false;
    if (ctx.session) {
      const { ensureSessionRow } = await import("../../services/session-service.js");
      const { createSubscription } = await import("../../services/subscription-service.js");
      const sessionId = await ensureSessionRow();
      if (sessionId) {
        await createSubscription({
          subscriberKind: "session",
          subscriberRef: sessionId,
          filter: { kinds: ["run_settled", "run_closed"], action_ids: [res.actionId] },
          delivery: "queue",
          once: true,
          reason: `the pass you commissioned on ${String(input.target)}`,
          createdBy: ctx.agent ?? "agent",
        });
        told = true;
      }
    }
    return JSON.stringify({
      success: true,
      message:
        `Commissioned a ${res.tier} pass on ${String(input.target)} with a budget of ${owls(budget)} owls from your budget` +
        (after !== null ? `; you have ${owls(after)} left` : "") +
        `. It runs on its own; its outcome is recorded on the node` +
        (told ? `, and you are told when it settles, in a later tool result or when your session next resumes (it does not wake you)` : "") +
        `.` +
        commissionNoteText(res),
    });
  }

  if (name === PETITION_MANDATE) {
    const askedKind = input.kind === "follow_up" ? "follow_up" : "more_budget";
    const asked = owlsToMicroUsd(Number(input.owls ?? 0));
    const plan = String(input.plan ?? "").trim();
    if (!(asked > 0)) return JSON.stringify({ success: false, message: "owls must be above zero." });
    if (!plan) return JSON.stringify({ success: false, message: "plan is required: it is what the decision rests on." });
    const ctx = getUsageContext();
    // A follow-up is a Steward pass on the run's node. A run on no node goes
    // on itself instead: its session resumes with what is granted.
    const continues = askedKind === "follow_up" && !ctx.claimId;
    const kind = continues ? "more_budget" : askedKind;
    const funding = ctx.passBudget?.funding;
    const grantId = await routePetition(funding);
    if (!grantId) {
      return JSON.stringify({
        success: false,
        message:
          `This run is not paid by a mandate (${ctx.passBudget?.source ?? "it has no budget"}), so there is no one ` +
          `to petition. Work with the budget you have and record what you could and couldn't establish.`,
      });
    }
    // A run asked for from below is paid by a mandate at a label that does
    // not read this one. Its officers work only what is at their own label,
    // and a petition is this label's words going down, which is the gate's
    // to pass. So it is recorded here, nothing waits on it, and the run is
    // told (as its task already said: request-service.ts paidFromBelowNote).
    const [payerAt] = await rawQuery<{ label: string }>(`SELECT sensitivity_label AS label FROM grants WHERE id = $1`, [grantId]);
    if (payerAt && payerAt.label !== currentLabel()) {
      const petitionId = await filePetition({
        grantId,
        kind,
        askedMicroUsd: asked,
        plan,
        why: input.why ? String(input.why) : null,
        ifRefused: input.if_refused ? String(input.if_refused) : null,
        requesterAgent: ctx.agent ?? null,
        requesterActionId: funding?.actionId ?? null,
        requesterNodeId: ctx.claimId ?? null,
        spentMicroUsd: ctx.passBudget?.meter.billedMicroUsd,
        waiting: false,
        doneSoFar: input.done_so_far ? String(input.done_so_far) : null,
      });
      // The petition is this label's words going down: it is offered to the gate, and reaches the payer's officers when it is through.
      await import("../../services/gate-handoff.js")
        .then((handoff) => handoff.offerPetitionBelow(petitionId, { grantId, label: payerAt.label }, currentLabel()))
        .catch((err: unknown) => console.error(`[gate] could not offer petition ${petitionId}: ${err instanceof Error ? err.message : String(err)}`));
      return JSON.stringify({ success: true, petition_id: petitionId, message: PETITION_BELOW_MESSAGE });
    }
    if (!payerAt) {
      // The payer is at a label this one does not read. A private graph that pays for public work (§VIII.5) reads this
      // label, so the asking goes up to it freely; it could answer only through its gate, so no answer is waited for.
      const { petitionAPrivateGraph, PETITION_TO_A_GRAPH_MESSAGE } = await import("../../services/public-funding-service.js");
      const sent = await petitionAPrivateGraph({
        grantId,
        askedMicroUsd: asked,
        plan,
        why: input.why ? String(input.why) : null,
        ifRefused: input.if_refused ? String(input.if_refused) : null,
        doneSoFar: input.done_so_far ? String(input.done_so_far) : null,
        nodeId: ctx.claimId ?? null,
      });
      if (sent) return JSON.stringify({ success: true, message: PETITION_TO_A_GRAPH_MESSAGE });
    }
    // A petition never blocks: the decision returns into the asking session,
    // shown in its next tool result, or resuming it if it paused
    // (session-service.ts). A run with no session cannot receive it, so it
    // sends the petition without waiting.
    const wait = Boolean(ctx.session) && (continues || (input.wait === undefined ? kind === "more_budget" : input.wait === true));
    const inSession = wait && kind === "more_budget";
    const petitionId = await filePetition({
      grantId,
      kind,
      askedMicroUsd: asked,
      plan,
      why: input.why ? String(input.why) : null,
      ifRefused: input.if_refused ? String(input.if_refused) : null,
      requesterAgent: ctx.agent ?? null,
      requesterActionId: funding?.actionId ?? null,
      requesterNodeId: ctx.claimId ?? null,
      spentMicroUsd: ctx.passBudget?.meter.billedMicroUsd,
      waiting: wait,
      doneSoFar: input.done_so_far ? String(input.done_so_far) : null,
    });
    if (inSession) {
      const sessionId = await registerAwait("petition", petitionId);
      if (sessionId) {
        await rawQuery(`UPDATE petitions SET reply_to_session = $2 WHERE id = $1`, [petitionId, sessionId]);
        workSoon(grantId);
        return JSON.stringify({
          success: true,
          petition_id: petitionId,
          message:
            (continues
              ? "This run is on no node, so there is no fresh pass to fund: your ask was sent as more budget for this run. "
              : "") +
            "Sent to the mandate paying for this run. Carry on with what you can do: the decision appears in your " +
            "next tool result, and a grant raises your budget then. If you have nothing else to do until it comes, " +
            "call wait_for_answers. If it still hasn't come, end your turn: your session pauses and resumes with the " +
            "decision, and a grant decided while you are paused funds the pass that resumes you.",
        });
      }
    }
    workSoon(grantId);
    return JSON.stringify({
      success: true,
      petition_id: petitionId,
      message:
        ctx.claimId
          ? "Sent. The mandate will decide it; a granted follow-up starts its own pass with your plan as its brief."
          : ctx.session
            ? "Sent. The mandate will decide it, and you carry on without the answer: a grant adds to this run only while it is still working."
            : "Sent. The mandate will decide it. This run has no session for the answer to come back to: what is granted " +
              "is added to the budget in your charge, for your next run.",
    });
  }
  return null;
}

/** commission kind research: a Researcher run, its report returned to this session or node. */
async function commissionResearchTool(input: Record<string, unknown>): Promise<string> {
  const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
  if (!(budget > 0)) return JSON.stringify({ success: false, message: "budget_owls must be above zero." });
  const brief = String(input.brief ?? "").trim();
  if (brief.length < 40) {
    return JSON.stringify({
      success: false,
      message: "brief must be a real task for the Researcher: the question, the context, what a good answer looks like, where to start.",
    });
  }
  if (!loadConfig().researcherEnabled) {
    return JSON.stringify({ success: false, message: "The Researcher is disabled in this deployment. Do the work inline." });
  }
  const payer = runPayer();
  if (!payer) {
    return JSON.stringify({ success: false, message: noPayerMessage() });
  }
  const left = runBudgetLeft();
  if (left !== null && budget > left) {
    return JSON.stringify({
      success: false,
      message:
        `A budget of ${owls(budget)} owls is more than this run has left (${owls(left)}). Nothing was ` +
        `commissioned. Commission with less, or petition for more and commission once it is granted.`,
    });
  }
  if (typeof input.ask_of === "string" && input.ask_of.trim()) {
    return askResearchAbove(input.ask_of.trim(), brief, budget, payer);
  }
  const ctx = getUsageContext();
  // Only a Steward's research serves its node: the Curator's session is
  // anchored on a node it is curating, but what it asks is about structure,
  // and its report is the Curator's, not that node's Steward's.
  const nodeId = ctx.agent === "curator" ? null : ctx.session?.nodeId ?? ctx.claimId ?? null;
  const address = await reportAddress(input.report_to, { nodeId });
  if (!address.ok) return JSON.stringify({ success: false, message: address.message });
  // With a session the report returns into it unless report_to sends it
  // elsewhere; without one it goes to the address, so a run with neither
  // has nowhere to receive it.
  const intoSession = Boolean(ctx.session) && !address.named;
  if (!intoSession && !address.nodeId && !address.grantId) {
    return JSON.stringify({
      success: false,
      message:
        "Research commissioned from here has no node, mandate or session to report back to, so nothing was " +
        "commissioned. Name one with report_to.",
    });
  }
  const tierRaw = String(input.tier ?? "standard");
  const tier: ResearchModelTier = tierRaw === "strong" || tierRaw === "cheap" ? tierRaw : "standard";
  const wantsWait = input.wait !== false;
  const examineSourceId = typeof input.examine_source_id === "string" ? input.examine_source_id.trim() : "";
  if (!examineSourceId && input.facets !== undefined) {
    return JSON.stringify({ success: false, message: "facets go with examine_source_id: name the document to examine." });
  }
  const res = await commissionResearch({
    payer,
    nodeId: nodeId ?? address.nodeId,
    deliverToNode: address.nodeId,
    grantId: address.grantId,
    task: brief,
    budgetMicroUsd: budget,
    tier,
    requestedBy: ctx.agent === "steward" || !ctx.agent ? "claim_steward" : ctx.agent,
    // A run with no address to report to always waits: its session is where the report goes.
    wait: intoSession && (wantsWait || (!address.nodeId && !address.grantId)),
    followUpOf: typeof input.follow_up_of === "string" && input.follow_up_of.trim() ? input.follow_up_of.trim() : null,
    examine: examineSourceId ? { sourceId: examineSourceId, facets: input.facets } : null,
  });
  if (!res.ok) return JSON.stringify({ success: false, message: res.message });
  debitRunBudget(budget);
  const after = runBudgetLeft();
  const spent =
    `with a budget of ${owls(budget)} owls from your budget` +
    (after !== null ? ` (you have ${owls(after)} left)` : "") +
    (examineSourceId ? ", as an examination of the document: its findings go on the document's page and in provenance_get_map" : "");
  return JSON.stringify({
    success: true,
    research_run_id: res.runId,
    message:
      (res.waits
      ? `Commissioned research run ${res.runId} ${spent}. It runs on its own. Carry on with what you can do ` +
        `without it, and record what you can already conclude. When that is done, end your turn: your session ` +
        `pauses and resumes when the report arrives, with this conversation intact. If it arrives while you ` +
        `are still working, it appears in your next tool result. ` +
        (nodeId
          ? `The session waits at most ${loadConfig().sessionWaitHours} hours; after that the report goes to this node's inbox.`
          : `The session waits at most ${loadConfig().sessionWaitHours} hours; after that the report stays on the research run, ` +
            `where a later run reads it with get_research_run.`)
      : `Commissioned research run ${res.runId} ${spent}. ` +
        (wantsWait && !ctx.session && !address.named
          ? `This run can't pause to wait for it, so its report goes to ${reportWords(address, nodeId)}.`
          : `Its report goes to ${reportWords(address, nodeId)}.`) +
        ` get_research_run reads it there once it has run.`) +
      (res.note ? ` ${res.note}` : ""),
  });
}

/**
 * commission kind research with ask_of: the same act as any work asked for
 * from below (ask-above-service.ts), from a run and paid from its budget.
 * The run does not wait: an answer is information going down, and comes
 * back through the gate onto the request this records, or is held there.
 */
async function askResearchAbove(
  faceId: string,
  brief: string,
  budget: number,
  payer: NonNullable<ReturnType<typeof runPayer>>
): Promise<string> {
  const ctx = getUsageContext();
  const nodeId = ctx.agent === "curator" ? null : ctx.session?.nodeId ?? ctx.claimId ?? null;
  const { askAbove } = await import("../../services/ask-above-service.js");
  const res = await askAbove({
    faceId,
    as: "work",
    ask: brief,
    why: nodeId
      ? "The run assessing the node this bears on needs it and cannot read what would answer it."
      : "The run that asked needs it and cannot read what would answer it.",
    satisfiedBy: "A report of what was found, with what it rests on, whichever way it comes out.",
    claimIds: nodeId ? [nodeId] : [],
    bearsOnText: nodeId ? null : "What the request describes.",
    budgetMicroUsd: budget,
    payer,
    filer: { kind: "admin", agent: ctx.agent === "steward" || !ctx.agent ? "claim_steward" : ctx.agent, runId: ctx.runId ?? null },
  });
  if (!res.ok) return JSON.stringify({ success: false, message: res.message });
  debitRunBudget(budget);
  const after = runBudgetLeft();
  return JSON.stringify({
    success: true,
    request_id: res.request_id,
    message: askedAboveMessage(res.face.name, res.request_id, owls(budget), after === null ? null : owls(after)),
  });
}

/** What a run is told when it has asked for research at a label above. */
export function askedAboveMessage(face: string, requestId: string, budgetOwls: number, leftOwls: number | null): string {
  return (
    `Asked "${face}" for this, as request ${requestId}, with a budget of ${budgetOwls} owls from your budget` +
    (leftOwls !== null ? ` (you have ${leftOwls} left)` : "") +
    `. An agent that reads what that label reads takes it up. This run is not told whether it was taken up or what ` +
    `it found, and does not wait: conclude now on what you can read, and say in your reasoning what was asked and ` +
    `not yet answered. What comes back passes that label's gate, where it may be redacted or held, and arrives as ` +
    `work on request ${requestId}, which a later pass on this node reads as a source to weigh. What is not spent ` +
    `returns to whoever paid for this run.`
  );
}

/** commission kind eval_session: a session paid from this run's budget, its report sent to the node or mandate. */
async function commissionEvalSessionTool(input: Record<string, unknown>): Promise<string> {
  const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
  if (!(budget > 0)) return JSON.stringify({ success: false, message: "budget_owls must be above zero." });
  if (!loadConfig().evalSessionsEnabled) {
    return JSON.stringify({ success: false, message: "This deployment does not run eval sessions." });
  }
  const payer = runPayer();
  if (!payer) {
    return JSON.stringify({ success: false, message: noPayerMessage() });
  }
  const left = runBudgetLeft();
  if (left !== null && budget > left) {
    return JSON.stringify({
      success: false,
      message:
        `A budget of ${owls(budget)} owls is more than this run has left (${owls(left)}). Nothing was ` +
        `commissioned. Commission with less, or petition for more and commission once it is granted.`,
    });
  }
  const ctx = getUsageContext();
  const homeNode = ctx.session?.nodeId ?? ctx.claimId ?? null;
  const address = await reportAddress(input.report_to, { nodeId: homeNode });
  if (!address.ok) return JSON.stringify({ success: false, message: address.message });
  const nodeId = address.nodeId;
  const grantId = address.grantId;
  if (!nodeId && !grantId) {
    return JSON.stringify({
      success: false,
      message:
        "An eval session commissioned from here has no node or mandate to report back to, so nothing was " +
        "commissioned. Name one with report_to.",
    });
  }
  const res = await commissionEvalSession({
    payer,
    brief: String(input.brief ?? ""),
    budgetMicroUsd: budget,
    requestedBy: ctx.agent ?? "agent",
    requesterRunId: ctx.runId ?? null,
    grantId,
    deliverToNode: nodeId,
    // Filed as a source on the commissioner's own node, not on one it only reports to.
    claimIds: homeNode ? [homeNode] : [],
    data: input.data === "fixtures" ? "fixtures" : input.data === "graph" ? "graph" : null,
    runLogs: input.run_logs === true,
  });
  if (!res.ok) return JSON.stringify({ success: false, message: res.message });
  debitRunBudget(budget);
  const after = runBudgetLeft();
  return JSON.stringify({
    success: true,
    eval_session_id: res.sessionId,
    message:
      `Commissioned eval session ${res.sessionId} with a budget of ${owls(budget)} owls from your budget` +
      (after !== null ? ` (you have ${owls(after)} left)` : "") +
      `. It runs on its own for hours; its report comes to ${reportWords(address, homeNode)}, ` +
      `filed as a source on ${homeNode ? "this node" : "no node"}, and its code changes go to a branch a person reviews. ` +
      `Carry on without it.`,
  });
}

/** commission kind experiment_session: a session paid from this run's budget, its report sent to the node or mandate. */
function commissionExperimentSessionTool(input: Record<string, unknown>): Promise<string> {
  const ctx = getUsageContext();
  const nodeId = ctx.session?.nodeId ?? ctx.claimId ?? null;
  return commissionExperimentFromRun(input, { nodeIds: nodeId ? [nodeId] : [] });
}

/** The Researcher's tool for commissioning an experiment session (src/llm/agents/researcher.ts). */
export const COMMISSION_EXPERIMENT_SESSION_TOOL = "commission_experiment_session";

export function commissionExperimentSessionToolDefinition(): Tool {
  return {
    name: COMMISSION_EXPERIMENT_SESSION_TOOL,
    description:
      "Commission an experiment session from this run's budget: " + experimentSessionSentence().trim() + " " +
      "It is filed as a source on the nodes this run bears on, and its report goes to the first one's inbox, " +
      "for their Stewards to weigh; it does not come back into this run, which ends long before it does. Say " +
      "in your report that you commissioned it and what it is to find out.",
    input_schema: {
      type: "object" as const,
      properties: {
        brief: {
          type: "string",
          description:
            "The session's whole task, readable without your transcript: the question, the models to test, " +
            "the claims it bears on and how, and what a good answer looks like. The question, never the answer wanted.",
        },
        budget_owls: { type: "number", description: "Its whole budget in owls, from this run's: its own calls, the experiment's calls and its container's hours." },
      },
      required: ["brief", "budget_owls"],
    },
  };
}

/**
 * An experiment session paid from the run in hand: filed as a source on
 * `nodeIds`, its report to the first one's inbox, or to the mandate's
 * where the run has no node.
 */
export async function commissionExperimentFromRun(input: Record<string, unknown>, where: { nodeIds: string[] }): Promise<string> {
  const budget = owlsToMicroUsd(Number(input.budget_owls ?? 0));
  if (!(budget > 0)) return JSON.stringify({ success: false, message: "budget_owls must be above zero." });
  if (!loadConfig().experimentSessionsEnabled) {
    return JSON.stringify({ success: false, message: "This deployment does not run experiment sessions." });
  }
  const payer = runPayer();
  if (!payer) {
    return JSON.stringify({ success: false, message: noPayerMessage() });
  }
  const left = runBudgetLeft();
  if (left !== null && budget > left) {
    return JSON.stringify({
      success: false,
      message:
        `A budget of ${owls(budget)} owls is more than this run has left (${owls(left)}). Nothing was ` +
        `commissioned. Commission with less, or petition for more and commission once it is granted.`,
    });
  }
  const ctx = getUsageContext();
  const homeNode = where.nodeIds[0] ?? null;
  const address = await reportAddress(input.report_to, { nodeId: homeNode });
  if (!address.ok) return JSON.stringify({ success: false, message: address.message });
  const nodeId = address.nodeId;
  const grantId = address.grantId;
  if (!nodeId && !grantId) {
    return JSON.stringify({
      success: false,
      message:
        "An experiment session commissioned from here has no node or mandate to report back to, so nothing was " +
        "commissioned. Name one with report_to.",
    });
  }
  const res = await commissionExperimentSession({
    payer,
    brief: String(input.brief ?? ""),
    budgetMicroUsd: budget,
    requestedBy: ctx.agent ?? "agent",
    requesterRunId: ctx.runId ?? null,
    grantId,
    deliverToNode: nodeId,
    claimIds: where.nodeIds,
  });
  if (!res.ok) return JSON.stringify({ success: false, message: res.message });
  debitRunBudget(budget);
  const after = runBudgetLeft();
  return JSON.stringify({
    success: true,
    experiment_session_id: res.sessionId,
    message:
      `Commissioned experiment session ${res.sessionId} with a budget of ${owls(budget)} owls from your budget` +
      (after !== null ? ` (you have ${owls(after)} left)` : "") +
      `. It runs on its own for hours; its report and pre-registration come to ${reportWords(address, homeNode)}` +
      `${homeNode ? ", filed as a source on this node" : ""}. Carry on without it.`,
  });
}
