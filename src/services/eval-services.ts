/**
 * The deployment's outside services, as the gateway relays them to the copy
 * of Minerval an eval session runs (docs/eval-sessions.md, "The copy runs as
 * the deployment does"): Elicit, Pangram's two services and the Lean
 * checker. The copy holds none of their keys. Its address for each is the
 * gateway's route (`/services/<name>`), with the session's token as the
 * key, and the gateway sends the request on to the deployment's own address
 * with the deployment's own credential.
 *
 * Each call is made inside the session's run, so it is held to the
 * session's label where the service is a provider labels clear (Elicit,
 * Pangram), and charged to the session's budget as the deployment charges
 * its own runs for it: Elicit per call (`tools/call`), Pangram per word of
 * the text sent, the Lean checker from its own resource record, once per
 * check. A service the deployment does not have is not offered, so the copy
 * goes without it as the deployment does.
 */
import { loadConfig, type Config } from "../config.js";
import { assertProviderCleared } from "../llm/provider-clearance.js";
import { elicitConfigured } from "../llm/tools/elicit-tools.js";
import { countWords, pangramConfigured } from "../llm/tools/pangram-tools.js";
import { leanCheckerConfigured, leanUsageCostMicroUsd, leanUsageModel } from "./lean-checker-client.js";
import { meterExternalUsage } from "./usage-service.js";

export type EvalServiceName = "elicit" | "pangram" | "pangram_plagiarism" | "lean";

/** One service as the gateway relays it. */
export interface EvalService {
  /** The deployment's own address for the service; a request's path below the route is added to it. */
  baseUrl: string;
  /** The deployment's credential, as the service takes it. */
  headers: Record<string, string>;
  /** Refuse, by throwing, where the session's label is not cleared for the service. */
  clear(): Promise<void>;
  /** Charge what the request costs once it is sent, from its body. */
  meterRequest(path: string, body: unknown): Promise<void>;
  /** Charge what the answer says it cost, from its JSON body. */
  meterResponse(path: string, body: unknown, elapsedMs: number): Promise<void>;
}

const nothing = async () => undefined;

function textOf(body: unknown): string | null {
  const text = (body as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : null;
}

/** The services this deployment has, each as the gateway relays it. */
export function evalServices(config: Config = loadConfig()): Partial<Record<EvalServiceName, EvalService>> {
  const services: Partial<Record<EvalServiceName, EvalService>> = {};
  if (elicitConfigured(config)) {
    services.elicit = {
      baseUrl: config.elicitMcpUrl,
      headers: { authorization: `Bearer ${config.elicitApiKey}` },
      clear: () => assertProviderCleared("elicit", config),
      // Billed per tool call that went through, as elicit-tools.ts bills it.
      meterRequest: async (_path, body) => {
        const messages = Array.isArray(body) ? body : [body];
        for (const m of messages) {
          const call = m as { method?: unknown; params?: { name?: unknown } } | null;
          if (call?.method !== "tools/call") continue;
          await meterExternalUsage({
            provider: "elicit",
            model: `elicit/${typeof call.params?.name === "string" ? call.params.name : "call"}`,
            units: 1,
            unitKind: "call",
            costMicroUsd: config.elicitUsdPerCall * 1_000_000,
          });
        }
      },
      meterResponse: nothing,
    };
  }
  if (pangramConfigured(config)) {
    const perWord = (tool: string, usdPerWord: number) => async (_path: string, body: unknown) => {
      const text = textOf(body);
      if (text === null) return;
      const words = countWords(text);
      await meterExternalUsage({
        provider: "pangram",
        model: `pangram/${tool}`,
        units: words,
        unitKind: "words",
        costMicroUsd: words * usdPerWord * 1_000_000,
      });
    };
    services.pangram = {
      baseUrl: config.pangramApiUrl,
      headers: { "x-api-key": config.pangramApiKey },
      clear: () => assertProviderCleared("pangram", config),
      meterRequest: perWord("check_ai", config.pangramAiUsdPerWord),
      meterResponse: nothing,
    };
    services.pangram_plagiarism = {
      baseUrl: config.pangramPlagiarismApiUrl,
      headers: { "x-api-key": config.pangramApiKey },
      clear: () => assertProviderCleared("pangram", config),
      meterRequest: perWord("find_sources", config.pangramPlagiarismUsdPerWord),
      meterResponse: nothing,
    };
  }
  if (leanCheckerConfigured(config)) {
    // A check is polled until it is done, and each answer repeats its
    // record: it is charged once, when it is first seen done.
    const charged = new Set<string>();
    services.lean = {
      baseUrl: config.leanCheckerUrl,
      headers: config.leanCheckerToken ? { authorization: `Bearer ${config.leanCheckerToken}` } : {},
      clear: nothing,
      meterRequest: nothing,
      meterResponse: async (path, body, elapsedMs) => {
        const answer = body as {
          check_id?: unknown;
          status?: unknown;
          resource?: { wall_ms?: number };
          pin_id?: unknown;
          pin?: { pin_id?: unknown };
        } | null;
        if (!answer || typeof answer !== "object") return;
        const pin = typeof answer.pin_id === "string" ? answer.pin_id : typeof answer.pin?.pin_id === "string" ? answer.pin.pin_id : "unknown";
        if (typeof answer.check_id === "string") {
          if (answer.status !== "done" || charged.has(answer.check_id)) return;
          charged.add(answer.check_id);
        } else if (!answer.resource && !/search/.test(path)) {
          return;
        }
        // A search reports no resource record: it is charged for the time it took, as lean-tools.ts charges it.
        const resource = answer.resource ?? { wall_ms: elapsedMs };
        const wallMs = Math.max(0, resource.wall_ms ?? 0);
        await meterExternalUsage({
          provider: "lean",
          model: leanUsageModel(pin),
          units: wallMs,
          unitKind: "wall_ms",
          costMicroUsd: leanUsageCostMicroUsd({ ...resource, wall_ms: wallMs }, config),
        });
      },
    };
  }
  return services;
}
