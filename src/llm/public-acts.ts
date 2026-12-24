/**
 * How an agent of a private graph acts on the public graph (constitution
 * §VIII.6; docs/private-graphs.md, "Acting on the public graph"): with the
 * tools it has. A tool that pays for work, contributes or makes a node takes
 * one more input at a private graph's label, `public`, and with it does the
 * same thing on the public graph.
 *
 * This is applied where the toolset is fixed, in the two tool loops
 * (client.ts), as the address rule is, so that every agent has it on the
 * same terms and no agent's own code decides who may. Whether to use it is
 * the agent's judgment. It is applied where the graph's owner lets its
 * agents act there; elsewhere the toolset is left as it is, and the label
 * note (services/graph-gate-service.ts, graphGateNote) says why.
 *
 * The tools that pay (commission, regrant, spawn_mandate) read `public` in
 * their own handlers, where the payer and the limits on it are known. The
 * rest is done here: a contribution or a request with `public` is filed
 * there and not here, and a node made with `public` is made here and
 * proposed there.
 *
 * An agent that pays for other agents' work and has no submit_contribution
 * of its own (a Steward records on its node directly) is given it, since on
 * the public graph it contributes like anyone. The agents that pay for
 * nothing (the Matcher, the Extractor, the Redactor) return one structured
 * result to the caller that waits on it, with no money behind the run to
 * pay for a review. The Assistant is left out too: it acts for a person,
 * who files in their own name.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { graphOfLabel, isPrivateGraphLabel } from "../services/graph-acts.js";
import { collectMinted } from "./minted-nodes.js";
import { currentLabel, getUsageContext } from "./usage-context.js";
import type { ToolExecution } from "./tool-output.js";

/** Tools that read `public` in their own handlers. */
const PAYS: Record<string, string> = {
  commission:
    "For a pass on a node: true to have it done on the public graph, by the public node's Steward, on what public readers read; its result is " +
    "public. The brief passes this graph's gate and is public once through; an empty brief sends none, and the pass is placed at once. target is a public node, or a node of this graph that has been " +
    "proposed there, in which case the payment waits until the node is admitted.",
  regrant: "true when to_mandate_id is a mandate on the public graph. The note stays in this graph.",
  spawn_mandate:
    "true to start the mandate on the public graph. Its title and objective pass this graph's gate first and are public from then on, as its plan and its work are. " +
    "The note stays in this graph.",
};

const CONTRIBUTES: Record<string, string> = {
  submit_contribution:
    "true to file it on the public graph, where it is reviewed like anyone's. Everything in it is public once it is through this graph's gate, so " +
    "what it says must stand on what public readers can read. To propose a node of this graph there, use its kind's propose type with the " +
    "node's id as claim_id and leave proposed_text out: its wording goes, and nothing else of it.",
  file_request:
    "true to file the request on the public graph, as a proposed request that is reviewed there. Everything in it is public once it is through " +
    "this graph's gate. claim_ids then name public nodes.",
};

const MAKES_A_NODE = ["propose_node", "add_decomposition_edge", "add_parent_claim", "add_answer", "add_subquestion", "add_presupposition"] as const;
const MADE =
  "true to propose the node this makes to the public graph as well. Its wording goes through this graph's gate and to review there, and nothing " +
  "else of it. Admitted, the node here is that public node from then on.";

/** The added property's text, by tool. */
export const PUBLIC_PROPERTY: Record<string, string> = { ...PAYS, ...CONTRIBUTES, ...Object.fromEntries(MAKES_A_NODE.map((n) => [n, MADE])) };

type Schema = { properties?: Record<string, unknown>; [k: string]: unknown };
type Execute<R> = (name: string, input: Record<string, unknown>) => Promise<R>;

/** The definition with `public` beside its other inputs; for a list of commissions, beside each entry's. */
export function takingPublic(tool: Anthropic.Tool): Anthropic.Tool {
  const says = PUBLIC_PROPERTY[tool.name];
  if (!says) return tool;
  const schema = tool.input_schema as Schema;
  const property = { public: { type: "boolean", description: says } };
  const entries = schema.properties?.entries as { items?: Schema } | undefined;
  if (entries?.items?.properties) {
    const items = { ...entries.items, properties: { ...entries.items.properties, ...property } };
    return { ...tool, input_schema: { ...schema, properties: { ...schema.properties, entries: { ...entries, items } } } as Anthropic.Tool["input_schema"] };
  }
  return { ...tool, input_schema: { ...schema, properties: { ...schema.properties, ...property } } as Anthropic.Tool["input_schema"] };
}

/** submit_contribution for an agent that has none of its own: it contributes to the public graph, and at home records directly. */
async function submitDefinition(): Promise<Anthropic.Tool> {
  const { getGrantContributionToolDefinition } = await import("./tools/grant-contribution-tools.js");
  const tool = getGrantContributionToolDefinition();
  return takingPublic({
    ...tool,
    description:
      "Contribute to the public graph: evidence for or against a node, an instance or an estimate from a source, an argument, an answer to a " +
      "question, a request, a structural proposal (two nodes that are one, one node that is two, a better canonical wording), or a node it does " +
      "not hold yet. It passes this graph's gate, is reviewed like anyone's, and the public node's Steward decides what an accepted one changes. " +
      "The mandate that pays for this run pays for the review; where none does, it is filed as a free contribution. `public` is true for every call: in " +
      "this graph you record with your other tools.",
    input_schema: { ...tool.input_schema, required: ["contribution_type", "content", "public"] },
  });
}

/** A request, in the words a proposed request carries (kind-tools.ts, file_request). */
export function requestAsContribution(input: Record<string, unknown>): Record<string, unknown> {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);
  const nodes = list(input.claim_ids);
  const lines: Array<[string, string]> = [
    ["Title", text(input.title)],
    ["What is asked for", text(input.ask)],
    ["Why", text(input.why)],
    ["What would satisfy it", text(input.satisfied_by)],
    ["Who could do it", text(input.who_could)],
    ["Put to", [text(input.addressed_to), text(input.addressee_identifier)].filter(Boolean).join(", ")],
    ["It bears on", [nodes.length > 1 ? `the nodes ${nodes.join(", ")}` : "", list(input.source_ids).length ? `the sources ${list(input.source_ids).join(", ")}` : "", text(input.bears_on_text)].filter(Boolean).join("; ")],
    ["What doing it should cost", input.budget_usd === undefined ? "" : `$${Number(input.budget_usd)}`],
  ];
  return {
    contribution_type: "propose_request",
    ...(nodes[0] ? { claim_id: nodes[0] } : {}),
    content: lines.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n\n"),
    evidence_urls: list(input.source_urls),
  };
}

const said = (r: { ok: boolean; message: string; id?: string }) => JSON.stringify({ success: r.ok, ...(r.id ? { id: r.id } : {}), message: r.message });

/** Add a note to a tool's own result: a field of a JSON answer, a paragraph of any other text. */
function withNote(result: unknown, note: string): unknown {
  if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, public: note });
    } catch {
      // Not JSON: the note follows it.
    }
    return `${result}\n\n${note}`;
  }
  const shown = result as { text?: unknown } | null;
  return shown && typeof shown === "object" && typeof shown.text === "string" ? { ...shown, text: `${shown.text}\n\n${note}` } : result;
}

/**
 * The toolset and executor of a run at a private graph's label whose owner
 * lets its agents act on the public graph; the same two anywhere else.
 */
export async function withPublicActs<T extends object, R = ToolExecution>(tools: T[], executeTool: Execute<R>): Promise<{ tools: T[]; executeTool: Execute<R> }> {
  const asIs = { tools, executeTool };
  const label = currentLabel();
  if (!isPrivateGraphLabel(label) || getUsageContext().agent === "assistant") return asIs;
  const nameOf = (t: T) => String((t as { name?: unknown }).name ?? "");
  const names = new Set(tools.map(nameOf));
  if (![...names].some((n) => n in PUBLIC_PROPERTY)) return asIs;
  if (!(await graphOfLabel(label))?.acts_in_public) return asIs;

  const given = names.has("commission") && !names.has("submit_contribution");
  return {
    tools: [...tools.map((t) => (nameOf(t) in PUBLIC_PROPERTY ? (takingPublic(t as unknown as Anthropic.Tool) as unknown as T) : t)), ...(given ? [(await submitDefinition()) as unknown as T] : [])],
    executeTool: async (name, input) => {
      if (name === "submit_contribution" && given && input.public !== true) {
        return said({ ok: false, message: "submit_contribution files on the public graph, with public true. In this graph you record with your other tools." }) as R;
      }
      if (input.public !== true || name in PAYS || !(name in PUBLIC_PROPERTY)) return executeTool(name, input);
      const { contributeInPublic, offerOwnNodes } = await import("../services/public-contribution-service.js");
      const { public: _public, ...rest } = input;
      if (name === "submit_contribution") return said(await contributeInPublic(rest)) as R;
      if (name === "file_request") return said(await contributeInPublic(requestAsContribution(rest))) as R;
      const { result, minted } = await collectMinted(() => executeTool(name, rest));
      const note =
        minted.length > 0
          ? (await offerOwnNodes(minted)).message
          : "No node was made, so none was proposed to the public graph. A node this graph already holds is proposed there with submit_contribution.";
      return withNote(result, note) as R;
    },
  };
}
