/**
 * The list of hosts an agent's fetches may go to, against a real database
 * (src/services/egress-hosts.ts, docs/egress.md): off for agents until an
 * administrator turns it on, and then every hop of a fetch held to it and
 * the run told the list in its first message.
 * The rule on addresses is tests/db/given-addresses.test.ts; this file keeps
 * it off, as it starts.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";

vi.mock("node:dns/promises", () => ({
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

// No model is called: each turn of a loop is scripted here.
const provider = vi.hoisted(() => ({ completeWithTools: vi.fn() }));
vi.mock("../../src/llm/providers/index.js", async (orig) => ({
  ...(await orig<typeof import("../../src/llm/providers/index.js")>()),
  getAdapter: () => ({ name: "anthropic", completeWithTools: provider.completeWithTools }),
}));

import { rawQuery } from "../../src/db/client.js";
import { setNoContextSessionForTests, withSystemClearance } from "../../src/db/clearance.js";
import { ensureEnforcement } from "../../src/db/enforcement.js";
import { loadConfig } from "../../src/config.js";
import { toolUseLoop } from "../../src/llm/client.js";
import { HOST_LIST_NOTE_HEADING } from "../../src/llm/host-list-note.js";
import { MODELS } from "../../src/llm/models.js";
import { resetProviderClearanceForTests } from "../../src/llm/provider-clearance.js";
import { executeReadPage, getReadPageToolDefinition } from "../../src/llm/tools/read-page-tool.js";
import { runAtLabel, withAgent } from "../../src/llm/usage-context.js";
import { sessionListInForce } from "../../src/services/egress-hosts.js";

const A = "host-list-a";
const tag = randomUUID().slice(0, 8);
const LISTED = `docs-${tag}.example`;
const UNLISTED = `collector-${tag}.example`;

const system = <T>(fn: () => Promise<T>) => withSystemClearance("A test seeds and removes rows at every label.", fn);
const run = <T>(label: string, fn: () => Promise<T>) => runAtLabel(label, "a test's run", () => withAgent("steward", fn));

const config = loadConfig() as unknown as {
  providerLabels: Record<string, string[]>;
  fetchAllowlist: string;
  fetchAllowedHosts: string[];
  privateRunFetches: string;
};
const before = {
  providerLabels: config.providerLabels,
  fetchAllowlist: config.fetchAllowlist,
  fetchAllowedHosts: config.fetchAllowedHosts,
  privateRunFetches: config.privateRunFetches,
};
const fetched: string[] = [];

beforeAll(async () => {
  Object.assign(config, { privateRunFetches: "any", fetchAllowedHosts: [LISTED] });
  setNoContextSessionForTests(null);
  await system(async () => {
    await rawQuery(`INSERT INTO labels (name, description) VALUES ($1, 'A private label.') ON CONFLICT (name) DO NOTHING`, [A]);
    await rawQuery(`INSERT INTO label_reads (label, reads) VALUES ($1, 'public') ON CONFLICT DO NOTHING`, [A]);
  });
  await ensureEnforcement();
  vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof URL ? input.href : input);
    fetched.push(url);
    if (url.includes("/bounce")) return new Response(null, { status: 302, headers: { location: `https://${UNLISTED}/landed` } });
    return new Response(`<p>Page at ${url}</p>`, { status: 200, headers: { "content-type": "text/html" } });
  });
});

afterAll(async () => {
  Object.assign(config, before);
  vi.unstubAllGlobals();
  resetProviderClearanceForTests();
  await system(async () => {
    await rawQuery(`DELETE FROM sources WHERE url LIKE $1`, [`%${tag}%`]);
    await rawQuery(`DELETE FROM label_reads WHERE label = $1`, [A]);
    await rawQuery(`DELETE FROM labels WHERE name = $1`, [A]);
  }).catch((err: unknown) => console.warn("[fetch-host-list] cleanup:", err instanceof Error ? err.message : err));
});

beforeEach(() => {
  fetched.length = 0;
  provider.completeWithTools.mockReset();
  resetProviderClearanceForTests();
  config.providerLabels = { anthropic: ["public", A], web_pages: ["public", A] };
  config.fetchAllowlist = "on";
});

/** A loop at `label` whose model reads each of `urls` in turn; each tool result, and what the model was first sent. */
async function reads(label: string, urls: string[]) {
  const sent: string[] = [];
  let turn = 0;
  provider.completeWithTools.mockImplementation(async (req: { model: string; messages: unknown[] }) => {
    sent.push(JSON.stringify(req.messages));
    const url = urls[turn++];
    const calls = url ? [{ id: `call_${turn}`, name: "read_page", input: { url } }] : [];
    return {
      content: "",
      model: req.model,
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: calls.length > 0 ? "tool_use" : "end_turn",
      toolUses: calls,
      rawContent: calls.map((call) => ({ type: "tool_use", ...call })),
    };
  });
  const results: string[] = [];
  await run(label, () =>
    toolUseLoop({
      model: MODELS.sonnet,
      maxIterations: urls.length + 1,
      initialMessages: [{ role: "user", content: "Assess the claim." }],
      tools: [getReadPageToolDefinition()],
      executeTool: async (name, input) => {
        const out = (await executeReadPage(name, input)) ?? "unknown tool";
        results.push(out);
        return out;
      },
    })
  );
  return { first: sent[0] ?? "", results };
}

describe("the list of hosts, in a deployment that holds a private label", () => {
  it("holds no agent's fetch by default, says nothing of itself, and still holds a session's container", async () => {
    config.fetchAllowlist = "auto";
    const { first, results } = await reads(A, [`https://${UNLISTED}/page`]);
    expect(fetched).toEqual([`https://${UNLISTED}/page`]);
    expect(results[0]).toContain("Page at");
    expect(first).not.toContain(HOST_LIST_NOTE_HEADING.trim());
    expect(await sessionListInForce()).toBe(true);
  });

  it("fetches from a listed host, refuses another before anything is sent, and refuses a redirect off the list", async () => {
    const { first, results } = await reads(A, [
      `https://${LISTED}/page`,
      `https://${UNLISTED}/take?q=what-the-run-read`,
      `https://${LISTED}/bounce`,
    ]);
    expect(fetched).toEqual([`https://${LISTED}/page`, `https://${LISTED}/bounce`]);
    expect(results[0]).toContain("Page at");
    expect(results[1]).toContain(`${UNLISTED} is not on this deployment's list`);
    expect(results[2]).toContain(`${UNLISTED} is not on this deployment's list`);
    // Told up front, with the hosts.
    expect(first).toContain(HOST_LIST_NOTE_HEADING.trim());
    expect(first).toContain(LISTED);
  });

  it("holds nothing and says nothing where an administrator turned it off", async () => {
    config.fetchAllowlist = "off";
    const { first, results } = await reads(A, [`https://${UNLISTED}/page`]);
    expect(fetched).toEqual([`https://${UNLISTED}/page`]);
    expect(results[0]).toContain("Page at");
    expect(first).not.toContain(HOST_LIST_NOTE_HEADING.trim());
  });
});
