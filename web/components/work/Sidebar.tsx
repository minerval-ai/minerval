"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { pageOf, type WorkIcon, type WorkSignal } from "../../lib/work-sections";
import type { WorkCounts } from "../../lib/work-counts";
import { Mark } from "../../app/Mark";
import { Icon } from "./icons";
import { COUNTS_CHANGED } from "./counts-changed";

// The sidebar of a members-only deployment (components/work/Shell.tsx places
// it), and of a signed-in person on the public site where private graphs are
// made (components/work/GraphShell.tsx), which names its own home and where
// its counts are read. It marks the page being read from the address in the browser, because
// the shell is rendered once around every page; and it reads the counts
// beside its entries after the page has drawn (app/api/work/counts), so no
// page waits on them.

export interface SidebarSection {
  name: string | null;
  pages: Array<{ href: string; name: string; icon: WorkIcon; also?: string[]; signal?: WorkSignal }>;
}

interface SidebarProps {
  sections: SidebarSection[];
  person: string;
  role: string;
  initials: string;
  tools: React.ReactNode;
  /** A line of its own above the person, kept on a narrow screen: who they are acting as, on the public site. */
  notice?: React.ReactNode;
  /** Where the name at the top leads. */
  home?: string;
  /** The address the counts beside the entries are read from. */
  countsHref?: string;
}

export function Sidebar(props: SidebarProps) {
  // The address's query is known only in the browser on a page served from a cache, so there it is read after the page.
  return (
    <Suspense fallback={<SidebarAt {...props} at={null} />}>
      <SidebarHere {...props} />
    </Suspense>
  );
}

function SidebarHere(props: SidebarProps) {
  return <SidebarAt {...props} at={useSearchParams()?.get("at") ?? null} />;
}

function SidebarAt({
  sections,
  person,
  role,
  initials,
  tools,
  notice,
  home = "/inbox",
  countsHref = "/api/work/counts",
  at,
}: SidebarProps & { at: string | null }) {
  const path = usePathname() ?? "";
  const router = useRouter();
  const here = pageOf(sections, path, at);
  const [counts, setCounts] = useState<WorkCounts | null>(null);

  useEffect(() => {
    let live = true;
    // Only the latest read is shown, so an earlier one that answers late does not put back an old count.
    let latest = 0;
    const read = () => {
      const n = ++latest;
      fetch(countsHref, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((c) => live && n === latest && c && setCounts(c as WorkCounts))
        .catch(() => {});
    };
    read();
    // A decision made in a form leaves the page where it is, and changes the counts (counts-changed.ts).
    window.addEventListener(COUNTS_CHANGED, read);
    return () => {
      live = false;
      window.removeEventListener(COUNTS_CHANGED, read);
    };
    // Read again on each page: a decision made on one page changes the counts.
  }, [path, countsHref]);

  return (
    <nav className="w-side" aria-label="Workspace">
      <Link className="w-brand" href={home}>
        <Mark size={20} />
        <span className="w-brand-name">Minerval</span>
        {counts?.deployment && <span className="w-brand-dep" title={counts.deployment}>{counts.deployment}</span>}
      </Link>
      <form
        className="w-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          const q = new FormData(e.currentTarget).get("q");
          if (typeof q === "string" && q.trim()) router.push(`/graph?q=${encodeURIComponent(q.trim())}`);
        }}
      >
        <Icon name="search" size={14} />
        <input name="q" type="search" placeholder="Search the graph" aria-label="Search the graph" />
      </form>
      {sections.map((s) => (
        <div key={s.name ?? "first"} style={{ display: "contents" }}>
          {s.name && <div className="w-nav-h">{s.name}</div>}
          {s.pages.map((p) => (
            <Link
              key={p.href}
              className="w-nav-a"
              href={p.href}
              aria-current={p.href === here ? "page" : undefined}
            >
              <Icon name={p.icon} />
              {p.name}
              {p.signal && <Signal signal={p.signal} counts={counts} />}
            </Link>
          ))}
        </div>
      ))}
      <div className="w-notice">{notice}</div>
      <div className="w-me">
        <Link className="w-me-who" href="/account" title="Your account">
          <span className="w-avatar">{initials}</span>
          <span style={{ minWidth: 0 }}>
            <span className="w-me-name">{person}</span>
            <span className="w-me-role">{role}</span>
          </span>
        </Link>
        <div className="w-me-tools">{tools}</div>
      </div>
    </nav>
  );
}

function Signal({ signal, counts }: { signal: WorkSignal; counts: WorkCounts | null }) {
  if (!counts) return null;
  if (signal === "health" || signal === "connections" || signal === "public_graph" || signal === "mirror") {
    const state = counts[signal];
    if (!state || state === "ok") return null;
    const words = state === "bad" ? "Something has failed" : "Something needs attention";
    return <span className={`w-dot w-${state}`} title={words} aria-label={words} />;
  }
  const n = counts[signal];
  if (!n) return null;
  return <span className={signal === "inbox" ? "w-count w-hot" : "w-count"}>{n > 99 ? "99+" : n}</span>;
}
