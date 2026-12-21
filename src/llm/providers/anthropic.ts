/**
 * Anthropic direct adapter, and the Messages API adapter it is one case of.
 *
 * Everything Anthropic-specific lives here and NOWHERE else: prompt caching via
 * ephemeral cache_control breakpoints (one per system block, one on the tool
 * list, and a moving one on the message history of a tool loop), container
 * threading for container-backed server tools, the temperature allowlist,
 * `output_config` (effort and native structured outputs), and the streamed
 * long-run path with its betas. No request opts into a refusal fallback. None of it is abstracted into a cross-provider layer, and none of
 * it is emulated by the other adapters — see providers/index.ts for what they
 * reject.
 *
 * Amazon Bedrock and Google Vertex AI serve Claude through the same Messages
 * API, reached through Anthropic's own clients for each
 * (providers/bedrock.ts, providers/vertex.ts). They are this adapter with
 * another client: messagesApiAdapter below takes the platform's name and its
 * clients, and sends what follows the "bedrock:" or "vertex:" prefix as the
 * model. Anthropic's server tools are not offered on them (callers check the
 * provider by name), so everything sent here is what those platforms take.
 */
import Anthropic from "@anthropic-ai/sdk";

import { loadConfig } from "../../config.js";
import { onConfigChange } from "../../config-changes.js";
import { LlmRefusalError } from "../errors.js";
import { modelAcceptsTemperature } from "../models.js";
import { logCacheUsage, recordCallUsage, type ProviderUsage } from "./metering.js";
import { platformModelId } from "./routing.js";
import { meterExternalUsage } from "../../services/usage-service.js";
import { ANTHROPIC_WEB_SEARCH_MICRO_USD } from "../pricing.js";
import type {
  CompleteRequest,
  CompletionResult,
  EffortLevel,
  LlmMessage,
  LongRunRequest,
  ProviderAdapter,
  RelayRequest,
  RelayResult,
  StructuredRequest,
  SystemPrompt,
  TokenUsage,
  ToolCompleteRequest,
  ToolCompletionResult,
  ToolUse,
} from "./types.js";

type ContentBlock = Anthropic.ContentBlock;
type ContentBlockParam = Anthropic.ContentBlockParam;
type TextBlock = Anthropic.TextBlock;
type ToolUseBlock = Anthropic.ToolUseBlock;
type ToolUnion = Anthropic.Messages.ToolUnion;
type OutputConfig = Anthropic.Messages.OutputConfig;
type BetaOutputConfig = Anthropic.Beta.Messages.BetaOutputConfig;
// `stream()` takes any params extending the beta MessageCreateParamsBase; the
// non-streaming beta type is that base plus `stream?: false`.
type BetaStreamParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/**
 * Beta id for task budgets. The installed SDK types `output_config.task_budget`
 * on the beta endpoint, but its AnthropicBeta union is open-ended (`string &
 * {}`) and does not enumerate this id; it is the id the platform docs name.
 */
export const TASK_BUDGETS_BETA = "task-budgets-2026-03-13";

/** The largest `max_tokens` the strong tier accepts. Streaming is required at this size. */
export const LONG_RUN_MAX_OUTPUT_TOKENS = 128_000;

/** Default wall time one long-run turn may take before the SDK gives up on it. */

/** Retries of one long-run turn: a dropped connection, not five copies of a long turn (getLongRunClient). */
export const LONG_RUN_MAX_RETRIES = 2;

let _client: Anthropic | null = null;
let _longRunClient: Anthropic | null = null;

function requireApiKey(): string {
  const config = loadConfig();
  if (!config.anthropicApiKey) {
    throw new Error(
      "ANTHROPIC_API_KEY is not configured, but a call was routed to a " +
        'Claude model. Set ANTHROPIC_API_KEY or point the agent\'s *_MODEL env ' +
        "var at a provider you have a key for."
    );
  }
  return config.anthropicApiKey;
}

function getClient(): Anthropic {
  if (_client) return _client;
  // Bound how long a single request can stall. The SDK default is 10 minutes,
  // so one wedged socket can freeze an entire ingestion run; cap it (override
  // with LLM_REQUEST_TIMEOUT_MS) and let the SDK's automatic retries recover.
  _client = new Anthropic({
    apiKey: requireApiKey(),
    timeout: requestTimeoutMs(),
    maxRetries: requestMaxRetries(),
  });
  return _client;
}

/**
 * The client for the long-run path. A single streamed turn on the strong tier
 * can legitimately run for many minutes, so the 180-second cap above would
 * abort it and the four retries would re-issue it — each attempt billable
 * server-side. This client waits an hour per attempt (LLM_LONG_RUN_TIMEOUT_MS)
 * and retries twice, which covers a dropped connection without multiplying a
 * fifteen-minute turn five times over.
 */
export function getLongRunClient(): Anthropic {
  if (_longRunClient) return _longRunClient;
  _longRunClient = new Anthropic({
    apiKey: requireApiKey(),
    timeout: longRunTimeoutMs(),
    maxRetries: LONG_RUN_MAX_RETRIES,
  });
  return _longRunClient;
}

/** Test seam: drop the memoized clients so a new config/key takes effect. */
export function resetAnthropicClient(): void {
  _client = null;
  _longRunClient = null;
}

/** Build the optional `temperature` field, omitting it for models that reject it. */
function temperatureParam(
  model: string,
  temperature?: number
): { temperature?: number } {
  if (!modelAcceptsTemperature(model)) return {};
  return { temperature: temperature ?? 0 };
}

/** Build `output_config` from the effort level plus any path-specific fields. */
function outputConfigParam(
  effort: EffortLevel | undefined,
  extra: OutputConfig = {}
): { output_config?: OutputConfig } {
  const config: OutputConfig = { ...extra, ...(effort ? { effort } : {}) };
  return Object.keys(config).length > 0 ? { output_config: config } : {};
}

// --- Prompt caching --------------------------------------------------------
// The system prompt (constitution + role, several KB and identical across every
// call to a given agent), any domain-skill blocks after it, and the tool
// schemas are a large, stable prefix. We mark them with ephemeral cache_control
// so repeated calls within the ~5 min window reuse the cached prefix — a big
// cost/latency win in a full corpus run (one system prompt, hundreds of claims)
// and in production. The API allows at most four breakpoints per request; the
// budget is one for the tool list, up to three for system blocks, and — on the
// tool-use path, when the system leaves room — one moving breakpoint on the
// message history so a long loop pays cache-read rates for what it already
// sent. See https://platform.claude.com/docs/en/build-with-claude/prompt-caching

/** The API's per-request cap on cache breakpoints. */
const MAX_BREAKPOINTS = 4;
/** System blocks beyond this many share the tool list's remaining budget; the LAST ones win. */
const MAX_SYSTEM_BREAKPOINTS = MAX_BREAKPOINTS - 1;

const EPHEMERAL = { type: "ephemeral" } as const;

/** The non-empty blocks of a system prompt, in order. */
function systemBlocks(system: SystemPrompt | undefined): string[] {
  if (system === undefined) return [];
  const blocks = typeof system === "string" ? [system] : system;
  return blocks.filter((text) => text.length > 0);
}

/**
 * Turn the system prompt into text blocks, each with its own breakpoint so a
 * block appended after the role (a domain skill) leaves the role block's cache
 * entry shared with runs that lack it. When more blocks arrive than the
 * budget allows, the breakpoints go on the last three: a breakpoint caches
 * everything before it, so the earlier blocks are still covered.
 */
function cachedSystem(
  system: SystemPrompt | undefined
): Anthropic.TextBlockParam[] | undefined {
  const blocks = systemBlocks(system);
  if (blocks.length === 0) return undefined;
  const firstCached = Math.max(0, blocks.length - MAX_SYSTEM_BREAKPOINTS);
  return blocks.map((text, i) =>
    i >= firstCached
      ? { type: "text", text, cache_control: EPHEMERAL }
      : { type: "text", text }
  );
}

function systemParam(
  system: SystemPrompt | undefined
): { system?: Anthropic.TextBlockParam[] } {
  const blocks = cachedSystem(system);
  return blocks ? { system: blocks } : {};
}

/**
 * Mark the tool list as cacheable by putting cache_control on the LAST tool
 * (the breakpoint caches every preceding tool too). Returns a new array.
 */
function cachedTools(tools: ToolUnion[]): ToolUnion[] {
  if (tools.length === 0) return tools;
  const out = tools.slice();
  const last = out[out.length - 1]!;
  out[out.length - 1] = {
    ...last,
    cache_control: EPHEMERAL,
  } as ToolUnion;
  return out;
}

/**
 * The moving history breakpoint: cache_control on the last content block of
 * the last user message. Each turn of a loop moves it forward, so turn N+1
 * reads turn N's whole history from the cache and pays full price only for
 * the newest tool results. Returns a new array; the caller's messages (and
 * the block that gets marked) are never mutated, which is what keeps the
 * loop's history append-only.
 */
function withHistoryBreakpoint(messages: LlmMessage[]): LlmMessage[] {
  let idx = messages.length - 1;
  while (idx >= 0 && messages[idx]!.role !== "user") idx--;
  if (idx < 0) return messages;
  const message = messages[idx]!;
  // Narrows MessageParam (user | assistant | system since SDK 1.0) to the
  // user message the loop found, so the spread below stays a user message.
  if (message.role !== "user") return messages;

  let content: ContentBlockParam[];
  if (typeof message.content === "string") {
    if (message.content.length === 0) return messages;
    content = [{ type: "text", text: message.content, cache_control: EPHEMERAL }];
  } else {
    const last = message.content[message.content.length - 1];
    // Thinking blocks are the one param type without cache_control; they
    // never end a user message, but do not build a request that 400s if one does.
    if (!last || last.type === "thinking" || last.type === "redacted_thinking") {
      return messages;
    }
    content = message.content.slice();
    content[content.length - 1] = { ...last, cache_control: EPHEMERAL } as ContentBlockParam;
  }

  const out = messages.slice();
  out[idx] = { ...message, content };
  return out;
}

/**
 * The messages of a tool request, with the history breakpoint when it fits
 * the four-breakpoint budget beside the tool list and the system blocks. With
 * three or more system blocks the history breakpoint is the one dropped: a
 * system block is shared across every run of the agent, the history is not.
 */
function toolMessages(req: ToolCompleteRequest): LlmMessage[] {
  const used =
    (req.tools.length > 0 ? 1 : 0) +
    Math.min(systemBlocks(req.system).length, MAX_SYSTEM_BREAKPOINTS);
  return used < MAX_BREAKPOINTS ? withHistoryBreakpoint(req.messages) : req.messages;
}

/**
 * Create one message on the plain Messages endpoint.
 *
 * No request opts into a server-side refusal fallback (#1044). When a model's
 * safety classifiers decline, the decline is the answer: it surfaces as
 * LlmRefusalError and is shown as a refusal, never re-served on another,
 * weaker model. What a frontier model declines to write is not something
 * Minerval should publish from a model that was less careful about it.
 */
async function createMessage(
  platform: MessagesPlatform,
  params: Anthropic.MessageCreateParamsNonStreaming
): Promise<Anthropic.Message> {
  return platform.client().messages.create(params);
}

/**
 * Fail loudly on stop_reason "refusal" instead of returning empty content (or
 * schema-violating output from completeStructured — on a refusal the API does
 * not guarantee the output matches the requested schema, so this must run
 * before any parsing). The refusal is the model's own: no fallback has been
 * tried, and none will be (see createMessage).
 */
function checkRefusal(response: Anthropic.Message, model: string): void {
  if (response.stop_reason === "refusal") {
    throw new LlmRefusalError(model, response.stop_details?.category ?? null);
  }
}

function normalizeUsage(u: Anthropic.Usage): ProviderUsage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
  };
}

function meter(
  platform: MessagesPlatform,
  response: Anthropic.Message,
  model: string
): ProviderUsage {
  const usage = normalizeUsage(response.usage);
  // On Bedrock and Vertex the usage row keeps the id as configured, prefix
  // and all: it is what a price the deployment states is matched against
  // (pricing.ts), and what says where the call went.
  recordCallUsage(
    platform.name,
    platform.name === "anthropic" ? (response.model ?? model) : model,
    usage
  );
  logCacheUsage(platform.name, usage);
  // Server-side searches carry a per-search fee the token count does not
  // include. Metered as external usage, so it lands on the same meter, job,
  // and claim as the call that made them. Never throws.
  const searches = response.usage.server_tool_use?.web_search_requests ?? 0;
  if (searches > 0) {
    void meterExternalUsage({
      provider: "anthropic_web_search",
      model: "anthropic/web_search",
      units: searches,
      unitKind: "search",
      costMicroUsd: searches * ANTHROPIC_WEB_SEARCH_MICRO_USD,
    });
  }
  return usage;
}

/** The seam's usage shape, cache components included. */
function tokenUsage(usage: ProviderUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheCreationTokens: usage.cacheCreationTokens ?? 0,
  };
}

function textOf(content: ContentBlock[]): string {
  let text = "";
  for (const block of content) {
    if (block.type === "text") text += (block as TextBlock).text;
  }
  return text;
}

function toolUsesOf(content: ContentBlock[]): ToolUse[] {
  const toolUses: ToolUse[] = [];
  for (const block of content) {
    if (block.type === "tool_use") {
      const tb = block as ToolUseBlock;
      toolUses.push({
        id: tb.id,
        name: tb.name,
        input: tb.input as Record<string, unknown>,
      });
    }
  }
  return toolUses;
}

/**
 * Which model produced the turn. `fallbackRan` is judged by prefix, not by
 * exact string: a served id that merely extends the requested alias (a dated
 * snapshot of it) is the same model. No request asks for a fallback, so this
 * is a record, not an expectation: a turn served by another model would be
 * one the provider re-served on its own, and the record says so.
 */
function servedModelFields(
  response: Anthropic.Message,
  model: string
): Pick<ToolCompletionResult, "servedModel" | "fallbackRan"> {
  const served = response.model;
  if (typeof served !== "string" || served.length === 0) return {};
  return { servedModel: served, fallbackRan: !served.startsWith(model) };
}

/**
 * A turn's content as it can be sent back in the history. A server tool's
 * use and its result arrive together in one turn, and the API rejects a
 * history turn holding a use without its result ("`code_execution` tool use
 * … was found without a corresponding `code_execution_tool_result` block").
 * A turn can still come back with one: a max_tokens cutoff can end a turn
 * mid-tool. `web_search_20260209` runs inside `code_execution`, so any agent
 * with web search can hit it.
 *
 * Such a use is dropped; everything else is kept in place. A cut-off use is the last block of its model's output,
 * so dropping it never joins two thinking runs. A paused turn is left
 * whole: its pending use is what the continuation resumes.
 */
export function replayableContent(
  content: ContentBlock[],
  stopReason: string | null
): ContentBlock[] {
  if (stopReason === "pause_turn") return content;
  const answered = new Set<string>();
  for (const block of content) {
    const id = (block as { tool_use_id?: unknown }).tool_use_id;
    if (block.type !== "server_tool_use" && typeof id === "string") answered.add(id);
  }
  const dangling = content.filter(
    (block) => block.type === "server_tool_use" && !answered.has(block.id)
  );
  if (dangling.length === 0) return content;
  console.warn(
    `[anthropic] dropped ${dangling.length} server tool use(s) with no result ` +
      `(stop_reason ${stopReason ?? "unknown"}): ` +
      dangling.map((b) => `${(b as { name?: string }).name ?? "?"} ${(b as { id: string }).id}`).join(", ")
  );
  return content.filter((block) => !dangling.includes(block));
}

function toolCompletionResult(
  response: Anthropic.Message,
  model: string,
  usage: ProviderUsage
): ToolCompletionResult {
  const content = replayableContent(response.content, response.stop_reason);
  return {
    content: textOf(content),
    model,
    usage: tokenUsage(usage),
    stopReason: response.stop_reason,
    toolUses: toolUsesOf(content),
    rawContent: content,
    container: response.container?.id ?? null,
    // The served model is compared with what was sent: on Bedrock and Vertex
    // that is the id without its prefix.
    ...servedModelFields(response, platformModelId(model)),
  };
}

/**
 * The beta ids one long-run request opts into: task budgets only when a
 * budget is set, plus whatever the caller passed, deduplicated in order.
 */
function longRunBetas(req: LongRunRequest): string[] {
  const betas: string[] = [];
  if (req.taskBudgetTokens !== undefined) betas.push(TASK_BUDGETS_BETA);
  for (const beta of req.betas ?? []) {
    if (!betas.includes(beta)) betas.push(beta);
  }
  return betas;
}

/**
 * A platform that serves the Anthropic Messages API: its provider name and
 * its two clients, one for ordinary requests and one for the long-run path.
 * Each client is made on first use, so a deployment that never routes a
 * call to a platform never needs its credentials.
 */
export interface MessagesPlatform {
  name: "anthropic" | "bedrock" | "vertex";
  client(): Anthropic;
  longRunClient(): Anthropic;
}

/** The request timeout for ordinary calls on any Messages API platform (see getClient). */
export function requestTimeoutMs(): number {
  return loadConfig().llmRequestTimeoutMs;
}

/** The SDK's retries for ordinary calls on any Messages API platform. */
export function requestMaxRetries(): number {
  return loadConfig().llmMaxRetries;
}

/** One long-run turn's wall time on any Messages API platform (see getLongRunClient). */
export function longRunTimeoutMs(): number {
  return loadConfig().llmLongRunTimeoutMs;
}

/**
 * The adapter for a platform that serves the Messages API. The model a
 * request names is sent as the platform knows it (routing.ts,
 * platformModelId); everything else in the request is built the same way on
 * every platform.
 */
export function messagesApiAdapter(platform: MessagesPlatform): ProviderAdapter {
  return {
    name: platform.name,

    async complete(req: CompleteRequest): Promise<CompletionResult> {
      const response = await createMessage(platform, {
        model: platformModelId(req.model),
        messages: req.messages,
        max_tokens: req.maxTokens,
        ...temperatureParam(req.model, req.temperature),
        ...systemParam(req.system),
        ...(req.tools ? { tools: cachedTools(req.tools) } : {}),
        ...(req.container ? { container: req.container } : {}),
        ...outputConfigParam(req.effort),
      });
      checkRefusal(response, req.model);
      const usage = meter(platform, response, req.model);

      return {
        content: textOf(response.content),
        model: req.model,
        usage: tokenUsage(usage),
        stopReason: response.stop_reason,
        container: response.container?.id ?? null,
      };
    },

    async completeWithTools(req: ToolCompleteRequest): Promise<ToolCompletionResult> {
      const response = await createMessage(platform, {
        model: platformModelId(req.model),
        messages: toolMessages(req),
        max_tokens: req.maxTokens,
        ...temperatureParam(req.model, req.temperature),
        tools: cachedTools(req.tools),
        ...systemParam(req.system),
        ...(req.container ? { container: req.container } : {}),
        ...outputConfigParam(req.effort),
      });
      checkRefusal(response, req.model);
      const usage = meter(platform, response, req.model);
      return toolCompletionResult(response, req.model, usage);
    },

    /**
     * Native structured outputs (`output_config.format`): the API constrains
     * generation to the schema and returns the JSON as text content.
     *
     * Schema restrictions apply (a strict JSON Schema subset): every object must
     * set `additionalProperties: false` with a complete `required` array; numeric
     * bounds (minimum/maximum), string length constraints, and recursive schemas
     * are not supported — validate those in code instead. The first request with
     * a new schema pays a one-time server-side compilation cost; compiled schemas
     * are cached for 24 hours.
     */
    async completeStructured<T>(req: StructuredRequest): Promise<T> {
      // No tools on this request — the system blocks from cachedSystem are the
      // only cache breakpoints, and their cache_control applies regardless.
      const response = await createMessage(platform, {
        model: platformModelId(req.model),
        messages: req.messages,
        max_tokens: req.maxTokens,
        ...temperatureParam(req.model, req.temperature),
        ...systemParam(req.system),
        ...outputConfigParam(req.effort, {
          format: { type: "json_schema", schema: req.schema },
        }),
      });
      // On a refusal the output is not guaranteed to match the schema — fail
      // loudly before attempting to parse.
      checkRefusal(response, req.model);
      meter(platform, response, req.model);

      const text = textOf(response.content);

      // The 5.6 models end this way, with a 200, when the output never matched
      // the schema. It may still parse, so it is refused before parsing.
      if ((response.stop_reason as string | null) === "schema_enforcement_failed") {
        throw new Error(
          `Structured response "${req.schemaName}" did not match its schema ` +
            `(stop_reason: schema_enforcement_failed).`
        );
      }

      if (response.stop_reason === "max_tokens") {
        // Truncated output is invalid/incomplete JSON (this bites on large inputs
        // — a 9k-word document once overflowed the extractor). Fail with an
        // actionable message instead of a bare JSON parse error.
        throw new Error(
          `Structured response "${req.schemaName}" was truncated at ` +
            `max_tokens (${req.maxTokens}) and cannot be parsed. Increase ` +
            `maxTokens or reduce the input size.`
        );
      }

      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(
          `Structured response "${req.schemaName}" was not valid JSON ` +
            `(stop_reason: ${response.stop_reason ?? "unknown"}).`
        );
      }
    },

    /**
     * One streamed turn of a long-running loop, on the long-run client. The
     * stream is consumed to its final message here — the seam has no use for
     * partial events — so the caller sees exactly the shape completeWithTools
     * returns, plus the served model. Like createMessage, it asks for no
     * refusal fallback: a decline surfaces as LlmRefusalError.
     */
    async completeWithToolsStreaming(req: LongRunRequest): Promise<ToolCompletionResult> {
      const output: BetaOutputConfig = {
        ...(req.effort ? { effort: req.effort } : {}),
        ...(req.taskBudgetTokens !== undefined
          ? { task_budget: { type: "tokens", total: req.taskBudgetTokens } }
          : {}),
      };
      const betas = longRunBetas(req);
      const base: Anthropic.MessageCreateParams = {
        model: platformModelId(req.model),
        messages: toolMessages(req),
        max_tokens: Math.min(req.maxTokens, LONG_RUN_MAX_OUTPUT_TOKENS),
        ...temperatureParam(req.model, req.temperature),
        tools: cachedTools(req.tools),
        ...systemParam(req.system),
        ...(req.container ? { container: req.container } : {}),
      };
      // A structural-superset cast: the beta params only add fields to the
      // non-beta shape for everything built above.
      const params: BetaStreamParams = {
        ...(base as unknown as BetaStreamParams),
        ...(Object.keys(output).length > 0 ? { output_config: output } : {}),
        ...(betas.length > 0 ? { betas } : {}),
      };

      const stream = platform.longRunClient().beta.messages.stream(params);
      if (req.onText) stream.on("text", (delta) => req.onText!(delta));
      const final = await stream.finalMessage();
      const response = final as unknown as Anthropic.Message;
      checkRefusal(response, req.model);
      const usage = meter(platform, response, req.model);
      return toolCompletionResult(response, req.model, usage);
    },

    ...(platform.name === "anthropic" ? { relayMessages: (req: RelayRequest) => relay(platform, req) } : {}),
  };
}

/**
 * A request relayed as its client wrote it (RelayRequest), on the long-run
 * client: a Claude Code turn can stream for many minutes. A streamed request
 * passes each event on as it arrives and is metered from the assembled
 * message; a refusal is passed on as the model gave it, since the client
 * reads stop_reason itself. A token count is free and metered as nothing.
 */
async function relay(platform: MessagesPlatform, req: RelayRequest): Promise<RelayResult> {
  const client = platform.longRunClient();
  const options = req.betas.length > 0 ? { headers: { "anthropic-beta": req.betas.join(",") } } : {};
  const model = String(req.body.model ?? "");
  if (req.path === "count_tokens") {
    const counted = await client.messages.countTokens(
      req.body as unknown as Anthropic.MessageCountTokensParams,
      options
    );
    return { body: counted as unknown as Record<string, unknown>, usage: null, servedModel: null };
  }
  const { stream: streamed, ...rest } = req.body;
  if (streamed === true) {
    const stream = client.beta.messages.stream(rest as unknown as BetaStreamParams, options);
    for await (const event of stream) req.onEvent?.({ type: event.type, data: event });
    const final = (await stream.finalMessage()) as unknown as Anthropic.Message;
    const usage = meter(platform, final, model);
    return { body: final as unknown as Record<string, unknown>, usage: tokenUsage(usage), servedModel: final.model ?? null };
  }
  const response = (await client.beta.messages.create(
    rest as unknown as BetaStreamParams,
    options
  )) as unknown as Anthropic.Message;
  const usage = meter(platform, response, model);
  return { body: response as unknown as Record<string, unknown>, usage: tokenUsage(usage), servedModel: response.model ?? null };
}

export const anthropicAdapter: ProviderAdapter = messagesApiAdapter({
  name: "anthropic",
  client: getClient,
  longRunClient: getLongRunClient,
});

// A key or a timeout changed in the app is in force at the next call: the client made with the old one is dropped.
onConfigChange(resetAnthropicClient);
