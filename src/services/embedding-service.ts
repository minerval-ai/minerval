/**
 * Embeddings: the vector for a text, from OpenAI's embeddings API.
 *
 * The text leaves the process here, so both functions first ask whether the
 * `embeddings` service is cleared for the label of the run or request
 * calling them (llm/provider-clearance.ts). Where it is not they throw,
 * and nothing is sent. Most callers already treat a failed embedding as
 * "no vector": a row is written without one and a search falls back to
 * keywords, each as it did when the API was down. The Matcher does not: a
 * verdict that a node is new, reached without a search by meaning, mints
 * duplicates (llm/agents/matcher.ts).
 *
 * A failure that is the operator's to fix (the account out of credits, the
 * key rejected) is put on record here, whoever called, as the LLM client's
 * is (deployment-fault-service.ts). On 2026-12-21 it was not: the account
 * was out of credits for over four hours, every caller fell back quietly,
 * and the only word of it was 216 reports, nearly all the Matcher's. A row
 * written without a vector gets one from the backfill
 * (workers/node-embedding-backfill.ts).
 *
 * Embeddings are not metered: at a few cents per million tokens they are
 * too cheap to be worth a usage row per search.
 */
import OpenAI from "openai";
import { loadConfig } from "../config.js";
import { onConfigChange } from "../config-changes.js";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "./embedding-model.js";
import { assertProviderCleared } from "../llm/provider-clearance.js";
import { stampErrorProvider } from "../llm/errors.js";
import { getUsageContext } from "../llm/usage-context.js";
import { deploymentFaultOf } from "./deployment-fault.js";
import { EMBEDDINGS_PROVIDER, noteDeploymentFault } from "./deployment-fault-service.js";

/**
 * No key is configured, so there is no embedder: how this deployment is set
 * up, which the preflight says, and not a fault that will clear. Callers go
 * on without vectors.
 */
export class EmbeddingsNotConfiguredError extends Error {
  constructor() {
    super("OPENAI_API_KEY is not set, so this deployment makes no embeddings");
    this.name = "EmbeddingsNotConfiguredError";
  }
}

let _client: OpenAI | null = null;

function getClient(): OpenAI {
  if (_client) return _client;
  const config = loadConfig();
  _client = new OpenAI({
    apiKey: config.openaiApiKey,
    // The SDK's bundled HTTP client (node-fetch) fails with "Premature close"
    // against api.openai.com in some environments (observed on ECS Fargate /
    // Node 22) — every embeddings call errors. Native fetch works reliably
    // there (verified raw fetch + this override both succeed), so force the
    // SDK to use it.
    fetch: ((...args: Parameters<typeof fetch>) => fetch(...args)) as unknown as NonNullable<
      ConstructorParameters<typeof OpenAI>[0]
    >["fetch"],
  });
  return _client;
}

export async function generateEmbedding(text: string): Promise<number[]> {
  return (await embedTexts([text])).vectors[0]!;
}

export async function generateEmbeddings(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  return (await embedTexts(texts)).vectors;
}

/** The vectors for texts, in order, and the tokens the provider counted. */
export async function embedTexts(texts: string[]): Promise<{ vectors: number[][]; tokens: number }> {
  await assertProviderCleared("embeddings");
  if (!loadConfig().openaiApiKey) throw new EmbeddingsNotConfiguredError();
  const client = getClient();
  let response: Awaited<ReturnType<typeof client.embeddings.create>>;
  try {
    response = await client.embeddings.create({
      model: EMBEDDING_MODEL,
      input: texts,
      dimensions: EMBEDDING_DIMENSIONS,
    });
  } catch (err) {
    stampErrorProvider(err, EMBEDDINGS_PROVIDER);
    if (deploymentFaultOf(err)) {
      void noteDeploymentFault(err, { surface: `an embedding for ${getUsageContext().agent ?? "the platform"}` });
    }
    throw err;
  }
  const tokens = response.usage?.prompt_tokens ?? 0;
  return { vectors: response.data.sort((a, b) => a.index - b.index).map((d) => d.embedding), tokens };
}

// A key or a timeout changed in the app is in force at the next call: the client made with the old one is dropped.
onConfigChange(() => {
  _client = null;
});
