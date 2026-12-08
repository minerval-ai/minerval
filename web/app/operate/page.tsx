import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { WorkForm } from "@/components/work/WorkForm";
import { Banner, Empty, Pill, Section, Seg, Stat, Stats, Table, Tabs, WorkHead, WorkPage, plural, shortWhen } from "@/components/work/ui";
import {
  WHERE_WORDS,
  fetchOperateOverview,
  listCorrections,
  listReports,
  listSupporterGrants,
  type OperateOverview,
  type OperatorReport,
  type ReportShow,
} from "@/lib/operate-api";
import { grantSupportAction, removeSupportAction } from "./actions";

export const metadata: Metadata = { title: "Operate · Minerval" };
export const dynamic = "force-dynamic";

// Operating the deployment's support and reports (docs/operating.md). For a
// holder of the permission to operate, which only the operator key grants:
// the reports agents raised, those the public tracker never got first, and
// who supports accounts. Everyone else is told the page is not theirs.

type Params = { tab?: string; show?: string; status?: string; kind?: string; severity?: string; page?: string };

const words = (s: string) => s.replace(/_/g, " ");

const SEVERITY_TONE = { blocking: "bad", degraded: "warn", annoyance: "neu", idea: "info" } as const;
const STATUS_TONE = { new: "warn", triaged: "info", duplicate: "neu", actioned: "ok", wontfix: "neu", withdrawn: "neu" } as const;

export default async function OperatePage({ searchParams }: { searchParams: Promise<Params> }) {
  const session = await auth();
  if (!session?.externalId) redirect("/signin");
  const externalId = session.externalId;
  const params = await searchParams;

  const overview = await fetchOperateOverview(externalId);
  if (!overview) {
    return (
      <WorkPage>
        <WorkHead title="Operate" />
        <Banner>
          This page is for the people who operate this deployment&apos;s support and reports, and you do not hold that
          permission. On the public graph only the operator key grants it; on a members-only deployment its administrators
          do too.
        </Banner>
      </WorkPage>
    );
  }

  const tab = params.tab === "supporters" ? "supporters" : "reports";
  const offGithubNew = overview.reports.filter((r) => r.where !== "on_github").reduce((n, r) => n + r.new, 0);

  return (
    <WorkPage wide>
      <WorkHead
        title="Operate"
        sub="Reports agents raised about the machinery, and who supports accounts here"
        actions={<Link href="/support/desk">Support desk</Link>}
      />
      <Tabs
        current={tab}
        tabs={[
          { key: "reports", label: "Reports", href: "/operate", count: offGithubNew },
          { key: "supporters", label: "Supporters", href: "/operate?tab=supporters", count: overview.supporters },
        ]}
      />
      {tab === "reports" ? (
        <Reports externalId={externalId} overview={overview} params={params} />
      ) : (
        <Supporters externalId={externalId} />
      )}
    </WorkPage>
  );
}

async function Reports({ externalId, overview, params }: { externalId: string; overview: OperateOverview; params: Params }) {
  const show: ReportShow = params.show === "on_github" || params.show === "all" ? params.show : "off_github";
  const status = params.status === "any" ? undefined : (params.status ?? "new");
  const page = Math.max(0, Number(params.page) || 0);
  const reports = await listReports(externalId, {
    show,
    status,
    kind: params.kind || undefined,
    severity: params.severity || undefined,
    offset: page * 50,
  });

  const href = (change: Partial<Params>) => {
    const q = new URLSearchParams();
    const next = { show, status: params.status, kind: params.kind, severity: params.severity, ...change };
    for (const [k, v] of Object.entries(next)) if (v && !(k === "show" && v === "off_github")) q.set(k, v);
    const s = q.toString();
    return s ? `/operate?${s}` : "/operate";
  };

  const byWhere = new Map(overview.reports.map((r) => [r.where, r]));
  const offGithub = overview.reports.filter((r) => r.where !== "on_github");

  return (
    <>
      <Stats>
        <Stat
          k="Kept here"
          v={offGithub.reduce((n, r) => n + r.total, 0)}
          s={`${offGithub.reduce((n, r) => n + r.new, 0)} new`}
        />
        <Stat k="On GitHub" v={byWhere.get("on_github")?.total ?? 0} s={`${byWhere.get("on_github")?.new ?? 0} new`} />
        {offGithub
          .filter((r) => r.total > 0)
          .map((r) => (
            <Stat key={r.where} k={WHERE_WORDS[r.where]} v={r.total} s={`${r.new} new`} />
          ))}
      </Stats>
      <Section
        title="Reports"
        aside="most recently seen first"
        actions={
          <>
            <Seg
              current={show}
              options={[
                { key: "off_github", label: "Kept here", href: href({ show: "off_github", page: undefined }) },
                { key: "on_github", label: "On GitHub", href: href({ show: "on_github", page: undefined }) },
                { key: "all", label: "All", href: href({ show: "all", page: undefined }) },
              ]}
            />
            <Seg
              current={status ?? "any"}
              options={[
                { key: "new", label: "New", href: href({ status: undefined, page: undefined }) },
                { key: "triaged", label: "Triaged", href: href({ status: "triaged", page: undefined }) },
                { key: "actioned", label: "Actioned", href: href({ status: "actioned", page: undefined }) },
                { key: "any", label: "Any", href: href({ status: "any", page: undefined }) },
              ]}
            />
          </>
        }
      >
        <form className="w-toolbar" action="/operate" method="get">
          {show !== "off_github" && <input type="hidden" name="show" value={show} />}
          {params.status && <input type="hidden" name="status" value={params.status} />}
          <select className="w-select" name="kind" defaultValue={params.kind ?? ""} aria-label="Kind" style={{ width: "auto" }}>
            <option value="">Any kind</option>
            <option value="system_failure">System failure</option>
            <option value="tool_gap">Tool gap</option>
            <option value="improvement">Improvement</option>
          </select>
          <select
            className="w-select"
            name="severity"
            defaultValue={params.severity ?? ""}
            aria-label="Severity"
            style={{ width: "auto" }}
          >
            <option value="">Any severity</option>
            <option value="blocking">Blocking</option>
            <option value="degraded">Degraded</option>
            <option value="annoyance">Annoyance</option>
            <option value="idea">Idea</option>
          </select>
          <button className="w-btn w-sm" type="submit">
            Filter
          </button>
        </form>
        {reports.length === 0 ? (
          <Empty>No report matches.</Empty>
        ) : (
          <ReportTable reports={reports} />
        )}
        {(page > 0 || reports.length === 50) && (
          <div className="w-row" style={{ marginTop: 12 }}>
            {page > 0 && <Link href={href({ page: page > 1 ? String(page - 1) : undefined })}>Newer</Link>}
            {reports.length === 50 && <Link href={href({ page: String(page + 1) })}>Older</Link>}
          </div>
        )}
      </Section>
    </>
  );
}

function ReportTable({ reports }: { reports: OperatorReport[] }) {
  return (
    <Table label="Reports">
      <thead>
        <tr>
          <th>Report</th>
          <th>Severity</th>
          <th>Status</th>
          <th>Where</th>
          <th>Seen</th>
          <th>Last seen</th>
        </tr>
      </thead>
      <tbody>
        {reports.map((r) => (
          <tr key={r.id}>
            <td>
              <Link href={`/operate/reports/${r.id}`}>{r.title}</Link>
              <div className="w-muted">
                {words(r.kind)}
                {r.agent ? ` · ${r.agent}` : ""}
                {r.origin === "external" ? " · outside caller" : ""}
              </div>
            </td>
            <td>
              <Pill tone={SEVERITY_TONE[r.severity]}>{r.severity}</Pill>
            </td>
            <td>
              <Pill tone={STATUS_TONE[r.status]}>{r.status}</Pill>
            </td>
            <td title={r.where_why}>
              {r.github_issue_url ? <a href={r.github_issue_url}>#{r.github_issue_number}</a> : WHERE_WORDS[r.where]}
            </td>
            <td>{plural(r.occurrence_count, "time")}</td>
            <td className="w-muted">{shortWhen(r.last_seen_at)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

async function Supporters({ externalId }: { externalId: string }) {
  const [grants, corrections] = await Promise.all([listSupporterGrants(externalId), listCorrections(externalId)]);
  const live = grants.filter((g) => !g.removed_at);
  const removed = grants.filter((g) => g.removed_at);

  return (
    <>
      <Section title="Who supports accounts" aside={plural(live.length, "person", "people")}>
        {live.length === 0 ? (
          <Empty>Nobody supports accounts here yet.</Empty>
        ) : (
          <Table label="Supporters">
            <thead>
              <tr>
                <th>Who</th>
                <th>Granted</th>
                <th>Acts, 30 days</th>
                <th>Owls returned, 30 days</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {live.map((g) => (
                <tr key={g.grant_id}>
                  <td>
                    {g.display_name}
                    <div className="w-muted">{g.external_id}</div>
                  </td>
                  <td className="w-muted">
                    {shortWhen(g.granted_at)} by {g.granted_by}
                  </td>
                  <td>
                    {g.acts_30d}
                    {g.agent_acts_30d > 0 && <span className="w-muted"> ({g.agent_acts_30d} by an agent)</span>}
                  </td>
                  <td>{g.owls_returned_30d}</td>
                  <td>
                    <WorkForm action={removeSupportAction} submit="Remove" danger inline>
                      <input type="hidden" name="grant_id" value={g.grant_id} />
                    </WorkForm>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section title="Grant support">
        <p className="w-muted">
          The person signs in here once first. Their acts on accounts name them, and the account reads each one with its
          reason (docs/support.md). The permission to operate is not granted here.
        </p>
        <WorkForm action={grantSupportAction} submit="Grant" primary inline>
          <input
            className="w-input"
            name="external_id"
            required
            placeholder="Sign-in identity: github:…, google:…, orcid:…"
            aria-label="Sign-in identity"
            style={{ maxWidth: 420 }}
          />
        </WorkForm>
      </Section>

      <Section title="The operator key's corrections" aside="above the supporters' ceilings, newest first">
        {corrections.length === 0 ? (
          <Empty>The operator key has made none.</Empty>
        ) : (
          <Table label="The operator key's corrections">
            <thead>
              <tr>
                <th>Account</th>
                <th>Owls</th>
                <th>Reason</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {corrections.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Link href={`/support/desk?account=${c.account_id}`}>{c.account_name}</Link>
                  </td>
                  <td>{c.owls}</td>
                  <td>{c.reason}</td>
                  <td className="w-muted">{shortWhen(c.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      {removed.length > 0 && (
        <Section title="Removed" aside={`${removed.length}`}>
          <Table label="Removed grants">
            <thead>
              <tr>
                <th>Who</th>
                <th>Granted</th>
                <th>Removed</th>
              </tr>
            </thead>
            <tbody>
              {removed.map((g) => (
                <tr key={g.grant_id}>
                  <td>{g.display_name}</td>
                  <td className="w-muted">
                    {shortWhen(g.granted_at)} by {g.granted_by}
                  </td>
                  <td className="w-muted">
                    {shortWhen(g.removed_at)} by {g.removed_by}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Section>
      )}
    </>
  );
}
