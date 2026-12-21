/**
 * Human-friendly display names for the raw model ids recorded on assessments
 * (#294). Mirrors the id inventory in src/llm/models.ts — the web app cannot
 * import server code, so keep the two lists in sync when a default changes.
 *
 * Unknown ids fall back to a best-effort prettified form of the id itself
 * (never nothing): a verdict should always name its assessor, even one this
 * mapping hasn't caught up with yet.
 */
const MODEL_DISPLAY_NAMES: Record<string, string> = {
  "claude-opus-5-6": "Claude Opus 5.6",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-fable-5-2": "Claude Fable 5.2",
  "claude-fable-5-1": "Claude Fable 5.1",
  "claude-fable-5": "Claude Fable 5",
  "claude-opus-4-8": "Claude Opus 4.8",
  "claude-sonnet-5-6": "Claude Sonnet 5.6",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "claude-haiku-4-5-20251001": "Claude Haiku 4.5",
  // The cheap tier's current and former occupants both stay mapped, for the
  // same reason "claude-fable-5" sits beside "claude-fable-5-1": an
  // assessment names the model that actually judged it, and the generic
  // prettifier below only handles Anthropic-shaped ids, so a dropped entry
  // renders a bare "vendor/model" slug on every row written under it.
  "openai/gpt-6-luna": "GPT-6 Luna",
  "z-ai/glm-5.3-flash": "GLM 5.3 Flash",
  "deepseek/deepseek-v4-flash": "DeepSeek V4 Flash",
};

/**
 * Map a raw model id to its display name. Ids not in the table are prettified
 * generically ("claude-sonnet-4-6" → "Claude Sonnet 4.6") when they follow the
 * Anthropic claude-<family>-<version> shape, else returned verbatim.
 */
export function modelDisplayName(id: string): string {
  const known = MODEL_DISPLAY_NAMES[id];
  if (known) return known;

  // Generic prettifier for claude-<family>-<major>[-<minor>][-<yyyymmdd>] ids.
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?$/.exec(id);
  if (m) {
    const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1);
    const version = m[3] ? `${m[2]}.${m[3]}` : m[2];
    return `Claude ${family} ${version}`;
  }

  // Anything else: show the raw id rather than nothing.
  return id;
}
