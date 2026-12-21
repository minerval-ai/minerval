// Whether this deployment is members-only, as the web app knows it.
//
// One setting, READS, says who a deployment serves, and the API holds the
// rule (src/permissions.ts in the API): at "members" it serves nothing to
// anyone who is not signed in. The web app reads the same variable so that
// it can do its part: say who is reading on every read, keep no copy of a
// read to hand to the next reader, show no design fixtures, and ask a
// visitor to sign in before showing anything.
//
// The variable is read where the web app runs. It must also be set when the
// web app is built: a page built without it may be prerendered and served
// without this code running at all. instrumentation.ts stops a members-only
// deployment from serving anything on a build that was not made for one.
//
// Unset, or any other value, is the public graph, which this file changes
// nothing about.

export function membersOnly(): boolean {
  return process.env.READS === "members";
}

// Whether private graphs are made on this public site (the API's
// PRIVATE_GRAPHS=on on an open graph; docs/private-graphs.md, "On an open
// graph"). There a signed-in person may hold rows only they read, so the
// reads the web app makes for them name them (lib/viewer.ts) and are kept
// for no one else. The web app is started with the same variable as the
// API, and built with it, for the reason READS is: a page prerendered
// without it is served without asking who reads. Unset, or any other
// value, every read on the public site is for anybody, as it always was.
export function privateGraphsOffered(): boolean {
  return !membersOnly() && process.env.PRIVATE_GRAPHS === "on";
}

// How long a sign-in lasts in a members-only deployment, in seconds. The
// API counts a person's groups for the same length of time after a sign-in
// (SIGN_IN_VALID_HOURS there, the same variable), because a sign-in is the
// only thing that tells it which groups a person is in. Ending the session
// at that age sends a person back through the identity provider before
// their groups lapse.
export function signInValidSeconds(): number {
  const hours = Number(process.env.SIGN_IN_VALID_HOURS);
  return Math.round((Number.isFinite(hours) && hours > 0 ? hours : 12) * 3600);
}

// The group names in a sign-in's claims (auth.ts passes them to the API
// when it provisions the account). Providers put them in a claim named
// "groups" unless told otherwise (AUTH_OIDC_GROUPS_CLAIM), as a list of
// names, or as one name where a person is in one group. Anything else is no
// groups. Names are passed as the provider wrote them, each once.
export function groupsFromClaims(claims: Record<string, unknown> | null | undefined): string[] {
  const claim = process.env.AUTH_OIDC_GROUPS_CLAIM?.trim() || "groups";
  const value = claims?.[claim];
  const names = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return [
    ...new Set(
      names
        .filter((name): name is string => typeof name === "string")
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    ),
  ];
}

// The email domain a sign-in vouches for, which a grant to an email domain
// is matched against (docs/accounts.md, "Granting to an email domain"), or
// null where it vouches for none. auth.ts passes it to the API at every
// sign-in, null included, so a sign-in that vouches for none clears the last.
//
// - Google: only an address Google marks verified, and only at the domain
//   in its `hd` claim, which Google sets for a Google Workspace account
//   alone. A personal Google account can carry an address at any domain;
//   `hd` is what says the domain's own Workspace issued it.
// - The deployment's own OpenID Connect provider: an address it marks
//   verified (`email_verified` true). It is already trusted to say who is in
//   which group.
// - GitHub, and the development login: never. A GitHub account's address is
//   whatever its holder set.
export function verifiedEmailDomain(
  provider: string,
  claims: Record<string, unknown> | null | undefined,
): string | null {
  const email = typeof claims?.email === "string" ? claims.email.trim().toLowerCase() : "";
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  const domain = email.slice(at + 1);
  const verified = claims?.email_verified === true || claims?.email_verified === "true";
  if (!verified) return null;
  if (provider === "google") {
    const hd = typeof claims?.hd === "string" ? claims.hd.trim().toLowerCase() : "";
    return hd !== "" && hd === domain ? domain : null;
  }
  if (provider === "oidc") return domain;
  return null;
}
