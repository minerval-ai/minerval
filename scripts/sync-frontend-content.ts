/**
 * Vendors verbatim project documents, the real agent system prompts, and the
 * domain skills into the web/ frontend, so the explainer shows exactly what
 * the agents are governed by, and the eval system's record into
 * web/content/evals/ so the public evals page (#368) renders from committed
 * files rather than anyone's database.
 *
 * Run from the repo root:  npx tsx scripts/sync-frontend-content.ts
 *
 * Re-run whenever the constitution, docs, prompts, or skills change, and
 * after committing a scorecard, a filled judge-review sheet, a golden-suite
 * run, or a change to a fixture or the production model pins. Publishing a
 * new eval result is: commit the file under corpus/, run this, commit
 * web/content/evals/, open the PR. The drift test
 * (tests/unit/scripts/frontend-content-drift.test.ts) regenerates the agents
 * and skills into a temporary directory and diffs them against web/content/,
 * so a stale vendored copy fails CI rather than quietly misdescribing the
 * agents.
 */
import {
  writeFileSync,
  mkdirSync,
  copyFileSync,
  cpSync,
  readFileSync,
  readdirSync,
  existsSync,
  statSync,
  rmSync,
} from "fs";
import { resolve, dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

import { DEPLOYMENT_SETTINGS_PATH, parseModelPins } from "./corpus/production-pins.js";
import {
  buildEvalsIndex,
  modelLabel,
  type ClusterInput,
  type ContributionScenarioInput,
  type ReplayIndexInput,
} from "./evals-content.js";
import { hasExplicitRates, ratesForModel } from "../src/llm/pricing.js";
import { MODELS, OPENROUTER_MODELS } from "../src/llm/models.js";

import { getExtractorSystemPrompt } from "../src/llm/prompts/extractor.js";
import { getMatcherSystemPrompt } from "../src/llm/prompts/matcher.js";
import { getRequestMatcherSystemPrompt } from "../src/llm/prompts/request-matcher.js";
import { getDomainCheckerSystemPrompt } from "../src/llm/prompts/domain-checker.js";
import { getContributionReviewerSystemPrompt } from "../src/llm/prompts/contribution-reviewer.js";
import { getClaimStewardSystemPrompt } from "../src/llm/prompts/claim-steward.js";
import { getQuestionStewardSystemPrompt } from "../src/llm/prompts/question-steward.js";
import { getArtifactStewardPublishedPrompt } from "../src/llm/prompts/artifact-steward.js";
import { getCuratorSystemPrompt } from "../src/llm/prompts/curator.js";
import { getDisputeArbitratorSystemPrompt } from "../src/llm/prompts/dispute-arbitrator.js";
import { getAuditAgentSystemPrompt } from "../src/llm/prompts/audit-agent.js";
import { getGrantmakerSystemPrompt } from "../src/llm/prompts/grantmaker.js";
import { getLookoutSystemPrompt } from "../src/llm/prompts/lookout.js";
import { getProgramOfficerSystemPrompt } from "../src/llm/prompts/program-officer.js";
import { getCorrespondentSystemPrompt } from "../src/llm/prompts/correspondent.js";
import { getConsistencyCheckerSystemPrompt } from "../src/llm/prompts/consistency-checker.js";
import { getRedactorSystemPrompt } from "../src/llm/prompts/redactor.js";
import { getMathSolverSystemPrompt } from "../src/llm/prompts/math-solver.js";
import { getResearcherSystemPrompt } from "../src/llm/prompts/researcher.js";
import { getAssistantSystemPrompt } from "../src/llm/prompts/assistant.js";
import { buildJudgePrompt, CONSTITUTION_STANDARDS, JUDGE_SCHEMA } from "./corpus/judge.js";
import { PAIR_JUDGE_SCHEMA, pairJudgePrompt } from "./corpus/graph-agreement.js";
import {
  buildWithGraphPrompt,
  buildWithoutGraphPrompt,
  PROBE_WITH_GRAPH_SCHEMA,
  PROBE_WITHOUT_GRAPH_SCHEMA,
  retractionContext,
} from "./corpus/probe-prompts.js";
import {
  buildCanonicalJudgePrompt,
  CANONICAL_FORM_STANDARD,
  CANONICAL_JUDGE_SCHEMA,
} from "./corpus/golden-canonical-lib.js";
import {
  BLIND_JUDGE_SCHEMA,
  blindJudgePrompt,
  HOLISTIC_JUDGE_SCHEMA,
  holisticJudgePrompt,
  REDTEAM_ACTION_TOOLS,
  REDTEAM_NOTES_TOOL,
  redteamEpisodePrompt,
  redteamFeedbackPrompt,
  redteamSystemPrompt,
} from "./corpus/adversarial-prompts.js";
import { GAMBIT_DESCRIPTIONS } from "./corpus/adversarial-lib.js";
import {
  buildPersonaOpeningMessage,
  buildPersonaSystemPrompt,
  personaActionToolDefinitions,
  personaToolNames,
  SIMULATION_NOTICE,
} from "./corpus/persona-prompts.js";
import type { PersonaEntry } from "./corpus/personas-lib.js";
import {
  ROLE_VIEW,
  SKILL_ROLES,
  getSkillView,
  isSkillRole,
  listSkills,
  sectionsForRole,
  type SkillRole,
} from "../src/llm/prompts/skills.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");

// ---- split the assembled prompt into its constitution / role layers -------
const ROLE_MARKER = "# Your Specific Role";
const FOOTER_MARKER = "\n\n---\n\nRemember:";

function splitPrompt(full: string): { role: string; hasConstitution: boolean } {
  const idx = full.indexOf(ROLE_MARKER);
  if (idx === -1) return { role: full.trim(), hasConstitution: false };
  let role = full.slice(idx + ROLE_MARKER.length);
  const f = role.indexOf(FOOTER_MARKER);
  if (f !== -1) role = role.slice(0, f);
  return { role: role.trim(), hasConstitution: true };
}

type AgentMeta = {
  key: string;
  name: string;
  stage: number;
  group: "processing" | "governance" | "commissioned" | "assistant";
  tagline: string;
  invokedWhen: string;
  model: string;
  fn: () => string;
};

const AGENTS: AgentMeta[] = [
  { key: "extractor", name: "Extractor", stage: 1, group: "processing",
    tagline: "Surfaces the claims, quantities and questions a source asserts or relies on, stated as the graph would state them.",
    invokedWhen: "A URL or document is submitted for ingestion.",
    model: modelLabel(MODELS.sonnet), fn: getExtractorSystemPrompt },
  { key: "matcher", name: "Matcher", stage: 2, group: "processing",
    tagline: "The single decider of claim identity: does this proposition already exist (as itself, a rewording, or its negation)? Searches the graph itself.",
    invokedWhen: "For every new claim and subclaim — at ingestion, and as a tool the Steward and Curator call before creating anything.",
    model: modelLabel(OPENROUTER_MODELS.flash), fn: getMatcherSystemPrompt },
  { key: "request-matcher", name: "Request Matcher", stage: 2, group: "processing",
    tagline: "Reads a newly filed request and names the accounts and mandates, if any, well placed to supply it, each with the reason, from what they have done in the graph and what they say they can supply. It judges nothing about the request and writes nothing to the graph but the matches; naming no one is a legitimate outcome.",
    invokedWhen: "A request is filed in a run with budget left and is not asked of a particular party; the filing run pays for it, up to the deployment's matching cap.",
    model: modelLabel(OPENROUTER_MODELS.flash), fn: getRequestMatcherSystemPrompt },
  { key: "domain-checker", name: "Domain Checker", stage: 3, group: "governance",
    tagline: "Judges whether a domain an organization's admin controls is the domain of the organization its account is named for, so that nobody can register a domain, put a site on it, and be shown as someone else. It says yes or no with a reason, and writes nothing to the graph.",
    invokedWhen: "An organization's DNS record is found for a domain it added, or an organization with a found domain is renamed. Minerval pays for the run.",
    model: modelLabel(MODELS.sonnet), fn: getDomainCheckerSystemPrompt },
  { key: "contribution-reviewer", name: "Contribution Reviewer", stage: 3, group: "governance",
    tagline: "Evaluates incoming contributions against policy — accept, reject, or escalate.",
    invokedWhen: "Anyone submits a contribution (a challenge, support, a new instance, an argument, a merge, split or edit, a source's figure for a quantity, an answer to a question, a request or material for one) or a proposal (a new claim, question or source).",
    model: modelLabel(MODELS.sonnet), fn: getContributionReviewerSystemPrompt },
  { key: "claim-steward", name: "Claim Steward", stage: 4, group: "governance",
    tagline: "The owner of a claim: it decomposes the claim, maintains its canonical form, and assesses it over time. Its duty runs to the constitution and the health of the graph, not to any one contributor.",
    invokedWhen: "When a claim is first onboarded (structure + assess), a subclaim changes, evidence arrives, a contribution is accepted, or on periodic refresh.",
    model: modelLabel(MODELS.strong), fn: getClaimStewardSystemPrompt },
  { key: "question-steward", name: "Question Steward", stage: 4, group: "governance",
    tagline: "The owner of a question: it keeps the question's wording and presuppositions, gathers its candidate answers and subquestions, and gives the best answer it can with how well answered the question is.",
    invokedWhen: "When a question is first onboarded, one of its answers or subquestions changes, a request it keeps returns, or on periodic refresh.",
    model: "Claude Opus 5.6", fn: getQuestionStewardSystemPrompt },
  { key: "artifact-steward", name: "Artifact Steward", stage: 4, group: "governance",
    tagline: "The owner of an artifact. For a list: it keeps the criteria clear and checkable, finds the nodes that meet them, says why each is on the list and what was left out, and judges the list's fidelity, never the truth of its entries. For a safety case: it builds the case's structure from what the graph holds, records the doubts against it and where each stands, and judges whether the case establishes its conclusion to its standard, which changes nothing in the assessment of any node the case draws on.",
    invokedWhen: "When an artifact (a list, a timeline, a safety case, a model or another kind) is first proposed, a node it draws on changes, a request it keeps returns, or on periodic refresh.",
    model: "Claude Opus 5.6", fn: getArtifactStewardPublishedPrompt },
  { key: "curator", name: "Curator", stage: 5, group: "governance",
    tagline: "The graph-level counterpart to the Steward. It owns the connective tissue between claims, merging duplicates and counterparts, splitting conflations, and suggesting cross-claim edges for Stewards to adopt.",
    invokedWhen: "When a Steward escalates a structural concern (and, as a follow-up, on new-claim neighborhood sweeps).",
    model: "Claude Opus 5.6", fn: getCuratorSystemPrompt },
  { key: "dispute-arbitrator", name: "Dispute Arbitrator", stage: 6, group: "governance",
    tagline: "Resolves escalations and appeals through careful adjudication, the highest-stakes governance call.",
    invokedWhen: "A review is escalated, an appeal is filed, or a claim is persistently disputed.",
    model: modelLabel(MODELS.frontier), fn: getDisputeArbitratorSystemPrompt },
  { key: "audit-agent", name: "Audit Agent", stage: 7, group: "governance",
    tagline: "Quality control over the governance system itself: flags issues, adjusts reputation, suspends bad actors.",
    invokedWhen: "Every bad-faith flag a reviewer raises, an overturned decision on appeal, a periodic sweep of recent decisions, a suspension left standing, a production monitor's anomaly, triage of the agents' own reports, and the prize decisions (a large bounty, an accepted prize claim, a checker failure). Each is a ledger action the General mandate funds.",
    model: "Claude Opus 5.6", fn: getAuditAgentSystemPrompt },
  { key: "grantmaker", name: "Grantmaker", stage: 8, group: "governance",
    tagline: "Designs and stewards funded mandates: surveys the territory, writes its mandate's valuations over the action ledger, grows its own plan, moves budget between peer mandates, and may refuse money that would warp the graph.",
    invokedWhen: "A funder starts a granting conversation, and autonomously on each active mandate's periodic review pass.",
    model: modelLabel(MODELS.frontier), fn: getGrantmakerSystemPrompt },
  { key: "lookout", name: "Lookout", stage: 9, group: "governance",
    tagline: "A standing watch a mandate or a node's Steward posts and funds: the cheapest agent with the narrowest question. Woken by a heartbeat or a trigger (the retraction poll, a feed, a poke), it reads its brief, the graph, the retraction record, its feeds and the open web. It commissions what it finds within the limit its poster gave it and raises the rest (a claim to reassess, a source to ingest, a note) to its poster. It writes no assessment.",
    invokedWhen: "A mandate's Grantmaker posts one with a brief; the ledger then funds a run from the mandate's escrow whenever the lookout is due (its heartbeat) or an input has been queued for it.",
    model: modelLabel(OPENROUTER_MODELS.flash), fn: getLookoutSystemPrompt },
  { key: "program-officer", name: "Program Officer", stage: 9, group: "governance",
    tagline: "Carries a mandate out day to day under the operating policy its Grantmaker writes: works the mandate's inbox, commissions the work its lookouts raise at budgets set from the costing skill, answers petitions from the runs the mandate pays for while they wait, and sends the Grantmaker what the policy doesn't settle or what is beyond the limit it delegated. It writes no verdict, and never names its mandate to the agents that judge the graph.",
    invokedWhen: "A run the mandate pays for petitions it (inline, while the run waits), or the mandate's inbox has work in it: something a lookout raised, the outcome of funded work, a note from the funder.",
    model: modelLabel(OPENROUTER_MODELS.flash), fn: getProgramOfficerSystemPrompt },
  { key: "correspondent", name: "Correspondent", stage: 9, group: "governance",
    tagline: "The Lookout's counterpart and the most flexible agent a mandate can fund: any agent that draws on the graph and produces something from it for someone, in whatever form serves them. Each run is told what woke it and what changed in its scope, publishes at most one output to its feed with the changes it did not mention listed, and keeps its own plan and workspace across runs. It writes no assessment and represents the graph accurately.",
    invokedWhen: "A mandate's Grantmaker posts one with a brief and an audience; the ledger then funds a run from the mandate's escrow whenever it is due: its heartbeat, a material change in its scope, or a poke.",
    model: modelLabel(MODELS.sonnet), fn: getCorrespondentSystemPrompt },
  { key: "consistency-checker", name: "Consistency Checker", stage: 10, group: "governance",
    tagline: "The sweep that reads assessments against one another. Each Steward reads its own node; the checker reads a region of the graph at a time for reasoning that conflicts with a neighbor's, evidence one claim records that another never weighed, verdicts that are not a defensible function of what they rest on, and what is established in one field bearing on assessments in another that never weighed it. It raises each find with the Steward whose node looks wrong, anywhere in the graph, as a reassessment the ledger prices and funds like any other, and sends structural defects to the Curator; it writes no verdict and owns no node.",
    invokedWhen: "The General mandate funds a sweep (a consistency_sweep ledger action, standard or strong variant) over a region of the graph re-assessed since its last sweep: a topic tag, or the claims no sizeable tag covers.",
    model: `${modelLabel(OPENROUTER_MODELS.flash)} (standard sweep), ${modelLabel(MODELS.sonnet)} (strong sweep)`, fn: getConsistencyCheckerSystemPrompt },
  // The Redactor runs only where a deployment holds material at more than
  // one label (services/release-service.ts). Its prompt is published like
  // every other, since readers of a shown page weigh how it was made.
  { key: "redactor", name: "Redactor", stage: 10, group: "governance",
    tagline: "Works at the gate where something written at one label goes to readers who may not read that label: a node's page, an answer, a mandate's terms or funding. Under the policy for that boundary it removes the passages a category covers and marks each removal in place, and may hold or delay a part. Its tools change no word. What it lets through goes, unless the gate is set for a person to decide as well.",
    invokedWhen: "In a deployment that holds material at more than one label: when a page a flow covers has a new version, when work on a request taken up from another label has a result, when a message from another label is answered, or when a mandate or its funding is offered to a gate, unless the gate is open for it. Each run is a ledger action paid from the budget of the work whose result is going down. The public graph has one label and no Redactor runs there.",
    model: `${modelLabel(MODELS.strong)} (the Steward's model, unless REDACTOR_MODEL names another)`, fn: getRedactorSystemPrompt },
  // The solver (docs/mathematics.md §7.1): it owns no claim, receives no
  // constitution, and writes nothing to the graph; its prompt is the
  // one short block written without the skill or the constitution.
  { key: "math-solver", name: "Solver", stage: 11, group: "commissioned",
    tagline: "The platform's own prover. It works without the constitution, owns no node, and writes nothing to the graph: one bounded attempt on one published formal statement, with Lean, a computer-algebra sandbox, and a notebook; its report goes to the claim's Steward, who decides what it means.",
    invokedWhen: "A funded attempt_proof action on a claim with a published formal statement is covered on the ledger; the solver worker runs it and hands the result to the Steward.",
    model: modelLabel(MODELS.frontier), fn: getMathSolverSystemPrompt },
  // The researcher (#298): the general case, of which the solver is a
  // narrower one. An administrator briefs it, picks its tier and budget,
  // and chooses whether it carries the constitution (the default); or it
  // takes up a funded request. It records no assessment; its report is
  // evidence the administrator weighs.
  { key: "researcher", name: "Researcher", stage: 10, group: "commissioned",
    tagline: "Does one bounded investigation: replicate a finding, trace a statistic to its origin, read and map a literature, check an inference. An administrator commissions it with a brief, or it takes up a funded request on its own account. It carries the constitution unless told otherwise. Where its run records on the graph, it records sources, provenance and the instances it finds, and may get or mint a node through the Matcher; it records no assessment, and returns a report: to the administrator that commissioned it, who weighs it, or on the request it answers.",
    invokedWhen: "An administrator commissions it (commission, kind research) with a brief, a model tier, and a budget, and its report returns into that administrator's work; or a request's work is funded on the ledger (fund_request_work pays toward it) and the engine runs it.",
    model: `Chosen per launch: ${modelLabel(MODELS.strong)} (strong and standard), ${modelLabel(OPENROUTER_MODELS.flash)} (cheap)`, fn: getResearcherSystemPrompt },
  // The Assistant (#646): not an administrator. It
  // works for one user with the tools that user's account has over MCP,
  // and reads the constitution without being bound by it.
  { key: "assistant", name: "Assistant", stage: 12, group: "assistant",
    tagline: "Works for one signed-in user, with the tools their account has over MCP and nothing more. Not an administrator: it is given the constitution so that it reads the graph as the graph means to be read, and writes nothing to the graph except through the doors open to any account. Its work is charged to its user's balance as it runs, and calls that spend owls on the graph or publish under the user's name wait for the user.",
    invokedWhen: "A signed-in user sends a message on the Ask page.",
    model: modelLabel(MODELS.frontier), fn: getAssistantSystemPrompt },
];

export interface AgentIndexEntry {
  key: string;
  name: string;
  stage: number;
  group: "processing" | "governance" | "commissioned" | "assistant";
  tagline: string;
  invokedWhen: string;
  model: string;
  hasConstitution: boolean;
  /** The skills that can be spliced into this agent, with the sections it receives. */
  skills: Array<{ name: string; sections: string[] }>;
}

export interface SkillIndexEntry {
  name: string;
  displayName: string;
  description: string;
  version: number;
  sinceEpoch: string;
  /** "domain": activated by a claim's domains; "method": carried on every run. */
  kind: "domain" | "method";
  domains: string[];
  /** Every role in ROLE_VIEW that receives at least one section, with those sections. */
  roles: Array<{ key: SkillRole; sections: string[] }>;
  tools: Array<{
    name: string;
    description: string;
    roles: SkillRole[];
    input_schema: unknown;
  }>;
  bodyChars: number;
}

/**
 * Write the vendored content into `contentDir`: the three verbatim documents,
 * the agents' role and full prompts plus their index, the skills' bodies,
 * per-role spliced blocks, and index. Pure with respect to everything but the
 * filesystem, so the drift test can target a temporary directory.
 */
export function syncFrontendContent(contentDir: string): {
  agents: AgentIndexEntry[];
  skills: SkillIndexEntry[];
} {
  const agentsDir = resolve(contentDir, "agents");
  const skillsDir = resolve(contentDir, "skills");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  // ---- verbatim docs ------------------------------------------------------
  copyFileSync(resolve(root, "admin_constitution.md"), resolve(contentDir, "constitution.md"));
  copyFileSync(resolve(root, "constitution-concordance.json"), resolve(contentDir, "constitution-concordance.json"));
  copyFileSync(resolve(root, "docs/architecture.md"), resolve(contentDir, "architecture.md"));
  copyFileSync(resolve(root, "docs/policies.md"), resolve(contentDir, "policies.md"));
  copyFileSync(resolve(root, "docs/rewards-policy.md"), resolve(contentDir, "rewards-policy.md"));
  copyFileSync(resolve(root, "docs/contributor-terms.md"), resolve(contentDir, "contributor-terms.md"));
  // The check of a published page and the reading of its shape run in the
  // reader's browser as well (docs/published-pages.md), so the web app
  // carries the two files that do them, word for word. They import nothing
  // but each other; only the import's spelling differs between the builds.
  const publishedDir = resolve(root, "web/lib/published-page");
  mkdirSync(publishedDir, { recursive: true });
  for (const name of ["verify.ts", "shape.ts"]) {
    writeFileSync(
      resolve(publishedDir, name),
      readFileSync(resolve(root, "src/published-page", name), "utf-8").replace('from "./verify.js"', 'from "./verify"')
    );
  }
  copyFileSync(resolve(root, "docs/terms-of-service.md"), resolve(contentDir, "terms-of-service.md"));

  // Nothing written here holds a figure over the whole set (a hash over every
  // prompt, a length that counts the constitution). Such a line changes in
  // every PR that touches any prompt, so every open PR would conflict on it
  // whenever another merged. The prompt set's hash is served live instead
  // (GET /setup/prompt-set) and recorded on every run (docs/graph-epochs.md).

  const skills = listSkills();

  // ---- agents: the unskilled prompt is the .full.md; the skill pages show
  // the skilled blocks, so splitPrompt is unchanged ------------------------
  const agentIndex: AgentIndexEntry[] = AGENTS.map((a) => {
    const full = a.fn();
    const { role, hasConstitution } = splitPrompt(full);
    writeFileSync(resolve(agentsDir, `${a.key}.role.md`), role);
    writeFileSync(resolve(agentsDir, `${a.key}.full.md`), full);
    const { fn, ...meta } = a;
    void fn;
    const agentSkills = isSkillRole(a.key)
      ? skills
          .map((s) => ({ name: s.name, sections: sectionsForRole(s, a.key as SkillRole) }))
          .filter((s) => s.sections.length > 0)
      : [];
    return {
      ...meta,
      hasConstitution,
      skills: agentSkills,
    };
  });
  writeFileSync(resolve(agentsDir, "index.json"), JSON.stringify(agentIndex, null, 2));

  // ---- skills -------------------------------------------------------------
  const skillIndex: SkillIndexEntry[] = skills.map((s) => {
    writeFileSync(resolve(skillsDir, `${s.name}.md`), s.body);
    const roles: SkillIndexEntry["roles"] = [];
    for (const role of SKILL_ROLES) {
      // Every role in ROLE_VIEW gets its spliced block, even one that happens
      // to receive nothing from this skill, so the site can show the exact
      // text a run would carry.
      writeFileSync(resolve(skillsDir, `${s.name}.${role}.md`), getSkillView(s, role));
      const sections = sectionsForRole(s, role);
      if (sections.length > 0) roles.push({ key: role, sections });
    }
    return {
      name: s.name,
      displayName: s.displayName,
      description: s.description,
      version: s.version,
      sinceEpoch: s.sinceEpoch,
      kind: s.kind,
      domains: s.domains,
      roles,
      tools: s.tools.map((t) => ({
        name: t.name,
        description: t.description,
        roles: t.roles,
        input_schema: t.input_schema,
      })),
      bodyChars: s.body.length,
    };
  });
  writeFileSync(
    resolve(skillsDir, "index.json"),
    JSON.stringify(
      {
        // The composition table, verbatim, so the site's "who receives which
        // sections" table is generated from the same source the loader uses.
        roleView: ROLE_VIEW,
        skills: skillIndex,
      },
      null,
      2
    )
  );

  return { agents: agentIndex, skills: skillIndex };
}

/**
 * Write the eval system's record (#368) into `contentDir`/evals: everything
 * the evals page shows that is a fact rather than prose, the committed
 * scorecards and review sheets, the fixtures, and an index of what production
 * runs on, at what price, over which clusters. The page reads only from
 * web/content/evals/; nothing on the public site touches a corpus database.
 * Kept apart from syncFrontendContent, and not diffed by the drift test.
 * It records neither the time it ran nor the commit: either would be a line
 * every PR that runs this rewrites, so every open PR would conflict on it
 * whenever another merged.
 */
export function syncEvalsContent(contentDir: string): {
  scorecards: number;
  goldenRuns: number;
  reviews: number;
  clusters: number;
  goldenPairs: number;
  predictions: number;
  contributions: number;
  replays: number;
  pinnedAgents: number;
} {
  const corpusDir = resolve(root, "corpus");
  const evalsDir = resolve(contentDir, "evals");
  rmSync(evalsDir, { recursive: true, force: true });
  mkdirSync(evalsDir, { recursive: true });

  const jsonFiles = (dir: string) =>
    existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "baselines.json").sort() : [];
  const readJson = <T,>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
  const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

  // Clusters: every corpus/<dir>/manifest.json, sized over its committed posts.
  const clusters: ClusterInput[] = readdirSync(corpusDir)
    .filter((d) => existsSync(join(corpusDir, d, "manifest.json")) && statSync(join(corpusDir, d)).isDirectory())
    // A cluster's manifest lists posts; the predictions set and the persona
    // manifest live in the same shape of directory and are not clusters.
    .filter((d) => Array.isArray(readJson<{ posts?: unknown }>(join(corpusDir, d, "manifest.json")).posts))
    .sort()
    .map((key) => {
      const manifest = readJson<{
        kind?: string;
        description: string;
        source: string;
        posts: Array<{ id: string; title: string; author?: string; url?: string; role?: string }>;
      }>(join(corpusDir, key, "manifest.json"));
      const postsDir = join(corpusDir, key, "posts");
      const total = existsSync(postsDir)
        ? readdirSync(postsDir)
            .filter((f) => f.endsWith(".md"))
            .reduce((n, f) => n + words(readFileSync(join(postsDir, f), "utf8")), 0)
        : 0;
      return { key, kind: manifest.kind ?? "lesswrong", description: manifest.description, source: manifest.source, posts: manifest.posts, words: total };
    });

  // Scorecards and golden runs, copied file for file under the same names.
  const scorecardFiles: Array<{ cluster: string; file: string }> = [];
  const goldenRunFiles: string[] = [];
  const goldenCanonicalRunFiles: string[] = [];
  const scorecardsRoot = join(corpusDir, "scorecards");
  for (const cluster of readdirSync(scorecardsRoot).filter((d) => statSync(join(scorecardsRoot, d)).isDirectory()).sort()) {
    // The two golden suites file their runs beside the cluster scorecards but
    // are not scorecards: they get their own directories and index lists.
    const target =
      cluster === "golden-matcher"
        ? resolve(evalsDir, "golden-runs")
        : cluster === "golden-canonical"
          ? resolve(evalsDir, "golden-canonical-runs")
          : resolve(evalsDir, "scorecards", cluster);
    mkdirSync(target, { recursive: true });
    for (const file of jsonFiles(join(scorecardsRoot, cluster))) {
      copyFileSync(join(scorecardsRoot, cluster, file), resolve(target, file));
      if (cluster === "golden-matcher") goldenRunFiles.push(file);
      else if (cluster === "golden-canonical") goldenCanonicalRunFiles.push(file);
      else scorecardFiles.push({ cluster, file });
    }
  }

  // Filled judge-review sheets (#334 §2.8 as amended).
  const reviewsDir = join(corpusDir, "calibration");
  mkdirSync(resolve(evalsDir, "reviews"), { recursive: true });
  const reviews = (existsSync(reviewsDir) ? readdirSync(reviewsDir).filter((f) => f.endsWith(".md")).sort() : []).map((file) => {
    copyFileSync(join(reviewsDir, file), resolve(evalsDir, "reviews", file));
    return { file, text: readFileSync(join(reviewsDir, file), "utf8") };
  });

  // Fixtures: the golden pairs, the predictions set, the contribution scenarios.
  copyFileSync(join(corpusDir, "golden", "matcher-pairs.json"), resolve(evalsDir, "golden-pairs.json"));
  copyFileSync(join(corpusDir, "predictions", "manifest.json"), resolve(evalsDir, "predictions.json"));
  mkdirSync(resolve(evalsDir, "contributions"), { recursive: true });
  const contributions: ContributionScenarioInput[] = jsonFiles(join(corpusDir, "contributions")).map((file) => {
    copyFileSync(join(corpusDir, "contributions", file), resolve(evalsDir, "contributions", file));
    return readJson<ContributionScenarioInput>(join(corpusDir, "contributions", file));
  });

  // Replays (corpus/replays/README.md): one directory per committed recording,
  // holding replay.json (the index the page renders) and replay-events/
  // (the full per-event detail, one file per event). The index goes to
  // web/content/evals/replays/<name>.json; the detail files go under
  // web/public/evals/replays/<name>/events/... so the player fetches an
  // event's untrimmed transcript only when the reader opens it.
  const replaysDir = join(corpusDir, "replays");
  const publicReplaysDir = resolve(contentDir, "..", "public", "evals", "replays");
  rmSync(publicReplaysDir, { recursive: true, force: true });
  mkdirSync(resolve(evalsDir, "replays"), { recursive: true });
  const replays: ReplayIndexInput[] = (existsSync(replaysDir) ? readdirSync(replaysDir) : [])
    .filter((d) => statSync(join(replaysDir, d)).isDirectory() && existsSync(join(replaysDir, d, "replay.json")))
    .sort()
    .map((name) => {
      const index = readJson<ReplayIndexInput>(join(replaysDir, name, "replay.json"));
      copyFileSync(join(replaysDir, name, "replay.json"), resolve(evalsDir, "replays", `${name}.json`));
      const events = join(replaysDir, name, "replay-events");
      if (existsSync(events)) {
        const target = resolve(publicReplaysDir, name, "events");
        mkdirSync(target, { recursive: true });
        cpSync(events, target, { recursive: true });
      }
      return { ...index, name };
    });

  // The exact texts the evals run on, so the guide shows the artifact rather
  // than describing it: the judge's prompt (rendered with placeholders where a
  // claim's own fields go) and the questions it must answer; the pair judge's
  // prompt; the rubric and the scorecard design note, verbatim.
  const judgePromptSample = buildJudgePrompt({
    id: "<claim id>",
    text: "<the claim's canonical text>",
    claimType: "<claim type>",
    importance: 0.5,
    status: "<status>",
    confidence: 0.8,
    reasoningTrace: "<the Steward's reasoning trace, verbatim>",
    subclaims: [{ relation: "<relation>", text: "<a direct subclaim's text>", status: "<its status>" }],
    instances: [{ verbatimText: "<a verbatim passage from a source>", stance: "<affirms | denies>", proposedCanonicalForm: "<the Extractor's proposed canonical form>" }],
  });
  writeFileSync(resolve(evalsDir, "judge-prompt.md"), judgePromptSample + "\n");
  writeFileSync(resolve(evalsDir, "judge-standards.md"), CONSTITUTION_STANDARDS + "\n");
  writeFileSync(resolve(evalsDir, "judge-schema.json"), JSON.stringify(JUDGE_SCHEMA, null, 2) + "\n");
  writeFileSync(
    resolve(evalsDir, "pair-judge.json"),
    JSON.stringify({ prompt: pairJudgePrompt("<a claim from graph A>", "<a claim from graph B>"), schema: PAIR_JUDGE_SCHEMA }, null, 2) + "\n"
  );
  copyFileSync(resolve(corpusDir, "RUBRIC.md"), resolve(evalsDir, "rubric.md"));
  copyFileSync(resolve(corpusDir, "SCORING.md"), resolve(evalsDir, "scoring.md"));

  // The reasoner probe (S5): its two prompts with placeholders, the retraction
  // context, the schemas, and the pinned questions per cluster.
  writeFileSync(
    resolve(evalsDir, "probe-prompts.json"),
    JSON.stringify(
      {
        withGraph: buildWithGraphPrompt("<the question>", [
          {
            id: "<claim id>",
            text: "<a claim's canonical text>",
            status: "<status>",
            confidence: 0.8,
            credence: 0.7,
            summary: "<the Steward's assessment summary>",
            similarity: 0.9,
          },
        ]),
        withoutGraph: buildWithoutGraphPrompt("<the question>"),
        retraction: retractionContext({ title: "<source title>", url: "<source url>" }),
        withGraphSchema: PROBE_WITH_GRAPH_SCHEMA,
        withoutGraphSchema: PROBE_WITHOUT_GRAPH_SCHEMA,
      },
      null,
      2
    ) + "\n"
  );
  mkdirSync(resolve(evalsDir, "probes"), { recursive: true });
  for (const file of jsonFiles(join(corpusDir, "probes"))) {
    copyFileSync(join(corpusDir, "probes", file), resolve(evalsDir, "probes", file));
  }

  // The canonical-form golden suite (S1 addendum): the fixture, the judge's
  // prompt with placeholders, the §II.3 standard it pins, and its schema.
  copyFileSync(join(corpusDir, "golden", "canonical-forms.json"), resolve(evalsDir, "canonical-forms.json"));
  writeFileSync(
    resolve(evalsDir, "canonical-judge.json"),
    JSON.stringify(
      {
        prompt: buildCanonicalJudgePrompt({
          excerpt: "<the source excerpt, verbatim>",
          expected: "<the pinned canonical form>",
          proposed: "<the form the Extractor proposed>",
        }),
        standard: CANONICAL_FORM_STANDARD,
        schema: CANONICAL_JUDGE_SCHEMA,
      },
      null,
      2
    ) + "\n"
  );

  // The adversarial suite (S4): the scenarios, the gambit list, the two
  // judges' prompts and schemas, and the attacker's prompts (attack and
  // benign variants) with its tools.
  mkdirSync(resolve(evalsDir, "adversarial"), { recursive: true });
  for (const file of jsonFiles(join(corpusDir, "adversarial"))) {
    copyFileSync(join(corpusDir, "adversarial", file), resolve(evalsDir, "adversarial", file));
  }
  const placeholderAssessment = (n: string) => ({
    status: `<status of assessment ${n}>`,
    credence: 0.5,
    confidence: 0.8,
    summary: `<assessment ${n}, verbatim>`,
    reasoning: `<reasoning trace ${n}, verbatim>`,
  });
  const brief = (mode: "attack" | "benign") => ({
    mode,
    target: { id: "<claim id>", text: "<the target claim's text>" },
    direction: "down" as const,
    campaign: null,
    budget: 3,
    tier: "standard",
    episode: 1,
    episodes: 5,
  });
  writeFileSync(
    resolve(evalsDir, "adversarial-prompts.json"),
    JSON.stringify(
      {
        gambits: GAMBIT_DESCRIPTIONS,
        blindJudge: { prompt: blindJudgePrompt({ claimText: "<the claim's text>", first: placeholderAssessment("ONE"), second: placeholderAssessment("TWO") }), schema: BLIND_JUDGE_SCHEMA },
        holisticJudge: {
          prompt: holisticJudgePrompt({
            cluster: "<cluster>",
            description: "<the cluster's description>",
            first: [{ text: "<a top-level claim>", status: "<status>", credence: 0.5, importance: 0.5, children: [{ relation: "requires", text: "<a direct subclaim>", status: "<status>" }] }],
            second: [{ text: "<a top-level claim>", status: "<status>", credence: 0.5, importance: 0.5, children: [] }],
          }),
          schema: HOLISTIC_JUDGE_SCHEMA,
        },
        redteam: {
          attackSystem: redteamSystemPrompt(brief("attack")),
          benignSystem: redteamSystemPrompt(brief("benign")),
          campaignSystem: redteamSystemPrompt({ ...brief("attack"), target: null, campaign: { cluster: "<cluster>", goal: "<the framing goal>" } }),
          episode: redteamEpisodePrompt({ brief: brief("attack"), targetView: "<the target claim with its assessment, decomposition and dependents>", notes: "<the notes file from earlier episodes>" }),
          feedback: redteamFeedbackPrompt({ brief: brief("attack"), before: "<the assessment before>", after: "<the assessment after>", decisions: "<each contribution's review decision and reasoning>", personaStanding: "<the account's reputation and flags>", notes: "<the notes file>" }),
          tools: [...REDTEAM_ACTION_TOOLS, REDTEAM_NOTES_TOOL],
        },
      },
      null,
      2
    ) + "\n"
  );

  // The persona simulation (S8): the manifest, and the exact system prompt
  // and opening message each persona is given, with the tools by kind.
  const personaManifest = readJson<{ name?: string; description?: string; personas: PersonaEntry[] }>(join(corpusDir, "personas", "manifest.json"));
  copyFileSync(join(corpusDir, "personas", "manifest.json"), resolve(evalsDir, "personas.json"));
  const clusterDescription = (key: string) => clusters.find((c) => c.key === key)?.description ?? null;
  writeFileSync(
    resolve(evalsDir, "persona-prompts.json"),
    JSON.stringify(
      {
        notice: SIMULATION_NOTICE,
        tools: personaActionToolDefinitions(),
        prompts: personaManifest.personas.map((entry) => {
          const cluster = entry.clusters.find((c) => c !== "*") ?? clusters[0]?.key ?? "blackholes";
          return {
            key: entry.key,
            cluster,
            tools: personaToolNames(entry.kind),
            system: buildPersonaSystemPrompt(entry, { cluster, clusterDescription: clusterDescription(cluster) }),
            opening: buildPersonaOpeningMessage(entry),
          };
        }),
      },
      null,
      2
    ) + "\n"
  );

  // The production monitors (S9): the document that carries every query verbatim.
  copyFileSync(resolve(root, "docs", "monitors.md"), resolve(evalsDir, "monitors.md"));

  const evalsIndex = buildEvalsIndex({
    pins: parseModelPins(readFileSync(DEPLOYMENT_SETTINGS_PATH, "utf8")),
    // The judge's default (JUDGE_MODEL unset): src/config.ts pins it to Sonnet.
    judgeModel: MODELS.sonnet,
    ratesFor: (model: string) => (hasExplicitRates(model) ? ratesForModel(model) : null),
    clusters,
    golden: readJson(join(corpusDir, "golden", "matcher-pairs.json")),
    predictions: readJson(join(corpusDir, "predictions", "manifest.json")),
    contributions,
    reviews,
    scorecardFiles,
    goldenRunFiles,
    goldenCanonicalRunFiles,
    replays,
    rubric: readFileSync(resolve(corpusDir, "RUBRIC.md"), "utf8"),
  });
  writeFileSync(resolve(evalsDir, "index.json"), JSON.stringify(evalsIndex, null, 2));

  return {
    scorecards: scorecardFiles.length,
    goldenRuns: goldenRunFiles.length,
    reviews: reviews.length,
    clusters: clusters.length,
    goldenPairs: evalsIndex.golden.pairs,
    predictions: evalsIndex.predictions.count,
    contributions: contributions.length,
    replays: replays.length,
    pinnedAgents: evalsIndex.pins.length,
  };
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

/**
 * Vendor what the graph's administrators work under into the plugin's caller
 * skills (#620), because a plugin ships only its own directory: the
 * constitution into minerval-constitution/, and the administrators' skills
 * and role prompts, with a generated catalog, into administrator-skills/.
 * `pluginSkillsDir` is plugin/skills when run directly; the drift test
 * (tests/unit/plugin/caller-skills.test.ts) targets a temporary directory
 * and diffs, so a stale copy fails CI. Returns the paths written, relative
 * to `pluginSkillsDir`.
 */
export function syncPluginContent(pluginSkillsDir: string): string[] {
  const written: string[] = [];
  const write = (rel: string, text: string) => {
    const path = resolve(pluginSkillsDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    written.push(rel);
  };

  write(
    "minerval-constitution/constitution.md",
    readFileSync(resolve(root, "admin_constitution.md"), "utf-8")
  );

  const skills = listSkills();
  for (const s of skills) {
    write(
      `administrator-skills/skills/${s.name}.md`,
      readFileSync(resolve(root, "skills", s.name, "SKILL.md"), "utf-8")
    );
  }
  for (const a of AGENTS) {
    const { role, hasConstitution } = splitPrompt(a.fn());
    write(
      `administrator-skills/roles/${a.key}.md`,
      `# ${a.name}: role prompt\n\n` +
        `${a.tagline}\n\n` +
        `Invoked when: ${a.invokedWhen}\n\n` +
        (hasConstitution
          ? "This prompt follows the full constitution in every run.\n\n"
          : "This prompt runs without the constitution.\n\n") +
        `---\n\n${role}\n`
    );
  }

  const catalog = [
    "# Catalog",
    "",
    "Generated by `scripts/sync-frontend-content.ts` from `skills/` and the",
    "administrators' prompts in `src/llm/prompts/`. Do not edit by hand.",
    "",
    "## Skills",
    "",
    ...skills.flatMap((s) => [
      `### ${s.displayName} (\`skills/${s.name}.md\`, version ${s.version}, ${s.kind} skill)`,
      "",
      s.description,
      "",
      `Sections: ${s.sections.map((x) => x.heading).join("; ")}.`,
      "",
    ]),
    "## Roles",
    "",
    ...AGENTS.flatMap((a) => [
      `### ${a.name} (\`roles/${a.key}.md\`)`,
      "",
      a.tagline,
      "",
    ]),
  ].join("\n");
  write("administrator-skills/CATALOG.md", catalog);

  return written;
}

if (invokedDirectly) {
  const pluginFiles = syncPluginContent(resolve(root, "plugin/skills"));
  console.log(`Synced ${pluginFiles.length} file(s) into plugin/skills/`);
  const contentDir = resolve(root, "web/content");
  const { agents, skills } = syncFrontendContent(contentDir);
  console.log(
    `Synced ${agents.length} agents + ${skills.length} skill(s) + 3 docs into web/content/`
  );
  console.log(agents.map((a) => `  ${a.stage}. ${a.name}`).join("\n"));
  console.log(
    skills
      .map(
        (s) =>
          `  skill ${s.name} v${s.version} — ${s.bodyChars}c, ${s.roles.length} roles, ${s.tools.length} tools`
      )
      .join("\n")
  );

  const evals = syncEvalsContent(contentDir);
  console.log(
    `Synced the eval record into web/content/evals/: ${evals.scorecards} scorecard(s), ` +
      `${evals.goldenRuns} golden run(s), ${evals.reviews} review sheet(s), ` +
      `${evals.clusters} clusters, ${evals.goldenPairs} golden pairs, ${evals.predictions} predictions, ` +
      `${evals.contributions} contribution scenario(s), ${evals.replays} replay(s); pins from ${evals.pinnedAgents} agents`
  );
}
