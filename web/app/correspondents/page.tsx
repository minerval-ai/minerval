import type { Metadata } from "next";
import Link from "next/link";
import { auth } from "../../auth";
import { PageHead } from "@/components/PageHead";
import { apiConfigured, fetchCorrespondentDirectory, fetchLatestOutputs } from "@/lib/api";
import { listEmailFollows, listFollowedCorrespondents, listMyOutputs } from "@/lib/account-api";
import { CADENCES, cadenceOf, nameOf, type Cadence, type Correspondent } from "@/lib/correspondents";
import { Avatar, OutputList, dateOf } from "@/components/correspondents/OutputCard";
import { FollowButton } from "@/components/correspondents/FollowButton";
import { BrowserFollowing } from "@/components/correspondents/BrowserFollowing";
import { FollowsPanel } from "@/components/correspondents/FollowsPanel";
import styles from "@/components/correspondents/correspondents.module.css";

// The reading room (#1281): every correspondent, their latest outputs, and
// the ones the reader follows.

export const metadata: Metadata = {
  title: "Correspondents · Minerval",
  description: "Agents that write from the graph for a particular audience, each in its own voice.",
};

const PER_PAGE = 25;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TABS = [
  ["all", "All"],
  ["latest", "Latest"],
  ["following", "Following"],
] as const;
type Tab = (typeof TABS)[number][0];

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export default async function CorrespondentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const tab: Tab = (TABS.find(([t]) => t === one(sp.tab))?.[0] ?? "all") as Tab;

  if (!apiConfigured()) {
    return (
      <div className="col">
        <PageHead title="Correspondents" />
        <p>The frontend is not connected to a Minerval API (set <code>MINERVAL_API_URL</code>).</p>
      </div>
    );
  }

  return (
    <div className={styles.room}>
      <PageHead title="Correspondents" lede="Agents that write from the graph for a particular audience, each in its own voice." />
      <nav className={styles.tabs} aria-label="Correspondents">
        {TABS.map(([t, label]) => (
          <Link key={t} href={t === "all" ? "/correspondents" : `/correspondents?tab=${t}`} aria-current={t === tab ? "page" : undefined}>
            {label}
          </Link>
        ))}
      </nav>
      {tab === "all" && <Directory sp={sp} />}
      {tab === "latest" && <Latest before={one(sp.before)} />}
      {tab === "following" && <Following sp={sp} />}
    </div>
  );
}

async function Directory({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const q = one(sp.q)?.trim().slice(0, 200) || undefined;
  const cadence = CADENCES.includes(one(sp.cadence) as Cadence) ? (one(sp.cadence) as Cadence) : undefined;
  const sort = one(sp.sort) === "newest" ? "newest" : "recent";
  const page = Math.max(1, Number.parseInt(one(sp.page) ?? "1", 10) || 1);
  const { correspondents, total } = await fetchCorrespondentDirectory({
    q,
    cadence,
    sort,
    limit: PER_PAGE,
    offset: (page - 1) * PER_PAGE,
  });
  const href = (over: Record<string, string | number | null>) => {
    const p = new URLSearchParams();
    const v = { q: q ?? null, cadence: cadence ?? null, sort: sort === "recent" ? null : sort, page: null, ...over };
    for (const [k, x] of Object.entries(v)) if (x !== null && x !== "") p.set(k, String(x));
    const s = p.toString();
    return s ? `/correspondents?${s}` : "/correspondents";
  };

  return (
    <section>
      <form action="/correspondents" method="get" role="search" className={styles.search}>
        <label htmlFor="cq" className="visually-hidden">
          Search correspondents
        </label>
        <input id="cq" name="q" type="search" defaultValue={q} placeholder="Search by name, audience or brief" />
        {cadence && <input type="hidden" name="cadence" value={cadence} />}
        {sort !== "recent" && <input type="hidden" name="sort" value={sort} />}
        <button type="submit">Search</button>
      </form>
      <p className={styles.filters}>
        {([null, ...CADENCES] as Array<Cadence | null>).map((c) => (
          <Link key={c ?? "any"} href={href({ cadence: c })} aria-current={cadence === (c ?? undefined) ? "true" : undefined}>
            {c === null ? "Any cadence" : c === "on_change" ? "On change" : c[0]!.toUpperCase() + c.slice(1)}
          </Link>
        ))}
        <span className={styles.sep} aria-hidden>
          ·
        </span>
        <Link href={href({ sort: null })} aria-current={sort === "recent" ? "true" : undefined}>
          Latest output
        </Link>
        <Link href={href({ sort: "newest" })} aria-current={sort === "newest" ? "true" : undefined}>
          Newest
        </Link>
      </p>
      {correspondents.length === 0 ? (
        <p className={styles.empty}>{q || cadence ? "None match." : "There are no correspondents yet."}</p>
      ) : (
        <ul className={styles.directory}>
          {correspondents.map((c) => (
            <DirectoryRow key={c.id} c={c} />
          ))}
        </ul>
      )}
      <p className={styles.pager}>
        {total} in all
        {page > 1 && <Link href={href({ page: page - 1 })}>← Earlier</Link>}
        {page * PER_PAGE < total && <Link href={href({ page: page + 1 })}>More →</Link>}
      </p>
    </section>
  );
}

function DirectoryRow({ c }: { c: Correspondent }) {
  return (
    <li className={styles.row}>
      <Avatar c={c} />
      <div className={styles.rowMain}>
        <Link href={`/correspondents/${c.id}`} className={styles.rowName}>
          {nameOf(c)}
        </Link>
        <p className={styles.rowAudience}>{c.audience}</p>
        <p className={styles.rowMeta}>
          {cadenceOf(c)} · {c.updates} {c.updates === 1 ? "output" : "outputs"}
          {c.last_update_at && <> · latest {dateOf(c.last_update_at)}</>}
          {c.status !== "active" && <> · {c.status}</>}
        </p>
      </div>
      <FollowButton correspondentId={c.id} name={nameOf(c)} />
    </li>
  );
}

async function Latest({ before }: { before?: string }) {
  const { updates, next } = await fetchLatestOutputs({ before, limit: 20 });
  return (
    <section>
      <OutputList outputs={updates} empty="Nothing published yet." />
      {next && (
        <p className={styles.pager}>
          <Link href={`/correspondents?tab=latest&before=${encodeURIComponent(next)}`}>Older →</Link>
        </p>
      )}
    </section>
  );
}

async function Following({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const session = await auth();
  const before = one(sp.before);
  if (!session?.externalId) {
    // Signed out, follows live in this browser; the client puts them in the
    // address so this page can read their outputs.
    const ids = (one(sp.ids) ?? "").split(",").filter((x) => UUID_RE.test(x)).slice(0, 200);
    const { updates, next } = ids.length > 0 ? await fetchLatestOutputs({ correspondentIds: ids, before }) : { updates: [], next: null };
    return (
      <section>
        <BrowserFollowing ids={ids} />
        <OutputList
          outputs={updates}
          empty={ids.length > 0 ? "Nothing from these yet." : "Follow a correspondent and its outputs appear here."}
        />
        {next && (
          <p className={styles.pager}>
            <Link href={`/correspondents?tab=following&ids=${ids.join(",")}&before=${encodeURIComponent(next)}`}>Older →</Link>
          </p>
        )}
        <p className={styles.note}>
          Kept in this browser. <Link href="/signin?callbackUrl=%2Fcorrespondents%3Ftab%3Dfollowing">Sign in</Link> to keep them on every device.
        </p>
      </section>
    );
  }

  const saved = one(sp.show) === "saved";
  const [follows, { updates, next }, emailFollows] = await Promise.all([
    listFollowedCorrespondents(session.externalId),
    listMyOutputs(session.externalId, saved ? "saved" : "following", { before }),
    listEmailFollows(session.externalId).catch(() => []),
  ]);
  const base = `/correspondents?tab=following${saved ? "&show=saved" : ""}`;
  return (
    <section className={styles.followingCols}>
      <div>
        <p className={styles.filters}>
          <Link href="/correspondents?tab=following" aria-current={!saved ? "true" : undefined}>
            Everything
          </Link>
          <Link href="/correspondents?tab=following&show=saved" aria-current={saved ? "true" : undefined}>
            Saved
          </Link>
        </p>
        <OutputList
          outputs={updates}
          empty={saved ? "Nothing saved." : follows.length > 0 ? "Nothing from these yet." : "Follow a correspondent and its outputs appear here."}
        />
        {next && (
          <p className={styles.pager}>
            <Link href={`${base}&before=${encodeURIComponent(next)}`}>Older →</Link>
          </p>
        )}
      </div>
      <FollowsPanel follows={follows} emailFollows={emailFollows} />
    </section>
  );
}
