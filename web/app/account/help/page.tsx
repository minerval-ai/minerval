import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { ActsTable } from "@/components/support/ActsTable";
import { WorkForm } from "@/components/work/WorkForm";
import { Banner, Empty, Pill, Section, Table, WorkHead, WorkPage, shortWhen } from "@/components/work/ui";
import { AccountApiError } from "@/lib/account-api";
import {
  HELP_CONTENT_KINDS,
  HELP_SUBJECT_WORDS,
  listMyHelpRequests,
  listMySupportActs,
  type HelpRequest,
  type SupportAct,
} from "@/lib/support-api";
import { openHelpAction } from "./actions";

export const metadata: Metadata = { title: "Help · Minerval" };
export const dynamic = "force-dynamic";

// Asking the people who run the deployment for help with your account, and
// what they have done to it (docs/support.md). A link from an item of the
// account (an owl entry, a job, a key) arrives with `?about=<kind>&id=<id>`,
// so the request names it; the API checks the item is the person's own.

const OPEN_MAX = 5;

type Params = { about?: string; id?: string };

export default async function HelpPage({ searchParams }: { searchParams: Promise<Params> }) {
  const session = await auth();
  if (!session?.externalId) redirect("/signin");
  const externalId = session.externalId;
  const params = await searchParams;
  const about = params.about && HELP_SUBJECT_WORDS[params.about] ? params.about : null;
  const aboutId = about ? (params.id ?? "").trim() : "";

  let requests: HelpRequest[] = [];
  let acts: SupportAct[] = [];
  let failed: string | null = null;
  try {
    [requests, acts] = await Promise.all([listMyHelpRequests(externalId), listMySupportActs(externalId)]);
  } catch (err) {
    failed = err instanceof AccountApiError ? err.message : "Your requests could not be read.";
  }
  const open = requests.filter((r) => r.status === "open");

  return (
    <WorkPage>
      <WorkHead
        title="Help"
        crumbs={[{ href: "/account", label: "Account" }]}
        sub="Ask the people who run this deployment about your account: owls, purchases, work, keys"
        actions={<Link href="/support">What support has done, publicly</Link>}
      />
      {failed && <Banner tone="bad">{failed}</Banner>}

      <Section title="Ask for help" aside={`${open.length} of ${OPEN_MAX} requests open`}>
        <p className="w-muted">
          A supporter reads your account&rsquo;s facts (balance, ledger, purchases, jobs, keys) but not what you wrote
          to the Assistant or a Grantmaker, unless you let them below. They cannot change a judgment of the graph: to
          dispute one, appeal or contribute. You can have {OPEN_MAX} requests open at once, since each asks for a
          person&rsquo;s time.
        </p>
        {open.length >= OPEN_MAX ? (
          <Banner tone="warn">You have {OPEN_MAX} requests open. Close one, or add to it, to ask about something else.</Banner>
        ) : (
          <WorkForm action={openHelpAction} submit="Ask" primary>
            {about ? (
              <>
                <input type="hidden" name="subject_kind" value={about} />
                <input type="hidden" name="subject_id" value={aboutId} />
                <p>
                  About: <strong>{HELP_SUBJECT_WORDS[about]}</strong> <span className="w-mono w-muted">{aboutId}</span>{" "}
                  <Link href="/account/help">ask about something else</Link>
                </p>
              </>
            ) : (
              <div className="w-field">
                <label htmlFor="help-kind">About</label>
                <select id="help-kind" className="w-select" name="subject_kind" defaultValue="" style={{ width: "auto" }}>
                  <option value="">My account in general</option>
                  {Object.entries(HELP_SUBJECT_WORDS).map(([k, w]) => (
                    <option key={k} value={k}>
                      {w}
                    </option>
                  ))}
                </select>
                <input
                  className="w-input"
                  name="subject_id"
                  placeholder="Its id, from your account page"
                  aria-label="The item's id"
                  style={{ marginTop: 6 }}
                />
              </div>
            )}
            <div className="w-field">
              <label htmlFor="help-message">What went wrong</label>
              <textarea id="help-message" className="w-input" name="message" required maxLength={4000} rows={5} />
            </div>
            {(!about || HELP_CONTENT_KINDS.has(about)) && (
              <label className="w-check">
                <input type="checkbox" name="share_content" />
                If this is about a conversation, a supporter may read it while this request is open. You will see each
                time they do.
              </label>
            )}
          </WorkForm>
        )}
      </Section>

      <Section title="Your requests" aside={`${requests.length}`}>
        {requests.length === 0 ? (
          <Empty>You have not asked for help.</Empty>
        ) : (
          <Table label="Your requests for help">
            <thead>
              <tr>
                <th>About</th>
                <th>Status</th>
                <th>Opened</th>
                <th>Last word</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/account/help/${r.id}`}>{r.subject ?? "Your account"}</Link>
                  </td>
                  <td>
                    <Pill tone={r.status === "open" ? "warn" : "neu"}>{r.status}</Pill>
                  </td>
                  <td className="w-muted">{shortWhen(r.opened_at)}</td>
                  <td className="w-muted">
                    {r.last_message_at ? `${r.last_from_support ? "support" : "you"}, ${shortWhen(r.last_message_at)}` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section title="What support has done to your account" aside="every act, with its reason">
        <ActsTable acts={acts} />
      </Section>
    </WorkPage>
  );
}
