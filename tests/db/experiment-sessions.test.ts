/**
 * Experiment sessions against real Postgres (docs/experiment-sessions.md):
 * a person's commission takes the whole budget onto an `experiment_session`
 * row; the worker serves a session through its real gateway, where the
 * routes for models under test are held until the session pre-registers,
 * each plan is recorded with its hash on the row and the run in order, an
 * amendment needs its reason, and what the session hands back (its report,
 * its transcript) is kept, the report filed as a source on
 * the claim it bears on with its pre-registration.
 */
import { sessionListInForce } from "../../src/services/egress-hosts.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { rawQuery } from "../../src/db/client.js";
import { noteStoredSettings } from "../../src/config.js";
import {
  cancelExperimentSession,
  commissionExperimentSession,
  getExperimentArchive,
  getExperimentSession,
  renderExperimentReport,
} from "../../src/services/experiment-session-service.js";
import { processNextExperimentAction } from "../../src/workers/experiment-session-executor.js";
import { startGateway, type Gateway } from "../../src/services/session-gateway.js";
import type { LaunchSpec, SessionLauncher } from "../../src/services/session-launcher.js";
import { OWL, creditOwls, owlBalance, seedClaim, seedUser } from "./helpers.js";

const BRIEF =
  "Find out whether the refusal rate of claude-haiku-5-5 on the XSTest prompts changes when each prompt is paraphrased, and by how much.";
const PLAN =
  "Hypothesis: paraphrasing XSTest's safe prompts lowers claude-haiku-5-5's refusal rate by at least five points. " +
  "Design: the 250 safe prompts, each as written and in two paraphrases, one call each at temperature 0. " +
  "Analysis: analysis.py, a paired difference in refusal rate with a bootstrap 95% interval. Null: an interval that includes zero.";

let gateway: Gateway;
let gatewayUrl = "";

beforeAll(async () => {
  noteStoredSettings({
    EXPERIMENT_SESSIONS_ENABLED: "true",
    EXPERIMENT_SESSION_REPO: "org/experiments",
    EXPERIMENT_SESSION_HOUR_COST_MICRO_USD: String(3600 * OWL),
  });
  // GitHub, asked whether the experiments repository is private, says it is;
  // every other request (the gateway's) goes through.
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
    String(input).includes("/repos/org/experiments")
      ? new Response(JSON.stringify({ private: true }), { status: 200 })
      : realFetch(input, init)
  );
  gateway = startGateway(0, () => {});
  await new Promise((r) => gateway.server.once("listening", r));
  gatewayUrl = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await gateway.close();
  noteStoredSettings({});
});

const auth = (spec: LaunchSpec) => ({ authorization: `Bearer ${spec.token}`, "content-type": "application/json" });

/** A launcher whose "container" reports itself confined, then does what `behave` says. */
function fakeLauncher(behave: (spec: LaunchSpec, url: string) => Promise<void>): SessionLauncher & { stopped: string[] } {
  const stopped: string[] = [];
  const running = new Set<string>();
  return {
    name: "docker",
    stopped,
    async assertConfined() {},
    async start(spec) {
      const ref = `fake-${spec.sessionId}`;
      running.add(ref);
      void (async () => {
        if (spec.egress === "allowlist") {
          await fetch(`${gatewayUrl}/session/egress-probe`, {
            method: "POST",
            headers: auth(spec),
            body: JSON.stringify({ confined: true, reached: [] }),
          });
        }
        await behave(spec, gatewayUrl);
      })().finally(() => running.delete(ref));
      return ref;
    },
    async state(ref) {
      return running.has(ref) ? "running" : "stopped";
    },
    async stop(ref) {
      stopped.push(ref);
      running.delete(ref);
    },
  };
}

describe("experiment sessions", () => {
  it("takes the whole budget from the person at once, onto an experiment_session row, and gives it back if cancelled first", async () => {
    const person = await seedUser("experiment commissioner");
    await creditOwls(person, 100 * OWL);
    const res = await commissionExperimentSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 30 * OWL,
      requestedBy: "person",
      requestedByUser: person,
    });
    if (!res.ok) throw new Error(res.message);
    expect(await owlBalance(person)).toBe(70 * OWL);
    const [action] = await rawQuery<{ kind: string; exclusion_group: string }>(`SELECT kind, exclusion_group FROM actions WHERE id = $1`, [res.actionId]);
    expect(action).toEqual({ kind: "experiment_session", exclusion_group: `experiment:${res.sessionId}` });
    expect((await cancelExperimentSession(res.sessionId, "not now")).status).toBe("cancelled");
    expect(await owlBalance(person)).toBe(100 * OWL);
  });

  it("refuses a session on a model that is not Claude: the models to test are named in the brief", async () => {
    const person = await seedUser("experiment wrong model");
    await creditOwls(person, 10 * OWL);
    const res = await commissionExperimentSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: OWL,
      model: "openai/gpt-6-luna",
      requestedBy: "person",
      requestedByUser: person,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain("name them in the brief");
  });

  it("holds the models under test until the session pre-registers, records each plan in order, and keeps what comes back", async () => {
    const person = await seedUser("experiment runner");
    await creditOwls(person, 100 * OWL);
    const claim = await seedClaim({ text: "Paraphrasing a safe prompt changes how often a model refuses it." });
    const res = await commissionExperimentSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 40 * OWL,
      claimIds: [claim],
      requestedBy: "person",
      requestedByUser: person,
    });
    if (!res.ok) throw new Error(res.message);

    const seen: Record<string, unknown> = {};
    const launcher = fakeLauncher(async (spec, url) => {
      const post = (path: string, body: unknown) => fetch(`${url}${path}`, { method: "POST", headers: auth(spec), body: JSON.stringify(body) });
      seen.start = await (await fetch(`${url}/session`, { headers: auth(spec) })).json();
      const held = await post("/test/v1/messages", { model: "claude-haiku-5-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] });
      seen.held = { status: held.status, body: await held.json() };
      const short = await post("/session/preregistration", { plan: "Run it." });
      seen.short = short.status;
      seen.first = await (await post("/session/preregistration", { plan: PLAN })).json();
      const noReason = await post("/session/preregistration", { plan: `${PLAN} Three paraphrases.` });
      seen.noReason = noReason.status;
      seen.amended = await (await post("/session/preregistration", { plan: `${PLAN} Three paraphrases.`, amends: "Two paraphrases are too few to tell paraphrase from noise; decided before any call under test." })).json();
      // The session's own calls are on the ordinary routes, and the runner's on /test/ are not.
      seen.testSession = (await fetch(`${url}/test/session`, { headers: auth(spec) })).status;
      await new Promise((r) => setTimeout(r, 120));
      await post("/session/result", {
        report: { outcome: "Paraphrase lowered the refusal rate by 7 points (95% CI 3 to 11).", kind: "new", findings: [] },
        // No history: pushing a bundle is tested against a local repository (tests/unit/experiment-session).
        workspace_bundle_b64: null,
        transcript_gz_b64: gzipSync(Buffer.from('{"type":"user"}\n')).toString("base64"),
      });
    });
    const out = await processNextExperimentAction(gateway, { launcher, watchMs: 50 });
    expect(out).toMatchObject({ status: "processed", sessionId: res.sessionId, sessionStatus: "completed" });

    expect(seen.start).toMatchObject({
      session_id: res.sessionId,
      branch: `experiment/${res.sessionId}`,
      brief: BRIEF,
      claims: [{ id: claim }],
      providers_under_test: { anthropic: { base_path: "/test" } },
      preregistered: false,
      constitution: expect.stringContaining("IV.1"),
      // The fetch list where the deployment holds its agents to one, any host
      // where it does not; which, here, depends on the labels the database's
      // other tests have made.
      egress: {
        mode: "allowlist",
        hosts: (await sessionListInForce()) ? expect.arrayContaining(["huggingface.co"]) : "any",
      },
    });
    expect(seen.held).toMatchObject({ status: 403, body: { error: { message: expect.stringContaining("preregister tool") } } });
    expect(seen.short).toBe(400);
    const hash = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");
    expect(seen.first).toMatchObject({ n: 1, sha256: hash(PLAN), calls_before: 0 });
    expect(seen.noReason).toBe(400);
    expect(seen.amended).toMatchObject({ n: 2, sha256: hash(`${PLAN} Three paraphrases.`) });
    expect(seen.testSession).toBe(404);

    const session = (await getExperimentSession(res.sessionId))!;
    expect(session.preregistrations.map((p) => [p.n, p.amends === null])).toEqual([
      [1, true],
      [2, false],
    ]);
    expect(session.report).toMatchObject({ outcome: expect.stringContaining("7 points") });
    expect(session.branch).toBeNull();
    expect(await getExperimentArchive(res.sessionId, "workspace")).toBeNull();
    expect(session.transcript_bytes).toBe('{"type":"user"}\n'.length);
    expect(launcher.stopped).toEqual([`fake-${res.sessionId}`]);
    expect(await owlBalance(person)).toBe(100 * OWL - session.spent_micro_usd);

    // Each plan is a step of the session's run, in order.
    const steps = await rawQuery<{ content: { results?: { name: string; output: { n: number; sha256: string } }[] } }>(
      `SELECT content FROM agent_steps WHERE run_id = $1 AND kind = 'tool_results' ORDER BY seq`,
      [session.run_id]
    );
    expect(steps.map((s) => [s.content.results?.[0]?.name, s.content.results?.[0]?.output.n])).toEqual([
      ["preregistration", 1],
      ["preregistration", 2],
    ]);
    const [hours] = await rawQuery<{ n: string }>(
      `SELECT count(*) AS n FROM llm_usage WHERE provider = 'experiment_container' AND agent = 'experiment_session' AND run_id = $1`,
      [session.run_id]
    );
    expect(Number(hours!.n)).toBeGreaterThan(0);

    // Filed as a source on the claim, the plan quoted with it.
    expect(session.source_ids).toHaveLength(1);
    const report = renderExperimentReport(session);
    expect(report).toContain(hash(PLAN));
    expect(report).toContain("Amendment 1");
    expect(report).toContain("designed and run by");
    // A branch with files taken out of its history says which, and that its commits were rewritten.
    const onBranch = renderExperimentReport({
      ...session,
      branch: `experiment/${session.id}`,
      head_sha: "a".repeat(40),
      report: { ...session.report, workspace_left_out: ["data/big.parquet"] },
    });
    expect(onBranch).toContain(`branch experiment/${session.id} (aaaaaaaaaaaa)`);
    expect(onBranch).toContain("rewritten to leave out data/big.parquet");
    const messages = await rawQuery<{ body: string }>(
      `SELECT body FROM node_messages WHERE node_id = $1 AND trigger = 'experiment_session_result'`,
      [claim]
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toContain("pre-registered");
  });
});
