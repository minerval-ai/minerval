import { describe, it, expect, vi, beforeEach } from "vitest";

// The consent page's Approve (web/app/oauth/consent). On a members-only
// deployment that holds more than one label the API refuses an approval that
// names no label (routes/oauth.ts, LABEL_REQUIRED), so the page asks for one
// and the action passes it on; a refusal is told back by a known word, never
// by text carried in the URL.

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  accountFetch: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { to });
  }),
}));

// account-api.ts imports server-only, from web/node_modules where it is
// installed and as a bare name in CI, which installs only the root.
vi.mock("server-only", () => ({}));
vi.mock("../../../web/node_modules/server-only/index.js", () => ({}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("../../../web/node_modules/next/navigation.js", () => ({ redirect: mocks.redirect }));
vi.mock("../../../web/auth", () => ({ auth: mocks.auth }));
vi.mock("../../../web/lib/account-api", async () => {
  const actual = await vi.importActual<typeof import("../../../web/lib/account-api")>(
    "../../../web/lib/account-api"
  );
  return {
    ...actual,
    approveOAuthRequest: (externalId: string, requestId: string, opts: { actingFor?: string; mayActFor?: string[]; label?: string } = {}) =>
      mocks.accountFetch(externalId, requestId, opts),
  };
});

const { approveConsentAction } = await import("../../../web/app/oauth/consent/actions");
const { consentError } = await import("../../../web/app/oauth/consent/consent-error");
const { AccountApiError } = await import("../../../web/lib/account-api");

const REQUEST = "11111111-1111-4111-8111-111111111111";

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

async function redirectOf(p: Promise<unknown>): Promise<string> {
  const err = (await p.then(() => null, (e: unknown) => e)) as { to?: string } | null;
  if (!err?.to) throw new Error(`the action did not redirect: ${String(err)}`);
  return err.to;
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue({ externalId: "ext-1" });
  mocks.accountFetch.mockReset();
  mocks.redirect.mockClear();
});

describe("approving a connector", () => {
  it("passes the chosen label to the API and follows its redirect", async () => {
    mocks.accountFetch.mockResolvedValue("https://claude.ai/callback?code=x");
    const to = await redirectOf(approveConsentAction(form({ request_id: REQUEST, label: "finance" })));
    expect(mocks.accountFetch).toHaveBeenCalledWith("ext-1", REQUEST, { actingFor: undefined, label: "finance" });
    expect(to).toBe("https://claude.ai/callback?code=x");
  });

  it("sends no label where the page asked for none", async () => {
    mocks.accountFetch.mockResolvedValue("https://claude.ai/callback?code=x");
    await redirectOf(approveConsentAction(form({ request_id: REQUEST })));
    expect(mocks.accountFetch).toHaveBeenCalledWith("ext-1", REQUEST, { actingFor: undefined, label: undefined });
  });

  it("passes the organizations ticked under the person, and none for a client made for one organization or in one graph", async () => {
    mocks.accountFetch.mockResolvedValue("https://claude.ai/callback?code=x");
    const ticked = (fields: Record<string, string>) => {
      const f = form({ request_id: REQUEST, ...fields });
      f.append("may_act_for", "org-1");
      f.append("may_act_for", "org-2");
      return f;
    };
    await redirectOf(approveConsentAction(ticked({ acting_for: "" })));
    expect(mocks.accountFetch).toHaveBeenLastCalledWith("ext-1", REQUEST, { actingFor: undefined, mayActFor: ["org-1", "org-2"], label: undefined });
    await redirectOf(approveConsentAction(ticked({ acting_for: "org-1" })));
    expect(mocks.accountFetch).toHaveBeenLastCalledWith("ext-1", REQUEST, { actingFor: "org-1", mayActFor: undefined, label: undefined });
    await redirectOf(approveConsentAction(ticked({ label: "g1-0" })));
    expect(mocks.accountFetch).toHaveBeenLastCalledWith("ext-1", REQUEST, { actingFor: undefined, mayActFor: undefined, label: "g1-0" });
  });

  it("says a label is wanted when the API refuses for want of one", async () => {
    mocks.accountFetch.mockRejectedValue(new AccountApiError("Name a label.", 400, "LABEL_REQUIRED"));
    const to = await redirectOf(approveConsentAction(form({ request_id: REQUEST })));
    expect(to).toBe(`/oauth/consent?request_id=${REQUEST}&error=label`);
  });
});

describe("the note after a refused approval", () => {
  it("is one of a few known words", () => {
    expect(consentError(new AccountApiError("gone", 410))).toBe("gone");
    expect(consentError(new AccountApiError("x", 400, "LABEL_REQUIRED"))).toBe("label");
    expect(consentError(new AccountApiError("x", 403, "LABEL_NOT_READABLE"))).toBe("label");
    expect(consentError(new AccountApiError("x", 403, "NOT_ALLOWED"))).toBe("forbidden");
    expect(consentError(new AccountApiError("x", 500))).toBe("failed");
    expect(consentError(new Error("network"))).toBe("failed");
  });
});
