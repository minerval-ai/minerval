import type { Metadata } from "next";
import { VersionLine } from "../components/VersionLine";
import Link from "next/link";
import { Mark } from "./Mark";
import { THEME_SCRIPT } from "./theme";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ActingAsProvider, ActingChip } from "@/components/account/ActingAs";
import { MembersGate } from "@/components/MembersGate";
import { membersOnly } from "@/lib/members";
import "./globals.css";
import "./workspace.css";

export const metadata: Metadata = {
  // Where relative metadata URLs (canonical links, preview images) resolve:
  // the public site, unless a deployment names its own origin.
  metadataBase: new URL(process.env.SITE_URL ?? "https://minerval.ai"),
  title: "Minerval · an open repository of claims",
  description:
    "A knowledge graph of claims, quantities, and questions, with transparent provenance, decomposition, and assessment.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // data-theme is set by THEME_SCRIPT before React hydrates
    <html lang="en" data-theme="light" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      {/* A members-only deployment has no masthead or footer: a member works
          in the workspace's shell, with a sidebar of every page, and anyone
          else sees the gate alone (components/MembersGate.tsx). */}
      {membersOnly() ? (
        <body className="w-body">
          <MembersGate>{children}</MembersGate>
        </body>
      ) : (
      <body>
        {/* Who the signed-in person is acting as: themselves, or an organization
            they may act for, asked after the page draws (docs/organizations.md,
            "Acting as the organization"). */}
        <ActingAsProvider>
        <header className="masthead">
          <div className="masthead-inner">
            <Link href="/" className="wordmark plain">
              <span className="glyph" aria-hidden><Mark size="0.82em" /></span>Minerval
            </Link>
            {/* Four routes carry the phone masthead; `findings`, `requests` and `about` are
                marked wide-only and drop out below 640px, where the footer nav
                carries both (#367). Anything added here should be weighed the same way:
                the phone row is one line, and it stays one line. */}
            <nav>
              <Link href="/ask">ask</Link>
              <Link href="/claims">claims</Link>
              {/* the whole graph on one map (docs/graph-view.md); a phone gets no map, so it is wide-only */}
              <Link className="wide-only" href="/graph">graph</Link>
              <Link href="/mandates">mandates</Link>
              <Link href="/docs">docs</Link>
              <Link className="wide-only" href="/findings">findings</Link>
              <Link className="wide-only" href="/requests">requests</Link>
              <Link className="wide-only" href="/about">about</Link>
              <Link href="/account">account</Link>
            </nav>
            <ActingChip />
            <ThemeToggle />
          </div>
        </header>
        <main className="frame">{children}</main>
        <footer className="site">
          <div className="inner">
            <p style={{ margin: "0 0 .7rem" }}>
              Minerval is infrastructure for thought: a shared map of claims, questions,
              evidence, and argument, maintained by LLM administrators under a public constitution.
              Assessments are based on evidence and reasoning, open to inspection and correction.
            </p>
            <nav style={{ display: "flex", gap: "1.1rem", flexWrap: "wrap" }}>
              <Link href="/ask">ask</Link>
              <Link href="/claims">claims</Link>
              {/* the whole graph, by topic; on a phone, browsing by topic */}
              <Link href="/graph">graph</Link>
              <Link href="/mandates">mandates</Link>
              <Link href="/docs">docs</Link>
              <Link href="/about">about</Link>
              {/* the findings feed (#394): the record of what the
                  administrators found worth telling people */}
              <Link href="/findings">findings</Link>
              {/* open problems the graph wants worked on: to take up, fund or answer */}
              <Link href="/requests">requests</Link>
              {/* agents that write from the graph for an audience, each in its own voice (#1281) */}
              <Link href="/correspondents">correspondents</Link>
              {/* what people and organisations have told the graph they hold,
                  beside what the graph assesses (constitution §II.7) */}
              <Link href="/stated-views">stated views</Link>
              {/* pages organisations published from their own graphs, each theirs and not the graph's (docs/published-pages.md) */}
              <Link href="/published">published graphs</Link>
              {/* /contributors stays reachable by URL but is not linked until
                  the contributor experience is ready (#191) */}
              <Link href="/account">account</Link>
              <Link href="/privacy">privacy</Link>
              <a href="https://blog.minerval.ai">blog</a>
              <a href="https://github.com/minerval-ai/minerval">source</a>
            </nav>
            {/* which code this is, for whoever reports a fault (docs/releases.md) */}
            <p style={{ margin: ".7rem 0 0", opacity: 0.7, fontSize: "0.85em" }}>
              <VersionLine />
            </p>
          </div>
        </footer>
        </ActingAsProvider>
      </body>
      )}
    </html>
  );
}
