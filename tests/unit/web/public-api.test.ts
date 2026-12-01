import { describe, expect, it } from "vitest";
import { PUBLIC_API_BASE, atApiBase } from "../../../web/lib/public-api";

// The docs write their examples against public Minerval's API, and a
// members-only deployment shows them against its own (web/components/docs/ApiBase.tsx).
describe("atApiBase", () => {
  it("leaves an example alone on the public graph", () => {
    const text = `curl ${PUBLIC_API_BASE}/claims/x/card`;
    expect(atApiBase(text, PUBLIC_API_BASE)).toBe(text);
  });

  it("points every address in an example at the deployment's own API", () => {
    const text = `claude mcp add minerval ${PUBLIC_API_BASE}/mcp\ncurl ${PUBLIC_API_BASE}/users/me`;
    expect(atApiBase(text, "https://api.example.org")).toBe(
      "claude mcp add minerval https://api.example.org/mcp\ncurl https://api.example.org/users/me",
    );
  });
});
