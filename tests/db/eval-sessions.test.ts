/**
 * Eval sessions against real Postgres (docs/eval-sessions.md): a person's
 * commission takes the whole budget from their balance onto an
 * `eval_session` row; one cancelled before it starts gives it all back; the
 * worker serves a session through its real gateway, charging the
 * container's hours to the budget, keeping what the session hands back, and
 * settling the row so what was not spent goes back; a session commissioned
 * on a claim has its report filed as a source with a message in the
 * claim's inbox; and a session a dead worker left running is closed as
 * orphaned with its container stopped, within minutes of its last stamp,
 * its commissioner told.
 */
import { fetchListInForce } from "../../src/services/egress-hosts.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { rawQuery } from "../../src/db/client.js";
import { noteStoredSettings } from "../../src/config.js";
import {
  cancelEvalSession,
  commissionEvalSession,
  getEvalSession,
  getEvalTranscript,
} from "../../src/services/eval-session-service.js";
import { evalSessionKind, processNextEvalAction } from "../../src/workers/eval-session-executor.js";
import { closeStaleSessions } from "../../src/workers/session-harness.js";
import { startGateway, type Gateway } from "../../src/services/session-gateway.js";
import { EgressNotConfinedError, type SessionLauncher, type LaunchSpec } from "../../src/services/session-launcher.js";
import { OWL, creditOwls, owlBalance, seedClaim, seedGrantWithJob, seedUser } from "./helpers.js";

const BRIEF =
  "Measure how often the Matcher joins paraphrases of a claim to the existing claim on the lableak cluster, and compare it with the last release.";

let gateway: Gateway;
let gatewayUrl = "";

beforeAll(async () => {
  noteStoredSettings({ EVAL_SESSIONS_ENABLED: "true", EVAL_SESSION_REPO: "example-org/minerval-evals", EVAL_SESSION_HOUR_COST_MICRO_USD: String(3600 * OWL) });
  gateway = startGateway(0, () => {});
  await new Promise((r) => gateway.server.once("listening", r));
  gatewayUrl = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await gateway.close();
  noteStoredSettings({});
});

/**
 * A launcher whose "container" asks the gateway for its session and hands
 * back a result. Held to the list of hosts (the default), the container
 * first reports its probe, as the runner does: confined unless `reached`
 * names what it reached. `unconfinable` makes the launcher's own check refuse.
 */
function fakeLauncher(
  behave: (spec: LaunchSpec, url: string) => Promise<void>,
  opts: { reached?: string[]; unconfinable?: string } = {}
): SessionLauncher & { stopped: string[]; started: string[] } {
  const stopped: string[] = [];
  const started: string[] = [];
  const running = new Set<string>();
  return {
    name: "docker",
    stopped,
    started,
    async assertConfined() {
      if (opts.unconfinable) throw new EgressNotConfinedError(opts.unconfinable);
    },
    async start(spec) {
      const ref = `fake-${spec.sessionId}`;
      running.add(ref);
      started.push(ref);
      void (async () => {
        if (spec.egress === "allowlist") {
          const reached = opts.reached ?? [];
          await fetch(`${gatewayUrl}/session/egress-probe`, {
            method: "POST",
            headers: auth(spec),
            body: JSON.stringify({ confined: reached.length === 0, reached }),
          });
          if (reached.length > 0) return;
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

const auth = (spec: LaunchSpec) => ({ authorization: `Bearer ${spec.token}`, "content-type": "application/json" });

describe("eval sessions", () => {
  it("takes the whole budget from the person at once, onto an eval_session row", async () => {
    const person = await seedUser("eval commissioner");
    await creditOwls(person, 100 * OWL);
    const res = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 30 * OWL,
      requestedBy: "person",
      requestedByUser: person,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(await owlBalance(person)).toBe(70 * OWL);
    const [action] = await rawQuery<{ kind: string; exclusion_group: string; target_ref: string }>(
      `SELECT kind, exclusion_group, target_ref FROM actions WHERE id = $1`,
      [res.actionId]
    );
    expect(action).toMatchObject({ kind: "eval_session", exclusion_group: `eval:${res.sessionId}`, target_ref: res.sessionId });
    expect((await getEvalSession(res.sessionId))?.status).toBe("queued");

    const out = await cancelEvalSession(res.sessionId, "changed my mind");
    expect(out.status).toBe("cancelled");
    expect(await owlBalance(person)).toBe(100 * OWL);
  });

  it("refuses a brief too short to launch a container for, and a model the gateway cannot relay", async () => {
    const person = await seedUser("eval terse");
    await creditOwls(person, 10 * OWL);
    const short = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: "test it",
      budgetMicroUsd: OWL,
      requestedBy: "person",
      requestedByUser: person,
    });
    expect(short.ok).toBe(false);
    const other = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: OWL,
      model: "openai/gpt-6-luna",
      requestedBy: "person",
      requestedByUser: person,
    });
    expect(other).toMatchObject({ ok: false });
    expect(await owlBalance(person)).toBe(10 * OWL);
  });

  it("serves a session through the gateway, keeps what it hands back, and returns what it did not spend", async () => {
    const person = await seedUser("eval served");
    await creditOwls(person, 100 * OWL);
    const claim = await seedClaim("the matcher joins paraphrases at least 90% of the time");
    const res = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 40 * OWL,
      claimIds: [claim],
      requestedBy: "person",
      requestedByUser: person,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    let told: Record<string, unknown> | null = null;
    let read = "";
    const launcher = fakeLauncher(async (spec, url) => {
      told = (await (await fetch(`${url}/session`, { headers: auth(spec) })).json()) as Record<string, unknown>;
      // The graph, read through the session's own tools.
      const mcp = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { ...auth(spec), accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_claim", arguments: { claim_id: claim } } }),
      });
      read = ((await mcp.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
      // Long enough for the watch to charge some hours.
      await new Promise((r) => setTimeout(r, 120));
      await fetch(`${url}/session/result`, {
        method: "POST",
        headers: auth(spec),
        body: JSON.stringify({
          report: { outcome: "The Matcher joined 41 of 50 paraphrases (82%).", findings: [] },
          diff_stat: " scripts/corpus/paraphrase.ts | 40 +",
          transcript_gz_b64: gzipSync(Buffer.from('{"type":"user"}\n')).toString("base64"),
        }),
      });
    });
    const out = await processNextEvalAction(gateway, { launcher, watchMs: 50 });
    expect(out).toMatchObject({ status: "processed", sessionId: res.sessionId, sessionStatus: "completed" });
    expect(told).toMatchObject({
      session_id: res.sessionId,
      brief: BRIEF,
      claims: [{ id: claim }],
      graph: { mcp_path: "/mcp" },
      // The deployment's own fetch list where it holds its agents to one, any
      // host where it does not; which, here, depends on the labels the
      // database's other tests have made.
      egress: {
        mode: "allowlist",
        hosts: (await fetchListInForce()) ? expect.arrayContaining(["registry.npmjs.org"]) : "any",
      },
    });
    expect(read).toContain("the matcher joins paraphrases");

    const session = (await getEvalSession(res.sessionId))!;
    expect(session.report).toMatchObject({ outcome: expect.stringContaining("82%") });
    expect(session.diff_stat).toContain("paraphrase.ts");
    expect(session.hosting_micro_usd).toBeGreaterThan(0);
    expect(session.spent_micro_usd).toBe(session.hosting_micro_usd);
    expect(session.transcript_bytes).toBe('{"type":"user"}\n'.length);
    expect(await getEvalTranscript(res.sessionId)).not.toBeNull();
    expect(launcher.stopped).toEqual([`fake-${res.sessionId}`]);

    // Settled: the person paid what was spent and nothing more.
    expect(await owlBalance(person)).toBe(100 * OWL - session.spent_micro_usd);
    // The hours are on the meter, on the session's run.
    const [usage] = await rawQuery<{ n: string; run_id: string | null }>(
      `SELECT count(*) AS n, max(run_id::text) AS run_id FROM llm_usage WHERE provider = 'eval_container' AND agent = 'eval_session' AND user_id = $1`,
      [person]
    );
    expect(Number(usage!.n)).toBeGreaterThan(0);
    expect(usage!.run_id).toBe(session.run_id);

    // The graph read is a step of the session's run.
    const steps = await rawQuery<{ kind: string; content: { results?: { name: string }[] } }>(
      `SELECT kind, content FROM agent_steps WHERE run_id = $1 AND kind = 'tool_results'`,
      [session.run_id]
    );
    expect(steps.map((s) => s.content.results?.[0]?.name)).toEqual(["get_claim"]);

    // Filed as a source on the claim, with a word in the claim's inbox.
    expect(session.source_ids).toHaveLength(1);
    const messages = await rawQuery<{ body: string }>(
      `SELECT body FROM node_messages WHERE node_id = $1 AND trigger = 'eval_session_result'`,
      [claim]
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toContain(session.source_ids[0]!);
  });

  it("stops relaying once the budget is spent, and closes the session on budget", async () => {
    const person = await seedUser("eval spent");
    await creditOwls(person, 10 * OWL);
    const res = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: Math.round(0.05 * OWL),
      requestedBy: "person",
      requestedByUser: person,
    });
    if (!res.ok) throw new Error(res.message);
    let refused = 0;
    const launcher = fakeLauncher(async (spec, url) => {
      // Wait until the hours have spent the budget, then try a model call.
      for (let i = 0; i < 100; i++) {
        const s = (await (await fetch(`${url}/session/spend`, { headers: auth(spec) })).json()) as { remaining_micro_usd: number };
        if (s.remaining_micro_usd <= 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const call = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: auth(spec),
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }),
      });
      if (call.status === 400) refused += 1;
      await fetch(`${url}/session/result`, { method: "POST", headers: auth(spec), body: JSON.stringify({ report: { outcome: "ran out" } }) });
    });
    const out = await processNextEvalAction(gateway, { launcher, watchMs: 20 });
    expect(out.sessionStatus).toBe("budget");
    expect(refused).toBe(1);
    const session = (await getEvalSession(res.sessionId))!;
    expect(session.spent_micro_usd).toBe(Math.round(0.05 * OWL));
    expect(await owlBalance(person)).toBe(10 * OWL - Math.round(0.05 * OWL));
  });

  it("starts no container the launcher can see would reach more than the gateway, and charges nothing", async () => {
    const person = await seedUser("eval unconfinable");
    await creditOwls(person, 10 * OWL);
    const res = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 5 * OWL,
      requestedBy: "person",
      requestedByUser: person,
    });
    if (!res.ok) throw new Error(res.message);
    const launcher = fakeLauncher(async () => {}, { unconfinable: "the network is not internal" });
    const out = await processNextEvalAction(gateway, { launcher, watchMs: 20 });
    expect(out.sessionStatus).toBe("failed");
    expect(launcher.started).toEqual([]);
    const session = (await getEvalSession(res.sessionId))!;
    expect(session.error).toContain("the network is not internal");
    expect(await owlBalance(person)).toBe(10 * OWL);
  });

  it("stops a container that reached the internet without the gateway, having told it nothing", async () => {
    const person = await seedUser("eval leaky");
    await creditOwls(person, 10 * OWL);
    const res = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 5 * OWL,
      requestedBy: "person",
      requestedByUser: person,
    });
    if (!res.ok) throw new Error(res.message);
    let asked = 0;
    const launcher = fakeLauncher(async () => void (asked += 1), { reached: ["1.1.1.1:443"] });
    const out = await processNextEvalAction(gateway, { launcher, watchMs: 20 });
    expect(out.sessionStatus).toBe("failed");
    expect(asked).toBe(0);
    expect(launcher.stopped).toEqual([`fake-${res.sessionId}`]);
    const session = (await getEvalSession(res.sessionId))!;
    expect(session.error).toContain("reached the internet without the gateway (1.1.1.1:443)");
    expect(session.report).toBeNull();
  });

  it("closes a session a dead worker left running as orphaned, stopping its container", async () => {
    const person = await seedUser("eval orphan");
    await creditOwls(person, 10 * OWL);
    const res = await commissionEvalSession({
      payer: { kind: "user", userId: person },
      brief: BRIEF,
      budgetMicroUsd: 5 * OWL,
      requestedBy: "person",
      requestedByUser: person,
    });
    if (!res.ok) throw new Error(res.message);
    await rawQuery(`UPDATE eval_sessions SET status = 'running', task_ref = 'left-behind', spent_micro_usd = $2 WHERE id = $1`, [
      res.sessionId,
      OWL,
    ]);
    const launcher = fakeLauncher(async () => {});
    const out = await processNextEvalAction(gateway, { launcher, watchMs: 20 });
    expect(out).toMatchObject({ sessionId: res.sessionId, sessionStatus: "orphaned" });
    expect(launcher.stopped).toEqual(["left-behind"]);
    expect(await owlBalance(person)).toBe(9 * OWL);
  });

  it("closes a session whose worker stopped once its row goes stale, and tells whoever asked", async () => {
    const person = await seedUser("eval stale");
    await creditOwls(person, 20 * OWL);
    const node = await seedClaim("A claim whose Steward commissioned an eval session that lost its worker.");
    const commission = () =>
      commissionEvalSession({
        payer: { kind: "user", userId: person },
        brief: BRIEF,
        budgetMicroUsd: 5 * OWL,
        requestedBy: "steward",
        requestedByUser: person,
        deliverToNode: node,
      });
    const dead = await commission();
    const alive = await commission();
    const mine = await commission();
    if (!dead.ok || !alive.ok || !mine.ok) throw new Error("commission failed");
    const run = async (id: string, actionId: string, ago: string) => {
      await rawQuery(
        `UPDATE eval_sessions SET status = 'running', task_ref = $2, spent_micro_usd = $3, heartbeat_at = now() - $4::interval WHERE id = $1`,
        [id, `task-${id}`, OWL, ago]
      );
      await rawQuery(`UPDATE actions SET status = 'running' WHERE id = $1`, [actionId]);
    };
    await run(dead.sessionId, dead.actionId, "20 minutes");
    await run(alive.sessionId, alive.actionId, "20 seconds");
    await run(mine.sessionId, mine.actionId, "20 minutes");

    const launcher = fakeLauncher(async () => {});
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const closed = await closeStaleSessions(evalSessionKind, { logger, launcher, serving: new Set([mine.sessionId]) });
    expect(closed).toBe(1);

    const session = (await getEvalSession(dead.sessionId))!;
    expect(session.status).toBe("orphaned");
    expect(session.error).toMatch(/the worker serving it stopped \(its last sign of life was at \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);
    expect(launcher.stopped).toEqual([`task-${dead.sessionId}`]);
    const [action] = await rawQuery<{ status: string }>(`SELECT status FROM actions WHERE id = $1`, [dead.actionId]);
    expect(action!.status).toBe("done");
    // Its commissioner hears, as of any session that ends.
    const messages = await rawQuery<{ body: string }>(
      `SELECT body FROM node_messages WHERE node_id = $1 AND trigger = 'eval_session_report'`,
      [node]
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toContain("It did not report: the worker serving it stopped");
    expect(messages[0]!.body).toContain(`ended orphaned`);

    // A live session, and one this worker is serving itself, are left alone; a second sweep closes nothing more.
    expect((await getEvalSession(alive.sessionId))!.status).toBe("running");
    expect((await getEvalSession(mine.sessionId))!.status).toBe("running");
    expect(await closeStaleSessions(evalSessionKind, { logger, launcher, serving: new Set([mine.sessionId]) })).toBe(0);
  });

  it("is commissioned by a mandate's Grantmaker from the mandate's money, its report bound for the mandate", async () => {
    const { commissionForMandate, executeMandateOperationsTool } = await import("../../src/llm/agents/program-officer.js");
    const kinds = () => {
      const entries = (commissionForMandate().input_schema.properties as Record<string, { items: { properties: { kind: { enum: string[] } } } }>).entries!;
      return entries.items.properties.kind.enum;
    };
    expect(kinds()).toContain("eval_session");
    expect(commissionForMandate().description).toMatch(/kind eval_session: a session that evaluates Minerval/);

    const funder = await seedUser("eval-mandate-funder");
    const { grantId } = await seedGrantWithJob({ funderId: funder, budgetMicroUsd: 50 * OWL });
    const node = await seedClaim("a claim about how Minerval's Matcher performs");
    const brief = "Measure how often the Matcher merges claims that differ in scope, on the corpus clusters, and say why it does.";
    const commission = async (entry: Record<string, unknown>) =>
      JSON.parse((await executeMandateOperationsTool(grantId, "commission", { entries: [{ kind: "eval_session", brief, reason: "the mission needs it", ...entry }] }, { chat: false }))!);

    const ok = await commission({ budget_owls: 20, target: node });
    expect(ok.results[0]).toMatchObject({ ok: true });
    const [row] = await rawQuery<{ grant_id: string; requested_by: string; claim_ids: string[]; deliver_to_node: string | null; ceiling_micro_usd: string }>(
      `SELECT grant_id, requested_by, claim_ids, deliver_to_node, ceiling_micro_usd FROM eval_sessions WHERE grant_id = $1`,
      [grantId]
    );
    expect(row).toMatchObject({ grant_id: grantId, requested_by: "grantmaker", claim_ids: [node], deliver_to_node: null });
    expect(Number(row!.ceiling_micro_usd)).toBe(20 * OWL);
    const [decision] = await rawQuery<{ decision: string }>(`SELECT decision FROM mandate_decisions WHERE grant_id = $1 AND item_kind = 'commission'`, [grantId]);
    expect(decision!.decision).toBe("commissioned an eval session");

    // Past what the escrow holds uncommitted, nothing is commissioned.
    const over = await commission({ budget_owls: 40 });
    expect(over.results[0]).toMatchObject({ ok: false });

  });
});
