/**
 * What a read-only API key may call (src/server/read-only-key.ts), decided by
 * the route: every GET that only reads, and the listed POSTs that read; for a
 * key made for one view, that view alone.
 */
import { describe, expect, it } from "vitest";
import { readOnlyOffersTool, readOnlyRefusal } from "../../../src/server/read-only-key.js";

const VIEW = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const everything = { viewId: null };
const oneView = { viewId: VIEW };

describe("a read-only key", () => {
  it("reads, and is refused whatever acts, a route nobody listed included", () => {
    for (const route of ["GET /claims/:claim_id", "HEAD /claims/:claim_id", "GET /users/me", "POST /events/poll", "POST /mcp"]) {
      expect(readOnlyRefusal(everything, route, {}), route).toBeNull();
    }
    for (const route of ["POST /contributions", "POST /sql", "DELETE /api-keys/:key_id", "PATCH /anything/new", "PUT /x", "GET /oauth/authorize", "POST /events/subscriptions"]) {
      expect(readOnlyRefusal(everything, route, {})?.code, route).toBe("KEY_READ_ONLY");
    }
  });

  it("made for one view reads that view's content, schema and changes, and nothing else", () => {
    for (const route of ["GET /claims/:claim_id/view", "HEAD /claims/:claim_id/view", "GET /claims/:claim_id/view/schema"]) {
      expect(readOnlyRefusal(oneView, route, { claim_id: VIEW.toUpperCase() }), route).toBeNull();
      expect(readOnlyRefusal(oneView, route, { claim_id: OTHER })?.code).toBe("KEY_READS_ONE_VIEW");
    }
    for (const route of ["GET /claims/:claim_id", "GET /users/me", "POST /mcp", "POST /contributions", "GET /claims"]) {
      expect(readOnlyRefusal(oneView, route, { claim_id: VIEW })?.code, route).toBe("KEY_READS_ONE_VIEW");
    }
    // What it polls for is in the body, checked once that is read.
    expect(readOnlyRefusal(oneView, "POST /events/poll", {})).toBeNull();
  });

  it("is offered the tools that only read", () => {
    expect(readOnlyOffersTool("get_claim", { readOnlyHint: true })).toBe(true);
    expect(readOnlyOffersTool("poll_events", {})).toBe(true);
    expect(readOnlyOffersTool("propose_claim", { readOnlyHint: false })).toBe(false);
    expect(readOnlyOffersTool("propose_claim", undefined)).toBe(false);
  });
});
