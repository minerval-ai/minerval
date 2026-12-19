import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Whether this build is for a members-only deployment (lib/members.ts).
const MEMBERS_ONLY = process.env.READS === "members";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Files a members-only build has and a build for the public graph does
  // not. A file named *.members.tsx or *.members.ts takes its usual place
  // (page.members.tsx is a page, proxy.members.ts is the proxy) only in a
  // build made with READS=members; in any other build Next does not see it,
  // so the public site has no such page, compiles none of its code, and
  // does not run the gate in front of its requests. What a private deployment adds
  // to the site is named this way: the gate (proxy.members.ts) and the
  // administrators' pages under app/admin.
  //
  // A file named *.open.ts is the reverse: it takes its place only in a
  // build for the public graph. There is one, proxy.open.ts, which sends a
  // signed-in visitor to the front page to their own home; a members-only
  // build has its gate as its proxy and does not see it.
  pageExtensions: [...(MEMBERS_ONLY ? ["members.tsx", "members.ts"] : ["open.ts"]), "tsx", "ts", "jsx", "js"],
  // Whether this build was made for a members-only deployment (lib/members.ts),
  // fixed into the build so that instrumentation.ts can compare it with the
  // setting the app is started under. Nothing else reads it.
  env: {
    MINERVAL_BUILT_READS: MEMBERS_ONLY ? "members" : "open",
  },
  // This app is the build root (it lives in a subdir of the backend repo).
  outputFileTracingRoot: __dirname,
  // Ensure the vendored verbatim content ships in the serverless bundle.
  outputFileTracingIncludes: {
    "/docs/**": ["./content/**/*"],
    // The fonts the link-preview cards are set in (lib/og/card.tsx).
    "/{claims,findings}/**": ["./lib/og/fonts/*.woff"],
  },
  // Embeds (/embed/*: the claim card page and its badge) exist to be shown on
  // other people's sites, so they alone may be framed from anywhere, and no
  // X-Frame-Options is sent for them. This sets no framing policy for the
  // rest of the site. The card page inlines its styles and one small script
  // and fetches nothing, and the policy holds it to that.
  async headers() {
    return [
      {
        source: "/embed/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
              "base-uri 'none'; form-action 'none'; frame-ancestors *",
          },
        ],
      },
    ];
  },
  // The explainer pages moved from /about/* to /docs/* (#112); old URLs live on.
  async redirects() {
    return [
      { source: "/about/constitution", destination: "/docs/constitution", permanent: true },
      { source: "/about/architecture", destination: "/docs/architecture", permanent: true },
      { source: "/about/agents", destination: "/docs/agents", permanent: true },
      { source: "/about/agents/:key", destination: "/docs/agents/:key", permanent: true },
      // The public evals page (#368) lives under /docs; the short URL points at it.
      { source: "/evals", destination: "/docs/evals", permanent: true },
      // The claim list became the graph's search (/graph?q=…); a claim keeps its
      // own page at /claims/:id. The query string comes along.
      { source: "/claims", destination: "/graph", permanent: true },
      // The logo assets were renamed from their pre-rebrand directory (#311).
      { source: "/episteme-logo/:file", destination: "/minerval-logo/:file", permanent: true },
      // The blog is a Substack on its own subdomain; the short URL points at it.
      // Temporary, so the target can move without browsers caching it.
      { source: "/blog", destination: "https://blog.minerval.ai", permanent: false },
    ];
  },
};

export default nextConfig;
