/**
 * The commissioned coding sessions, eval and experiment, as an agent reads
 * them: get_commissioned_session, where one stands (its status, its spend,
 * when its worker last saw it, its error), and read_session_files, what it
 * handed back, one path at a time (services/session-files.ts).
 *
 * Every agent has them (CLAUDE.md, "Constraints on agents"). They take the
 * session they read as a parameter; what a run can read is what its label
 * reads, as for any other read.
 *
 * Null-delegate convention: `executeCommissionedSessionTools` returns null
 * for any other tool name, so an agent wires them with one spread and one
 * early return.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { readSessionFiles, SessionFilesError } from "../../services/session-files.js";
import { evalSessionView, getEvalSession } from "../../services/eval-session-service.js";
import { experimentSessionView, getExperimentSession } from "../../services/experiment-session-service.js";

export const SESSION_FILES_TOOL_NAME = "read_session_files";
export const GET_COMMISSIONED_SESSION_TOOL_NAME = "get_commissioned_session";

function getSessionFilesToolDefinition(): Anthropic.Tool {
  return {
    name: SESSION_FILES_TOOL_NAME,
    description:
      "Read the files a commissioned session handed back: an eval session's branch (at the commit its worker " +
      "pushed, in the deployment's private repository) or an experiment session's workspace (its code, logs and " +
      "data). A directory returns its entries (name, path, file or dir, size); a file returns its text in windows " +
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

function getCommissionedSessionToolDefinition(): Anthropic.Tool {
  return {
    name: GET_COMMISSIONED_SESSION_TOOL_NAME,
    description:
      "Where a commissioned eval or experiment session stands: its status (queued, starting, running, cancelling, " +
      "or closed as completed, budget, failed, cancelled or orphaned), its budget and what it has spent so far in " +
      "owls (written every 30 seconds while it runs), its model calls, when it was created, started and finished, " +
      "last_seen_at (when the worker serving it last stamped it, every 30 seconds while it is open; a session whose " +
      "worker stops is closed as orphaned within minutes, and whoever commissioned it is told), its error, its " +
      "branch, the sources its report was filed as, and its report's outcome. The full report is in the source it " +
      "was filed as, or in the message that delivered it. A session whose label this run does not read is not found.",
    input_schema: {
      type: "object" as const,
      properties: {
        session: { type: "string", enum: ["eval", "experiment"], description: "Which kind of session." },
        session_id: { type: "string" },
      },
      required: ["session", "session_id"],
    },
  };
}

/** Both tools, for an agent's tool list. */
export function getCommissionedSessionToolDefinitions(): Anthropic.Tool[] {
  return [getCommissionedSessionToolDefinition(), getSessionFilesToolDefinition()];
}

async function getCommissionedSession(kind: "eval" | "experiment", id: string): Promise<string> {
  const view =
    kind === "eval"
      ? await getEvalSession(id).then((s) => (s ? evalSessionView(s) : null))
      : await getExperimentSession(id).then((s) => (s ? experimentSessionView(s) : null));
  if (!view) return JSON.stringify({ success: false, problem: `No ${kind} session ${id} at this run's label.` });
  const { report, ...rest } = view as { report?: Record<string, unknown> | null } & Record<string, unknown>;
  return JSON.stringify({
    success: true,
    session: { ...rest, report_outcome: report && typeof report.outcome === "string" ? report.outcome.slice(0, 4000) : null },
  });
}

export async function executeCommissionedSessionTools(name: string, input: Record<string, unknown>): Promise<string | null> {
  if (name !== SESSION_FILES_TOOL_NAME && name !== GET_COMMISSIONED_SESSION_TOOL_NAME) return null;
  const kind = input.session === "experiment" ? "experiment" : input.session === "eval" ? "eval" : null;
  if (!kind) return JSON.stringify({ success: false, problem: 'session must be "eval" or "experiment".' });
  if (name === GET_COMMISSIONED_SESSION_TOOL_NAME) {
    return getCommissionedSession(kind, typeof input.session_id === "string" ? input.session_id.trim() : "");
  }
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
