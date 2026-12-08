/**
 * Common Notes (docs/common-notes.md), the parts that need no database:
 * the notewriter client's requests and errors, which addresses name Common
 * Notes, when Common Notes is used at all, and the rule for a correction.
 */
import { describe, it, expect } from "vitest";
import { commonNotesClient, CommonNotesError } from "../../../src/services/common-notes-client.js";
import {
  commonNotesUnavailable,
  correctionRule,
  foldText,
  graphSourceExplanation,
  isCommonNotesAddress,
  type NoteJudgment,
} from "../../../src/services/common-notes-service.js";
import type { Config } from "../../../src/config.js";

const config = (over: Partial<Config> = {}) =>
  ({
    commonNotesUrl: "https://cn.example",
    commonNotesPublicKey: "pk",
    commonNotesNotewriterKey: "nk",
    reads: "open",
    ...over,
  }) as unknown as Config;

describe("the notewriter client", () => {
  it("calls the function with the three keys and drops arguments it was not given", async () => {
    const seen: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const client = commonNotesClient({ baseUrl: "https://cn.example/", publicKey: "pk", notewriterKey: "nk" }, (async (
      url: string,
      init: RequestInit
    ) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ posts: [], next: null }), { status: 200 });
    }) as typeof fetch);
    await client.posts({ limit: 10 });
    expect(seen[0]!.url).toBe("https://cn.example/rest/v1/rpc/notewriter_api_posts");
    expect(seen[0]!.headers).toMatchObject({ apikey: "pk", Authorization: "Bearer pk", "X-Notewriter-Key": "nk" });
    expect(seen[0]!.body).toEqual({ p_limit: 10 });
  });

  it("throws a CommonNotesError with Common Notes' code and message", async () => {
    const client = commonNotesClient({ baseUrl: "https://cn.example", publicKey: "pk", notewriterKey: "nk" }, (async () =>
      new Response(JSON.stringify({ code: "P0001", message: "daily note limit reached" }), { status: 429 })) as unknown as typeof fetch);
    const err = await client.reserve("post-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommonNotesError);
    expect(err).toMatchObject({ status: 429, code: "P0001", message: expect.stringContaining("daily note limit") });
  });
});

describe("where Common Notes is used", () => {
  it("is used on the public graph with both keys, and nowhere else", () => {
    expect(commonNotesUnavailable(config())).toBeNull();
    expect(commonNotesUnavailable(config({ commonNotesNotewriterKey: "" }))).toMatch(/not set up/);
    expect(commonNotesUnavailable(config({ reads: "members" } as Partial<Config>))).toMatch(/public graph/);
  });

  it("knows the site and its list by any of their addresses", () => {
    const c = config();
    expect(isCommonNotesAddress("https://commonnotes.net", c)).toBe(true);
    expect(isCommonNotesAddress("commonnotes.net/", c)).toBe(true);
    expect(isCommonNotesAddress("https://www.commonnotes.net/about", c)).toBe(true);
    expect(isCommonNotesAddress("https://cn.example/rest/v1/rpc/notewriter_api_posts", c)).toBe(true);
    expect(isCommonNotesAddress("https://notcommonnotes.net", c)).toBe(false);
    expect(isCommonNotesAddress("https://example.substack.com/feed", c)).toBe(false);
  });
});

describe("the rule for a correction", () => {
  const claim = (status: string | null): NoteJudgment => ({ kind: "claim", status, credence: null, estimate: null, assessed_at: null });

  it("is met where a passage asserts what the graph finds contradicted or denies what it finds verified", () => {
    expect(correctionRule("affirms", claim("contradicted")).ok).toBe(true);
    expect(correctionRule("denies", claim("verified")).ok).toBe(true);
  });

  it("is not met for any other status, or a claim not assessed", () => {
    for (const status of ["supported", "doubtful", "inconclusive", "unknown", "verified"]) {
      expect(correctionRule("affirms", claim(status)).ok, status).toBe(false);
    }
    expect(correctionRule("denies", claim("contradicted")).ok).toBe(false);
    expect(correctionRule("affirms", claim(null))).toMatchObject({ ok: false, why: expect.stringMatching(/not assessed/) });
  });

  it("takes a quantity only where the passage states a figure and the graph has an estimate", () => {
    const q = (estimate: Record<string, unknown> | null): NoteJudgment => ({ kind: "quantity", status: null, credence: null, estimate, assessed_at: null });
    expect(correctionRule("states", q({ median: 3 })).ok).toBe(true);
    expect(correctionRule("states", q(null)).ok).toBe(false);
    expect(correctionRule("affirms", q({ median: 3 })).ok).toBe(false);
  });

  it("refuses kinds that are neither claims nor quantities", () => {
    expect(correctionRule("affirms", { kind: "question", status: null, credence: null, estimate: null, assessed_at: null }).ok).toBe(false);
  });
});

describe("what a note quotes", () => {
  it("folds case and space as Common Notes does when it finds a passage", () => {
    expect(foldText("  Coffee   causes\nCancer ")).toBe(foldText("coffee causes cancer"));
  });

  it("says the graph's finding as the graph's in the first source", () => {
    const text = graphSourceExplanation("Coffee causes cancer", {
      kind: "claim",
      status: "contradicted",
      credence: 0.04,
      estimate: null,
      assessed_at: null,
    });
    expect(text).toBe(`Minerval's assessment finds this claim contradicted (credence 4%): "Coffee causes cancer". The page shows the evidence and reasoning.`);
  });
});
