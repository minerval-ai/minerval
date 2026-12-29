/**
 * Following a view (src/services/view-change-service.ts; docs/events.md,
 * `view.changed`): what a poll gives after each kind of change to what the
 * view serves, and a webhook sent the same.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";

vi.hoisted(() => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
});
vi.mock("../../src/services/embedding-service.js", () => ({
  generateEmbedding: vi.fn(async () => {
    throw new Error("no embeddings in tests");
  }),
}));

import { rawQuery } from "../../src/db/client.js";
import { executeViewTool } from "../../src/llm/tools/view-tools.js";
import { proposedArtifactSchema } from "../../src/schemas/kinds.js";
import { mintArtifact } from "../../src/services/artifact-mint.js";
import { recordEvent } from "../../src/services/event-service.js";
import { pollEvents } from "../../src/services/event-types.js";
import { deliveryTick, subscribeWebhook } from "../../src/services/event-webhook-service.js";
import { routeEvents } from "../../src/services/subscription-router.js";
import type { WebhookSend } from "../../src/services/webhook-sender.js";
import { makeSecret } from "../../src/services/webhook-signing.js";
import { seedClaim, seedUser } from "./helpers.js";

const SCHEMA = { type: "object", additionalProperties: { "x-minerval-node": true } };

async function mintView(): Promise<string> {
  const { id } = await mintArtifact({
    title: `A view ${randomUUID()}`,
    statement: "For a site",
    proposed: proposedArtifactSchema.parse({ subtype: "view", parts: { json_schema: SCHEMA } }),
    createdBy: "test",
    pipelineEpoch: "test",
  });
  return id;
}
async function use(tool: string, claimId: string, input: Record<string, unknown>) {
  const said = JSON.parse((await executeViewTool(tool, input, { claimId }))!) as { success: boolean; message: string };
  expect(said.success, said.message).toBe(true);
}
const write = (id: string, input: Record<string, unknown>) => use("write_view", id, { reasoning: "r", ...input });
async function judge(id: string): Promise<string> {
  await rawQuery(`UPDATE assessments SET is_current = false WHERE claim_id = $1`, [id]);
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO assessments (claim_id, status, confidence, claim_credence, reasoning_trace) VALUES ($1, 'supported', 0.7, 0.8, 't') RETURNING id`,
    [id]
  );
  await recordEvent({ kind: "assessed", nodeId: id, refs: { assessment: row!.id }, summary: "assessed" });
  return row!.id;
}

/** A reader that keeps its place: each call gives what came since the last. */
function follower(viewId: string) {
  let cursor: string | null = null;
  return async () => {
    const got = await pollEvents({ name: "view.changed", arguments: { view_id: viewId }, cursor });
    if (!got.ok) throw new Error(got.message);
    cursor = got.page.cursor;
    return got.page.events.map((e) => e.data as Record<string, unknown>);
  };
}

beforeEach(async () => {
  await rawQuery(`DELETE FROM event_webhooks`);
  await rawQuery(`UPDATE subscriptions SET active = false WHERE subscriber_kind = 'webhook'`);
  await routeEvents();
});

describe("view.changed", () => {
  it("tells of the content, the schema, the judgment, and each node the content presents, once each", async () => {
    const id = await mintView();
    const [a, b, elsewhere] = [await seedClaim("a"), await seedClaim("b"), await seedClaim("not presented")];
    const since = follower(id);
    expect(await since()).toEqual([]);

    await write(id, { content: { one: { $node: a } } });
    expect(await since()).toMatchObject([{ view_id: id, change: "content", schema_version: 1, revision: 1 }]);
    expect(await since()).toEqual([]);

    // Two writes between two looks are one event, the later.
    await write(id, { edits: [{ path: "/two", value: { $node: b } }] });
    await write(id, { edits: [{ path: "/three", value: { $node: b } }] });
    expect(await since()).toMatchObject([{ change: "content", revision: 3 }]);

    await judge(a);
    await judge(elsewhere);
    expect(await since()).toMatchObject([{ change: "node", node_id: a }]);

    await use("update_artifact_assessment", id, { fidelity: "faithful", assessment: "It says what the nodes say.", reasoning_trace: "r" });
    expect(await since()).toMatchObject([{ change: "judgment", fidelity: "faithful" }]);

    await write(id, { json_schema: { ...SCHEMA, minProperties: 1 }, content: { one: { $node: a } }, schema_reason: "At least one." });
    expect((await since()).map((e) => [e.change, e.schema_version]).sort()).toEqual([["content", 2], ["schema", 2]]);
    // A node only the earlier version named is no longer part of what is served.
    await judge(b);
    expect(await since()).toEqual([]);
  });

  it("tells of a presented node merged into another, and then of the one it became", async () => {
    const id = await mintView();
    const [absorbed, survivor] = [await seedClaim("x"), await seedClaim("not x")];
    await write(id, { content: { one: { $node: absorbed } } });
    const since = follower(id);
    await since();
    await rawQuery(`UPDATE claims SET state = 'merged', merged_into = $2 WHERE id = $1`, [absorbed, survivor]);
    await rawQuery(`INSERT INTO claim_state_changes (claim_id, from_state, to_state, actor, reason) VALUES ($1, 'active', 'merged', 'curator', 't')`, [absorbed]);
    expect(await since()).toMatchObject([{ change: "node", node_id: absorbed }]);
    await judge(survivor);
    expect(await since()).toMatchObject([{ change: "node", node_id: survivor }]);
  });

  it("is refused for a node that is no view", async () => {
    expect(await pollEvents({ name: "view.changed", arguments: { view_id: await seedClaim("no view") } })).toMatchObject({ ok: false, code: "INVALID_PARAMS" });
  });

  it("reaches a webhook when the view is written and when a node in it is judged", async () => {
    const id = await mintView();
    const node = await seedClaim("in the view");
    await write(id, { content: { one: { $node: node } } });
    const sent: Array<Record<string, unknown>> = [];
    const send: WebhookSend = async (_url, _headers, body) => {
      const json = JSON.parse(body) as Record<string, unknown>;
      if (json.type === "verification") return { ok: true, status: 200, body: JSON.stringify({ challenge: json.challenge }) };
      sent.push(json);
      return { ok: true, status: 200, body: "" };
    };
    const subscribed = await subscribeWebhook(
      { userId: await seedUser("view follower") },
      { name: "view.changed", arguments: { view_id: id }, url: `https://hooks.example.test/${randomBytes(6).toString("hex")}`, secret: makeSecret() },
      send
    );
    expect(subscribed.ok).toBe(true);
    await deliveryTick(send);
    expect(sent).toEqual([]);

    await write(id, { edits: [{ path: "/two", value: { $node: node } }] });
    await deliveryTick(send);
    expect(sent.map((e) => (e.data as { change: string }).change)).toEqual(["content"]);

    await judge(node);
    await routeEvents();
    await deliveryTick(send);
    expect(sent.map((e) => (e.data as { change: string }).change)).toEqual(["content", "node"]);
    expect(
      await subscribeWebhook(
        { userId: await seedUser("another") },
        { name: "view.changed", arguments: { view_id: randomUUID() }, url: "https://hooks.example.test/x", secret: makeSecret() },
        send
      )
    ).toMatchObject({ ok: false, code: "INVALID_PARAMS" });
  });
});
