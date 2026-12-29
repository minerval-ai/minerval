import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { auth } from "@/auth";
import { WorkForm } from "@/components/work/WorkForm";
import {
  Banner,
  Empty,
  Kv,
  Pill,
  Section,
  Seg,
  Stat,
  Stats,
  Table,
  WorkHead,
  WorkPage,
  shortWhen,
} from "@/components/work/ui";
import { AccountApiError } from "@/lib/account-api";
import {
  HELP_SUBJECT_WORDS,
  fetchSupportAccount,
  fetchSupportCeilings,
  findSupportAccounts,
  listSupportQueue,
  type FoundAccount,
  type HelpRequest,
  type SupportCeilings,
} from "@/lib/support-api";
import { ActsTable } from "@/components/support/ActsTable";
import {
  correctBalanceAction,
  fulfilPurchaseAction,
  holdAction,
  liftHoldAction,
  releaseJobAction,
  releaseOrderAction,
  revokeAppAction,
  revokeKeyAction,
} from "./actions";

export const metadata: Metadata = { title: "Support · Minerval" };
export const dynamic = "force-dynamic";

// Supporting the people who use this deployment (docs/support.md). Built on
// the public graph and on a members-only deployment alike: whoever holds the
// permission to support accounts finds an account, reads the facts of its
// rows, and acts on it with a reason the account reads. Everyone else is told
// the page is not theirs. Nothing here changes a judgment of the graph.

type Params = { q?: string; account?: string; queue?: string; request?: string };

const MICRO = 1_000_000;
const owlsOf = (micro: number) => micro / MICRO;
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(n < 1 ? 4 : 2).replace(/0+$/, "").replace(/\.$/, ""));
const owlText = (micro: number) => `${fmt(owlsOf(micro))} owls`;
const words = (s: string) => s.replace(/_/g, " ");

export default async function SupportPage({ searchParams }: { searchParams: Promise<Params> }) {
  const session = await auth();
  if (!session?.externalId) redirect("/signin");
  const externalId = session.externalId;
  const params = await searchParams;

  const ceilings = await fetchSupportCeilings(externalId);
  if (!ceilings) {
    return (
      <WorkPage>
        <WorkHead title="Support" />
        <Banner>
          This page is for the people who support accounts here, and you do not hold that permission. If you need help
          with your own account, <Link href="/account/help">ask for it</Link>.
        </Banner>
      </WorkPage>
    );
  }

  const q = (params.q ?? "").trim();
  const accountId = params.account?.trim() || null;
  const helpRequestId = params.request?.trim() || undefined;
  const queueStatus = params.queue === "closed" ? "closed" : params.queue === "handed" ? "handed" : "open";

  return (
    <WorkPage wide>
      <WorkHead
        title="Support"
        sub={
          <>
            You may return up to {fmt(ceilings.act_max_owls)} owls in one correction, and {fmt(ceilings.left_today_owls)} more
            today (of {fmt(ceilings.day_max_owls)} in 24 hours)
          </>
        }
        actions={<Link href="/support">Public record</Link>}
      />
      <form className="w-toolbar" action="/support/desk" method="get" role="search">
        <input
          className="w-input"
          name="q"
          defaultValue={q}
          placeholder="Email, sign-in identity, account id, key prefix (epk_…) or name"
          aria-label="Find an account"
          style={{ maxWidth: 520 }}
        />
        <button className="w-btn" type="submit">
          Find
        </button>
      </form>
      {accountId ? (
        <AccountView externalId={externalId} accountId={accountId} helpRequestId={helpRequestId} ceilings={ceilings} />
      ) : q ? (
        <Found externalId={externalId} q={q} />
      ) : (
        <Queue externalId={externalId} status={queueStatus} />
      )}
    </WorkPage>
  );
}

// ---- finding ----

async function Found({ externalId, q }: { externalId: string; q: string }) {
  let accounts: FoundAccount[];
  try {
    accounts = await findSupportAccounts(externalId, q);
  } catch (err) {
    return <Banner tone="bad">{err instanceof AccountApiError ? err.message : "The search failed."}</Banner>;
  }
  return (
    <Section title="Accounts" aside={`${accounts.length} found`}>
      {accounts.length === 0 ? (
        <Empty>No account matches that.</Empty>
      ) : (
        <Table label="Accounts found">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Sign-in identity</th>
              <th>Matched by</th>
              <th>Since</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id}>
                <td>
                  <Link href={`/support/desk?account=${a.id}`}>{a.display_name}</Link>{" "}
                  {a.kind !== "person" && <Pill>{words(a.kind)}</Pill>}
                </td>
                <td>{a.email ?? "—"}</td>
                <td className="w-mono">{a.external_id ?? "—"}</td>
                <td className="w-muted">{words(a.matched_by)}</td>
                <td className="w-muted">{shortWhen(a.created_at)}</td>
                <td>{a.spending_held && <Pill tone="bad">held</Pill>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  );
}

// ---- the queue ----

async function Queue({ externalId, status }: { externalId: string; status: "open" | "handed" | "closed" }) {
  let requests: HelpRequest[];
  try {
    requests = await listSupportQueue(externalId, status);
  } catch (err) {
    return <Banner tone="bad">{err instanceof AccountApiError ? err.message : "The queue could not be read."}</Banner>;
  }
  return (
    <Section
      title="Requests for help"
      aside={status === "closed" ? "most recently closed first" : "oldest first"}
      actions={
        <Seg
          current={status}
          options={[
            { key: "open", label: "Open", href: "/support/desk" },
            { key: "handed", label: "Handed to a person", href: "/support/desk?queue=handed" },
            { key: "closed", label: "Closed", href: "/support/desk?queue=closed" },
          ]}
        />
      }
    >
      {requests.length === 0 ? (
        <Empty>
          {status === "open" ? "Nobody is waiting." : status === "handed" ? "Nothing is waiting for a person." : "No request has been closed."}
        </Empty>
      ) : (
        <Table label="Requests for help">
          <thead>
            <tr>
              <th>Who</th>
              <th>About</th>
              <th>Opened</th>
              <th>Last word</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {requests.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/support/desk?account=${r.account_id}${r.subject_kind ? `&request=${r.id}` : ""}`}>
                    {r.account_name}
                  </Link>
                </td>
                <td>
                  {r.subject ?? (r.subject_kind ? HELP_SUBJECT_WORDS[r.subject_kind] ?? words(r.subject_kind) : "Their account")}
                  {r.shares_content && (
                    <>
                      {" "}
                      <Pill tone="info" title="The person let a supporter read the conversation while the request is open">
                        shared
                      </Pill>
                    </>
                  )}
                  {r.handed_over_at && (
                    <>
                      {" "}
                      <Pill tone="warn" title={r.handover_note ?? undefined}>
                        for a person
                      </Pill>
                    </>
                  )}
                </td>
                <td className="w-muted">{shortWhen(r.opened_at)}</td>
                <td className="w-muted">
                  {r.last_message_at ? (
                    <>
                      {r.last_from_support ? "support" : "them"}, {shortWhen(r.last_message_at)}
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td>
                  <Link href={`/support/desk/requests/${r.id}`}>Thread</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  );
}

// ---- one account ----

/** The reason every act takes, and the request for help it answers, as hidden and visible fields. */
function ActFields({ accountId, helpRequestId, placeholder }: { accountId: string; helpRequestId?: string; placeholder?: string }) {
  return (
    <>
      <input type="hidden" name="account_id" value={accountId} />
      {helpRequestId && <input type="hidden" name="help_request_id" value={helpRequestId} />}
      <input
        className="w-input"
        name="reason"
        required
        maxLength={2000}
        placeholder={placeholder ?? "Reason, for the account to read"}
        aria-label="Reason"
        style={{ minWidth: 220 }}
      />
    </>
  );
}

async function AccountView({
  externalId,
  accountId,
  helpRequestId,
  ceilings,
}: {
  externalId: string;
  accountId: string;
  helpRequestId?: string;
  ceilings: SupportCeilings;
}) {
  let data: Awaited<ReturnType<typeof fetchSupportAccount>>;
  try {
    data = await fetchSupportAccount(externalId, accountId);
  } catch (err) {
    return <Banner tone="bad">{err instanceof AccountApiError ? err.message : "The account could not be read."}</Banner>;
  }
  const { account, ledger, purchases, work, credentials, contributions, acts, requests } = data;
  const request = helpRequestId ? requests.find((r) => r.id === helpRequestId) : undefined;
  const marked = request?.subject_id ?? null;
  const fields = (placeholder?: string) => <ActFields accountId={accountId} helpRequestId={helpRequestId} placeholder={placeholder} />;
  const mark = (id: string): { id: string; style?: React.CSSProperties } => ({
    id: `item-${id}`,
    style: id === marked ? { background: "var(--w-hl, rgba(255, 214, 0, 0.18))" } : undefined,
  });
  const openJobs = work.budget_jobs.filter((j) => j.status === "running" || j.status === "paused_budget");
  const openOrders = work.orders.filter((o) => o.status === "pending");

  return (
    <>
      <Section
        title={account.display_name}
        aside={
          <>
            {account.email ?? "no email"} · <span className="w-mono">{account.external_id ?? account.id}</span>
          </>
        }
        actions={<Link href="/support/desk">Back to the queue</Link>}
      >
        {account.spending_hold && (
          <Banner tone="warn">
            Held since {shortWhen(account.spending_hold.held_at)}: {account.spending_hold.reason ?? "no reason recorded"}. The
            account cannot spend or contribute.
          </Banner>
        )}
        {account.standing.is_suspended && (
          <Banner tone="bad">
            Suspended by the reputation process{account.standing.suspension_reason ? `: ${account.standing.suspension_reason}` : ""}.
            That is lifted by audit or arbitration, not here.
          </Banner>
        )}
        {request && (
          <Banner>
            Answering a request for help about {request.subject ?? "their account"}.{" "}
            <Link href={`/support/desk/requests/${request.id}`}>Open the thread</Link>. Acts below name it.
          </Banner>
        )}
        <Stats>
          <Stat k="Balance" v={owlText(account.owl_balance_micro_usd)} />
          <Stat k="Held in escrow" v={owlText(account.escrow_held_micro_usd)} s={`${openJobs.length} open jobs`} />
          <Stat k="Reputation" v={account.standing.reputation_score.toFixed(0)} s={words(account.standing.contribution_standing)} />
          <Stat k="Open requests" v={account.open_help_requests} />
        </Stats>
        <Kv
          rows={[
            ["Account id", <span className="w-mono" key="id">{account.id}</span>],
            ["Kind", words(account.kind)],
            ["Since", shortWhen(account.created_at)],
            ["Last active", shortWhen(account.last_active_at)],
            ["Contributions", `${account.standing.contributions_accepted} accepted, ${account.standing.contributions_rejected} rejected`],
            account.standing.bad_faith_flags > 0 && ["Bad-faith flags", account.standing.bad_faith_flags],
            account.organizations.length > 0 && [
              "Organizations",
              account.organizations.map((o) => `${o.display_name} (${o.role})`).join(", "),
            ],
          ]}
        />
        <div className="w-row" style={{ marginTop: 12 }}>
          {account.spending_hold ? (
            <WorkForm action={liftHoldAction} submit="Lift the hold" inline>
              {fields("Why the hold is lifted")}
            </WorkForm>
          ) : (
            <WorkForm action={holdAction} submit="Hold spending" danger inline>
              {fields("Why it is held, for the account to read")}
            </WorkForm>
          )}
        </div>
      </Section>

      {requests.length > 0 && (
        <Section title="Requests for help" aside={`${requests.length}`}>
          <Table label="This account's requests for help">
            <thead>
              <tr>
                <th>About</th>
                <th>Status</th>
                <th>Opened</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>
                    {r.subject_id ? (
                      <Link href={`/support/desk?account=${accountId}&request=${r.id}#item-${r.subject_id}`}>{r.subject}</Link>
                    ) : (
                      r.subject ?? "Their account"
                    )}
                  </td>
                  <td>
                    <Pill tone={r.status === "open" ? "warn" : "neu"}>{r.status}</Pill>
                  </td>
                  <td className="w-muted">{shortWhen(r.opened_at)}</td>
                  <td>
                    <Link href={`/support/desk/requests/${r.id}`}>Thread</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Section>
      )}

      <Section
        title="Owl ledger"
        aside={`${ledger.length} entries · a correction returns owls against one debit, at most what is still out on it and ${fmt(
          Math.min(ceilings.act_max_owls, ceilings.left_today_owls)
        )} now`}
      >
        {ledger.length === 0 ? (
          <Empty>No entries.</Empty>
        ) : (
          <Table label="Owl ledger">
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th className="w-num">Owls</th>
                <th>Still out</th>
                <th>Correct</th>
              </tr>
            </thead>
            <tbody>
              {ledger.map((e) => (
                <tr key={e.id} {...mark(e.id)}>
                  <td className="w-muted">{shortWhen(e.created_at)}</td>
                  <td>
                    {words(e.reason)}
                    {e.op && <span className="w-muted"> · {words(e.op)}</span>}
                    {e.job_id && <span className="w-muted"> · job {e.job_id.slice(0, 8)}</span>}
                    {e.claim_id && (
                      <>
                        {" "}
                        · <Link href={`/claims/${e.claim_id}`}>node</Link>
                      </>
                    )}
                  </td>
                  <td className="w-num">{fmt(owlsOf(e.amount_micro_usd))}</td>
                  <td className="w-muted">
                    {e.correctable_micro_usd != null ? owlText(e.correctable_micro_usd) : ""}
                  </td>
                  <td>
                    {e.correctable_micro_usd != null && e.correctable_micro_usd > 0 && (
                      <WorkForm action={correctBalanceAction} submit="Return" inline>
                        <input type="hidden" name="entry_id" value={e.id} />
                        <input
                          className="w-input"
                          name="owls"
                          type="number"
                          min="0.000001"
                          step="any"
                          max={owlsOf(e.correctable_micro_usd)}
                          required
                          aria-label="Owls to return"
                          style={{ width: 90 }}
                        />
                        {fields()}
                      </WorkForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section title="Purchases" aside="each Checkout Session started, and whether the ledger credited it">
        {purchases.length === 0 ? (
          <Empty>No purchases.</Empty>
        ) : (
          <Table label="Purchases">
            <thead>
              <tr>
                <th>Started</th>
                <th>Session</th>
                <th className="w-num">Owls</th>
                <th>Price</th>
                <th>Credited</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {purchases.map((p, i) => (
                <tr key={p.session_id ?? p.ledger_entry_id ?? i} {...(p.session_id ? mark(p.session_id) : {})}>
                  <td className="w-muted">{shortWhen(p.started_at ?? p.credited_at)}</td>
                  <td className="w-mono">{p.session_id ? `${p.session_id.slice(0, 18)}…` : "—"}</td>
                  <td className="w-num">{fmt(p.owls)}</td>
                  <td>{p.price_cents != null ? `$${(p.price_cents / 100).toFixed(2)}` : "—"}</td>
                  <td>{p.credited ? <Pill tone="ok">{shortWhen(p.credited_at)}</Pill> : <Pill tone="warn">not credited</Pill>}</td>
                  <td>
                    {!p.credited && p.session_id && (
                      <WorkForm action={fulfilPurchaseAction} submit="Credit if paid" inline>
                        <input type="hidden" name="session_id" value={p.session_id} />
                        {fields()}
                      </WorkForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section title="Work" aside={`${openOrders.length} pending orders · ${openJobs.length} open jobs`}>
        {work.orders.length + work.budget_jobs.length + work.mandates.length + work.source_submissions.length === 0 ? (
          <Empty>No paid work.</Empty>
        ) : (
          <>
            {work.budget_jobs.length > 0 && (
              <Table label="Funded jobs">
                <thead>
                  <tr>
                    <th>Job</th>
                    <th>Status</th>
                    <th className="w-num">Budget</th>
                    <th className="w-num">Spent</th>
                    <th>Runs</th>
                    <th>Release</th>
                  </tr>
                </thead>
                <tbody>
                  {work.budget_jobs.map((j) => (
                    <tr key={j.id} {...mark(j.id)}>
                      <td>
                        {words(j.kind)} <span className="w-mono w-muted">{j.id.slice(0, 8)}</span>
                        {j.mandate_id && <span className="w-muted"> · backs a mandate</span>}
                      </td>
                      <td>
                        <Pill tone={j.status === "running" ? "info" : j.status === "paused_budget" ? "warn" : "neu"}>{words(j.status)}</Pill>
                      </td>
                      <td className="w-num">{fmt(owlsOf(j.budget_micro_usd))}</td>
                      <td className="w-num">{fmt(owlsOf(j.spent_micro_usd))}</td>
                      <td>
                        <RunLinks ids={j.run_ids} />
                      </td>
                      <td>
                        {(j.status === "running" || j.status === "paused_budget") && (
                          <WorkForm action={releaseJobAction} submit="Release" inline danger>
                            <input type="hidden" name="job_id" value={j.id} />
                            {fields()}
                          </WorkForm>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {work.orders.length > 0 && (
              <Table label="Assessment orders">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Status</th>
                    <th className="w-num">Price</th>
                    <th>Runs</th>
                    <th>Release</th>
                  </tr>
                </thead>
                <tbody>
                  {work.orders.map((o) => (
                    <tr key={o.id} {...mark(o.id)}>
                      <td>
                        <Link href={`/claims/${o.claim_id}`}>node</Link> <span className="w-mono w-muted">{o.id.slice(0, 8)}</span>
                        {!o.charged && <span className="w-muted"> · not charged</span>}
                      </td>
                      <td>
                        <Pill tone={o.status === "pending" ? "warn" : "neu"}>{words(o.status)}</Pill>
                      </td>
                      <td className="w-num">{fmt(owlsOf(o.price_micro_usd))}</td>
                      <td>
                        <RunLinks ids={o.run_ids} />
                      </td>
                      <td>
                        {o.status === "pending" && (
                          <WorkForm action={releaseOrderAction} submit="Release" inline danger>
                            <input type="hidden" name="order_id" value={o.id} />
                            {fields()}
                          </WorkForm>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            {work.mandates.length > 0 && (
              <Kv
                rows={work.mandates.map((m) => [
                  <span key={m.id} {...mark(m.id)}>
                    {m.name ?? "A mandate"}
                  </span>,
                  <>
                    {words(m.status)} · <Link href={`/mandates/${m.id}`}>open</Link>
                  </>,
                ])}
              />
            )}
            {work.source_submissions.length > 0 && (
              <p className="w-muted">
                {work.source_submissions.length} source submissions,{" "}
                {work.source_submissions.filter((s) => s.review_status === "pending").length} waiting.
              </p>
            )}
          </>
        )}
      </Section>

      <Section title="Keys and apps" aside="last use, and what each key's calls cost">
        {credentials.api_keys.length + credentials.oauth_grants.length === 0 ? (
          <Empty>No keys and no apps.</Empty>
        ) : (
          <Table label="Keys and apps">
            <thead>
              <tr>
                <th>Name</th>
                <th>Made</th>
                <th>Last used</th>
                <th className="w-num">Cost</th>
                <th>Revoke</th>
              </tr>
            </thead>
            <tbody>
              {credentials.api_keys.map((k) => (
                <tr key={k.id} {...mark(k.id)}>
                  <td>
                    {k.name} <span className="w-mono w-muted">{k.key_prefix}…</span>
                    {k.read_only && <span className="w-muted"> · {k.view_id ? "reads one view" : "only reads"}</span>}
                  </td>
                  <td className="w-muted">{shortWhen(k.created_at)}</td>
                  <td className="w-muted">{k.last_used_at ? shortWhen(k.last_used_at) : "never"}</td>
                  <td className="w-num">{fmt(owlsOf(k.cost_micro_usd))}</td>
                  <td>
                    {k.revoked_at ? (
                      <Pill>revoked {shortWhen(k.revoked_at)}</Pill>
                    ) : (
                      <WorkForm action={revokeKeyAction} submit="Revoke" inline danger>
                        <input type="hidden" name="key_id" value={k.id} />
                        {fields()}
                      </WorkForm>
                    )}
                  </td>
                </tr>
              ))}
              {credentials.oauth_grants.map((g) => (
                <tr key={g.grant_id}>
                  <td>
                    {g.client_name} <span className="w-muted">· app</span>
                  </td>
                  <td className="w-muted">{shortWhen(g.created_at)}</td>
                  <td className="w-muted">{g.last_used_at ? shortWhen(g.last_used_at) : "never"}</td>
                  <td className="w-num">—</td>
                  <td>
                    {g.revoked ? (
                      <Pill>revoked</Pill>
                    ) : (
                      <WorkForm action={revokeAppAction} submit="Revoke" inline danger>
                        <input type="hidden" name="grant_id" value={g.grant_id} />
                        {fields()}
                      </WorkForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section title="Contributions and appeals" aside="the decisions are the graph's; support does not change them">
        {contributions.contributions.length + contributions.appeals.length === 0 ? (
          <Empty>None.</Empty>
        ) : (
          <Table label="Contributions and appeals">
            <thead>
              <tr>
                <th>What</th>
                <th>Status</th>
                <th>Submitted</th>
              </tr>
            </thead>
            <tbody>
              {contributions.contributions.map((c) => (
                <tr key={c.id} {...mark(c.id)}>
                  <td>
                    <Link href={`/contributions/${c.id}`}>{words(c.contribution_type)}</Link>
                  </td>
                  <td>{words(c.decision ?? c.review_status)}</td>
                  <td className="w-muted">{shortWhen(c.submitted_at)}</td>
                </tr>
              ))}
              {contributions.appeals.map((a) => (
                <tr key={a.id} {...mark(a.id)}>
                  <td>Appeal of {a.contribution_id.slice(0, 8)}</td>
                  <td>{words(a.outcome ?? a.status)}</td>
                  <td className="w-muted">{shortWhen(a.submitted_at)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section title="What support has done here" aside="the account reads each of these, with its reason">
        <ActsTable acts={acts} />
      </Section>
    </>
  );
}

function RunLinks({ ids }: { ids: string[] }): ReactNode {
  if (ids.length === 0) return <span className="w-muted">—</span>;
  return (
    <>
      {ids.slice(0, 3).map((id, i) => (
        <span key={id}>
          {i > 0 && ", "}
          <Link href={`/runs/${id}`}>{id.slice(0, 8)}</Link>
        </span>
      ))}
      {ids.length > 3 && <span className="w-muted"> +{ids.length - 3}</span>}
    </>
  );
}
