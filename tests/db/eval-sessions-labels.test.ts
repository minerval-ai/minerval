/**
 * An eval session commissioned at a label other than `public` is found and
 * served by the worker (src/workers/eval-session-executor.ts). The worker
 * runs with nothing in context, which reads `public` and nothing else once
 * a second label is defined; it finds and claims the session's row under
 * system clearance and serves the session at the row's label, as every
 * ledger lane does. Before, a deployment whose sessions were commissioned at
 * a label of its own never started one.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { ensureEnforcement } from "../../src/db/enforcement.js";
import { noteStoredSettings } from "../../src/config.js";
import { runAtLabel } from "../../src/llm/usage-context.js";
import { commissionEvalSession, getEvalSession } from "../../src/services/eval-session-service.js";
import { startGateway, type Gateway } from "../../src/services/session-gateway.js";
import type { EvalLauncher } from "../../src/services/session-launcher.js";
import { processNextEvalAction } from "../../src/workers/eval-session-executor.js";
import { OWL, creditOwls, seedUser } from "./helpers.js";

const LAB = "eval-lab";
const BRIEF =
  "Measure how often the Matcher joins paraphrases of a claim to the existing claim on the lableak cluster, and compare it with the last release.";
const system = <T>(fn: () => Promise<T>) => withSystemClearance("A labelled eval session test seeds and checks rows at every label.", fn);

let gateway: Gateway;
let gatewayUrl = "";
let person = "";
let sessionId = "";

beforeAll(async () => {
  noteStoredSettings({ EVAL_SESSIONS_ENABLED: "true", EVAL_SESSION_REPO: "example-org/minerval-evals", EVAL_SESSION_HOUR_COST_MICRO_USD: String(3600 * OWL) });
  gateway = startGateway(0, () => {});
  await new Promise((r) => gateway.server.once("listening", r));
  gatewayUrl = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
  setNoContextSessionForTests(null);
  await system(async () => {
    await rawQuery(`INSERT INTO labels (name, description) VALUES ($1, 'A label of the deployment''s own.') ON CONFLICT DO NOTHING`, [LAB]);
    await rawQuery(`INSERT INTO label_reads (label, reads) VALUES ($1, 'public') ON CONFLICT DO NOTHING`, [LAB]);
  });
  await ensureEnforcement();
  await system(async () => {
    person = await seedUser("eval at a label");
    await creditOwls(person, 100 * OWL);
  });
});

afterAll(async () => {
  await system(async () => {
    await rawQuery(`DELETE FROM actions WHERE target_ref = $1`, [sessionId]);
    await rawQuery(`DELETE FROM eval_sessions WHERE id = $1`, [sessionId]).catch(() => null);
  });
  await gateway.close();
  noteStoredSettings({});
});

describe("an eval session at a label of the deployment's own", () => {
  it("is found by the worker, which has nothing in context, and served at its label", async () => {
    const res = await runAtLabel(LAB, "a person commissions a session at the lab label", () =>
      commissionEvalSession({
        payer: { kind: "user", userId: person },
        brief: BRIEF,
        budgetMicroUsd: 40 * OWL,
        requestedBy: "person",
        requestedByUser: person,
        // From the fixtures: a copy of the graph at this label would go only
        // to a private repository (graphCopyRefused), and this is about labels.
        data: "fixtures",
      })
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    sessionId = res.sessionId;

    let servedAt: string | null = null;
    const running = new Set<string>();
    const launcher: EvalLauncher = {
      name: "docker",
      async assertConfined() {},
      async start(spec) {
        const ref = `fake-${spec.sessionId}`;
        running.add(ref);
        void (async () => {
          const auth = { authorization: `Bearer ${spec.token}`, "content-type": "application/json" };
          await fetch(`${gatewayUrl}/session/egress-probe`, { method: "POST", headers: auth, body: JSON.stringify({ confined: true, reached: [] }) });
          await fetch(`${gatewayUrl}/session`, { headers: auth });
          await fetch(`${gatewayUrl}/session/result`, {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ report: { outcome: "Served at its label.", findings: [] } }),
          });
        })().finally(() => running.delete(ref));
        return ref;
      },
      async state(ref) {
        return running.has(ref) ? "running" : "stopped";
      },
      async stop(ref) {
        running.delete(ref);
      },
    };

    // Nothing in context, as the worker's loop runs.
    const out = await processNextEvalAction(gateway, { launcher, watchMs: 50 });
    expect(out).toMatchObject({ status: "processed", sessionId: res.sessionId, sessionStatus: "completed" });

    servedAt = await system(async () => (await getEvalSession(res.sessionId))?.sensitivity_label ?? null);
    expect(servedAt).toBe(LAB);
    const [run] = await system(() =>
      rawQuery<{ sensitivity_label: string }>(
        `SELECT r.sensitivity_label FROM agent_runs r JOIN eval_sessions s ON s.run_id = r.id WHERE s.id = $1`,
        [res.sessionId]
      )
    );
    expect(run?.sensitivity_label).toBe(LAB);
  });
});
