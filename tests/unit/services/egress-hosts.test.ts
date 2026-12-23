/**
 * The list of hosts an agent's fetches may go to (src/services/egress-hosts.ts,
 * docs/egress.md): what an entry admits, when the list is in force, that each
 * hop of a fetch is held to it, and what a run is told.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { badHostEntries, hostOnList, normalizeHostEntry } from "../../../src/services/egress-hosts.js";
import { STARTER_FETCH_HOSTS } from "../../../src/egress-lists.js";

const KEYS = ["FETCH_ALLOWLIST", "FETCH_ALLOWED_HOSTS"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** The modules as a process with these settings, which knows whether reads are held (`enforcement`), loads them. */
async function withSettings(env: Partial<Record<(typeof KEYS)[number], string>>, enforcement: boolean | null) {
  for (const k of KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  vi.resetModules();
  const clearance = await import("../../../src/db/clearance.js");
  if (enforcement !== null) clearance.noteEnforcement(enforcement);
  return {
    hosts: await import("../../../src/services/egress-hosts.js"),
    guard: await import("../../../src/services/url-guard.js"),
    usage: await import("../../../src/llm/usage-context.js"),
    note: await import("../../../src/llm/host-list-note.js"),
  };
}

describe("an entry on the list", () => {
  it("admits its host and every host under it, and nothing that only ends the same", () => {
    expect(hostOnList("arxiv.org", ["arxiv.org"])).toBe(true);
    expect(hostOnList("export.arxiv.org", ["arxiv.org"])).toBe(true);
    expect(hostOnList("EXPORT.ArXiv.org.", ["arxiv.org"])).toBe(true);
    expect(hostOnList("notarxiv.org", ["arxiv.org"])).toBe(false);
    expect(hostOnList("arxiv.org.evil.example", ["arxiv.org"])).toBe(false);
    expect(hostOnList("census.gov", ["gov"])).toBe(true);
    expect(hostOnList("anything.example", [])).toBe(false);
  });

  it("reads a leading wildcard or dot as none, and is a host name or nothing", () => {
    expect(normalizeHostEntry("*.Example.org")).toBe("example.org");
    expect(normalizeHostEntry(".example.org")).toBe("example.org");
    expect(badHostEntries(["example.org", "https://example.org", "example.org/path", "example.org:443", ""])).toEqual([
      "https://example.org",
      "example.org/path",
      "example.org:443",
      "",
    ]);
  });

  it("starts with a list whose every entry is a host, and which holds the identifier tool's hosts", () => {
    expect(badHostEntries(STARTER_FETCH_HOSTS)).toEqual([]);
    for (const host of ["doi.org", "arxiv.org", "pubmed.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov", "openlibrary.org", "web.archive.org"]) {
      expect(hostOnList(host, STARTER_FETCH_HOSTS)).toBe(true);
    }
  });
});

describe("whether the list is in force", () => {
  it("is off for agents under auto, whatever the deployment holds, and holds sessions' containers where reads are held to labels", async () => {
    for (const held of [true, false]) {
      const { hosts } = await withSettings({}, held);
      expect(hosts.fetchListInForce()).toBe(false);
      expect(await hosts.sessionListInForce()).toBe(held);
    }
  });

  it("is on and off as set, whatever the deployment holds", async () => {
    expect(await (await withSettings({ FETCH_ALLOWLIST: "on" }, false)).hosts.fetchListInForce()).toBe(true);
    expect(await (await withSettings({ FETCH_ALLOWLIST: "on" }, false)).hosts.sessionListInForce()).toBe(true);
    expect(await (await withSettings({ FETCH_ALLOWLIST: "off" }, true)).hosts.fetchListInForce()).toBe(false);
    expect(await (await withSettings({ FETCH_ALLOWLIST: "off" }, true)).hosts.sessionListInForce()).toBe(false);
  });

  it("holds an agent's run and not a person's own request", async () => {
    const { hosts, usage } = await withSettings({ FETCH_ALLOWLIST: "on" }, true);
    expect(await hosts.fetchListApplies()).toBe(false);
    expect(await usage.runWithUsageContext({ agent: "steward" }, () => hosts.fetchListApplies())).toBe(true);
  });

  it("is the starter list unset, and nothing set to nothing", async () => {
    expect((await withSettings({}, true)).hosts.fetchHosts()).toEqual(STARTER_FETCH_HOSTS);
    expect((await withSettings({ FETCH_ALLOWED_HOSTS: "" }, true)).hosts.fetchHosts()).toEqual([]);
  });
});

describe("a fetch held to the list", () => {
  const respond = (body: string, init: ResponseInit = {}) => new Response(body, init);

  // Hosts are written as addresses here, so that nothing is looked up.
  it("refuses a host off the list before anything is sent", async () => {
    const { guard, usage, hosts } = await withSettings({ FETCH_ALLOWLIST: "on", FETCH_ALLOWED_HOSTS: "8.8.8.8" }, true);
    const fetchMock = vi.fn(async () => respond("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const err = await usage
      .runWithUsageContext({ agent: "steward" }, () => guard.fetchPublicBytes("http://1.1.1.1/x", { notFromTheRun: "a test" }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(hosts.HostNotListedError);
    expect((err as Error).message).toMatch(/1\.1\.1\.1 is not on this deployment's list/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows a redirect only to a listed host", async () => {
    const { guard, usage, hosts } = await withSettings({ FETCH_ALLOWLIST: "on", FETCH_ALLOWED_HOSTS: "8.8.8.8" }, true);
    const fetchMock = vi.fn(async () => respond("", { status: 302, headers: { location: "http://1.1.1.1/elsewhere" } }));
    vi.stubGlobal("fetch", fetchMock);
    const err = await usage
      .runWithUsageContext({ agent: "steward" }, () => guard.fetchPublicBytes("http://8.8.8.8/x", { notFromTheRun: "a test" }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(hosts.HostNotListedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fetches from a listed host, and anything where the list is off", async () => {
    const listed = await withSettings({ FETCH_ALLOWLIST: "on", FETCH_ALLOWED_HOSTS: "8.8.8.8" }, true);
    vi.stubGlobal("fetch", vi.fn(async () => respond("ok")));
    const body = await listed.usage.runWithUsageContext({ agent: "steward" }, () =>
      listed.guard.fetchPublicBytes("http://8.8.8.8/x", { notFromTheRun: "a test" })
    );
    expect(body.bytes.toString()).toBe("ok");

    const off = await withSettings({ FETCH_ALLOWLIST: "off" }, true);
    vi.stubGlobal("fetch", vi.fn(async () => respond("ok")));
    const anywhere = await off.usage.runWithUsageContext({ agent: "steward" }, () =>
      off.guard.fetchPublicBytes("http://1.1.1.1/x", { notFromTheRun: "a test" })
    );
    expect(anywhere.bytes.toString()).toBe("ok");
  });
});

describe("what a run is told", () => {
  it("names the list, why it holds, and what to do instead", async () => {
    const { note } = await withSettings({}, true);
    const text = note.hostListNote(["arxiv.org", "doi.org"]);
    expect(text.startsWith(note.HOST_LIST_NOTE_HEADING)).toBe(true);
    expect(text).toMatch(/arxiv\.org, doi\.org/);
    expect(text).toMatch(/planted/);
    expect(text).toMatch(/administrator can add the host/);
    expect(note.hostListNote([])).toMatch(/The list is empty/);
  });
});
