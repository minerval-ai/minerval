/**
 * read_session_files: the files a commissioned coding session handed back,
 * an eval session's branch or an experiment session's workspace, one path
 * at a time (services/session-files.ts).
 *
 * Every agent has it (CLAUDE.md, "Constraints on agents"). It takes the
 * session it reads as a parameter; what a run can read is what its label
 * reads, as for any other read.
 *
 * Null-delegate convention: `executeSessionFilesTool` returns null for any
 * other tool name, so an agent wires it with one spread and one early return.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { readSessionFiles, SessionFilesError } from "../../services/session-files.js";

export const SESSION_FILES_TOOL_NAME = "read_session_files";

export function getSessionFilesToolDefinition(): Anthropic.Tool {
  return {
    name: SESSION_FILES_TOOL_NAME,
    description:
      "Read the files a commissioned session handed back: an eval session's branch (at the commit its worker " +
      "pushed, in the deployment's private repository) or an experiment session's branch (its code, logs and " +
      "data, at the commit its worker pushed; a session from before branches, its workspace as handed back). A directory returns its entries (name, path, file or dir, size); a file returns its text in windows " +
      "of max_chars (12,000 by default, 20,000 at most), paged with offset (next_offset in the reply); a file " +
      "that is not text returns its size and kind only. path empty or left out is the top. A session whose label " +
      "this run does not read is not found.",
    input_schema: {
      type: "object" as const,
      properties: {
        session: { type: "string", enum: ["eval", "experiment"], description: "Which kind of session." },
        session_id: { type: "string" },
        path: { type: "string" },
        offset: { type: "number" },
        max_chars: { type: "number" },
      },
      required: ["session", "session_id"],
    },
  };
}

export async function executeSessionFilesTool(name: string, input: Record<string, unknown>): Promise<string | null> {
  if (name !== SESSION_FILES_TOOL_NAME) return null;
  const kind = input.session === "experiment" ? "experiment" : input.session === "eval" ? "eval" : null;
  if (!kind) return JSON.stringify({ success: false, problem: 'session must be "eval" or "experiment".' });
  const offset = Number(input.offset);
  const maxChars = Number(input.max_chars);
  try {
    const result = await readSessionFiles({
      kind,
      id: typeof input.session_id === "string" ? input.session_id.trim() : "",
      path: input.path,
      offset: Number.isFinite(offset) ? offset : undefined,
      maxChars: Number.isFinite(maxChars) ? maxChars : undefined,
    });
    return JSON.stringify({ success: true, ...result });
  } catch (err) {
    if (err instanceof SessionFilesError) return JSON.stringify({ success: false, problem: err.message });
    throw err;
  }
}
