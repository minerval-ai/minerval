// What a sign-in vouches for about its email address, and what the sign-in
// page says when the API refuses one (docs/accounts.md, "Signing in more
// than one way").
//
// A sign-in reaches an account another provider made only on an address
// both providers have marked verified. Each provider says so differently:
//
// - Google and the deployment's own OpenID Connect provider: the ID token's
//   `email_verified` claim.
// - GitHub: the address a GitHub account shows can be one its holder never
//   confirmed, so its list of addresses is asked (`/user/emails`, which the
//   sign-in's `user:email` scope reads) whether this one is verified there.
// - The development login: never.

const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

export async function emailVerifiedAtSignIn(input: {
  provider: string;
  email: string | null | undefined;
  claims: Record<string, unknown> | null | undefined;
  accessToken: string | null | undefined;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const email = input.email?.trim().toLowerCase();
  if (!email) return false;
  if (input.provider === "google" || input.provider === "oidc") {
    const v = input.claims?.email_verified;
    if (v !== true && v !== "true") return false;
    const claimed = typeof input.claims?.email === "string" ? input.claims.email.trim().toLowerCase() : "";
    return claimed === email;
  }
  if (input.provider === "github") {
    if (!input.accessToken) return false;
    try {
      const res = await (input.fetchImpl ?? fetch)(GITHUB_EMAILS_URL, {
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "minerval",
        },
      });
      if (!res.ok) return false;
      const list = (await res.json()) as unknown;
      if (!Array.isArray(list)) return false;
      return list.some(
        (e) =>
          typeof e === "object" &&
          e !== null &&
          typeof (e as { email?: unknown }).email === "string" &&
          (e as { email: string }).email.trim().toLowerCase() === email &&
          (e as { verified?: unknown }).verified === true
      );
    } catch {
      return false;
    }
  }
  return false;
}

/** What each provider is called on a button. */
export function providerLabel(provider: string, oidcName: string): string {
  switch (provider) {
    case "github":
      return "GitHub";
    case "google":
      return "Google";
    case "oidc":
      return oidcName;
    case "dev":
      return "the development login";
    default:
      return provider;
  }
}

/** "GitHub", "GitHub or Google", "GitHub, Google or X". */
export function listOfProviders(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * What the sign-in page says for the `error` the sign-in callback
 * (auth.ts) sent the person back with, or null for none it knows.
 */
export function signInRefusal(
  error: string | undefined,
  withProviders: string | undefined,
  oidcName: string
): string | null {
  if (error === "EmailHeld") {
    const names = (withProviders ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter((p) => /^[a-z0-9_-]{1,40}$/i.test(p))
      .map((p) => providerLabel(p, oidcName));
    const other = names.length > 0 ? listOfProviders(names) : "the way you signed in before";
    return (
      `Your email address already belongs to an account that signs in with ${other}. ` +
      `Sign in with ${other} instead. Once that sign-in has confirmed the address is yours, ` +
      `signing in this way opens the same account, where the deployment allows it.`
    );
  }
  if (error === "AccountUnavailable") {
    return "You were signed in, but your account could not be opened. Try again in a moment.";
  }
  return null;
}
