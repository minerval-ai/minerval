/**
 * What the runner sets for the copy of Minerval a session runs
 * (eval-session/copy-env.mjs): every provider the gateway relays to is
 * pointed at the gateway with the session's token, and none it does not.
 */
import { describe, expect, it } from "vitest";
import { copyModelEnv, copyModelsSentence } from "../../../eval-session/copy-env.mjs";
import { parseModelEndpoints } from "../../../src/llm/providers/endpoint-config.js";

const GATEWAY = "http://gateway:8790";

describe("the copy's model variables", () => {
  it("point Anthropic alone at the gateway where nothing else is relayed", () => {
    expect(copyModelEnv({}, GATEWAY, "evs_tok")).toEqual({ ANTHROPIC_API_KEY: "evs_tok", ANTHROPIC_BASE_URL: GATEWAY });
  });

  it("point each relayed provider at its route, with endpoints declared as the copy's config reads them", () => {
    const env = copyModelEnv(
      { providers: { openai: true, openrouter: true, endpoints: [{ name: "local", input_usd_per_mtok: 0.5, output_usd_per_mtok: 1.5 }] } },
      GATEWAY,
      "evs_tok"
    ) as Record<string, string>;
    expect(env).toMatchObject({
      OPENAI_API_KEY: "evs_tok",
      OPENAI_BASE_URL: `${GATEWAY}/openai/v1`,
      OPENROUTER_API_KEY: "evs_tok",
      OPENROUTER_BASE_URL: `${GATEWAY}/openrouter/v1`,
      EVAL_GATEWAY_KEY: "evs_tok",
    });
    const parsed = parseModelEndpoints(env.MODEL_ENDPOINTS!);
    expect(parsed.problems).toEqual([]);
    expect(parsed.endpoints).toEqual([
      { name: "local", baseUrl: `${GATEWAY}/endpoints/local/v1`, keyEnv: "EVAL_GATEWAY_KEY", inputUsdPerMtok: 0.5, outputUsdPerMtok: 1.5 },
    ]);
  });

  it("tell the session which providers it has and the deployment's own model settings", () => {
    const text = copyModelsSentence({ providers: { openrouter: true }, models: { MATCHER_MODEL: "openai/gpt-6-luna" } }) as string;
    expect(text).toMatch(/OpenRouter/);
    expect(text).not.toMatch(/OpenAI \(/);
    expect(text).toMatch(/MATCHER_MODEL=openai\/gpt-6-luna/);
    // No OpenAI key: no embeddings, as in the deployment itself.
    expect(text).toMatch(/no embeddings/);
    const withOpenAi = copyModelsSentence({ providers: { openai: true } }) as string;
    expect(withOpenAi).toMatch(/Embeddings go through the gateway too/);
  });
});
