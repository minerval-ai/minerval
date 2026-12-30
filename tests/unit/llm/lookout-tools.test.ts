import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The lookout tools (llm/tools/lookout-tools.ts): one definition list for
 * every poster; the executor delegates to the service with the poster and
 * the acting path, and returns null for every other tool name so the
 * agents' own handlers run. A tool acts on the poster's own lookouts and
 * feeds and nowhere else: a mandate's run on its mandate's, a Steward's
 * pass on its node's.
 */

const { state } = vi.hoisted(() => ({
  state: {
    created: [] as Array<Record<string, unknown>>,
    updated: [] as Array<Record<string, unknown>>,
    events: [] as Array<Record<string, unknown>>,
    lookout: null as null | Record<string, unknown>,
    feedsAdded: [] as Array<Record<string, unknown>>,
    feedUpdates: [] as Array<Record<string, unknown>>,
    feed: null as null | Record<string, unknown>,
    inboxCalls: [] as Array<Record<string, unknown>>,
    nodeFund: 0,
    budgetSets: [] as Array<Record<string, unknown>>,
    budgetHeld: 0,
    refunds: [] as Array<Record<string, unknown>>,
  },
}));

vi.mock("../../../src/services/lookout-budget-service.js", () => ({
  setLookoutBudget: vi.fn(async (input: Record<string, unknown>) => {
    state.budgetSets.push(input);
    state.budgetHeld = Number(input.totalMicroUsd);
    return { ok: true, note: `Its budget is now ${Number(input.totalMicroUsd) / 1_000_000} owls.` };
  }),
  lookoutBudgetState: vi.fn(async () => ({ heldMicroUsd: state.budgetHeld, outMicroUsd: 0 })),
  refundLookoutBudget: vi.fn(async (input: Record<string, unknown>) => {
    state.refunds.push(input);
    return { ok: true, movedMicroUsd: state.budgetHeld, state: { heldMicroUsd: 0, outMicroUsd: 0 } };
  }),
}));

vi.mock("../../../src/services/feed-service.js", () => ({
  FEED_BOUNDS: {
    feedsPerLookout: 50,
    batchSize: { min: 1, max: 500, dflt: 10 },
    maxWaitHours: { min: 1, max: 720, dflt: 24 },
    minWakeHours: { min: 0, max: 720, dflt: 4 },
    pollHours: { min: 1, max: 168, dflt: 6 },
    retainDays: { min: 1, max: 90, dflt: 14 },
  },
  FEED_WAKE_RULES: ["batch", "each", "heartbeat", "paused", "auto_ingest"],
  READ_VIEWS: ["lead", "outline", "section", "full"],
  TRIAGE_DECISIONS: ["ingest", "skip", "defer"],
  FEED_ITEM_STATUSES: ["new", "deferred", "seen", "ingested", "skipped", "expired"],
  addFeed: vi.fn(async (input: Record<string, unknown>) => {
    state.feedsAdded.push(input);
    return { ok: true, feed_id: "feed-1", feed_url: `${input.url}/feed`, title: "T", wake: "batch", items_now: 3, latest: [], note: "" };
  }),
  updateFeed: vi.fn(async (input: Record<string, unknown>) => {
    state.feedUpdates.push(input);
    return { ok: true, feed_id: input.feedId };
  }),
  getFeed: vi.fn(async () => state.feed),
  feedReport: vi.fn(async () => [{ feed_id: "feed-1" }]),
  readListing: vi.fn(async (url: string) => ({ ok: true, url, kind: "page", rows: [] })),
  feedInbox: vi.fn(async (input: Record<string, unknown>) => {
    state.inboxCalls.push(input);
    return { total: 1, offset: 0, next_offset: null, rows: [{ item_id: "i-1", title: "Post", url: "https://p.example/1", status: "seen" }] };
  }),
  readItem: vi.fn(),
  triageItems: vi.fn(),
}));

vi.mock("../../../src/services/lookout-service.js", () => ({
  LOOKOUT_BOUNDS: { heartbeatHours: { max: 720 }, briefChars: { min: 40 }, noteChars: 2_000 },
  LOOKOUT_TRIGGER_KINDS: ["retraction", "manual"],
  createLookout: vi.fn(async (input: Record<string, unknown>) => {
    state.created.push(input);
    return { ok: true, lookoutId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
  }),
  updateLookout: vi.fn(async (input: Record<string, unknown>) => {
    state.updated.push(input);
    return { ok: true, lookoutId: input.lookoutId };
  }),
  summarizeLookouts: vi.fn(async () => [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Watch" }]),
  summarizeNodeLookouts: vi.fn(async () => [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "Node watch" }]),
  nodeLookoutsPaidBy: vi.fn(async () => []),
  listNodeLookouts: vi.fn(async () => []),
  lookoutPrecision: vi.fn(async () => ({ flagged: 0, ran: 0, moved: 0, ingests: 0, notes: 0 })),
  listLookoutFlags: vi.fn(async () => [{ id: "f-1" }]),
  queueLookoutEvent: vi.fn(async (input: Record<string, unknown>) => {
    state.events.push(input);
    return { queued: true };
  }),
  getLookout: vi.fn(async () => state.lookout),
  flagNote: vi.fn(),
  lookoutRunCostMicroUsd: () => 250_000,
  lookoutRunFloorMicroUsd: () => 250_000,
  nodeLookoutFundLeftMicroUsd: vi.fn(async () => state.nodeFund),
  pauseIfBudgetShort: vi.fn(async () => state.budgetHeld < 250_000),
}));

vi.mock("../../../src/services/action-service.js", () => ({ openDueAgentRuns: vi.fn(async () => 0) }));

const L1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

import { executeLookoutTool, getLookoutToolDefinitions } from "../../../src/llm/tools/lookout-tools.js";
import { executeFeedItemsTool } from "../../../src/llm/tools/feed-items-tool.js";

const MANDATE = { kind: "mandate" as const, grantId: "g-1" };
const call = async (name: string, input: Record<string, unknown>, createdBy = "x", poster: Parameters<typeof executeLookoutTool>[2]["poster"] = MANDATE) =>
  executeLookoutTool(name, input, { poster, createdBy });

beforeEach(() => {
  state.created = [];
  state.updated = [];
  state.events = [];
  state.lookout = { id: L1, grant_id: "g-1", title: "Watch", status: "active", workspace: null };
  state.feedsAdded = [];
  state.feedUpdates = [];
  state.feed = { id: "feed-1", lookout_id: L1 };
  state.budgetSets = [];
  state.budgetHeld = 0;
  state.refunds = [];
});

describe("lookout tools", () => {
  it("declares the lookout and feed tools", () => {
    expect(getLookoutToolDefinitions().map((t) => t.name)).toEqual([
      "post_lookout",
      "update_lookout",
      "add_feed",
      "update_feed",
      "feed_report",
      "read_listing",
      "list_lookouts",
      "lookout_report",
      "poke_lookout",
    ]);
  });

  it("post_lookout passes the brief and bounds to the service with the acting path", async () => {
    const out = JSON.parse(
      (await call("post_lookout",
        { title: "Retraction watch", brief: "b".repeat(60), heartbeat_hours: 12, triggers: ["retraction"],
          budget_owls: 4, budget_guidance: "Retractions only, up to 2 owls each." }, "grantmaker:review"))!
    );
    expect(out).toMatchObject({ success: true, lookout_id: L1 });
    expect(state.created[0]).toMatchObject({
      grantId: "g-1",
      title: "Retraction watch",
      heartbeatHours: 12,
      triggers: ["retraction"],
      budgetGuidance: "Retractions only, up to 2 owls each.",
      createdBy: "grantmaker:review",
    });
    // The budget is placed after the lookout exists, at the total asked for.
    expect(state.budgetSets[0]).toMatchObject({ lookoutId: L1, totalMicroUsd: 4_000_000 });
    expect(out.budget).toMatchObject({ held_owls: 4, out_with_runs_owls: 0 });
    expect(out.note).toContain("Its budget is now 4 owls.");
  });

  it("update_lookout sets the budget and the guidance; retiring gives the budget back", async () => {
    await call("update_lookout", { lookout_id: L1, budget_owls: 6, budget_guidance: "One item at a time." }, "grantmaker:chat");
    expect(state.updated[0]).toEqual({ grantId: "g-1", lookoutId: L1, budgetGuidance: "One item at a time." });
    expect(state.budgetSets[0]).toMatchObject({ lookoutId: L1, totalMicroUsd: 6_000_000 });
    await call("update_lookout", { lookout_id: L1, status: "retired" }, "grantmaker:chat");
    expect(state.refunds[0]).toMatchObject({ lookoutId: L1 });
    // No per-item limit or window: the budget is the bound.
    for (const name of ["post_lookout", "update_lookout"]) {
      const props = Object.keys((getLookoutToolDefinitions().find((t) => t.name === name)!.input_schema as { properties: object }).properties);
      expect(props, name).toEqual(expect.arrayContaining(["budget_owls", "budget_guidance"]));
      expect(props, name).not.toContain("commission_limit_owls");
      expect(props, name).not.toContain("commission_window_owls");
    }
  });

  it("update_lookout forwards only the given fields; poke_lookout queues a manual event on the mandate's own lookout", async () => {
    await call("update_lookout", { lookout_id: L1, status: "paused" }, "grantmaker:chat");
    expect(state.updated[0]).toEqual({ grantId: "g-1", lookoutId: L1, status: "paused" });

    const poke = JSON.parse((await call("poke_lookout", { lookout_id: L1, note: "check arXiv 2409.1" }, "grantmaker:chat"))!);
    expect(poke.success).toBe(true);
    expect(state.events[0]).toMatchObject({ lookoutId: L1, kind: "manual", payload: { note: "check arXiv 2409.1", from: "grantmaker:chat" } });

    state.lookout = { id: L1, grant_id: "other", status: "active" };
    const denied = JSON.parse((await call("poke_lookout", { lookout_id: L1, note: "x" }, "grantmaker:chat"))!);
    expect(denied.success).toBe(false);
  });

  it("returns null for any other tool", async () => {
    expect(await call("post_bounty", {}, "x")).toBeNull();
    expect(await call("feed_items", { lookout_id: L1 }, "x")).toBeNull();
  });
  it("post_lookout with feeds wakes on them and follows each one", async () => {
    const out = JSON.parse(
      (await call("post_lookout",
        { title: "Zvi", brief: "b".repeat(60), triggers: ["manual"], feeds: ["https://thezvi.substack.com"] }, "grantmaker:chat"))!
    );
    expect(state.created[0]).toMatchObject({ triggers: ["manual", "feed"] });
    expect(state.feedsAdded[0]).toMatchObject({ grantId: "g-1", lookoutId: L1, url: "https://thezvi.substack.com", createdBy: "grantmaker:chat" });
    expect(out).toMatchObject({ success: true, feeds: [{ success: true, feed_id: "feed-1", items_now: 3 }] });
  });

  it("add_feed passes the rule through; update_feed and feed_report check the lookout and feed belong to the mandate", async () => {
    await call("add_feed",
      { lookout_id: L1, url: "https://www.lesswrong.com/tag/ai", wake: "auto_ingest", daily_ingest_cap: 3 }, "grantmaker:review");
    // A daily count is no longer a rule (#695): an old caller's field is ignored.
    expect(state.feedsAdded[0]).toMatchObject({ rule: { wake: "auto_ingest" } });
    expect((state.feedsAdded[0] as { rule: Record<string, unknown> }).rule).not.toHaveProperty("dailyIngestCap");

    const upd = JSON.parse((await call("update_feed", { lookout_id: L1, feed_id: "feed-1", status: "removed" }, "x"))!);
    expect(upd).toEqual({ success: true, feed_id: "feed-1" });
    expect(state.feedUpdates[0]).toMatchObject({ lookoutId: L1, feedId: "feed-1", status: "removed" });
    expect(state.feedUpdates[0]).not.toHaveProperty("by");

    state.feed = { id: "feed-2", lookout_id: "someone-else" };
    const foreign = JSON.parse((await call("update_feed", { lookout_id: L1, feed_id: "feed-2" }, "x"))!);
    expect(foreign).toMatchObject({ success: false });

    state.lookout = { id: L1, grant_id: "g-other" };
    const report = JSON.parse((await call("feed_report", { lookout_id: L1 }, "x"))!);
    expect(report).toMatchObject({ success: false });
    expect(state.feedUpdates).toHaveLength(1);
  });

  it("feed_items lists any lookout's items, every status by default, and only its own feeds (#1366)", async () => {
    state.lookout = { id: L1, grant_id: "g-1", title: "Watch" };
    state.inboxCalls = [];
    const F1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    state.feed = { id: F1, lookout_id: L1 };
    const out = JSON.parse((await executeFeedItemsTool("feed_items", { lookout_id: L1, feed_id: F1 }))!);
    expect(out).toMatchObject({ total: 1, rows: [{ title: "Post", status: "seen" }] });
    expect(state.inboxCalls[0]).toMatchObject({
      lookoutId: L1, feedId: F1, statuses: ["new", "deferred", "seen", "ingested", "skipped", "expired"], order: "newest",
    });
    await executeFeedItemsTool("feed_items", { lookout_id: L1, statuses: ["seen"], order: "oldest" });
    expect(state.inboxCalls[1]).toMatchObject({ feedId: null, statuses: ["seen"], order: "oldest" });

    state.feed = { id: "feed-2", lookout_id: "someone-else" };
    const foreign = JSON.parse((await executeFeedItemsTool("feed_items", { lookout_id: L1, feed_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }))!);
    expect(foreign).toMatchObject({ success: false });
    // Any lookout the run's label reads, not only the mandate's own: feed_items is every agent's.
    state.lookout = { id: L1, grant_id: "g-other", title: "Theirs" };
    const other = JSON.parse((await executeFeedItemsTool("feed_items", { lookout_id: L1 }))!);
    expect(other).toMatchObject({ lookout: { id: L1, title: "Theirs" }, total: 1 });
    state.lookout = null;
    const missing = JSON.parse((await executeFeedItemsTool("feed_items", { lookout_id: L1 }))!);
    expect(missing).toMatchObject({ success: false });
    expect(state.inboxCalls).toHaveLength(3);
  });

  it("add_feed's queue_current and update_feed's queue_seen reach the service (#1366)", async () => {
    state.lookout = { id: L1, grant_id: "g-1" };
    await call("add_feed", { lookout_id: L1, url: "https://commonnotes.net", queue_current: true }, "x");
    expect(state.feedsAdded.at(-1)).toMatchObject({ queueCurrent: true });
    await call("add_feed", { lookout_id: L1, url: "https://b.example" }, "x");
    expect(state.feedsAdded.at(-1)).not.toHaveProperty("queueCurrent");
    await call("update_feed", { lookout_id: L1, feed_id: "feed-1", queue_seen: true }, "x");
    expect(state.feedUpdates.at(-1)).toMatchObject({ queueSeen: true });
  });

  it("read_listing is a poster's too", async () => {
    const out = JSON.parse((await call("read_listing", { url: "https://x.example/archive" }, "x"))!);
    expect(out).toMatchObject({ ok: true, url: "https://x.example/archive" });
  });
  it("takes the same inputs whoever posts, and a lookout whose budget cannot pay for a run starts paused", async () => {
    const mandate = JSON.parse((await call("post_lookout", { title: "Watch", brief: "b".repeat(60) }))!);
    expect(mandate).toMatchObject({ success: true });
    expect(mandate.note).toContain("Its budget cannot pay for a run");
    expect(mandate.note).toContain("so it is paused; it starts on its own once update_lookout's budget_owls gives it one that can.");
    expect(mandate.note).not.toContain("watch alone");
    expect(state.budgetSets).toHaveLength(0);

    const NODE = { kind: "node" as const, nodeId: "n-1" };
    state.nodeFund = 2_000_000;
    const funded = JSON.parse(
      (await call("post_lookout", { title: "Watch", brief: "b".repeat(60), budget_owls: 1 }, "steward:n-1", NODE))!
    );
    expect(state.budgetSets.at(-1)).toMatchObject({ totalMicroUsd: 1_000_000 });
    expect(funded.note).not.toContain("so it is paused");
    state.budgetHeld = 0;
    const short = JSON.parse((await call("post_lookout", { title: "Watch", brief: "b".repeat(60) }, "steward:n-1", NODE))!);
    expect(short).toMatchObject({ success: true });
    expect(short.note).toContain("so it is paused");
    expect(short.note).toContain("This node's fund holds 2 owls");
  });

  it("the descriptions say the budget pays for the lookout's runs and that it pauses when it cannot", () => {
    const post = getLookoutToolDefinitions().find((t) => t.name === "post_lookout")!.description!;
    expect(post).toContain("The budget pays for everything the lookout does: its runs");
    expect(post).toContain("the lookout does not run: it pauses and you are told");
    expect(post).not.toContain("watch alone");
  });

  it("a node's poster acts only on that node's lookouts, never a mandate's or another node's", async () => {
    const NODE = { kind: "node" as const, nodeId: "n-1" };
    state.lookout = { id: L1, grant_id: "g-1", node_id: null, title: "Mandate watch", status: "active" };
    for (const [name, input] of [
      ["update_lookout", { lookout_id: L1, status: "retired" }],
      ["add_feed", { lookout_id: L1, url: "https://a.example/feed" }],
      ["update_feed", { lookout_id: L1, feed_id: "feed-1", wake: "auto_ingest" }],
      ["poke_lookout", { lookout_id: L1, note: "look" }],
      ["lookout_report", { lookout_id: L1 }],
      ["feed_report", { lookout_id: L1 }],
    ] as const) {
      const out = JSON.parse((await call(name, input, "steward:n-1", NODE))!);
      expect(out, name).toMatchObject({ success: false, code: "NOT_FOUND" });
    }
    state.lookout = { id: L1, grant_id: null, node_id: "n-2", title: "Other node's", status: "active" };
    expect(JSON.parse((await call("add_feed", { lookout_id: L1, url: "https://a.example/feed" }, "steward:n-1", NODE))!))
      .toMatchObject({ success: false, code: "NOT_FOUND" });
    // ...and a mandate's run is refused a node's lookout.
    expect(JSON.parse((await call("update_lookout", { lookout_id: L1, status: "paused" }))!)).toMatchObject({ success: false });
    expect(state.updated).toHaveLength(0);
    expect(state.feedsAdded).toHaveLength(0);
    expect(state.feedUpdates).toHaveLength(0);
    expect(state.events).toHaveLength(0);

    state.lookout = { id: L1, grant_id: null, node_id: "n-1", title: "Own", status: "active" };
    await call("add_feed", { lookout_id: L1, url: "https://a.example/feed", wake: "each" }, "steward:n-1", NODE);
    expect(state.feedsAdded[0]).toMatchObject({ nodeId: "n-1", lookoutId: L1, rule: { wake: "each" } });
    expect(state.feedsAdded[0]).not.toHaveProperty("grantId");
    const listed = JSON.parse((await call("list_lookouts", {}, "steward:n-1", NODE))!);
    expect(listed).toMatchObject({ lookouts: 1, rows: [{ title: "Node watch" }] });
  });
});
