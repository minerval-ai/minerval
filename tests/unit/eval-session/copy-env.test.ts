/**
 * What the runner sets for the copy of Minerval a session runs
 * (eval-session/copy-env.mjs): every provider the gateway relays to is
 * pointed at the gateway with the session's token, and none it does not.
 */
import { describe, expect, it } from "vitest";
import { config as parseDotenv } from "dotenv";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyEnv, copyModelEnv, copySentence, copyServiceEnv, dotenvText } from "../../../eval-session/copy-env.mjs";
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

  it("tell the session the copy is set as the deployment runs, which providers it has, and whether it is ready", () => {
    const session = { providers: { openrouter: true }, settings: { FEATURES_OFF: "prizes" }, models: { MATCHER_MODEL: "openai/gpt-6-luna" } };
    const text = copySentence(session, { ok: true }) as string;
    expect(text).toMatch(/set as the deployment runs/);
    expect(text).toMatch(/every setting the deployment has set \(1\)/);
    expect(text).toMatch(/MATCHER_MODEL=openai\/gpt-6-luna/);
    expect(text).toMatch(/database prepared/);
    expect(text).toMatch(/OpenRouter/);
    expect(text).not.toMatch(/OpenAI \(/);
    // No OpenAI key: no embeddings, as in the deployment itself.
    expect(text).toMatch(/no embeddings/);
    expect(copySentence({ providers: { openai: true } }, { ok: true }) as string).toMatch(/Embeddings go through the gateway too/);
    expect(copySentence(session, { ok: false, message: "npm ci failed" }) as string).toMatch(/Preparing it failed.*npm ci failed/);
  });
});

describe("the copy's outside services", () => {
  it("point each service the deployment has at its route on the gateway, with the session's token as its key", () => {
    expect(copyServiceEnv({}, GATEWAY, "evs_tok")).toEqual({});
    expect(copyServiceEnv({ providers: { services: ["elicit", "pangram", "pangram_plagiarism", "lean"] } }, GATEWAY, "evs_tok")).toEqual({
      ELICIT_API_KEY: "evs_tok",
      ELICIT_MCP_URL: `${GATEWAY}/services/elicit`,
      PANGRAM_API_KEY: "evs_tok",
      PANGRAM_API_URL: `${GATEWAY}/services/pangram`,
      PANGRAM_PLAGIARISM_API_URL: `${GATEWAY}/services/pangram_plagiarism`,
      LEAN_CHECKER_URL: `${GATEWAY}/services/lean`,
      LEAN_CHECKER_TOKEN: "evs_tok",
    });
    const text = copySentence({ providers: { services: ["elicit", "lean"] } }, { ok: true }) as string;
    expect(text).toMatch(/deployment's Elicit and the Lean checker, with the deployment's own credentials/);
  });
});

describe("the copy's environment", () => {
  const own = {
    databaseUrl: "postgresql://session@localhost:5432/minerval",
    apiKey: "copy_key",
    clearedRolePassword: "c".repeat(32),
    sqlAgentPassword: "agentpw",
    sqlCallerPassword: "callerpw",
  };

  it("lays down the deployment's settings and models, then the copy's own, then the gateway, a later one winning", () => {
    const env = copyEnv(
      {
        providers: { openai: true },
        settings: { FEATURES_OFF: "prizes", STEWARD_MODEL: "claude-opus-5-5", ENVIRONMENT: "production", OPENAI_BASE_URL: "https://elsewhere" },
        models: { STEWARD_MODEL: "claude-opus-5-5", STEWARD_STRONG_MODEL: "claude-fable-5-2" },
      },
      GATEWAY,
      "evs_tok",
      own
    ) as Record<string, string>;
    expect(env).toMatchObject({
      FEATURES_OFF: "prizes",
      STEWARD_MODEL: "claude-opus-5-5",
      STEWARD_STRONG_MODEL: "claude-fable-5-2",
      ENVIRONMENT: "production",
      DATABASE_URL: own.databaseUrl,
      CORPUS_DATABASE_URL: own.databaseUrl,
      DATABASE_TLS: "off",
      API_KEYS: "copy_key",
      SQL_AGENT_DATABASE_URL: "postgresql://minerval_sql_agent:agentpw@localhost:5432/minerval",
      SQL_CALLER_DATABASE_URL: "postgresql://minerval_sql_caller:callerpw@localhost:5432/minerval",
      // The gateway wins over the deployment's own address for a provider.
      OPENAI_BASE_URL: `${GATEWAY}/openai/v1`,
      OPENAI_API_KEY: "evs_tok",
    });
  });

  it("runs as production where the deployment says nothing", () => {
    expect((copyEnv({}, GATEWAY, "t", own) as Record<string, string>).ENVIRONMENT).toBe("production");
    expect((copyEnv({ settings: { ENVIRONMENT: "development" } }, GATEWAY, "t", own) as Record<string, string>).ENVIRONMENT).toBe("development");
  });

  it("writes a .env that reads back as it was given, JSON and quotes included", () => {
    const env = {
      PLAIN: "claude-opus-5-5",
      LIST: "prizes,mathematics",
      JSON_VALUE: '[{"name":"local","baseUrl":"http://x:8000/v1"}]',
      SPACES: "a value with spaces",
      BOTH: `it's "quoted"`,
      EMPTYISH: "",
    };
    const dir = mkdtempSync(join(tmpdir(), "copy-env-"));
    const path = join(dir, ".env");
    writeFileSync(path, dotenvText(env));
    const read = parseDotenv({ path, processEnv: {}, quiet: true }).parsed;
    expect(read).toEqual(env);
  });
});
