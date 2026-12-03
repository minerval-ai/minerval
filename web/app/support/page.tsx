import type { Metadata } from "next";
import Link from "next/link";
import { Banner, Empty, Section, Table, WorkHead, WorkPage } from "@/components/work/ui";
import { fetchSupportRecord, type SupportRecordRow } from "@/lib/support-api";

export const metadata: Metadata = { title: "Support record · Minerval" };
export const dynamic = "force-dynamic";

// The public record of support (docs/support.md, "The public record"): how
// often the people who run the deployment acted on someone's account, by
// month and kind of act, and the owls those acts returned. No account and no
// supporter is named.

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, ""));

export default async function SupportRecordPage() {
  let rows: SupportRecordRow[] = [];
  let failed = false;
  try {
    rows = await fetchSupportRecord();
  } catch {
    failed = true;
  }
  const months = [...new Set(rows.map((r) => r.month))];
  return (
    <WorkPage>
      <WorkHead
        title="Support record"
        sub="What the people who support accounts did to them, by month, with no names"
        actions={<Link href="/account/help">Ask for help</Link>}
      />
      <p className="w-muted">
        Supporters help people with their accounts: they return owls a debit took in error, release work that is stuck,
        credit a purchase that was paid and not credited, revoke a leaked key, and hold an account that abuses the shared
        budget. They never change a judgment of the graph. Every act is written with a reason the account reads.
      </p>
      {failed ? (
        <Banner tone="bad">The record could not be read.</Banner>
      ) : months.length === 0 ? (
        <Empty>No support act has been recorded.</Empty>
      ) : (
        months.map((month) => {
          const of = rows.filter((r) => r.month === month);
          return (
            <Section key={month} title={month} aside={`${of.reduce((n, r) => n + r.count, 0)} acts`}>
              <Table label={`Support acts in ${month}`}>
                <thead>
                  <tr>
                    <th>Act</th>
                    <th className="w-num">Times</th>
                    <th className="w-num">Owls returned</th>
                  </tr>
                </thead>
                <tbody>
                  {of.map((r) => (
                    <tr key={r.act}>
                      <td>{r.what}</td>
                      <td className="w-num">{r.count}</td>
                      <td className="w-num">{r.owls > 0 ? fmt(r.owls) : ""}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Section>
          );
        })
      )}
    </WorkPage>
  );
}
