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

/** The brief's sentence on which models the copy can call, and the deployment's own model settings. */
export function copyModelsSentence(session) {
  const providers = session.providers ?? {};
  const names = ["Anthropic (claude-… ids)"];
  if (providers.openai) names.push(`OpenAI ("gpt-…" ids)`);
  if (providers.openrouter) names.push(`OpenRouter ("vendor/model" ids)`);
  for (const e of providers.endpoints ?? []) names.push(`the deployment's endpoint "${e.name}" ("endpoint:${e.name}/…" ids)`);
  const models = Object.entries(session.models ?? {});
  return (
    `The copy's model calls go through the gateway to ${names.join(", ")}, each on your budget; the variables ` +
    `that point it there are already set and written to its .env.` +
    (providers.openai
      ? ` Embeddings go through the gateway too, with the deployment's embedding model (text-embedding-3-small), ` +
        `so the copy searches and matches as a deployment does. They are not charged: they cost too little to count.`
      : ` The deployment holds no OpenAI key, so the copy has no embeddings and searches and matches by ` +
        `keywords alone, as the deployment itself does.`) +
    (models.length > 0
      ? ` The deployment runs its roles on these models, which the copy does not use until you set them: ` +
        models.map(([k, v]) => `${k}=${v}`).join(", ") +
        `.`
      : "")
  );
}
