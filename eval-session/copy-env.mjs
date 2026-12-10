/**
 * The variables that point the copy of Minerval a session runs at the
 * gateway for every model provider (docs/eval-sessions.md, "The gateway"):
 * Anthropic's Messages API always; OpenAI's Responses API, OpenRouter's Chat
 * Completions and each of the deployment's endpoints where the session's
 * start says the gateway relays to them. The session's token is the key for
 * each, as it is for Anthropic. Pure, so it is tested apart from the runner.
 */
export function copyModelEnv(session, gateway, token) {
  const providers = session.providers ?? {};
  const env = { ANTHROPIC_API_KEY: token, ANTHROPIC_BASE_URL: gateway };
  if (providers.openai) {
    env.OPENAI_API_KEY = token;
    env.OPENAI_BASE_URL = `${gateway}/openai/v1`;
  }
  if (providers.openrouter) {
    env.OPENROUTER_API_KEY = token;
    env.OPENROUTER_BASE_URL = `${gateway}/openrouter/v1`;
  }
  const endpoints = providers.endpoints ?? [];
  if (endpoints.length > 0) {
    env.EVAL_GATEWAY_KEY = token;
    env.MODEL_ENDPOINTS = JSON.stringify(
      endpoints.map((e) => ({
        name: e.name,
        baseUrl: `${gateway}/endpoints/${e.name}/v1`,
        keyEnv: "EVAL_GATEWAY_KEY",
        inputUsdPerMtok: e.input_usd_per_mtok,
        outputUsdPerMtok: e.output_usd_per_mtok,
      }))
    );
  }
  return env;
}

/**
 * Every variable the copy of Minerval a session runs is given, in the order
 * they are laid down, a later one winning (docs/eval-sessions.md, "The copy
 * runs as the deployment does"):
 *
 *   1. The deployment's settings: every one it has set, and the model each
 *      role runs on, as the session's start gives them.
 *   2. What is the copy's own: its database, which is in the container and
 *      not encrypted, the key its API takes, read-only SQL's two login roles
 *      and the password of the role that holds reads to a clearance.
 *   3. The gateway, for every model provider (copyModelEnv).
 *
 * `own` holds the copy's secrets, made by the runner. ENVIRONMENT is the
 * deployment's, production where it says nothing. Pure, so it is tested
 * apart from the runner.
 */
export function copyEnv(session, gateway, token, own) {
  const db = own.databaseUrl;
  const at = (user, password) => {
    const url = new URL(db);
    url.username = user;
    url.password = password;
    return url.toString();
  };
  return {
    ...(session.settings ?? {}),
    ...(session.models ?? {}),
    ENVIRONMENT: session.settings?.ENVIRONMENT ?? "production",
    DATABASE_URL: db,
    CORPUS_DATABASE_URL: db,
    DATABASE_TLS: "off",
    API_KEYS: own.apiKey,
    CLEARED_ROLE_PASSWORD: own.clearedRolePassword,
    SQL_AGENT_DB_USERNAME: "minerval_sql_agent",
    SQL_AGENT_DB_PASSWORD: own.sqlAgentPassword,
    SQL_AGENT_DATABASE_URL: at("minerval_sql_agent", own.sqlAgentPassword),
    SQL_CALLER_DB_USERNAME: "minerval_sql_caller",
    SQL_CALLER_DB_PASSWORD: own.sqlCallerPassword,
    SQL_CALLER_DATABASE_URL: at("minerval_sql_caller", own.sqlCallerPassword),
    // Held to the gateway, the container resolves no outside name: the copy's
    // fetches leave that to the gateway, which refuses a non-public address.
    ...(session.egress?.mode === "allowlist" ? { FETCH_PROXY_CHECKS_ADDRESSES: "true" } : {}),
    ...copyModelEnv(session, gateway, token),
    ...copyServiceEnv(session, gateway, token),
  };
}

/**
 * The variables that point the copy at the gateway for each outside service
 * the deployment has (src/services/eval-services.ts): its address the
 * gateway's route, its key the session's token.
 */
export function copyServiceEnv(session, gateway, token) {
  const services = new Set(session.providers?.services ?? []);
  const env = {};
  if (services.has("elicit")) Object.assign(env, { ELICIT_API_KEY: token, ELICIT_MCP_URL: `${gateway}/services/elicit` });
  if (services.has("pangram")) Object.assign(env, { PANGRAM_API_KEY: token, PANGRAM_API_URL: `${gateway}/services/pangram` });
  if (services.has("pangram_plagiarism")) env.PANGRAM_PLAGIARISM_API_URL = `${gateway}/services/pangram_plagiarism`;
  if (services.has("lean")) Object.assign(env, { LEAN_CHECKER_URL: `${gateway}/services/lean`, LEAN_CHECKER_TOKEN: token });
  return env;
}

const SERVICE_NAMES = { elicit: "Elicit", pangram: "Pangram", lean: "the Lean checker" };

/** The variables as lines of a .env file, each value quoted where it must be. */
export function dotenvText(env) {
  const line = ([k, v]) => {
    const value = String(v);
    if (/^[A-Za-z0-9_.,:/@+=%-]*$/.test(value)) return `${k}=${value}`;
    // dotenv takes a quoted value as it is written, so the quote is one the value does not hold.
    const quote = ["'", '"', "`"].find((q) => !value.includes(q));
    if (!quote) throw new Error(`${k} holds every kind of quote, so it cannot be written to a .env file.`);
    return `${k}=${quote}${value}${quote}`;
  };
  return Object.entries(env).map(line).join("\n") + "\n";
}

/** The brief's sentences on how the copy is set: as the deployment runs, and what reaches the gateway. */
export function copySentence(session, prepared) {
  const providers = session.providers ?? {};
  const names = ["Anthropic (claude-… ids)"];
  if (providers.openai) names.push(`OpenAI ("gpt-…" ids)`);
  if (providers.openrouter) names.push(`OpenRouter ("vendor/model" ids)`);
  for (const e of providers.endpoints ?? []) names.push(`the deployment's endpoint "${e.name}" ("endpoint:${e.name}/…" ids)`);
  const settings = Object.keys(session.settings ?? {});
  const models = Object.entries(session.models ?? {});
  return (
    `The copy of Minerval in the checkout is set as the deployment runs. Its .env holds every setting the ` +
    `deployment has set (${settings.length}), its ENVIRONMENT included, and the model each role runs on` +
    (models.length > 0 ? `: ${models.map(([k, v]) => `${k}=${v}`).join(", ")}` : "") +
    `. A setting the deployment left unset takes this checkout's default. The corpus harness's --profile=production applies the public graph's own pins over these; leave it off unless the public graph is what you measure. Change a setting only where your eval is ` +
    `about it, and say in your report what you changed and why; anything else you change makes the copy less like ` +
    `the deployment it stands for. ` +
    (prepared.ok
      ? `Its dependencies are installed and its database prepared as the deployment's start prepares one ` +
        `(npx tsx scripts/prepare-database.ts: migrations, read-only SQL's login roles, labels). `
      : `Preparing it failed, and you will need to finish it: ${prepared.message} `) +
    `Its API, started with npm run dev, takes the key in API_KEYS as x-api-key. ` +
    `Its model calls go through the gateway to ${names.join(", ")}, each on your budget.` +
    (() => {
      const outside = (providers.services ?? []).map((n) => SERVICE_NAMES[n]).filter(Boolean);
      return outside.length > 0
        ? ` So do its calls to the deployment's ${outside.length > 1 ? `${outside.slice(0, -1).join(", ")} and ${outside.at(-1)}` : outside[0]}, with the deployment's own credentials, ` +
            `charged to your budget as the deployment charges its runs for them.`
        : "";
    })() +
    (providers.openai
      ? ` Embeddings go through the gateway too, with the deployment's embedding model (text-embedding-3-small), ` +
        `so the copy searches and matches as a deployment does. They are not charged: they cost too little to count.`
      : ` The deployment holds no OpenAI key, so the copy has no embeddings and searches and matches by ` +
        `keywords alone, as the deployment itself does.`)
  );
}
