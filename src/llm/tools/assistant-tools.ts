/**
 * The Assistant's tools (#646).
 *
 * Its tool list is the account's MCP tool list, whole: the same server the
 * remote endpoint builds per request (src/mcp/server.ts) is built here for
 * the user and reached over an in-memory transport. Nothing is redefined, so
 * the Assistant can never do to the graph what the user's own agent over MCP
 * could not, and a route added to the MCP surface reaches the Assistant with
 * it. Beside that list it has web_search and read_page
 * (createAssistantWebTools), which an outside agent brings for itself and
 * the MCP server therefore does not offer.
 *
 * What the Assistant adds is a gate. A tool that spends owls on the graph or
 * publishes under the user's name is HELD: the call is shown to the user as
 * a card and runs only if they press it, unless they have allowed that kind
 * of action. The reason is the one CLAUDE.md gives for a hard limit: the
 * Assistant reads pages, sources and other people's text while it works, and
 * injected text must not be able to move a person's money or name. Every
 * tool that is not a read is classified below, and
 * tests/unit/llm/assistant-tools.test.ts fails for one that is not.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { RequestAuth } from "../../server/plugins/auth.js";
import { buildMcpServer } from "../../mcp/server.js";
import {
  NATIVE_TOOL_ROUTES,
  ROUTE_TOOLS,
  organizationRefusal,
  withheldOrganizationRouteTools,
  withheldRouteTools,
} from "../../mcp/route-tools.js";
import { NATIVE_TOOL_PERMISSIONS } from "../../server/organization-routes.js";
import { actingStandingOf } from "../../services/organization-service.js";
import { deploymentStanding, liveDeploymentById } from "../../services/deployment-service.js";
import { allowanceLeftOfGrant, spendGrantOf } from "../../services/organization-spending.js";
import type { MemberPermission } from "../../db/schema.js";
import { REQUEST_LABELS } from "../../server/request-labels.js";
import { decideRequestLabel } from "../../server/plugins/request-label.js";
import { membersOnly, type PermissionName } from "../../permissions.js";
import { resolveStanding } from "../../services/permission-service.js";
import { withPublicPermissions } from "../../services/supporter-grants.js";
import { getCallerSkill, getCallerSkillFile, listCallerSkills } from "../../mcp/caller-skills.js";
import { skillTextHere } from "../deployment-note.js";
import { runAsAssistant } from "../assistant-acting.js";
import { rawSourceLabelsOf } from "../../raw-sources.js";
import { isGuestExternalId } from "../../services/guest-account.js";
import { NO_CONNECTION_TOOLS, type ConnectionToolBundle } from "./connection-tools.js";
import { createWebSearch, WEB_SEARCH_TOOL_NAME } from "./web-search-tool.js";
import { executeReadPage, getReadPageToolDefinition } from "./read-page-tool.js";

type Tool = Anthropic.Tool;
type ToolUnion = Anthropic.Messages.ToolUnion;

/**
 * The acts a guest's Assistant is offered besides reads: proposing to the
 * graph and getting a node assessed, which is what a visitor comes with;
 * held for the guest's press like anyone's. Everything else that writes
 * (funding, publishing, keys, organizations) waits for an account, for the
 * reason the guest's owls are the platform's: they are a gift to try the
 * Assistant, not money to direct the graph with.
 */
export const GUEST_TOOLS: ReadonlySet<string> = new Set([
  "propose_claim",
  "submit_contribution",
  "order_assessment",
]);

/** The kinds of held action a user can allow to run without a card. */
export const HELD_KINDS = {
  propose: "Propose claims, quantities, questions and artifacts",
  submit: "Submit sources, contributions, appeals and challenges",
  assess: "Order and fund assessments of single nodes",
  fund: "Fund requests and mandates, and approve a mandate's plan",
  cancel: "Cancel orders, jobs and mandates, and withdraw funding",
  gate: "Act at a gate: set it, set what flows to it, and consent, hold, delay or remove from what is going to readers who do not read its label",
  send_outside:
    "Act on the public graph in the organization's name: send released pages and proposals of nodes, take up or decline a public request, and spend public owls",
  settings: "Change the deployment's settings, or return one to its default",
  support:
    "Act on another person's account as a supporter: return owls, release a job, credit a purchase, revoke a key, hold or lift a hold",
  operate:
    "Operate the deployment's support and reports: grant or remove the permission to support, triage a report",
} as const;

export type HeldKind = keyof typeof HELD_KINDS;

export function isHeldKind(value: unknown): value is HeldKind {
  return typeof value === "string" && value in HELD_KINDS;
}

/** Every account tool that waits for the user, with the kind it belongs to. */
export const HELD_TOOLS: Readonly<Record<string, HeldKind>> = {
  propose_claim: "propose",
  // As propose_claim: a proposal to the shared graph under the user's
  // account, reviewed before anything enters it, and a Steward pass paid
  // from their owls once it is admitted.
  propose_artifact: "propose",
  submit_source: "submit",
  submit_contribution: "submit",
  submit_published_page: "submit",
  submit_published_mandate: "submit",
  register_publisher_key: "submit",
  send_pages_outside: "send_outside",
  set_gate: "gate",
  set_gate_mode: "gate",
  end_gate_setting: "gate",
  decide_at_gate: "gate",
  offer_to_gate: "gate",
  set_page_flow: "gate",
  end_page_flow: "gate",
  hold_gate_item: "gate",
  save_redaction_policy: "gate",
  take_up_public_request: "send_outside",
  decline_public_request: "send_outside",
  fund_public_mandate: "send_outside",
  back_public_mandate: "send_outside",
  fund_public_node: "send_outside",
  ask_public_mandate_for_assessment: "send_outside",
  take_up_request: "submit",
  decline_taken_up_request: "submit",
  say_request_sent: "submit",
  // A public statement under the user's name, as say_request_sent is.
  set_my_capability_note: "submit",
  set_mandate_capability_note: "submit",
  ask_mandate_for_assessment: "fund",
  state_view: "submit",
  submit_appeal: "submit",
  challenge_prize_claim: "submit",
  order_assessment: "assess",
  fund_claim_assessment: "assess",
  fund_node: "fund",
  fund_deep_decomposition: "fund",
  // Escrows the person's owls on a public mandate on a passage: held.
  assess_text: "fund",
  fund_request_work: "fund",
  // Spends the person's owls on a session that runs for hours: held.
  commission_eval_session: "fund",
  commission_experiment_session: "fund",
  fund_release_work: "fund",
  fund_grant: "fund",
  approve_grant_plan: "fund",
  fund_mandate: "fund",
  top_up_grant: "fund",
  top_up_budget_job: "fund",
  // The owner's own owls into their graph's mandate, and how fast it may commit them: held, as funding any mandate is.
  fund_private_graph_upkeep: "fund",
  set_private_graph_upkeep_pace: "fund",
  poke_correspondent: "fund",
  // Posts a note under Minerval's name at Common Notes, or holds one back
  // with a reason: what is filed in a name, so it sits with submit, and
  // posting always asks (ALWAYS_ASKS).
  decide_common_note: "submit",
  // Names an address outside Minerval that will be sent deliveries under the
  // user's account. No kind describes that, so it sits with what is filed
  // under the user's name and always asks (ALWAYS_ASKS): an allowance to
  // submit is not a choice of where deliveries go.
  subscribe_events: "submit",
  unsubscribe_events: "cancel",
  cancel_order: "cancel",
  cancel_budget_job: "cancel",
  cancel_eval_session: "cancel",
  cancel_experiment_session: "cancel",
  cancel_grant: "cancel",
  withdraw_from_mandate: "cancel",
  withdraw_from_node_fund: "cancel",
  // A setting decides which model reads the deployment's material and what a
  // run may spend, for everyone (docs/settings.md).
  set_setting: "settings",
  reset_setting: "settings",
  // Support acts (docs/support.md) move another person's owls or change what
  // they may do. Each always asks (ALWAYS_ASKS).
  support_correct_balance: "support",
  support_release_job: "support",
  support_release_order: "support",
  support_fulfil_purchase: "support",
  support_revoke_api_key: "support",
  support_revoke_app_access: "support",
  support_hold_account: "support",
  support_lift_hold: "support",
  // Operating (docs/operating.md) decides who may act on others' accounts,
  // and closes reports agents filed. Granting and removing always ask.
  operate_grant_support: "operate",
  operate_remove_support: "operate",
  operate_triage_report: "operate",
};

/**
 * Held tools that were renamed, by their old name. An action held before the
 * rename is stored under the old name and waits for its user's press; it
 * runs, and its card reads, under the new one. A showing became a release
 * (docs/releasing-a-page.md, "Old names in the code"); the other tools
 * renamed with it are reads, which are never held.
 */
export const RENAMED_HELD_TOOLS: Readonly<Record<string, string>> = {
  fund_showing_work: "fund_release_work",
};

/** The name a held action's tool goes by now. */
export function currentToolName(name: string): string {
  return RENAMED_HELD_TOOLS[name] ?? name;
}

/**
 * A held action's input as its tool now takes it. An action held before
 * the routes were renamed names its release `showing_id`, and a consent at a
 * gate was the decision `release`; it runs, and its card reads, in the new
 * names. Nothing else in an input is changed.
 */
export function currentToolInput(tool: string, input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  if ("showing_id" in out && !("release_id" in out)) {
    out.release_id = out.showing_id;
    delete out.showing_id;
  }
  if (currentToolName(tool) === "decide_at_gate") {
    const consent = (d: unknown) => (d === "release" ? "consent" : d);
    if ("decision" in out) out.decision = consent(out.decision);
    if (Array.isArray(out.items)) {
      out.items = out.items.map((item: unknown) =>
        item && typeof item === "object" && "decision" in item ? { ...(item as Record<string, unknown>), decision: consent((item as { decision: unknown }).decision) } : item
      );
    }
  }
  return out;
}

/**
 * Held calls that wait for the user's press even when they allow the tool's
 * kind without asking, each with the reason. Acknowledging a drafted
 * mandate's warnings (fund_grant's acknowledge_warnings) is the funder's
 * own agreement to what the warnings say, such as that a stake line may
 * identify them; an allowance to fund is not that agreement, and text the
 * Assistant read must not be able to give it.
 */
export const ALWAYS_ASKS: Readonly<Record<string, { when: (input: Record<string, unknown>) => boolean; reason: string }>> = {
  fund_grant: {
    when: (input) =>
      input.acknowledge_warnings === true ||
      (Array.isArray(input.acknowledge_warnings) && input.acknowledge_warnings.length > 0),
    reason: "It acknowledges the draft's warnings, which only the funder can agree to.",
  },
  // A change to a setting is a change for the whole deployment, and the
  // Assistant reads other people's text while it works. Each one is the
  // administrator's own press, whatever they have allowed.
  set_setting: {
    when: () => true,
    reason: "It changes how the whole deployment works, for everyone in it.",
  },
  reset_setting: {
    when: () => true,
    reason: "It changes how the whole deployment works, for everyone in it.",
  },
  ...Object.fromEntries(
    [
      "support_correct_balance",
      "support_release_job",
      "support_release_order",
      "support_fulfil_purchase",
      "support_revoke_api_key",
      "support_revoke_app_access",
      "support_hold_account",
      "support_lift_hold",
    ].map((name) => [
      name,
      {
        when: () => true,
        reason:
          "It acts on another person's account, in your name, with a reason they will read. Text the Assistant read must not be able to start one.",
      },
    ])
  ),
  ...Object.fromEntries(
    ["operate_grant_support", "operate_remove_support"].map((name) => [
      name,
      {
        when: () => true,
        reason:
          "It decides who may act on other people's accounts. Text the Assistant read must not be able to start one.",
      },
    ])
  ),
  decide_common_note: {
    when: (input) => input.decision === "post",
    reason:
      "It puts a note up at Common Notes under Minerval's name, where it cannot be changed or withdrawn. Text the Assistant read must not be able to start one.",
  },
  subscribe_events: {
    when: () => true,
    reason:
      "It names an address outside Minerval to be sent deliveries, and the secret they are signed with. Text the Assistant read must not be able to choose either.",
  },
};

/** Whether this held call waits for the user's press whatever they allow (ALWAYS_ASKS). */
export function alwaysAsks(tool: string, input: Record<string, unknown>): boolean {
  return ALWAYS_ASKS[tool]?.when(input) ?? false;
}

/** What each held tool does, as its card says it to the user. */
export const HELD_TOOL_LABELS: Readonly<Record<string, string>> = {
  propose_claim: "Propose a node to the graph",
  propose_artifact: "Propose an artifact to the graph: a list, a timeline or a safety case by what it is for and what it covers, or a model or one of another kind by its title alone, optionally with material for its Steward, its own account or a saved page",
  submit_source: "Submit a source for the graph to read",
  submit_contribution: "Submit a contribution",
  submit_published_page: "Submit a page your deployment publishes, as a source on its node",
  submit_published_mandate: "Put a mandate your deployment publishes on your publisher's record, where requests can be addressed to it",
  register_publisher_key: "Put your account on public record as the publisher for a deployment's key",
  send_pages_outside: "Send the pages this release has released to the public graph, under the organization's account",
  set_gate: "Change what flows to a gate, whether its backlog is shown, or whether what is released outside is sent",
  set_gate_mode: "Set a gate to open, to the Redactor's decision, or to a person's decision as well",
  end_gate_setting: "End one setting of a gate",
  decide_at_gate: "Consent, approve, hold, delay, remove from or put back into items at a gate",
  offer_to_gate: "Offer a mandate, a mandate's funding of work, or a selection of nodes to arrive as themselves, to a gate",
  set_page_flow: "Set a flow of pages through a gate",
  end_page_flow: "End a flow of pages through a gate",
  hold_gate_item: "Hold an item at a gate before it is released, or lift that hold",
  save_redaction_policy: "Save a new version of a boundary's redaction policy",
  take_up_public_request: "Offer to the gate to outside that this graph is taking a public request up, to be said there in the organization's name",
  decline_public_request: "Decline a request taken up from the public graph, and offer to the gate to outside that the work will not be done, with the reason",
  fund_public_mandate: "Fund a public mandate from the organization's public owls",
  back_public_mandate: "Add the organization's public owls to a public mandate",
  fund_public_node: "Pay for a public assessment of this node from the organization's public owls",
  ask_public_mandate_for_assessment: "Ask one of the organization's public mandates for a fresh public assessment of this node",
  take_up_request: "Say on a request's record, under your name, that you are taking it up",
  decline_taken_up_request: "Say on a request's record that you will not do the work you took up",
  say_request_sent: "Say on a request's record that you sent it to the party it is asked of, who is not on Minerval",
  set_my_capability_note: "Write, on your public profile, what you hold or can do that a request might need",
  set_mandate_capability_note: "Write, on a mandate you fund, what it is placed to take up",
  ask_mandate_for_assessment: "Ask a mandate you fund to pay for a fresh assessment of a node",
  state_view: "State your view on a node, under your name",
  submit_appeal: "Appeal a decision",
  challenge_prize_claim: "Challenge a prize claim",
  order_assessment: "Order an assessment",
  fund_claim_assessment: "Fund an assessment",
  fund_node: "Give owls to a node's fund, for its Steward to spend on it",
  fund_deep_decomposition: "Fund a deep decomposition",
  assess_text: "Fund a mandate to assess a passage's claims",
  fund_request_work: "Fund the work on a request",
  commission_eval_session: "Commission an eval session of Minerval",
  commission_experiment_session: "Commission an experiment on models",
  fund_release_work: "Pay for the redaction of a page that is to be released, or the check of it",
  fund_grant: "Fund the mandate the Grantmaker drafted",
  approve_grant_plan: "Approve a grant's plan",
  fund_mandate: "Back a mandate",
  top_up_grant: "Add to a grant's budget",
  top_up_budget_job: "Add to a funded job's budget",
  fund_private_graph_upkeep: "Put owls into a private graph's upkeep, from its owner's balance",
  set_private_graph_upkeep_pace: "Set the pace of a private graph's upkeep",
  poke_correspondent: "Ask a Correspondent for an update now",
  decide_common_note: "Post a Correspondent's note to Common Notes, or hold it back",
  subscribe_events: "Send events to an address outside Minerval",
  unsubscribe_events: "End a webhook subscription",
  cancel_order: "Cancel an order",
  cancel_budget_job: "Cancel a funded job",
  cancel_eval_session: "Stop an eval session",
  cancel_experiment_session: "Stop an experiment session",
  cancel_grant: "Cancel a grant",
  withdraw_from_mandate: "Withdraw your funding from a mandate",
  withdraw_from_node_fund: "Take back what a node's fund holds of yours",
  set_setting: "Change one of this deployment's settings",
  reset_setting: "Return one of this deployment's settings to its default",
  support_correct_balance: "Return owls to a person's account against an entry on their ledger",
  support_release_job: "Release a person's funded job and return its escrow",
  support_release_order: "Cancel a person's pending assessment order",
  support_fulfil_purchase: "Credit a person's purchase that Stripe says was paid",
  support_revoke_api_key: "Revoke one of a person's API keys",
  support_revoke_app_access: "Revoke an app's access to a person's account",
  support_hold_account: "Hold a person's spending and contributing",
  support_lift_hold: "Lift the hold on a person's spending and contributing",
  operate_grant_support: "Give a person the permission to support accounts",
  operate_remove_support: "Remove a person's permission to support accounts",
  operate_triage_report: "Set the status of a report an agent filed",
};

/**
 * Account tools that are not reads and still run without a card, each with
 * the reason. Anything not a read, not here and not in HELD_TOOLS fails the
 * classification test.
 */
export const RUNS_WITHOUT_ASKING: Readonly<Record<string, string>> = {
  ask_for_help:
    "Free, and it moves nothing: a message to the deployment's supporters from the user's account. Letting a supporter read a conversation is a box the user ticks, which the tool's description says to set only with their agreement.",
  add_to_help_request: "As ask_for_help: a message in a thread the user or a supporter already opened. Free, and it moves nothing.",
  close_help_request: "Closes a request for help; it moves nothing, and the user can open another.",
  support_hand_over_request:
    "Passes a request for help to a person on the support team, with a note for them; it moves nothing and acts on no account.",
  start_grant_conversation:
    "Free and private to the user; nothing runs or is charged until a drafted mandate is funded, which is held.",
  send_grant_message: "As start_grant_conversation: free and private, and funding the draft is held.",
  save_page:
    "Private to the user and free; it publishes nothing, and replacing a page keeps the earlier text.",
  raise_issue: "A report to Minerval's maintainers about the tools; free, and it touches no claim.",
  pass_on_public_request:
    "Free, and it says nothing outside: it sets a public request aside in this deployment's own list, where every member sees who did and can put it back.",
  put_back_public_request: "Undoes pass_on_public_request; free, and it says nothing outside.",
  query_sql: "A read; priced by database time past a free daily allowance, which its description states.",
  lean_search: "A read of Mathlib; metered at a few cents a call, which its description states, and it records nothing.",
  lean_elaborate: "A type-check of a draft statement; metered at a few cents a call, which its description states, and it records nothing.",
  poll_events: "A read: events after a cursor the caller keeps. Free, and nothing is held for the caller.",
  follow_correspondent:
    "Private to the user and free: it changes what their Following list shows, spends nothing and publishes nothing, and unfollowing undoes it.",
  unfollow_correspondent: "As follow_correspondent: private, free, and following again undoes it.",
  save_correspondent_update: "Private to the user and free: a bookmark on an output, undone by unsave_correspondent_update.",
  unsave_correspondent_update: "As save_correspondent_update: private, free, and saving again undoes it.",
  follow_correspondent_by_email:
    "Free and reversible: with no address it uses the user's own verified address and they can stop it from any email or with stop_email_follow; any other address only gets a confirmation link, and nothing more unless its owner follows it.",
  set_email_follow_cadence: "The user's own email follow, changed between each output and the weekly email; free, and changing it back undoes it.",
  stop_email_follow: "Ends one of the user's own email follows; free, and following again restores it.",
  reset_following_feed_address:
    "Private to the user and free: a new address for their own feed of what they follow. It sends nothing anywhere; the old address stops working and the new one is shown to the user.",
  match_claim: "A private analysis, metered and charged as its description states; it writes nothing to the graph.",
  extract_claims: "As match_claim: private, metered, and it writes nothing to the graph.",
  try_the_redactor:
    "As match_claim: a private trial, charged within the budget the call names, and nothing is released, recorded at the gate or saved.",
};

/** The Assistant's own tools, beside the account's. */
export const DELEGATE_TOOL: Tool = {
  name: "delegate",
  description:
    "Hand one self-contained task to a fresh copy of yourself and get back its report. The copy has " +
    "your tools and none of this conversation, so the task must carry everything it needs: what to " +
    "find or do, the node ids or links to start from, and the form the report should take. Use it " +
    "for work that splits into independent pieces, such as reading many nodes; several calls in one " +
    "turn run one after another. A copy cannot delegate further. Its cost is charged to this " +
    "conversation like your own.",
  input_schema: {
    type: "object" as const,
    properties: {
      task: {
        type: "string",
        description: "The whole task, written for a reader who has seen nothing else.",
      },
    },
    required: ["task"],
  },
};

export const NOTE_PROGRESS_TOOL: Tool = {
  name: "note_progress",
  description:
    "Set the one line your user sees while a long reply is running, beside its cost so far and the " +
    "stop button. Free. Replaces the previous line.",
  input_schema: {
    type: "object" as const,
    properties: {
      note: { type: "string", description: "What you are doing now, in a few words." },
    },
    required: ["note"],
  },
};

const LOAD_SKILL = "load_skill";

function loadSkillTool(): Tool {
  const skills = listCallerSkills();
  return {
    name: LOAD_SKILL,
    description:
      "Read one of the caller skills in full: guidance and reference for using Minerval, the same " +
      "files its MCP server serves. Free. A skill's SKILL.md names the other files it bundles; " +
      "pass one as file to read it.\n\n" +
      skills
        .map(
          (s) =>
            `- ${s.name}: ${s.description.replace(/\s+/g, " ").trim()}` +
            (s.files.length > 0 ? ` Files: ${s.files.join(", ")}.` : "")
        )
        .join("\n"),
    input_schema: {
      type: "object" as const,
      properties: {
        name: {
          type: "string",
          enum: skills.map((s) => s.name),
          description: "The skill to load, by name.",
        },
        file: {
          type: "string",
          description: "One of the files the skill bundles, by the path listed for it. Leave out for its SKILL.md.",
        },
      },
      required: ["name"],
    },
  };
}

function executeLoadSkill(input: Record<string, unknown>): string {
  const wanted = String(input.name ?? "").trim();
  const file = typeof input.file === "string" ? input.file.trim() : "";
  if (file) {
    const text = getCallerSkillFile(wanted, file);
    if (text !== null) return text;
    const files = getCallerSkill(wanted)?.files ?? [];
    return JSON.stringify({
      success: false,
      message:
        files.length > 0
          ? `No file "${file}" in ${wanted}. Its files: ${files.join(", ")}`
          : `The skill "${wanted}" bundles no files beside its SKILL.md.`,
    });
  }
  const skill = getCallerSkill(wanted);
  // The Assistant is told of a private deployment in its own prompt, so the
  // skill carries one line pointing there (llm/deployment-note.ts).
  if (skill) return skillTextHere(skill.text, { told: true });
  return JSON.stringify({
    success: false,
    message:
      `No skill named "${wanted}". Skills you can load: ` +
      listCallerSkills().map((s) => s.name).join(", "),
  });
}

export interface AccountToolResult {
  text: string;
  isError: boolean;
}

/** The account's MCP tools, opened for one user for the length of a run. */
export interface AccountTools {
  definitions: Tool[];
  /**
   * The labels whose raw sources the user may open (src/raw-sources.ts), or
   * null where nothing is held (the public graph). What the Assistant reads
   * through a connection goes on to its user as it is, so it is offered a
   * connection only at one of these labels. Absent: no connection.
   */
  rawSourceLabels?: readonly string[] | null;
  /** Tools whose MCP annotation says they only read. */
  readOnly: Set<string>;
  /**
   * Tools left out because the user lacks the permission each needs, in a
   * members-only deployment (mcp/route-tools.ts). The run is told of them
   * (llm/permissions-note.ts). Absent or empty when nothing is withheld.
   */
  withheld?: Array<{ tool: string; permission: PermissionName }>;
  /**
   * Set in a conversation acting as an organization: its name, what the
   * person may do as it, and the tools left out because they lack what each
   * needs there. The run is told (llm/permissions-note.ts, organizationNote).
   */
  actingFor?: {
    organizationName: string;
    role: "admin" | "member";
    permissions: MemberPermission[];
    allowanceLeftMicroUsd?: number;
    /** Held by one of the organization's connected deployments, for a person there. */
    viaDeployment?: true;
    withheld: Array<{ tool: string; permission: MemberPermission | null; reason: string }>;
  };
  /**
   * Whether a call would be refused for its label (server/request-labels.ts)
   * before anything else about it is looked at: the tool's own refusal, as
   * the Assistant would be given it, or null. Asked before a call is held,
   * so a person is never shown a card that could not run. Absent or null
   * everywhere a deployment has one label.
   */
  labelRefusal?(name: string, input: Record<string, unknown>): Promise<string | null>;
  call(name: string, input: Record<string, unknown>): Promise<AccountToolResult>;
  close(): Promise<void>;
}

/**
 * The identity the Assistant's tools run as: the user, at the trust of an
 * API key. Whatever the request that started the turn carried (the web
 * tier's service key acting for a signed-in user), the Assistant's own calls
 * get no service or session trust, so it can do nothing an MCP client
 * holding the user's key could not. `label` is the label of the
 * conversation the calls are made in, which they are held to as a key is
 * held to its own.
 */
export function assistantAuth(
  user: { id: string; externalId: string | null },
  label?: string
): RequestAuth {
  return {
    method: "api_key",
    userId: user.id,
    apiKeyId: null,
    contributorExternalId: user.externalId,
    isService: false,
    isSession: false,
    // The conversation's label (server/request-labels.ts): every call the
    // Assistant makes in it reads and writes at that label, like a key
    // minted for it.
    ...(label !== undefined ? { fixedLabel: { label, of: "Assistant conversation" as const } } : {}),
  };
}

/**
 * The organization a conversation acts for (docs/organizations.md, "Acting as
 * the organization"), as the person sees it.
 */
export interface AssistantActingFor {
  id: string;
  externalId: string | null;
}

/**
 * The identity the Assistant's tools run as in a conversation: the person's
 * own (assistantAuth), or, in one started as an organization, that
 * organization's, with the person beside it and their standing there read
 * now. Null where the person is no longer a member of it, or holds nothing
 * there: such a conversation cannot run.
 */
export async function assistantAuthFor(
  user: {
    id: string;
    externalId: string | null;
    actingFor?: AssistantActingFor | null;
    deployment?: { id: string } | null;
  },
  label?: string
): Promise<RequestAuth | null> {
  if (!user.actingFor) return assistantAuth(user, label);
  // A conversation one of the organization's connected deployments holds for
  // a person there (docs/outward-acts.md, "Asking the public Assistant"): its
  // account is the organization's own, and it runs as the deployment that
  // holds it, with that deployment's grants as they are now. It runs only
  // from a request that deployment signed, which says which one it is.
  if (user.actingFor.id === user.id) {
    if (!user.deployment) return null;
    const live = await liveDeploymentById(user.deployment.id);
    if (!live || live.organization_id !== user.id) return null;
    const standing = deploymentStanding(live.grants);
    if (standing.permissions.length === 0) return null;
    const grantId = await spendGrantOf(user.id, { deploymentId: live.id });
    const left = grantId ? await allowanceLeftOfGrant(grantId) : null;
    return {
      ...assistantAuth({ id: user.actingFor.id, externalId: user.actingFor.externalId }, label),
      deployment: { id: live.id, grants: live.grants },
      actingStanding: {
        organizationName: live.organization_name,
        ...standing,
        ...(left !== null ? { allowanceLeftMicroUsd: left } : {}),
        viaDeployment: true,
      },
    };
  }
  const standing = await actingStandingOf(user.actingFor.id, user.id);
  if (!standing || (standing.role !== "admin" && standing.permissions.length === 0)) return null;
  return {
    ...assistantAuth({ id: user.actingFor.id, externalId: user.actingFor.externalId }, label),
    actingMember: { accountId: user.id, externalId: user.externalId },
    actingStanding: standing,
  };
}

/** The tools a credential acting as an organization is not offered, with why. */
function withheldAsOrganization(
  app: FastifyInstance,
  auth: RequestAuth
): Array<{ tool: string; permission: MemberPermission | null; reason: string }> {
  if (!auth.actingStanding) return [];
  const natives = [
    ...Object.keys(NATIVE_TOOL_PERMISSIONS).map((name) => ({ name, routeKey: undefined as string | undefined })),
    ...Object.entries(NATIVE_TOOL_ROUTES)
      .filter(([key]) => !key.startsWith("GET "))
      .flatMap(([key, names]) => names.map((name) => ({ name, routeKey: key }))),
  ];
  const fromNatives = natives.flatMap((t) => {
    const refusal = organizationRefusal(auth, t);
    return refusal ? [{ tool: t.name, ...refusal }] : [];
  });
  return [...withheldOrganizationRouteTools(app, auth), ...fromNatives];
}

export async function openAccountTools(
  app: FastifyInstance,
  auth: RequestAuth,
  requestId: string
): Promise<AccountTools> {
  // In a members-only deployment the tools depend on what the user holds,
  // so their standing is resolved here, once for the run, and carried by
  // every call the run makes.
  if (membersOnly() && auth.userId && !auth.standing) {
    auth = { ...auth, standing: await resolveStanding(auth.userId) };
  }
  auth = await withPublicPermissions(auth);
  const withheld = withheldRouteTools(app, auth);
  const withheldForOrganization = withheldAsOrganization(app, auth);
  const server = buildMcpServer({ auth, requestId, app });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "minerval-assistant", version: "1.0.0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();

  const readOnly = new Set(
    tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name)
  );
  // A guest (docs/accounts.md, "Guests") is offered the reads and the few
  // acts GUEST_TOOLS names, and is told so (prompts/assistant.ts,
  // GUEST_SECTION). The call below refuses anything else, whatever name the
  // model sends.
  const guest = isGuestExternalId(auth.contributorExternalId);
  const offered = (name: string) => !guest || readOnly.has(name) || GUEST_TOOLS.has(name);
  const definitions: Tool[] = tools.filter((t) => offered(t.name)).map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema as Tool["input_schema"],
  }));

  // The route each tool that writes stands for, to ask that route's rule
  // for the label a call would work at.
  const writingRoute = new Map<string, string>();
  for (const [key, tool] of Object.entries(ROUTE_TOOLS)) if (!key.startsWith("GET ")) writingRoute.set(tool.name, key);
  for (const [key, names] of Object.entries(NATIVE_TOOL_ROUTES)) {
    if (!key.startsWith("GET ")) for (const name of names) writingRoute.set(name, key);
  }

  return {
    definitions,
    rawSourceLabels: rawSourceLabelsOf(auth),
    readOnly,
    withheld,
    ...(auth.actingStanding ? { actingFor: { ...auth.actingStanding, withheld: withheldForOrganization } } : {}),
    async labelRefusal(name, input) {
      if (!membersOnly()) return null;
      const key = writingRoute.get(name);
      const rule = key ? REQUEST_LABELS[key] : undefined;
      if (!rule) return null;
      // A tool's input is its route's params and body in one object, and
      // the two never share a name (mcp/route-tools.ts).
      const decided = await decideRequestLabel(rule, { auth, params: input, body: input });
      if (!("refusal" in decided)) return null;
      return JSON.stringify({ error: { code: decided.refusal.code, message: decided.refusal.error } });
    },
    async call(name, input) {
      if (!offered(name)) {
        return {
          isError: true,
          text: JSON.stringify({
            error: {
              code: "GUEST_NOT_ALLOWED",
              message: `${name} is not offered to a guest. Your user can make an account to do this.`,
            },
          }),
        };
      }
      const result = await runAsAssistant(() => client.callTool({ name, arguments: input }));
      const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text!)
        .join("\n");
      return { text: text || JSON.stringify({ ok: true }), isError: result.isError === true };
    },
    async close() {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

/** What a held call tells the Assistant: nothing has happened, and why. */
export function heldResult(tool: string, kind: HeldKind): string {
  return JSON.stringify({
    held: true,
    message:
      `Held for your user. Nothing has happened. They are being shown this ${tool} call exactly ` +
      `as you made it, and it runs only if they press its button; you will be told their ` +
      `decision. It is held because money and the public record are theirs to commit, and ` +
      `nothing you read while working may move either. Do not tell them it is done. ` +
      `(They can allow this kind of action, "${HELD_KINDS[kind]}", to run without asking.)`,
  });
}

/** What an allowed call tells the Assistant: it ran, with the tool's own answer. */
export function allowedResult(tool: string, kind: HeldKind, result: AccountToolResult): string {
  return JSON.stringify({
    held: false,
    ran_without_asking: true,
    message:
      `${tool} ran, without asking: your user allows "${HELD_KINDS[kind]}". They have been shown a ` +
      `receipt. Tell them in this reply what you did and what it cost.`,
    ok: !result.isError,
    result: result.text,
  });
}

export interface AssistantToolHooks {
  /**
   * A held tool was called. Either runs it (the user allows its kind) and
   * returns the tool's answer, or records it for the user and returns null.
   */
  hold(tool: string, kind: HeldKind, input: Record<string, unknown>): Promise<AccountToolResult | null>;
  /** The Assistant set its progress line. */
  note(text: string): void;
  /** Run a delegated task and return the copy's report. Absent in a copy. */
  delegate?: (task: string) => Promise<string>;
  /** Called with every tool that ran, for the reply's account of its work. */
  used(tool: string, result: { text: string; isError: boolean }, input: Record<string, unknown>): void;
}

/** The open web's tools, as the Assistant is given them: definitions and their executor. */
export interface WebToolBundle {
  definitions: ToolUnion[];
  /** The tool's answer, or null for a tool that is not one of these. */
  execute: (name: string, input: Record<string, unknown>) => Promise<string | null>;
}

export const NO_WEB_TOOLS: WebToolBundle = { definitions: [], execute: async () => null };

/**
 * web_search and read_page, the two tools the Assistant has beyond the
 * account's MCP list. An outside agent reaching the graph over MCP brings
 * its own search and its own way to read a page, so the MCP server offers
 * neither; the Assistant has no other, and without them it could only say
 * what it remembered. They act on nothing in the graph and are not held.
 * Where a deployment has not cleared the web for the conversation's label,
 * the LLM client takes them out and tells the run so
 * (uncleared-services-note.ts), and the rule on addresses holds read_page
 * where the run reads private material (address-rule.ts).
 */
export function createAssistantWebTools(model: string): WebToolBundle {
  const search = createWebSearch(model);
  return {
    definitions: [search.tool, getReadPageToolDefinition()],
    execute: async (name, input) => {
      if (name === WEB_SEARCH_TOOL_NAME) return search.execute ? search.execute(input) : null;
      return executeReadPage(name, input);
    },
  };
}

/**
 * The Assistant's toolset for one run, and the executor the loop calls.
 * `connections` is the reading tools of the systems the deployment is
 * connected to that the Assistant is offered (createConnectionTools with the
 * assistant role, held to the labels whose raw sources its user may open):
 * reads, run without asking, and counted in the reply's account of its work.
 * `web` is its search and page reader (createAssistantWebTools), run the
 * same way.
 */
export function createAssistantTools(
  account: AccountTools,
  hooks: AssistantToolHooks,
  connections: Pick<ConnectionToolBundle, "definitions" | "execute"> = NO_CONNECTION_TOOLS,
  web: WebToolBundle = NO_WEB_TOOLS
): { definitions: ToolUnion[]; execute: (name: string, input: Record<string, unknown>) => Promise<string> } {
  const own: Tool[] = [
    loadSkillTool(),
    NOTE_PROGRESS_TOOL,
    ...(hooks.delegate ? [DELEGATE_TOOL] : []),
    ...connections.definitions,
  ];
  const accountNames = new Set(account.definitions.map((d) => d.name));

  const execute = async (name: string, input: Record<string, unknown>): Promise<string> => {
    if (name === LOAD_SKILL) return executeLoadSkill(input);
    if (name === NOTE_PROGRESS_TOOL.name) {
      hooks.note(String(input.note ?? "").slice(0, 200));
      return JSON.stringify({ ok: true });
    }
    if (name === DELEGATE_TOOL.name) {
      if (!hooks.delegate) {
        return JSON.stringify({ success: false, message: "A delegated copy cannot delegate further." });
      }
      const task = String(input.task ?? "").trim();
      if (!task) return JSON.stringify({ success: false, message: "The task is empty." });
      const report = await hooks.delegate(task);
      hooks.used(name, { text: report, isError: false }, input);
      return report;
    }
    if (!accountNames.has(name)) {
      const read = (await web.execute(name, input)) ?? (await connections.execute(name, input));
      if (read !== null) {
        hooks.used(name, { text: read, isError: false }, input);
        return read;
      }
      return JSON.stringify({ success: false, message: `No tool named "${name}".` });
    }
    const kind = HELD_TOOLS[name];
    if (kind) {
      // A call that its label would refuse is refused now, with the reason,
      // and not held: the card would show an action that cannot run.
      const refused = await account.labelRefusal?.(name, input);
      if (refused) {
        hooks.used(name, { text: refused, isError: true }, input);
        return refused;
      }
      const ran = await hooks.hold(name, kind, input);
      if (!ran) return heldResult(name, kind);
      hooks.used(name, ran, input);
      return allowedResult(name, kind, ran);
    }
    let result: AccountToolResult;
    try {
      result = await account.call(name, input);
    } catch (err) {
      result = {
        isError: true,
        text: JSON.stringify({
          error: { code: "TOOL_FAILED", message: err instanceof Error ? err.message : String(err) },
        }),
      };
    }
    hooks.used(name, result, input);
    return result.text;
  };

  return { definitions: [...account.definitions, ...own, ...web.definitions], execute };
}
