/**
 * The Lean checker's two reading tools, served to callers (docs/mcp.md,
 * "Reading tools"; docs/mathematics.md): searching Mathlib, and
 * type-checking a draft statement at the platform's pin. They are the
 * agents' own lean_search and lean_elaborate, run as they run for them, so
 * a person or an agent drafting a formal statement for a claim can check it
 * against the same pin the graph checks against before proposing it.
 *
 * Neither writes anything: recording a statement and checking a proof stay
 * with the claim's Steward and the solver (lean_check records a verdict that
 * prizes rest on). Each call is metered from the checker's own wall time, as
 * it is for an agent, and that cost is charged to the caller's owls when the
 * call ends: an overhead of a few cents a call, set by
 * LEAN_CHECK_OVERHEAD_MICRO_USD and LEAN_CPU_HOUR_COST_MICRO_USD. A caller
 * with no owls is refused before the checker is asked.
 *
 * Mounted where mathematics is on (src/features.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { executeLeanTool, type LeanToolName } from "../llm/tools/lean-tools.js";
import { runWithUsageContext } from "../llm/usage-context.js";
import { chargeMetered, getOwlBalanceMicroUsd } from "../services/owl-ledger-service.js";

const looseObject = { type: "object", additionalProperties: true } as const;

/** The ledger's name for what these calls paid for. */
export const LEAN_TOOL_OP = "lean_tool";

async function runCharged(
  tool: LeanToolName,
  input: Record<string, unknown>,
  request: FastifyRequest,
  reply: FastifyReply
) {
  const auth = request.auth!;
  if (!auth.userId) {
    return reply.code(403).send({
      error: { code: "NO_ACCOUNT", message: "This call is charged to an account's owls; call it as an account.", request_id: request.id },
    });
  }
  if ((await getOwlBalanceMicroUsd(auth.userId)) <= 0) {
    return reply.code(402).send({
      error: { code: "NO_OWLS", message: "This call is metered and your balance is empty.", request_id: request.id },
    });
  }
  const meter = { billedMicroUsd: 0 };
  const text = await runWithUsageContext(
    { userId: auth.userId, apiKeyId: auth.apiKeyId, requestId: request.id, meter },
    () => executeLeanTool(tool, input, {} as never)
  );
  const { chargedMicroUsd } = await chargeMetered({ userId: auth.userId, microUsd: meter.billedMicroUsd, op: LEAN_TOOL_OP });
  return reply.send({ ...(JSON.parse(text) as Record<string, unknown>), charged_owls: chargedMicroUsd / 1_000_000 });
}

export async function leanRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: { query: string; backend?: "pattern" | "natural"; limit?: number } }>("/lean/search", {
    preHandler: [app.authenticate],
    schema: {
      tags: ["formalizations"],
      summary:
        "Search Mathlib for declarations. The default backend is the platform's own Loogle mirror pinned to the " +
        "platform's Mathlib: patterns use ?a metavariables and a ⊢ conclusion, for example \"?a + ?b = ?b + ?a\" " +
        "or \"Nat.Prime, ⊢ Infinite\". Where configured, a natural-language backend takes a sentence instead. " +
        "A hosted index may run ahead of the pin, so confirm a name with lean_elaborate before relying on it. " +
        "Metered from the checker's time and charged to your owls, a few cents a call (`charged_owls`).",
      body: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", minLength: 1, maxLength: 2000, description: "A Loogle pattern, or a sentence for the natural backend." },
          backend: { type: "string", enum: ["pattern", "natural"], description: "Which index to search. Defaults to pattern." },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "Most results to return. Defaults to 10." },
        },
      },
      response: { 200: looseObject },
    },
    handler: (request, reply) => runCharged("lean_search", request.body, request, reply),
  });

  app.post<{ Body: { statement: string } }>("/lean/elaborate", {
    preHandler: [app.authenticate],
    schema: {
      tags: ["formalizations"],
      summary:
        "Type-check a draft Lean 4 statement file against the platform's pinned Mathlib, as the graph will when " +
        "the statement is recorded. The file follows the checker's convention: first line exactly `import " +
        "Mathlib` (the only import allowed), then `set_option autoImplicit false`, then one `namespace " +
        "Minerval.S<8 hex>_v<n>` (the first eight hex digits of the claim's id, and the version: 1 for a claim " +
        "with no statement yet), a `def Statement : Prop :=` inside it, an optional witness `example`, and " +
        "`end Minerval.S<8 hex>_v<n>` as the last line. Returns the errors with positions, or the elaborated form " +
        "(pp_type, expr_hash, constants, definitions_axioms, witness_present) and any vacuity warnings. It says " +
        "nothing about whether the statement is faithful to the claim. Records nothing. Metered from the " +
        "checker's time and charged to your owls, a few cents a call (`charged_owls`).",
      body: {
        type: "object",
        required: ["statement"],
        properties: {
          statement: { type: "string", minLength: 1, maxLength: 100_000, description: "The Lean 4 statement file." },
        },
      },
      response: { 200: looseObject },
    },
    handler: (request, reply) => runCharged("lean_elaborate", request.body, request, reply),
  });
}
