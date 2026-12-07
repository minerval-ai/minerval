import { describe, it, expect, vi } from "vitest";

// What a sign-in vouches for about its address (web/lib/sign-in.ts): a
// second provider reaches an account another made only on an address both
// vouched for, so each provider's "verified" must be read as it means it.
import { emailVerifiedAtSignIn, signInRefusal } from "../../../web/lib/sign-in";

function githubAnswering(list: unknown, ok = true) {
  return vi.fn(async () => ({ ok, json: async () => list }) as unknown as Response);
}

describe("emailVerifiedAtSignIn", () => {
  it("takes Google's and the deployment's own provider's email_verified claim, for the address it names", async () => {
    for (const provider of ["google", "oidc"]) {
      const claims = { email: "Ada@Example.com", email_verified: true };
      expect(await emailVerifiedAtSignIn({ provider, email: "ada@example.com", claims, accessToken: null })).toBe(true);
      expect(
        await emailVerifiedAtSignIn({ provider, email: "ada@example.com", claims: { ...claims, email_verified: false }, accessToken: null })
      ).toBe(false);
      expect(
        await emailVerifiedAtSignIn({ provider, email: "other@example.com", claims, accessToken: null })
      ).toBe(false);
    }
  });

  it("asks GitHub whether the address is verified there", async () => {
    const fetchImpl = githubAnswering([
      { email: "ada@example.com", verified: true, primary: true },
      { email: "old@example.com", verified: false, primary: false },
    ]);
    const ask = (email: string) =>
      emailVerifiedAtSignIn({ provider: "github", email, claims: {}, accessToken: "t", fetchImpl });
    expect(await ask("ADA@example.com")).toBe(true);
    expect(await ask("old@example.com")).toBe(false);
    expect(await ask("never@example.com")).toBe(false);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://api.github.com/user/emails",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer t" }) })
    );
  });

  it("takes no answer from GitHub as unverified", async () => {
    const failing = githubAnswering({ message: "Bad credentials" }, false);
    expect(await emailVerifiedAtSignIn({ provider: "github", email: "a@b.c", claims: {}, accessToken: "t", fetchImpl: failing })).toBe(false);
    const throwing = vi.fn(async () => {
      throw new Error("offline");
    });
    expect(
      await emailVerifiedAtSignIn({ provider: "github", email: "a@b.c", claims: {}, accessToken: "t", fetchImpl: throwing as typeof fetch })
    ).toBe(false);
    expect(await emailVerifiedAtSignIn({ provider: "github", email: "a@b.c", claims: {}, accessToken: null })).toBe(false);
  });

  it("never vouches for the development login, or a sign-in with no address", async () => {
    expect(await emailVerifiedAtSignIn({ provider: "dev", email: "a@dev.local", claims: { email_verified: true }, accessToken: null })).toBe(false);
    expect(await emailVerifiedAtSignIn({ provider: "google", email: null, claims: { email_verified: true }, accessToken: null })).toBe(false);
  });
});

describe("signInRefusal", () => {
  it("names the providers that reach the account", () => {
    expect(signInRefusal("EmailHeld", "github", "Acme SSO")).toMatch(/signs in with GitHub\. Sign in with GitHub instead/);
    expect(signInRefusal("EmailHeld", "github,oidc", "Acme SSO")).toMatch(/GitHub or Acme SSO/);
  });

  it("names nothing it was not given as a provider", () => {
    const said = signInRefusal("EmailHeld", "<script>,github", "x")!;
    expect(said).not.toContain("<script>");
    expect(said).toContain("GitHub");
  });

  it("says nothing for an error it does not know", () => {
    expect(signInRefusal(undefined, undefined, "x")).toBeNull();
    expect(signInRefusal("OAuthCallbackError", undefined, "x")).toBeNull();
  });
});
