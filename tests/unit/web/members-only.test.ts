import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseRequestsView } from "../../../web/lib/requests";

// The web app's part in a members-only deployment (web/lib/members.ts):
// every read names its reader and is kept for no one, no read is ever
// answered from the design fixtures, and a visitor is asked to sign in
// before a page is shown. And its part in the public graph, which is to do
// none of that: a read is for anybody, shared for a short window, and the
// session is never looked at.
//
// CI installs only the root node_modules, so what these modules pull from
// web/node_modules is mocked under both its bare name and its
// web/node_modules path, as the other web tests do. web/auth is mocked
// whole, so next-auth is never loaded.

const h = vi.hoisted(() => {
  const Fragment = Symbol.for("test.fragment");
  const el = (type: unknown, props: Record<string, unknown>) => ({ type, props });
  return {
    session: null as null | { externalId: string },
    auth: vi.fn(),
    signIn: vi.fn(async (..._args: unknown[]) => undefined),
    signOut: vi.fn(async (..._args: unknown[]) => undefined),
    jsxRuntime: { jsx: el, jsxs: el, Fragment },
    jsxDevRuntime: { jsxDEV: el, Fragment },
  };
});
h.auth.mockImplementation(async () => h.session);

vi.mock("server-only", () => ({}));
vi.mock("../../../web/node_modules/server-only/index.js", () => ({}));
vi.mock("react", () => ({ cache: <T>(fn: T) => fn }));
vi.mock("../../../web/node_modules/react/index.js", () => ({ cache: <T>(fn: T) => fn }));
vi.mock("next/link", () => ({ default: "a" }));
vi.mock("../../../web/node_modules/next/link.js", () => ({ default: "a" }));
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("../../../web/node_modules/next/navigation.js", () => ({ usePathname: () => "/" }));
vi.mock("react/jsx-runtime", () => h.jsxRuntime);
vi.mock("../../../web/node_modules/react/jsx-runtime.js", () => h.jsxRuntime);
vi.mock("react/jsx-dev-runtime", () => h.jsxDevRuntime);
vi.mock("../../../web/node_modules/react/jsx-dev-runtime.js", () => h.jsxDevRuntime);
vi.mock("../../../web/auth", () => ({
  auth: h.auth,
  signIn: h.signIn,
  signOut: h.signOut,
  githubEnabled: () => false,
  googleEnabled: () => false,
  devLoginEnabled: () => false,
  oidcEnabled: () => true,
  oidcName: () => "Halden single sign-on",
}));

// The gate's one form for a deployment with no administrator yet posts to a server action, which is Next's to run.
vi.mock("../../../web/app/admin/settings/actions", () => ({ firstAdministratorAction: async () => ({}) }));

const BASE = "http://api.test";
const KEY = "service-key";
const ID = "3f1c9a2e-5b7d-4e8f-9a01-6c2d4b8e0f13";
const fetchMock = vi.fn();

type Init = RequestInit & { next?: { revalidate?: number } };
const lastCall = () => fetchMock.mock.calls.at(-1) as [string, Init];
const headersOf = (init: Init) => init.headers as Record<string, string>;

function answer(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, statusText: "x", json: async () => body };
}

/** Load the web modules fresh under one setting; they read their env when loaded. */
async function load(reads: "open" | "members" | undefined, api = true) {
  vi.resetModules();
  vi.unstubAllEnvs();
  if (api) {
    vi.stubEnv("MINERVAL_API_URL", BASE);
    vi.stubEnv("MINERVAL_API_KEY", KEY);
  } else {
    vi.stubEnv("MINERVAL_API_URL", "");
  }
  if (reads) vi.stubEnv("READS", reads);
  vi.stubGlobal("fetch", fetchMock);
  return {
    api: await import("../../../web/lib/api"),
    account: await import("../../../web/lib/account-api"),
    data: await import("../../../web/lib/data"),
    members: await import("../../../web/lib/members"),
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  h.auth.mockClear();
  h.session = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("on the public graph", () => {
  it("a read is for anybody: the service key alone, shared for a short window, the session never read", async () => {
    const { api, members } = await load(undefined);
    expect(members.membersOnly()).toBe(false);
    h.session = { externalId: "github:1" };
    fetchMock.mockResolvedValue(answer(200, { events: [] }));
    await api.fetchClaimEvents(ID);
    const [url, init] = lastCall();
    expect(url).toBe(`${BASE}/claims/${ID}/events?limit=200`);
    expect(init).toEqual({ headers: { "x-api-key": KEY }, next: { revalidate: 30 } });
    expect(h.auth).not.toHaveBeenCalled();
  });

  it("an account call that names nobody stays that way", async () => {
    const { account } = await load("open");
    h.session = { externalId: "github:1" };
    fetchMock.mockResolvedValue(answer(200, { user: {} }));
    await account.provisionUser({ externalId: "github:1", displayName: "A" });
    expect(headersOf(lastCall()[1])["x-acting-user"]).toBeUndefined();
    expect(h.auth).not.toHaveBeenCalled();
  });

  it("falls back to the design fixtures when a read fails, as before", async () => {
    const { data } = await load(undefined);
    fetchMock.mockResolvedValue(answer(500, {}));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const claim = await data.loadClaim("inflation-2022");
    expect(claim.source).toBe("fixture");
    expect(claim.detail?.claim.id).toBe("inflation-2022");
    const offline = await (await load(undefined, false)).data.loadClaim("inflation-2022");
    expect(offline.source).toBe("fixture");
    expect(offline.detail).not.toBeNull();
  });

  it("says a read failed, rather than that nothing is there, when no fixture has the address", async () => {
    const { data } = await load(undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const outages: Array<[string, () => void]> = [
      ["500", () => fetchMock.mockResolvedValue(answer(500, {}))],
      ["503", () => fetchMock.mockResolvedValue(answer(503, {}))],
      ["429", () => fetchMock.mockResolvedValue(answer(429, {}))],
      ["unreachable", () => fetchMock.mockRejectedValue(new TypeError("fetch failed"))],
    ];
    for (const [name, set] of outages) {
      set();
      expect(await data.loadClaim(ID), name).toEqual({ detail: null, source: "live", failed: true });
      expect(await data.loadSourcePage(ID), name).toEqual({ page: null, source: "live", failed: true });
      expect(await data.loadArgument(ID), name).toEqual({ page: null, source: "live", failed: true });
    }
    for (const status of [400, 404]) {
      fetchMock.mockResolvedValue(answer(status, {}));
      expect(await data.loadClaim(ID), String(status)).toEqual({ detail: null, source: "live" });
      expect(await data.loadSourcePage(ID), String(status)).toEqual({ page: null, source: "live" });
      expect(await data.loadArgument(ID), String(status)).toEqual({ page: null, source: "live" });
    }
  });

  it("but never for a read the API refused as members-only, whatever this app was told", async () => {
    const { data } = await load(undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const code of ["SIGN_IN_REQUIRED", "NOT_A_MEMBER", "PERMISSION_REQUIRED"]) {
      fetchMock.mockResolvedValue(answer(code === "SIGN_IN_REQUIRED" ? 401 : 403, { error: "no", code }));
      expect(await data.loadClaim("inflation-2022"), code).toEqual({ detail: null, source: "live" });
      expect((await data.loadClaims()).results, code).toEqual([]);
      expect((await data.loadSourcePage("anything")).page, code).toBeNull();
      expect((await data.loadArgument("anything")).page, code).toBeNull();
      expect((await data.loadClaimEvents("inflation-2022")).events, code).toBeNull();
    }
  });
});

describe("on a public site where private graphs are made", () => {
  it("a read is for anybody until someone signs in, and then names them and is kept for no one", async () => {
    const { api, members } = await load(undefined);
    vi.stubEnv("PRIVATE_GRAPHS", "on");
    expect(members.privateGraphsOffered()).toBe(true);
    fetchMock.mockResolvedValue(answer(200, { events: [] }));

    await api.fetchClaimEvents(ID);
    expect(lastCall()[1]).toEqual({ headers: { "x-api-key": KEY }, next: { revalidate: 30 } });

    h.session = { externalId: "github:1" };
    await api.fetchClaimEvents(ID);
    expect(lastCall()[1]).toEqual({ headers: { "x-api-key": KEY, "x-acting-user": "github:1" }, cache: "no-store" });
  });

  it("is not what a members-only deployment is, whatever the variable says", async () => {
    const { members } = await load("members");
    vi.stubEnv("PRIVATE_GRAPHS", "on");
    expect(members.privateGraphsOffered()).toBe(false);
  });
});

describe("in a members-only deployment", () => {
  it("a read names the signed-in reader and is kept for no one", async () => {
    const { api, members } = await load("members");
    expect(members.membersOnly()).toBe(true);
    h.session = { externalId: "oidc:alice" };
    fetchMock.mockResolvedValue(answer(200, { events: [] }));
    await api.fetchClaimEvents(ID);
    const [, init] = lastCall();
    expect(init).toEqual({
      headers: { "x-api-key": KEY, "x-acting-user": "oidc:alice" },
      cache: "no-store",
    });
    expect(init.next).toBeUndefined();

    // The one read that was already fresh names the reader too.
    fetchMock.mockResolvedValue(answer(200, { contribution: { review_status: "pending" } }));
    await api.fetchContributionStatus(ID);
    expect(headersOf(lastCall()[1])["x-acting-user"]).toBe("oidc:alice");
    expect(lastCall()[1].cache).toBe("no-store");
  });

  it("a visitor who is not signed in is named as nobody, and still nothing is kept", async () => {
    const { api } = await load("members");
    fetchMock.mockResolvedValue(answer(401, { error: "no", code: "SIGN_IN_REQUIRED" }));
    await expect(api.fetchClaimEvents(ID)).rejects.toMatchObject({ status: 401, code: "SIGN_IN_REQUIRED" });
    const [, init] = lastCall();
    expect(headersOf(init)).toEqual({ "x-api-key": KEY });
    expect(init.cache).toBe("no-store");
  });

  it("an account call that names nobody is made for the reader, except the sign-in's own", async () => {
    const { account } = await load("members");
    h.session = { externalId: "oidc:alice" };
    fetchMock.mockResolvedValue(answer(200, { redirect_to: "/" }));
    await account.denyOAuthRequest(ID);
    expect(headersOf(lastCall()[1])["x-acting-user"]).toBe("oidc:alice");

    h.auth.mockClear();
    fetchMock.mockResolvedValue(answer(200, { user: {} }));
    await account.provisionUser({ externalId: "oidc:bob", displayName: "Bob", groups: ["staff", "analysts"] });
    const [url, init] = lastCall();
    expect(url).toBe(`${BASE}/users/provision`);
    expect(headersOf(init)["x-acting-user"]).toBeUndefined();
    // Provisioning runs inside the sign-in: it must not ask for the session it is making.
    expect(h.auth).not.toHaveBeenCalled();
    expect(JSON.parse(init.body as string)).toEqual({
      external_id: "oidc:bob",
      display_name: "Bob",
      groups: ["staff", "analysts"],
    });
    // An empty list is sent as one: the person is in no group now.
    await account.provisionUser({ externalId: "oidc:bob", displayName: "Bob", groups: [] });
    expect(JSON.parse(lastCall()[1].body as string).groups).toEqual([]);
  });

  it("never shows a fixture: a refused read, a failed one and a missing API all show nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const status of [401, 403, 404, 500]) {
      const { data } = await load("members");
      fetchMock.mockResolvedValue(answer(status, { error: "no" }));
      expect(await data.loadClaim("inflation-2022"), String(status)).toEqual({
        detail: null, source: "live", ...(status === 500 ? { failed: true } : {}),
      });
      expect((await data.loadClaims()).results, String(status)).toEqual([]);
      expect((await data.loadSourcePage("anything")).page, String(status)).toBeNull();
      expect((await data.loadArgument("anything")).page, String(status)).toBeNull();
      expect((await data.loadClaimEvents("inflation-2022")).events, String(status)).toBeNull();
    }
    const { data } = await load("members", false);
    expect(await data.loadClaim("inflation-2022")).toEqual({ detail: null, source: "live" });
    expect((await data.loadClaims()).results).toEqual([]);
    expect((await data.loadRequestsPage(parseRequestsView({}))).requests).toEqual([]);
    expect((await data.loadRequest("anything")).request).toBeNull();
    expect((await data.loadOpenPrizes()).prizes).toEqual([]);
    expect((await data.loadAttempt("inflation-2022", "a")).attempt).toBeNull();
    expect((await data.loadSourcePage("anything")).page).toBeNull();
    expect((await data.loadArgument("anything")).page).toBeNull();
    expect((await data.loadClaimEvents("inflation-2022")).events).toBeNull();
    expect(await data.loadDeploymentFront()).toEqual({ topics: [] });
  });

  it("the home page's front is read from the deployment's own graph, as the reader (#1092)", async () => {
    const { data } = await load("members");
    h.session = { externalId: "oidc:alice" };
    const tag = { id: ID, slug: "q3-forecast", name: "Q3 forecast", description: "", claim_count: 4 };
    fetchMock.mockImplementation(async () => answer(200, { tags: [tag] }));
    const front = await data.loadDeploymentFront();
    expect(front.topics.map((t) => t.slug)).toEqual(["q3-forecast"]);
    const urls = fetchMock.mock.calls.map(([u]) => u as string);
    expect(urls).toEqual([`${BASE}/tags?limit=8`]);
    for (const [, init] of fetchMock.mock.calls as [string, Init][]) {
      expect(headersOf(init)["x-acting-user"]).toBe("oidc:alice");
    }

    // A failed read shows nothing of its own, and nothing of public Minerval's.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(answer(500, {}));
    expect(await data.loadDeploymentFront()).toEqual({ topics: [] });
  });
});

describe("the gate", () => {
  type Node = { type: unknown; props: Record<string, unknown> };
  const PAGE = { type: "page", props: { children: "the page" } };

  function textOf(node: unknown): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (node && typeof node === "object" && "props" in node) {
      const { props } = node as Node;
      return [props.title, props.lede, props.value, props.children].map(textOf).join("");
    }
    return "";
  }
  function forms(node: unknown, out: Node[] = []): Node[] {
    if (Array.isArray(node)) for (const n of node) forms(n, out);
    else if (node && typeof node === "object" && "props" in node) {
      const n = node as Node;
      if (n.type === "form") out.push(n);
      forms(n.props.children, out);
      forms(n.props.lede, out);
    }
    return out;
  }
  /** Render the gate round a page: its outer element, then the async one inside it. */
  async function gate(reads: "open" | "members" | undefined): Promise<unknown> {
    await load(reads);
    const { MembersGate } = await import("../../../web/components/MembersGate");
    const outer = MembersGate({ children: PAGE as never }) as unknown as Node;
    if (typeof outer.type !== "function") return outer;
    return (outer.type as (props: unknown) => Promise<unknown>)(outer.props);
  }

  it("is the page itself on the public graph, without reading the session", async () => {
    const tree = (await gate(undefined)) as Node;
    expect(tree.props.children).toBe(PAGE);
    expect(h.auth).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks a visitor who is not signed in to sign in, and shows nothing of the page", async () => {
    const tree = await gate("members");
    const text = textOf(tree);
    expect(text).toContain("Sign in");
    expect(text).toContain(
      "This is a private deployment of Minerval."
    );
    expect(text).toContain("Continue with Halden single sign-on");
    expect(text).not.toContain("the page");
    expect(fetchMock).not.toHaveBeenCalled();
    // The button signs in and comes back to the page that was asked for.
    const [form] = forms(tree);
    await (form!.props.action as () => Promise<void>)();
    expect(h.signIn).toHaveBeenCalledWith("oidc", {});
  });

  it("tells a signed-in person with no permission who they are, and what an administrator needs", async () => {
    h.session = { externalId: "oidc:carol-0003" };
    fetchMock.mockResolvedValue(
      answer(200, {
        account: { id: "a", display_name: "Carol Newcomer", external_id: "oidc:carol-0003" },
        member: false,
        permissions: [],
      })
    );
    const tree = await gate("members");
    const [url, init] = lastCall();
    expect(url).toBe(`${BASE}/permissions/mine`);
    expect(headersOf(init)["x-acting-user"]).toBe("oidc:carol-0003");
    const text = textOf(tree);
    expect(text).toContain("No access yet");
    expect(text).toContain("You are signed in as Carol Newcomer, and hold no permission in this deployment. An administrator grants access");
    expect(text).toContain("oidc:carol-0003");
    expect(text).toContain("FIRST_ADMINISTRATOR");
    expect(text).not.toContain("the page");
    expect(text).toContain("Sign out");
  });

  it("tells a person with no permission which email domains are let in, and why their sign-in did not count", async () => {
    h.session = { externalId: "google:dave-0004" };
    const mine = (email_domain: string | null) =>
      answer(200, {
        account: { id: "a", display_name: "Dave", external_id: "google:dave-0004" },
        member: false,
        permissions: [],
        email_domain,
        email_domains_let_in: ["minerval.ai"],
      });
    /** The hint is a component of its own: find it in the tree and render it. */
    const hint = (node: unknown): string => {
      if (Array.isArray(node)) return node.map(hint).join("");
      if (node && typeof node === "object" && "props" in node) {
        const n = node as Node;
        if (typeof n.type === "function" && (n.type as { name?: string }).name === "DomainHint") {
          return textOf((n.type as (p: unknown) => unknown)(n.props));
        }
        return hint(n.props.children);
      }
      return "";
    };
    fetchMock.mockResolvedValue(mine(null));
    let text = hint(await gate("members"));
    expect(text).toContain("Everyone who signs in with a verified @minerval.ai address is let in.");
    expect(text).toContain("This sign-in carried no verified address the deployment counts");
    fetchMock.mockResolvedValue(mine("gmail.com"));
    text = hint(await gate("members"));
    expect(text).toContain("This sign-in carried a verified address at gmail.com, which is not one of them.");
  });

  it("shows a member the page", async () => {
    h.session = { externalId: "oidc:alice" };
    fetchMock.mockResolvedValue(
      answer(200, { account: { id: "a", display_name: "Alice", external_id: "oidc:alice" }, member: true, permissions: ["read"] })
    );
    const tree = (await gate("members")) as Node;
    // The page, in the workspace's shell, whose sidebar lists the pages the
    // member's permissions open (components/work/Shell.tsx, lib/work-sections.ts).
    expect(tree.props.children).toBe(PAGE);
    expect((tree.props.mine as { member: boolean }).member).toBe(true);
  });

  it("shows nothing when it cannot find out what the person may see", async () => {
    h.session = { externalId: "oidc:alice" };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new Error("connection refused"));
    const text = textOf(await gate("members"));
    expect(text).toContain("Not available");
    expect(text).not.toContain("the page");
  });
});

describe("what else the setting decides", () => {
  it("reads the groups a sign-in carried, from the claim the provider uses", async () => {
    const { members } = await load("members");
    expect(members.groupsFromClaims({ groups: ["staff", " analysts ", "", "staff", 7] })).toEqual(["staff", "analysts"]);
    expect(members.groupsFromClaims({ groups: "staff" })).toEqual(["staff"]);
    expect(members.groupsFromClaims({ roles: ["x"] })).toEqual([]);
    expect(members.groupsFromClaims(undefined)).toEqual([]);
    vi.stubEnv("AUTH_OIDC_GROUPS_CLAIM", "roles");
    expect(members.groupsFromClaims({ roles: ["x"], groups: ["y"] })).toEqual(["x"]);
  });

  it("counts an email domain only where the provider vouches for it", async () => {
    const { members } = await load("members");
    const d = members.verifiedEmailDomain;
    // Google: verified, and the Workspace domain (hd) is the address's own.
    expect(d("google", { email: "Ada@Minerval.ai", email_verified: true, hd: "minerval.ai" })).toBe("minerval.ai");
    // A personal Google account carries no hd, whatever its address says.
    expect(d("google", { email: "ada@minerval.ai", email_verified: true })).toBeNull();
    expect(d("google", { email: "ada@minerval.ai", email_verified: true, hd: "other.example" })).toBeNull();
    expect(d("google", { email: "ada@minerval.ai", email_verified: false, hd: "minerval.ai" })).toBeNull();
    // The organization's own provider: an address it marks verified.
    expect(d("oidc", { email: "ada@minerval.ai", email_verified: true })).toBe("minerval.ai");
    expect(d("oidc", { email: "ada@minerval.ai", email_verified: "true" })).toBe("minerval.ai");
    expect(d("oidc", { email: "ada@minerval.ai" })).toBeNull();
    expect(d("oidc", { email: "not-an-address", email_verified: true })).toBeNull();
    // GitHub and the development login never.
    expect(d("github", { email: "ada@minerval.ai", email_verified: true })).toBeNull();
    expect(d("dev", { email: "ada@minerval.ai", email_verified: true })).toBeNull();
    expect(d("oidc", undefined)).toBeNull();
  });

  it("ends a sign-in at the age the API stops counting its groups", async () => {
    const { members } = await load("members");
    expect(members.signInValidSeconds()).toBe(12 * 3600);
    vi.stubEnv("SIGN_IN_VALID_HOURS", "8");
    expect(members.signInValidSeconds()).toBe(8 * 3600);
    vi.stubEnv("SIGN_IN_VALID_HOURS", "nonsense");
    expect(members.signInValidSeconds()).toBe(12 * 3600);
  });

  it("refuses to start a members-only deployment on a build made for the public graph", async () => {
    const { register } = await import("../../../web/instrumentation");
    vi.unstubAllEnvs();
    expect(() => register()).not.toThrow();
    vi.stubEnv("READS", "members");
    expect(() => register()).toThrow(/Build it again with READS=members/);
    vi.stubEnv("MINERVAL_BUILT_READS", "members");
    expect(() => register()).not.toThrow();
    // A members-only build run as an open deployment is slower and safe.
    vi.stubEnv("READS", "open");
    expect(() => register()).not.toThrow();
  });
});
