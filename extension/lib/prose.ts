/**
 * The graph's prose (a claim's summary, an assessment's reasoning) points at
 * records inline: [[claim:<id>]], [[claim:<id>|phrase]], [[argument:<id>|phrase]]
 * and [[source:<id>|phrase]]. The site renders them as links
 * (web/lib/claim-links.ts); this is the extension's copy, kept DOM-free so it
 * can be tested. A claim reference with no phrase reads "a claim": the
 * extension has no claim text to put there without another read.
 */

const RECORD_LINK = /\[\[(claim|argument|source):([^\]|]+)(?:\|([^\]]*))?\]\]/g;

export type ProsePart =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; path: string };

const PATHS = { claim: "claims", argument: "arguments", source: "sources" } as const;

/**
 * Split prose into text and links, cut to `max` characters of what a reader
 * sees (a link counts by its phrase), so a cut never leaves half a reference.
 */
export function parseProse(content: string, max = Infinity): ProsePart[] {
  const parts: ProsePart[] = [];
  let shown = 0;
  let cut = false;
  const push = (part: ProsePart) => {
    if (cut) return;
    const room = max - shown;
    if (part.text.length > room) {
      cut = true;
      const text = `${part.text.slice(0, room).trimEnd()}…`;
      parts.push(part.kind === "link" ? { ...part, text } : { kind: "text", text });
      return;
    }
    shown += part.text.length;
    parts.push(part);
  };

  let last = 0;
  for (const m of content.matchAll(RECORD_LINK)) {
    if (m.index! > last) push({ kind: "text", text: content.slice(last, m.index) });
    const kind = m[1] as keyof typeof PATHS;
    const text = m[3]?.trim() || (kind === "claim" ? "a claim" : kind);
    push({ kind: "link", text, path: `/${PATHS[kind]}/${encodeURIComponent(m[2]!.trim())}` });
    last = m.index! + m[0].length;
  }
  if (last < content.length) push({ kind: "text", text: content.slice(last) });
  return parts;
}

/** The prose as plain text: each reference reads as its phrase. */
export function proseText(content: string, max = Infinity): string {
  return parseProse(content, max)
    .map((p) => p.text)
    .join("");
}
