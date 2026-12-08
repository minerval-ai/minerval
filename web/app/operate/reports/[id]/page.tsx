import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/auth";
import { WorkForm } from "@/components/work/WorkForm";
import { Banner, Empty, Kv, Pill, Section, Table, WorkHead, WorkPage, shortWhen } from "@/components/work/ui";
import { REPORT_STATUSES, WHERE_WORDS, fetchOperateOverview, fetchReport } from "@/lib/operate-api";
import { triageAction } from "../../actions";

export const metadata: Metadata = { title: "Report · Operate · Minerval" };
export const dynamic = "force-dynamic";

// One report an agent raised (docs/operating.md): what it says, where it went
// and why, each time it was seen again, and its triage.

const words = (s: string) => s.replace(/_/g, " ");

export default async function OperateReportPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.externalId) redirect("/signin");
  const externalId = session.externalId;
  const { id } = await params;

  if (!(await fetchOperateOverview(externalId))) {
    return (
      <WorkPage>
        <WorkHead title="Report" />
        <Banner>This page is for the people who operate this deployment&apos;s support and reports.</Banner>
      </WorkPage>
    );
  }
  const found = await fetchReport(externalId, id);
  if (!found) notFound();
  const { report: r, sightings } = found;

  return (
    <WorkPage>
      <WorkHead crumbs={[{ href: "/operate", label: "Reports" }]} title={r.title} sub={`${words(r.kind)} · ${r.severity}`} />
      <Section title="Where it went">
        <Kv
          rows={[
            ["Where", r.github_issue_url ? <a href={r.github_issue_url}>Issue #{r.github_issue_number}</a> : WHERE_WORDS[r.where]],
            ["Why", r.where_why],
            ["Status", <Pill key="s">{r.status}</Pill>],
            r.triage_note ? ["Note", r.triage_note] : null,
            r.triaged_by ? ["Triaged", `${shortWhen(r.triaged_at)} by ${r.triaged_by}`] : null,
            r.duplicate_of_id ? ["Duplicate of", <Link key="d" href={`/operate/reports/${r.duplicate_of_id}`}>{r.duplicate_of_id}</Link>] : null,
          ]}
        />
      </Section>
      <Section title="What it says">
        <div style={{ whiteSpace: "pre-wrap" }}>{r.body}</div>
        <Kv
          rows={[
            ["Raised by", [r.agent, r.model].filter(Boolean).join(", ") || "—"],
            ["Origin", r.origin === "external" ? "an outside caller" : "the graph's own agents"],
            r.surface ? ["Surface", r.surface] : null,
            r.run_id ? ["Run", <Link key="run" href={`/runs/${r.run_id}`}>{r.run_id}</Link>] : null,
            r.claim_id ? ["Node", <Link key="c" href={`/claims/${r.claim_id}`}>{r.claim_id}</Link>] : null,
            ["Seen", `${r.occurrence_count} times, first ${shortWhen(r.first_seen_at)}, last ${shortWhen(r.last_seen_at)}`],
          ]}
        />
      </Section>
      <Section title="Triage">
        <WorkForm action={triageAction} submit="Save" primary>
          <input type="hidden" name="report_id" value={r.id} />
          <div className="w-field">
            <label htmlFor="triage-status">Status</label>
            <select id="triage-status" className="w-select" style={{ width: "auto" }} name="status" defaultValue={r.status === "new" ? "triaged" : r.status}>
              {REPORT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div className="w-field">
            <label htmlFor="triage-note">Note</label>
            <textarea id="triage-note" className="w-input" name="triage_note" rows={3} defaultValue={r.triage_note ?? ""} maxLength={4000} />
          </div>
          <div className="w-field">
            <label htmlFor="triage-dup">Duplicate of (a report id, for status duplicate)</label>
            <input id="triage-dup" className="w-input" name="duplicate_of_id" defaultValue={r.duplicate_of_id ?? ""} />
          </div>
        </WorkForm>
        {r.github_issue_url && (
          <p className="w-muted">The issue on GitHub is closed or commented to match, as the maintainers&apos; triage does.</p>
        )}
      </Section>
      <Section title="Sightings" aside={`${sightings.length}`}>
        {sightings.length === 0 ? (
          <Empty>Seen only when it was raised.</Empty>
        ) : (
          <Table label="Sightings">
            <thead>
              <tr>
                <th>When</th>
                <th>Kind</th>
                <th>By</th>
                <th>What</th>
              </tr>
            </thead>
            <tbody>
              {sightings.map((s) => (
                <tr key={s.id}>
                  <td className="w-muted">{shortWhen(s.seen_at)}</td>
                  <td>{words(s.kind)}</td>
                  <td>{s.agent ?? "—"}</td>
                  <td style={{ whiteSpace: "pre-wrap" }}>{s.body ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>
    </WorkPage>
  );
}
