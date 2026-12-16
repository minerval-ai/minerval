/**
 * Curator agent.
 *
 * The graph-level structure agent (#31): it reconciles claim identity over time —
 * merging duplicates and negations the Matcher missed, splitting conflated claims,
 * and suggesting cross-claim edges to the owning Stewards. Agentic tool-use loop;
 * acts through tools, no structured return value.
 */
import { getSourceReadToolDefinitions } from "../tools/source-read-tools.js";
import { getSpendToolDefinitions, executeSpendTool } from "../tools/spend-tools.js";
import { executeSessionTool, getSessionToolDefinitions, openSession, type AgentSession, type SessionResume } from "../tools/session-tools.js";
import { getSqlToolDefinition, executeSqlTool } from "../tools/sql-tools.js";
import { toolUseLoop } from "../client.js";
import { getCuratorSystemPromptBlocks } from "../prompts/curator.js";
import { createSkillLoadTools } from "../tools/skill-load-tools.js";
import { listSkills } from "../prompts/skills.js";
import {
  executeSkillTool,
  getActiveSkillToolDefinitions,
  isSkillTool,
} from "../tools/skill-tools.js";
import { domainsForClaim } from "./skill-selection.js";
import {
  getClaimContextToolDefinitions,
  executeGovernanceTool,
} from "../tools/governance-tools.js";
import {
  getMatcherToolDefinition,
  executeMatcherTool,
} from "../tools/matcher-tools.js";
import { executeArtifactProposalTool, getArtifactProposalToolDefinition } from "../tools/artifact-proposal-tools.js";
import { executeNodeProposalTool, getNodeProposalToolDefinition } from "../tools/node-proposal-tools.js";
import { executeInstanceTool, getInstanceToolDefinitions } from "../tools/instance-tools.js";
import {
  executeKindTool,
  getChangeKindToolDefinition,
  getRequestToolDefinitions,
} from "../tools/kind-tools.js";
import {
  getCuratorToolDefinitions,
  executeCuratorTool,
} from "../tools/curator-tools.js";
import { loadConfig } from "../../config.js";
import { withAgent, withSkills } from "../usage-context.js";
import { createReportTools } from "../tools/report-tools.js";
import { createCandidateTools } from "../tools/candidate-tools.js";
import { createWebTools } from "../tools/web-tools.js";
import { createConnectionTools, withConnectionsBlock } from "../tools/connection-tools.js";
import { createFindingTools } from "../tools/finding-tools.js";
import { createResearchTools } from "../tools/research-tools.js";
import { executeFeedItemsTool, getFeedItemsToolDefinition } from "../tools/feed-items-tool.js";
import { executeSessionFilesTool, getSessionFilesToolDefinition } from "../tools/session-files-tool.js";
import { RUN_TURN_GUARD, turnBudgetLine } from "../prompts/turn-budget.js";
import { rawQuery } from "../../db/client.js";

// Tag every LLM call in this agent for the per-token meter (#70); the
// wrapper keeps attribution correct for any call site.
export function runCurator(
  input: Parameters<typeof runCuratorImpl>[0],
  /** A paused session to continue (engine-executor.ts, runResumeAction). */
  resume?: SessionResume
): ReturnType<typeof runCuratorImpl> {
  // The run belongs to a session (session-service.ts): what it asks for and
  // waits on comes back into it, and it pauses at the end when answers are
  // outstanding, keeping its input to be rebuilt when it resumes.
  return withAgent("curator", () => {
    const sess = openSession("curator", input.claimId ?? null, input, resume);
    return sess.run(async () => {
      const result = await runCuratorImpl(input, sess);
      await sess.close(input.model ?? "");
      return result;
    });
  });
}

async function runCuratorImpl(input: {
  trigger: string;
  /** The anchor claim; null for a run on a request the Curator keeps (#722). */
  claimId: string | null;
  /** The request the run is about, when work on one it keeps came back. */
  requestId?: string | null;
  context: string;
  model?: string;
}, sess: AgentSession): Promise<void> {
  const config = loadConfig();
  const model = input.model ?? config.curatorModel;

  // The shared graph reads (#766: search_claims, get_claim, get_decomposition,
  // get_dependents, get_argument) and the claim-scoped governance reads.
  const claimContextTools = getClaimContextToolDefinitions();
  const curatorTools = getCuratorToolDefinitions();
  // Every agent carries the report channel (#366).
  const reportTools = createReportTools({ model });
  const candidateTools = createCandidateTools();
  // ...and the finding channel (#394), the same shape without a cap.
  const findingTools = createFindingTools({ model });
  // get_research_run: any research run this label reads (research-tools.ts).
  const researchTools = createResearchTools();

  const claimContextNames = new Set(claimContextTools.map((t) => t.name));

  // Skills load on demand; the anchor claim's recorded domains point to the
  // domain skills that cover its subject. A request-anchored run takes the
  // domains of every node the request bears on.
  const anchors = input.claimId
    ? [input.claimId]
    : input.requestId
      ? (
          await rawQuery<{ claim_id: string }>(
            `SELECT claim_id FROM request_targets WHERE request_id = $1 AND claim_id IS NOT NULL`,
            [input.requestId]
          )
        ).map((r) => r.claim_id)
      : [];
  const claimDomains = [...new Set((await Promise.all(anchors.map((c) => domainsForClaim(c)))).flat())];
  const skillLoader = createSkillLoadTools("curator", { domains: claimDomains });

  // The systems this deployment is connected to, where an administrator
  // offered them to this role. The Curator places nodes and finds what is the same claim; what an organization's own systems hold is part of what it places.
  // Read, never kept: a judgment that should rest on a reading is recorded
  // by an agent that keeps it (tools/connection-tools.ts).
  const connectionTools = await createConnectionTools({ config, role: "curator", keeps: false });
  // The open web, for an identity or placement call that turns on what a
  // source or a literature says (web-tools.ts). Every agent has it; the
  // Curator had no reason written for going without.
  const webTools = createWebTools(model);
  const tools = [
    ...webTools.definitions,
    ...connectionTools.definitions,
    ...claimContextTools,
    getMatcherToolDefinition(),
    // An artifact the graph needs and does not hold, found across claims (#1324).
    getArtifactProposalToolDefinition(),
    getNodeProposalToolDefinition(),
    // The instance tools: a source this run reads that states a node is
    // recorded on that node, and its Steward curates the set (instance-tools.ts).
    ...getInstanceToolDefinitions(),
    ...curatorTools,
    // Every agent with a budget can pay for other work and ask for more.
    ...getSpendToolDefinitions(),
    ...getSessionToolDefinitions(),
    getSqlToolDefinition(),
    getFeedItemsToolDefinition(), getSessionFilesToolDefinition(),
    // Kinds and requests (§II.1, §II.5, Part VII): correcting a node's kind, and
    // keeping the requests that bear on several nodes or on none.
    getChangeKindToolDefinition(),
    ...getRequestToolDefinitions("curator"),
    // What the graph holds from a document, and how the document is used.
    ...getSourceReadToolDefinitions(),
    ...skillLoader.definitions,
    // The tools the skills declare for this role (a price list, say), in
    // the toolset whether or not the run loads the skill.
    ...getActiveSkillToolDefinitions(listSkills(), "curator"),
    ...reportTools.definitions, ...candidateTools.definitions, ...findingTools.definitions,
    ...researchTools.definitions,
  ];

  const system = withConnectionsBlock(getCuratorSystemPromptBlocks(), connectionTools);

  const CURATOR_MAX_TURNS = RUN_TURN_GUARD;
  const userMessage = input.claimId ? `You have been triggered to curate the graph around a claim.

Trigger: ${input.trigger}
Anchor claim ID: ${input.claimId}
Context: ${input.context}

Proceed:
1. Use get_claim, search_claims and match_claim to examine the anchor and
   its neighborhood; get_claim_instances shows how its sources state it
   when wording or identity turns on that.
2. Look for: duplicates or negations to merge (a contrary is linked, not
   merged); a conflated node to split;
   related but disconnected claims to link; a node of the wrong kind, type
   or domains; an earlier operation of yours that was wrong
   (list_reconciliation_events); and requests you keep that need
   sharpening, retargeting or closing (list_requests with keeper: curator).
3. Act as your role describes. The concerns above are what this run was
   funded to answer. Merge or split only when identity is clear after real
   looking; otherwise a link, a suggestion or nothing is the recoverable
   path. Doing nothing is a fine outcome.

${turnBudgetLine(CURATOR_MAX_TURNS, { canSpend: true })}${skillLoader.pointerNote}` : `You have been triggered to keep a request.

Trigger: ${input.trigger}
${input.context}

Proceed:
1. Read the work returned, in full where a research run holds it
   (get_research_run), and what the request bears on (get_claim).
2. Decide whether the request has been met, and act with close_request,
   revise_request or set_request_targets. Judge it by what the work
   established, not by what it was hoped to show.
3. Look for structure the work exposes as wrong only where it is plain; the
   nodes' Stewards weigh the findings for their own nodes.

${turnBudgetLine(CURATOR_MAX_TURNS, { canSpend: true })}${skillLoader.pointerNote}`;

  await withSkills([], () => toolUseLoop({
    initialMessages: sess.initialMessages([{ role: "user", content: userMessage }]),
    ...sess.loop,
    tools,
    system,
    model,
    // Headroom, not a budget: thinking is always on for this agent tier and
    // counts against max_tokens, and toolUseLoop treats a max_tokens stop as
    // terminal — a truncated final turn loses the run's work. 16384 matches
    // the extractor's post-incident ceiling; pacing belongs to the iteration
    // budget notice, not this cap.
    maxTokens: 16384,
    // Backstop only; one reconciliation can take many steps. The pass
    // budget bounds the run (curatorMaxRuns caps only the unfunded
    // fallback lane).
    maxIterations: CURATOR_MAX_TURNS,
    executeTool: async (name, toolInput) => {
      const loaded = await skillLoader.execute(name, toolInput);
      if (loaded !== null) return loaded;
      const web = await webTools.execute(name, toolInput);
      if (web !== null) return web;
      if (isSkillTool(name)) return executeSkillTool(name, toolInput, { role: "curator" });
      // The report channel first (#366): null means "not my tool".
      const report = await reportTools.execute(name, toolInput);
      if (report !== null) return report;
      const candidate = await candidateTools.execute(name, toolInput);
      if (candidate !== null) return candidate;
      const connection = await connectionTools.execute(name, toolInput);
      if (connection !== null) return connection;
      const finding = await findingTools.execute(name, toolInput);
      if (finding !== null) return finding;
      const research = await researchTools.execute(name, toolInput);
      if (research !== null) return research;
      const sessionOut = await executeSessionTool(name, toolInput);
      if (sessionOut !== null) return sessionOut;
      const spend = await executeSpendTool(name, toolInput);
      if (spend !== null) return spend;
      const sqlOut = await executeSqlTool(name, toolInput);
      if (sqlOut !== null) return sqlOut;
      const feedItems = await executeFeedItemsTool(name, toolInput);
      if (feedItems !== null) return feedItems;
      const sessionFiles = await executeSessionFilesTool(name, toolInput);
      if (sessionFiles !== null) return sessionFiles;
      // The Matcher receives the domains its caller knows.
      if (name === "match_claim") {
        return executeMatcherTool(name, toolInput, { domains: claimDomains });
      }
      if (claimContextNames.has(name)) return executeGovernanceTool(name, toolInput);
      const proposal = await executeArtifactProposalTool(name, toolInput, { role: "curator" });
      if (proposal !== null) return proposal;
      const node = await executeNodeProposalTool(name, toolInput, { role: "curator", domains: claimDomains });
      if (node !== null) return node;
      const instance = await executeInstanceTool(name, toolInput, { role: "curator", model, trigger: "curation" });
      if (instance !== null) return instance;
      const kindOutput = await executeKindTool(name, toolInput, { role: "curator", model });
      if (kindOutput !== null) return kindOutput;
      return executeCuratorTool(name, toolInput);
    },
  }));
}
