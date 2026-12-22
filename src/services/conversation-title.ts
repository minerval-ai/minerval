/**
 * A conversation's title, for the Assistant's conversations and the
 * Grantmaker's: its opening words until a small model has named it.
 */
import { loadConfig } from "../config.js";
import { complete } from "../llm/client.js";
import { getAssistantTitleSystemPrompt } from "../llm/prompts/assistant.js";

/** A conversation is named by how it opened, cut at a word. */
export function titleOf(message: string): string {
  const line = message.replace(/\s+/g, " ").trim();
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80);
  const space = cut.lastIndexOf(" ");
  return `${space > 40 ? cut.slice(0, space) : cut}…`;
}

/** What a model's title reply comes to, or null when it is not usable as one. */
export function cleanTitle(reply: string): string | null {
  const line = (reply.split("\n").find((l) => l.trim()) ?? "")
    .replace(/^["'“”‘’\s]+|["'“”‘’\s.]+$/g, "")
    .replace(/\s+/g, " ");
  return line.length >= 2 && line.length <= 80 ? line : null;
}

/**
 * Ask the small model for a title, from the conversation's first message.
 * Null when its reply is not usable as one. Called inside a run the caller
 * opened with withAgent.
 */
export async function writeTitle(message: string): Promise<string | null> {
  const result = await complete({
    model: loadConfig().assistantTitleModel,
    system: getAssistantTitleSystemPrompt(),
    messages: [{ role: "user", content: message.slice(0, 2_000) }],
    // The default title model (Haiku 5.5) thinks by default and its
    // thinking spends from this cap, so the cap leaves room for that
    // as well as the few words of the name: a cap sized for the name
    // alone could end the turn before any text. A Haiku 5.5 title at
    // this cap costs at most a tenth of a cent.
    maxTokens: 2_000,
  });
  return cleanTitle(result.content);
}
