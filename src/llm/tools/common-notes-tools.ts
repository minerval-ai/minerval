/**
 * The tools and the briefing section of a Correspondent whose outlet is
 * Common Notes (docs/common-notes.md): it reads the passages the graph
 * recorded in Common Notes posts, proposes notes, and reads what
 * became of its notes. Proposing holds a note for the mandate's manager;
 * nothing here reaches Common Notes.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { COMMON_NOTES_OUTLET_PROMPT } from "../prompts/common-notes.js";
import {
  COMMON_NOTES_LIMITS,
  commonNotesStanding,
  listCommonNotes,
  passagesOnPosts,
  proposeCommonNote,
  staleness,
  type CommonNoteRow,
  type NoteJudgment,
  type PostPassage,
} from "../../services/common-notes-service.js";
import type { NoteSource } from "../../services/common-notes-client.js";

type Tool = Anthropic.Tool;

export const COMMON_NOTES_TOOL_NAMES = ["common_notes_passages", "propose_common_note", "list_my_common_notes"] as const;

/** Held, posted and stale notes listed in the briefing; list_my_common_notes reads the rest. */
const NOTES_SHOWN = 20;

function judgmentLine(j: NoteJudgment | null): string {
  if (!j) return "no longer in the graph";
  if (j.kind === "quantity") return j.estimate ? `estimate ${JSON.stringify(j.estimate)}` : "no estimate";
  return `${j.status ?? "not assessed"}${j.credence !== null ? ` (credence ${j.credence})` : ""}`;
}

export function noteOut(n: CommonNoteRow, now: NoteJudgment | null | undefined) {
  return {
    id: n.id,
    correspondent_id: n.correspondent_id,
    mandate_id: n.grant_id,
    status: n.status,
    post_url: n.post_url,
    post_title: n.post_title,
    passage: n.passage,
    claim_id: n.claim_id,
    judgment_when_proposed: n.judgment,
    ...(now !== undefined && now !== null ? { judgment_now: now, stale: true } : {}),
    note: n.note,
    decided_at: n.decided_at,
    decision_note: n.decision_note,
    outcome: n.outcome,
    posted_at: n.posted_at,
    votes: n.status === "posted" ? { helpful: n.helpful, somewhat_helpful: n.somewhat_helpful, not_helpful: n.not_helpful } : null,
  };
}

/**
 * The passages grouped under their post, each with only what choosing a note
 * needs: the post once, then per passage its words, stance, claim and the
 * graph's judgment. The claim's page is minerval.ai/claims/<claim_id>.
 */
export function groupByPost(rows: PostPassage[]) {
  const posts = new Map<string, { post_id: string; url: string; title: string | null; passages: unknown[] }>();
  for (const r of rows) {
    let p = posts.get(r.post_id);
    if (!p) {
      p = { post_id: r.post_id, url: r.post_url, title: r.post_title, passages: [] };
      posts.set(r.post_id, p);
    }
    p.passages.push({
      instance_id: r.instance_id,
      passage: r.verbatim,
      stance: r.stance,
      claim_id: r.claim_id,
      claim: r.claim_text,
      status: r.judgment.status,
      ...(r.judgment.credence !== null ? { credence: r.judgment.credence } : {}),
      ...(r.judgment.estimate ? { estimate: r.judgment.estimate } : {}),
      ...(r.proposed ? { proposed: r.proposed } : {}),
    });
  }
  return [...posts.values()];
}

export function createCommonNotesTools(opts: { correspondentId: string }) {
  const definitions: Tool[] = [
    {
      name: "common_notes_passages",
      description:
        "The passages the graph recorded in posts it read from Common Notes, grouped by post: for each passage, its " +
        "words as recorded, its stance toward a claim or quantity (affirms, denies, states...), the claim, the " +
        "graph's judgment (status, credence or estimate), and any note already proposed on it. The claim's page is " +
        "https://minerval.ai/claims/<claim_id>. `days` (default 3) is how far back posts were first listed; " +
        "`post_id` narrows to one post; `limit` caps the passages returned.",
      input_schema: {
        type: "object",
        properties: {
          days: { type: "number" },
          post_id: { type: "string", description: "A Common Notes post id." },
          limit: { type: "number", description: "At most this many passages; all by default." },
        },
      },
    },
    {
      name: "propose_common_note",
      description:
        "Propose a note beside a passage of a Common Notes post the graph has read. It is held for the mandate's " +
        "manager, who posts it to Common Notes or holds it back; nothing is posted until then. Give the passage's " +
        "`instance_id` where the note answers a passage common_notes_passages lists; otherwise `post_id` and the " +
        "`claim_id` of the node the note cites, which may be one the passage implies or bears on. With an " +
        "`instance_id`, `claim_id` may name a different node. " +
        `\`passage\` is the exact text of the post the note sits beside, at least ${COMMON_NOTES_LIMITS.passageMinChars} ` +
        "characters. `note` is what readers see (at most " +
        `${COMMON_NOTES_LIMITS.noteMaxChars} characters). The node's page is added as the first source; \`sources\` adds up to ` +
        `${COMMON_NOTES_LIMITS.sourcesMax - 1} more, each {url, quote, explanation}. ` +
        "Refused where a note is already held or posted on the passage.",
      input_schema: {
        type: "object",
        properties: {
          instance_id: { type: "string" },
          post_id: { type: "string" },
          claim_id: { type: "string" },
          passage: { type: "string" },
          note: { type: "string" },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: { url: { type: "string" }, quote: { type: "string" }, explanation: { type: "string" } },
              required: ["url", "quote", "explanation"],
            },
          },
        },
        required: ["passage", "note"],
      },
    },
    {
      name: "list_my_common_notes",
      description:
        "Your Common Notes notes, newest first: held, posted (with readers' votes), not posted, declined (with the " +
        "manager's reason). A note whose node the graph now judges differently is marked stale, with the judgment now.",
      input_schema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["held", "posted", "not_posted", "declined"] },
          limit: { type: "number" },
          offset: { type: "number" },
        },
      },
    },
  ];

  async function execute(name: string, input: Record<string, unknown>): Promise<string | null> {
    if (name === "common_notes_passages") {
      const rows = await passagesOnPosts({
        days: input.days === undefined ? undefined : Number(input.days),
        postId: typeof input.post_id === "string" ? input.post_id : undefined,
        limit: input.limit === undefined ? undefined : Number(input.limit),
      });
      return JSON.stringify({ posts: groupByPost(rows) });
    }
    if (name === "propose_common_note") {
      const sources = Array.isArray(input.sources) ? (input.sources as NoteSource[]) : [];
      const res = await proposeCommonNote({
        correspondentId: opts.correspondentId,
        instanceId: typeof input.instance_id === "string" && input.instance_id ? input.instance_id : undefined,
        postId: typeof input.post_id === "string" && input.post_id ? input.post_id : undefined,
        claimId: typeof input.claim_id === "string" && input.claim_id ? input.claim_id : undefined,
        passage: String(input.passage ?? ""),
        note: String(input.note ?? ""),
        sources,
      });
      return JSON.stringify(res);
    }
    if (name === "list_my_common_notes") {
      const notes = await listCommonNotes({
        correspondentId: opts.correspondentId,
        status: typeof input.status === "string" ? input.status : undefined,
        limit: Math.min(50, Math.max(1, Number(input.limit ?? 20) || 20)),
        offset: Math.max(0, Number(input.offset ?? 0) || 0),
      });
      const stale = await staleness(notes);
      return JSON.stringify({ notes: notes.map((n) => noteOut(n, stale.get(n.id))) });
    }
    return null;
  }

  /**
   * The outlet's part of the briefing: what it is told (the prompt), then
   * where Common Notes' limits stand and what became of its notes.
   */
  async function briefing(): Promise<string> {
    const [me, held, posted, declined] = await Promise.all([
      commonNotesStanding(),
      listCommonNotes({ correspondentId: opts.correspondentId, status: "held", limit: NOTES_SHOWN }),
      listCommonNotes({ correspondentId: opts.correspondentId, status: "posted", limit: 200 }),
      listCommonNotes({ correspondentId: opts.correspondentId, status: "declined", limit: 5 }),
    ]);
    const stale = await staleness(posted);
    const stalePosted = posted.filter((n) => (stale.get(n.id) ?? null) !== null);
    const limits = me
      ? `- Common Notes' limits for Minerval: ${me.notes_left === null ? "no daily limit" : `${me.notes_left} more note${me.notes_left === 1 ? "" : "s"} today`}` +
        `${me.limits.notes_per_day !== null ? ` (of ${me.limits.notes_per_day} a day)` : ""}. The manager posts notes one at a time, ` +
        `so propose only what you would stand behind; more than the day allows wait for tomorrow.\n` +
        `- In the last 7 days: ${me.last_7_days.notes} note${me.last_7_days.notes === 1 ? "" : "s"} posted.\n`
      : `- Common Notes could not be reached for its limits this run; proposing still works.\n`;
    const line = (n: CommonNoteRow) => `- ${n.id} on ${n.post_url}: "${n.passage.slice(0, 120)}"`;
    return (
      `${COMMON_NOTES_OUTLET_PROMPT}\n\n` +
      `#### Where your Common Notes notes stand\n\n` +
      limits +
      `- Held for the manager: ${held.length === 0 ? "none" : `${held.length}\n${held.map(line).join("\n")}`}\n` +
      `- Posted: ${posted.length}` +
      (posted.length > 0
        ? `; readers' votes so far: ${posted.reduce((a, n) => a + n.helpful, 0)} helpful, ` +
          `${posted.reduce((a, n) => a + n.somewhat_helpful, 0)} somewhat helpful, ${posted.reduce((a, n) => a + n.not_helpful, 0)} not helpful`
        : "") +
      `\n` +
      `- Stale (posted, and the graph's judgment has moved since): ${
        stalePosted.length === 0
          ? "none"
          : `${stalePosted.length}\n` +
            stalePosted
              .slice(0, NOTES_SHOWN)
              .map((n) => `${line(n)}: was ${judgmentLine(n.judgment)}, now ${judgmentLine(stale.get(n.id) ?? null)}`)
              .join("\n")
      }\n` +
      (declined.length > 0
        ? `- Recently held back by the manager:\n` +
          declined.map((n) => `${line(n)}: ${n.decision_note ?? "(no reason given)"}`).join("\n") +
          `\n`
        : "")
    );
  }

  return { definitions, execute, briefing };
}
