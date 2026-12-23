import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { fetchGraphGate } from "@/lib/your-graph";
import { can, gateViewer } from "@/components/admin/access";
import { ViewStanding } from "@/components/artifact/ViewStanding";
import { WorkForm } from "@/components/work/WorkForm";
import {
  Banner,
  Boundary,
  ButtonLink,
  Card,
  Drawer,
  Empty,
  Kv,
  Lbl,
  Lock,
  Party,
  Pill,
  Section,
  Table,
  Tabs,
  Tip,
  WorkHead,
  WorkPage,
  plural,
  shortDay,
} from "@/components/work/ui";
import type { MandateListRow } from "@/lib/account-api";
import { fetchClaimTexts } from "@/lib/api";
import { fetchPolicy, fetchPolicyVersions, type Gate, type Gates, type GateSetting, type PolicyFull, type PolicySummary } from "@/lib/inside-api";
import { capital } from "@/lib/inside-words";
import { british } from "@/lib/outside-api";
import { addRuleAction, endRuleAction, gateSettingsAction, graphFundingAction, savePolicyVersionAction, tryRedactorAction } from "../actions";
import {
  flowShort,
  KIND_SHORT,
  MODES,
  SCOPE_SHORT,
  hoursShort,
  kindName,
  loadBoundaries,
  oldestHours,
  readableMandates,
  shortHash,
  waitingOn,
  type BoundaryRow,
} from "../boundaries";
import { PolicyEditor } from "./PolicyEditor";
import { TrialBench } from "./TrialBench";
import "../gates.css";

export const metadata: Metadata = { title: "Boundary · Minerval" };
export const dynamic = "force-dynamic";

// One boundary: its gate and its redaction policy (docs/the-gate.md). What
// waits at the gate, in counts; the rules that set how the gate treats each
// kind of thing, and the drawer that adds one; the policy the Redactor works
// under, edited as the next version by an administrator who reads the label
// the pages are written at; and what the gate as a whole is set to. A person
// sees the tabs of what they may see: the backlog only, the policy only, or
// all of it.

type Tab = "waiting" | "rules" | "proposed" | "payments" | "views" | "policy" | "try" | "settings";

export default async function BoundaryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    tab?: string;
    drawer?: string;
    policy?: string;
    version?: string;
    saved?: string;
  }>;
}) {
  const { id } = await params;
  const who = await gateViewer(`/gates/${id}`);
  if (!who) return null;
  const sp = await searchParams;
  const { rows, gates, backlog } = await loadBoundaries(who.externalId);
  const row = rows.find((r) => r.id === id);
  if (!row) notFound();
  const gate = row.gate;

  const available: Tab[] = [
    ...(row.backlog || gate ? (["waiting"] as const) : []),
    ...(gate ? (["rules"] as const) : []),
    // What a private graph has offered, and where each wording went.
    ...(gate?.graph_id ? (["proposed", "payments", "views"] as const) : []),
    ...(row.policy ? (["policy"] as const) : []),
    // Trying the Redactor runs it at the label the pages are written at, so it is for a gate's authority who reads that label.
    ...(gate && row.policy?.from_label ? (["try"] as const) : []),
    ...(gate ? (["settings"] as const) : []),
  ];
  const fallback: Tab = gate ? "rules" : row.backlog ? "waiting" : "policy";
  const tab: Tab = available.includes(sp.tab as Tab) ? (sp.tab as Tab) : fallback;
  const base = `/gates/${id}`;
  const maySet = !!gate && (gate.you_may_set.the_gate_as_a_whole || gate.you_may_set.for_parties.length > 0);
  const drawer = tab === "rules" && sp.drawer === "rule" && maySet;

  const lines = row.backlog?.waiting ?? [];
  const forPeople = waitingOn(lines, "people");

  // Names for what the rules point at, and the mandates a rule or the gate may be set to.
  const needsMandates = !!gate && (tab === "rules" || tab === "settings");
  const mandates = needsMandates ? await readableMandates(who.externalId) : [];
  const nodeIds =
    tab === "rules" && gate ? [...new Set(gate.settings.filter((s) => s.scope === "under" && s.scope_ref).map((s) => s.scope_ref!))] : [];
  const nodes = nodeIds.length > 0 ? await fetchClaimTexts(nodeIds).catch(() => new Map<string, string>()) : new Map<string, string>();

  return (
    <WorkPage wide>
      <WorkHead
        crumbs={[{ href: "/gates", label: "Boundaries" }]}
        title={
          <span className="w-gates-title">
            <Boundary from={row.from} to={row.to} words={row.words} />
          </span>
        }
        sub={[
          gate ? flowShort(gate) : null,
          row.backlog ? `${row.backlog.items_waiting} waiting` : null,
          lines.length > 0 ? `oldest ${hoursShort(oldestHours(lines))}` : null,
          row.policy ? `policy v${row.policy.version}` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
        actions={
          <>
            {forPeople > 0 && <ButtonLink href="/gate">{`Review ${forPeople}`}</ButtonLink>}
            {maySet && tab !== "policy" && tab !== "settings" && (
              <ButtonLink href={`${base}?tab=rules&drawer=rule`} primary icon="plus">
                Add rule
              </ButtonLink>
            )}
          </>
        }
      />

      {available.length > 1 && (
        <Tabs
          current={tab}
          tabs={available.map((t) => ({
            key: t,
            href: `${base}?tab=${t}`,
            label:
              t === "waiting" ? "Waiting" : t === "rules" ? "Rules" : t === "proposed" ? "Proposed" : t === "payments" ? "Payments" : t === "views" ? "Views" : t === "policy" ? `Policy v${row.policy!.version}` : t === "try" ? "Try the Redactor" : "Settings",
            count: t === "waiting" ? (row.backlog?.items_waiting ?? 0) : t === "rules" ? gate!.settings.length : t === "views" ? (gate!.views_released ?? 0) : undefined,
          }))}
        />
      )}

      {tab === "waiting" && <Waiting row={row} note={backlog?.note} />}
      {tab === "rules" && gate && gates && <Rules gate={gate} gates={gates} mandates={mandates} nodes={nodes} />}
      {tab === "proposed" && gate?.graph_id && <ProposedTab graphId={gate.graph_id} externalId={who.externalId} />}
      {tab === "payments" && gate?.graph_id && gates && <PaymentsTab gate={gate} gates={gates} graphId={gate.graph_id} externalId={who.externalId} />}
      {tab === "views" && gate?.graph_id && gates && <ViewsTab gate={gate} gates={gates} graphId={gate.graph_id} externalId={who.externalId} />}
      {tab === "policy" && (
        <PolicyTab row={row} administers={gate?.you_may_set.the_gate_as_a_whole ?? can(who, "administer")} externalId={who.externalId} asked={sp.policy} version={sp.version} saved={sp.saved === "1"} />
      )}
      {tab === "try" && gate && <TryTab row={row} administers={gate?.you_may_set.the_gate_as_a_whole ?? can(who, "administer")} externalId={who.externalId} />}
      {tab === "settings" && gate && gates && <Settings gate={gate} gates={gates} mandates={mandates} />}

      {drawer && gate && gates && (
        <Drawer title="Add rule" close={`${base}?tab=rules`}>
          <RuleForm gate={gate} gates={gates} mandates={mandates} from={row.from} />
        </Drawer>
      )}
    </WorkPage>
  );
}

// ---- waiting -------------------------------------------------------------

const PERSON_HOLDERS = ["person", "waiting_on_person"];

function Waiting({ row, note }: { row: BoundaryRow; note?: string }) {
  const lines = row.backlog?.waiting ?? [];
  return (
    <Section
      title="Waiting"
      aside={
        <>
          {note && <Tip>{note}</Tip>} {plural(row.backlog?.items_waiting ?? 0, "item")}
        </>
      }
    >
      {!row.gate && (
        <div className="w-help">
          {row.from ? "" : "From a label you do not read. "}You are shown how much waits and on whom, and nothing of what it says.
        </div>
      )}
      {lines.length === 0 ? (
        <Card>
          <Empty>Nothing waits at this boundary.</Empty>
        </Card>
      ) : (
        <Table label="Waiting">
          <thead>
            <tr>
              <th>Kind</th>
              <th>Waiting on</th>
              <th>Party</th>
              <th className="w-num">Items</th>
              <th className="w-num">Parts</th>
              <th className="w-num">Oldest</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              // Where the items behind a count can be seen: what waits on a person is decided under Review; a page's
              // way through the Redactor and Audit is on its release. The other kinds have no list of their own here.
              const where = !row.gate
                ? null
                : PERSON_HOLDERS.includes(l.waiting_on)
                  ? "/gate"
                  : l.kind === "page"
                    ? `/releases?boundary=${encodeURIComponent(`${row.from ?? "?"}→${row.to}`)}`
                    : null;
              return (
              <tr key={i}>
                <td title={capital(l.kind_in_words)}>{kindName(l.kind)}</td>
                <td>{where ? <Link href={where}>{capital(l.in_words)}</Link> : capital(l.in_words)}</td>
                <td>{l.party ? <Party name={l.party} /> : <span className="w-faint">—</span>}</td>
                <td className="w-num">{l.items}</td>
                <td className="w-num">{l.parts ?? <span className="w-faint">—</span>}</td>
                <td className="w-num">{hoursShort(l.oldest_waiting_hours)}</td>
              </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {row.gate && lines.length > 0 && (
        <div className="w-help" style={{ marginTop: 8 }}>
          Counts, as the other side is shown them. Each linked row leads to the items: what waits on a person is decided under Review, and a
          page on its way through the Redactor and Audit&apos;s check is listed on its release.
        </div>
      )}
    </Section>
  );
}

// ---- rules ---------------------------------------------------------------

function ModePill({ mode, modes }: { mode: string; modes?: Record<string, string> }) {
  const m = MODES[mode];
  return (
    <Pill tone={m?.tone ?? "neu"} title={modes?.[mode]}>
      {m?.label ?? capital(mode)}
    </Pill>
  );
}

function mayEnd(gate: Gate, s: GateSetting): boolean {
  return s.party ? gate.you_may_set.for_parties.some((p) => p.id === s.party!.id) : gate.you_may_set.the_gate_as_a_whole;
}

function Rules({ gate, gates, mandates, nodes }: { gate: Gate; gates: Gates; mandates: MandateListRow[]; nodes: Map<string, string> }) {
  const kinds = Object.keys(gate.starting_positions);
  const half = Math.ceil(kinds.length / 2);
  const tally = Object.entries(
    Object.values(gate.starting_positions).reduce<Record<string, number>>((t, m) => ({ ...t, [m]: (t[m] ?? 0) + 1 }), {})
  )
    .map(([m, n]) => `${n} ${MODES[m]?.label ?? m}`)
    .join(" · ");
  const ruleNumbers = (kind: string) => gate.settings.map((s, i) => (s.kind === kind ? i + 1 : 0)).filter((n) => n > 0);

  const positions = (part: string[]) => (
    <table className="w-t">
      <thead>
        <tr>
          <th>Kind</th>
          <th>Starting position</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {part.map((k) => {
          const ns = ruleNumbers(k);
          return (
            <tr key={k}>
              <td title={capital(gates.kinds[k] ?? k)}>{kindName(k, gates.kinds)}</td>
              <td>
                <ModePill mode={gate.starting_positions[k]} modes={gates.modes} />
              </td>
              <td className="w-faint w-small">{ns.length > 0 ? `rule ${ns.join(", ")}` : ""}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );

  if (gate.graph_id) return <GraphRules gate={gate} gates={gates} />;
  return (
    <>
      <TowardTheRedactor gate={gate} gates={gates} />
      <section className="w-card">
        <div className="w-card-h">
          <span className="w-row" style={{ gap: 6 }}>
            Starting positions <Tip>How the gate treats each kind of thing until a rule says otherwise. The same at every boundary.</Tip>
          </span>
          <span className="w-spacer w-muted w-small" style={{ fontWeight: 400 }}>
            {tally}
          </span>
        </div>
        <div className="w-gates-split">
          {positions(kinds.slice(0, half))}
          {positions(kinds.slice(half))}
        </div>
      </section>

      <Section
        title="Rules"
        aside={gate.settings.length === 0 ? "none: every kind at its starting position" : `${gate.settings.length} in force`}
        actions={
          <span className="w-muted w-small w-row" style={{ gap: 6 }}>
            <Tip>
              Precedence, in order: a rule for one party&apos;s material beats a boundary-wide one; the narrowest scope that covers an item
              wins (request, then a node and what is under it, then mandate, then the whole boundary); a rule for one kind beats one for
              Everything.
            </Tip>
            Party rules beat boundary-wide ones; narrower scope wins; a specific kind beats Everything.
          </span>
        }
      >
        {gate.settings.length > 0 && (
          <Table label="Rules">
            <thead>
              <tr>
                <th style={{ width: 28 }}>#</th>
                <th>For</th>
                <th>Scope</th>
                <th>Party</th>
                <th>Mode</th>
                <th>Timing</th>
                <th>Set by</th>
                <th className="w-act" />
              </tr>
            </thead>
            <tbody>
              {gate.settings.map((s, i) => (
                <tr key={s.setting_id}>
                  <td className="w-faint">{i + 1}</td>
                  <td title={s.kind === "*" ? "Every kind of thing" : capital(gates.kinds[s.kind] ?? s.kind)}>
                    {kindName(s.kind, gates.kinds)}
                  </td>
                  <td style={{ maxWidth: 320 }}>
                    <Scope setting={s} mandates={mandates} nodes={nodes} />
                  </td>
                  <td>{s.party ? <Party name={s.party.name} /> : <span className="w-muted">Any party</span>}</td>
                  <td>
                    <ModePill mode={s.mode} modes={gates.modes} />
                  </td>
                  <td>
                    {[(s.delay_hours ?? 0) > 0 && `Held ${s.delay_hours}h`, (s.batch_hours ?? 0) > 0 && `batched every ${s.batch_hours}h`]
                      .filter(Boolean)
                      .join(", ")
                      .replace(/^b/, "B") || <span className="w-faint">—</span>}
                  </td>
                  <td>
                    {s.set_by ? (
                      <span title={s.set_holding.length > 0 ? `holding ${s.set_holding.join(", ")}` : undefined}>{s.set_by}</span>
                    ) : s.made_from_consent_rule ? (
                      <span className="w-chip" title={capital(s.made_from_consent_rule)}>
                        Carried over
                      </span>
                    ) : (
                      <span className="w-muted">The deployment</span>
                    )}{" "}
                    <span className="w-faint">· {shortDay(s.set_at)}</span>
                  </td>
                  <td className="w-act">
                    {mayEnd(gate, s) && (
                      <WorkForm action={endRuleAction} submit="End rule" inline danger>
                        <input type="hidden" name="setting_id" value={s.setting_id} />
                      </WorkForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>
    </>
  );
}

/**
 * What a private graph has offered through its gate: who it proposes as,
 * what the Redactor's run costs and who pays, and where each wording went
 * on the other side (docs/private-graphs.md, "What leaves a graph").
 */
async function ProposedTab({ graphId, externalId }: { graphId: string; externalId: string }) {
  const graph = await fetchGraphGate(externalId, graphId).catch(() => null);
  if (!graph) return <Empty>What this graph has proposed could not be read just now. Try again in a moment.</Empty>;
  return (
    <>
      <Card>
        <div className="w-gates-kv">
          <Kv
            rows={[
              graph.acts_as && [
                "Proposes as",
                <span key="a">
                  <Link href={`/contributors/${graph.acts_as.contributor_id}`}>{graph.acts_as.name}</Link>, a name that says nothing of whose graph
                  it is
                </span>,
              ],
              ["The Redactor's run", `About ${graph.redactor_run_estimate_owls} owls for the wordings of one look, paid from the owner's balance. With too little there, they wait.`],
            ]}
          />
        </div>
      </Card>
      {graph.proposals.length > 0 && (
        <Table label="Each wording offered">
          <thead>
            <tr>
              <th>Wording</th>
              <th>Where it stands</th>
              <th>Offered</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {graph.proposals.slice(0, 200).map((p) => (
              <tr key={p.id}>
                <td style={{ maxWidth: 520 }}>
                  <Link href={`/claims/${p.became_node_id ?? p.node_id}`}>{p.text}</Link>
                </td>
                <td>{p.in_words}</td>
                <td className="w-faint">{shortDay(p.offered_at)}</td>
                <td>{p.contribution_id && <Link href={`/contributions/${p.contribution_id}`}>The proposal and its review</Link>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}

/** Where a payment stands, as its line says it. */
const PAYMENT_STANDS: Record<string, string> = { waiting: "Its words are at the gate", held: "Held at the gate", placed: "Paid", not_placed: "Not paid" };

/**
 * What a private graph's mandates pay for on the other side: whether they
 * may, how the graph is shown there, and each payment with where it stands
 * (docs/private-graphs.md, "Paying for work on the public graph").
 */
async function PaymentsTab({ gate, gates, graphId, externalId }: { gate: Gate; gates: Gates; graphId: string; externalId: string }) {
  const graph = await fetchGraphGate(externalId, graphId).catch(() => null);
  if (!graph) return <Empty>What this graph pays for could not be read just now. Try again in a moment.</Empty>;
  const there = graph.destination.in_words;
  const payments = graph.public_fundings ?? [];
  return (
    <>
      <Card title={`Paying for work on ${there}`}>
        <p className="w-help">
          Your graph&apos;s mandates can pay for assessments of nodes on {there}, put money behind mandates there, and start new ones. The work
          is done there and everyone reads its result. Which nodes and mandates your graph paid for is public. Why it did stays here.
        </p>
        {graph.you_administer ? (
          <WorkForm action={graphFundingAction} submit="Save" primary>
            <input type="hidden" name="graph_id" value={graphId} />
            <div className="w-options">
              <label className="w-option">
                <input type="checkbox" name="funds" defaultChecked={graph.funds_public_work} />
                <span style={{ fontSize: "inherit", color: "inherit" }}>
                  <b>Let this graph&apos;s mandates pay for work there</b>
                  <span>They decide what to pay for, within their own budgets, without asking you each time.</span>
                </span>
              </label>
              <label className="w-option">
                <input type="checkbox" name="named" defaultChecked={graph.named_as_funder} />
                <span style={{ fontSize: "inherit", color: "inherit" }}>
                  <b>Show whose graph it is</b>
                  <span>Left unticked, readers there see that a private graph paid, and not whose.</span>
                </span>
              </label>
            </div>
            <div className="w-field">
              <label htmlFor="g-stake">Your stake in the answers</label>
              <textarea id="g-stake" className="w-input" name="stake" rows={2} maxLength={500} defaultValue={graph.funder_stake ?? ""} />
              <span className="w-help">
                Any interest you have in how these questions come out, such as a product the answers bear on. It is shown with what your graph
                pays for, whether or not you are named. Left empty, none is shown.
              </span>
            </div>
          </WorkForm>
        ) : (
          <div className="w-gates-kv">
            <Kv
              rows={[
                ["Allowed", graph.funds_public_work ? "Yes" : "No"],
                ["Shown there", graph.named_as_funder ? "Under its owner's name" : "As a private graph"],
                ["Stake", graph.funder_stake || "None declared"],
              ]}
            />
          </div>
        )}
        <div className="w-help" style={{ marginTop: 10 }}>
          A brief, or a new mandate&apos;s title and objective, passes this gate before anything is paid.{" "}
          <ModePill mode={modeOfKind(gate, "payment_words")} modes={gates.modes} />{" "}
          <Link href={`/gates/${gate.gate_id}?tab=rules`}>Who decides</Link>
        </div>
      </Card>
      {payments.length > 0 && (
        <Table label="Each payment">
          <thead>
            <tr>
              <th>For</th>
              <th className="w-num">Owls</th>
              <th>Where it stands</th>
              <th>Why</th>
              <th>Made</th>
            </tr>
          </thead>
          <tbody>
            {payments.map((p) => (
              <tr key={p.id}>
                <td>
                  {p.kind === "node" ? (
                    <Link href={`/claims/${p.node_id}`}>An assessment of a node</Link>
                  ) : p.mandate_id ? (
                    <Link href={`/mandates/${p.mandate_id}`}>{p.title ?? "A mandate"}</Link>
                  ) : (
                    p.title ?? "A mandate"
                  )}
                </td>
                <td className="w-num">{p.owls}</td>
                <td title={p.note ?? undefined}>{PAYMENT_STANDS[p.state] ?? p.state}</td>
                <td style={{ maxWidth: 360 }}>{p.reason}</td>
                <td className="w-faint">{shortDay(p.made_at)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}

const VIEW_CHOICES = [
  ["person", "The Redactor, then you", "Each version waits until you have released it."],
  ["redactor", "The Redactor", "A version it leaves whole goes. One it removes a passage from or holds stays, until you release it."],
  ["open", "Nobody", "Each version goes as written once its Steward has judged it, and nothing reads it first."],
] as const;

/**
 * The views a private graph releases through this gate, and who decides
 * whether a version goes (docs/private-graphs.md, "A view released to
 * everyone"). A release is started and stopped on the view's own page.
 */
async function ViewsTab({ gate, gates, graphId, externalId }: { gate: Gate; gates: Gates; graphId: string; externalId: string }) {
  const graph = await fetchGraphGate(externalId, graphId).catch(() => null);
  if (!graph) return <Empty>The views this graph releases could not be read just now. Try again in a moment.</Empty>;
  const views = (graph.views ?? []).filter((v) => v.label === gate.from);
  const mode = modeOfKind(gate, "view");
  return (
    <>
      <Section title="Views it releases" aside={gate.views_released ? undefined : "none"}>
        <p className="w-help">
          A view is released from its own page. Anyone then reads it at an address of its own, as this graph&apos;s assessment and not
          as {graph.destination.in_words}&apos;s: its title, specification and content, the wording and judgment of each node in it, and what
          its Steward says of it. It goes whole or not at all, each version in its turn, and cannot be taken back.
        </p>
        {views.map((v) => (
          <Card key={v.view_id} title={<span><Link href={`/claims/${v.view_id}`}>{v.title}</Link></span>}>
            <ViewStanding graphId={graphId} view={v} mayDecide={graph.you_administer} />
          </Card>
        ))}
      </Section>
      <Card title="Who decides whether a version goes">
        {gate.you_may_set.the_gate_as_a_whole ? (
          <WorkForm action={addRuleAction} submit="Save" primary>
            <input type="hidden" name="gate_id" value={gate.gate_id} />
            <input type="hidden" name="kind" value="view" />
            <input type="hidden" name="scope" value="boundary" />
            <div className="w-options" key={mode}>
              {VIEW_CHOICES.map(([value, name, what]) => (
                <label className="w-option" key={value}>
                  <input type="radio" name="mode" value={value} defaultChecked={mode === value} />
                  <span style={{ fontSize: "inherit", color: "inherit" }}>
                    <b>{name}</b>
                    <span>{what}</span>
                  </span>
                </label>
              ))}
            </div>
          </WorkForm>
        ) : (
          <ModePill mode={mode} modes={gates.modes} />
        )}
      </Card>
    </>
  );
}

/** Who decides at a private graph's gate, for the graph as a whole: the wording of new nodes here, and views under their own tab. */
function GraphRules({ gate, gates }: { gate: Gate; gates: Gates }) {
  const mode = modeOfKind(gate, "proposal");
  const inForce = [...gate.settings].reverse().find((s) => s.scope === "boundary" && !s.party && (s.kind === "proposal" || s.kind === "*"));
  const wait = inForce?.delay_hours ?? 0;
  const to = gate.to_in_words ?? "the other side";
  return (
    <>
      <Card title="Who decides">
        <div className="w-gates-kv">
          <Kv
            rows={[
              ["Wordings", <ModePill key="m" mode={mode} modes={gates.modes} />],
              [
                "In words",
                mode === "redactor"
                  ? wait > 0
                    ? `The Redactor reads each wording under this boundary's policy. What it lets through is proposed to ${to} after ${wait} hours, and until then you can keep it in the graph. What it finds a close call it refers to you.`
                    : `The Redactor reads each wording under this boundary's policy, and what it lets through is proposed to ${to} as soon as it is ready. What it finds a close call it refers to you.`
                  : `The Redactor reads each wording under this boundary's policy and proposes; nothing goes to ${to} until a person who administers the graph lets it through on Review.`,
              ],
              [
                "Payments",
                <span className="w-row" style={{ gap: 8 }} key="p">
                  <ModePill mode={modeOfKind(gate, "payment_words")} modes={gates.modes} />
                  <Link href={`/gates/${gate.gate_id}?tab=payments`}>The words sent with them, and what it pays for</Link>
                </span>,
              ],
              [
                "Views",
                <span className="w-row" style={{ gap: 8 }} key="v">
                  <ModePill mode={modeOfKind(gate, "view")} modes={gates.modes} />
                  <Link href={`/gates/${gate.gate_id}?tab=views`}>The views it releases, and who decides</Link>
                </span>,
              ],
            ]}
          />
        </div>
      </Card>
      <Section title="Rules" aside={gate.settings.length === 0 ? "none: the Redactor decides each wording and the words sent with a payment, and a person each version of a view" : "the newest for each kind is in force"}>
        {gate.settings.length > 0 && (
          <Table label="Rules">
            <thead>
              <tr>
                <th style={{ width: 28 }}>#</th>
                <th>For</th>
                <th>Mode</th>
                <th>Wait</th>
                <th>Set by</th>
                <th className="w-act" />
              </tr>
            </thead>
            <tbody>
              {gate.settings.map((s, i) => (
                <tr key={s.setting_id}>
                  <td className="w-faint">{i + 1}</td>
                  <td>{kindName(s.kind, gates.kinds)}</td>
                  <td>
                    <ModePill mode={s.mode} modes={gates.modes} />
                  </td>
                  <td>{(s.delay_hours ?? 0) > 0 ? `${s.delay_hours}h` : <span className="w-faint">—</span>}</td>
                  <td>
                    {s.set_by ?? <span className="w-muted">—</span>} <span className="w-faint">· {shortDay(s.set_at)}</span>
                  </td>
                  <td className="w-act">
                    {mayEnd(gate, s) && (
                      <WorkForm action={endRuleAction} submit="End rule" inline danger>
                        <input type="hidden" name="setting_id" value={s.setting_id} />
                      </WorkForm>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Section>
    </>
  );
}

/**
 * How the gate as a whole treats a kind for every party that has not said:
 * the newest setting for the whole boundary, for that kind or for every
 * kind, else the starting position (gate-trust-service.ts, modesAtGate).
 */
function modeOfKind(gate: Gate, kind: string): string {
  const whole = gate.settings.filter((s) => s.scope === "boundary" && !s.party);
  const own = [...whole].reverse().find((s) => s.kind === kind) ?? [...whole].reverse().find((s) => s.kind === "*");
  return own?.mode ?? gate.starting_positions[kind];
}

/**
 * Where the gate is on its way to the Redactor deciding alone. Every gate
 * starts with a person approving what the Redactor proposes; this shows,
 * for each kind still with a person, how often its people let the
 * proposals through as they stood, and offers the three ways forward:
 * refine the policy, try the Redactor on it, and hand the kind on.
 */
function TowardTheRedactor({ gate, gates }: { gate: Gate; gates: Gates }) {
  const kinds = Object.keys(gate.starting_positions);
  const withPerson = kinds.filter((k) => modeOfKind(gate, k) === "person");
  const agreement = gate.agreement;
  const record = (k: string) => agreement?.by_kind.find((b) => b.kind === k);
  const decided = kinds.filter((k) => (record(k)?.decided ?? 0) > 0);
  const shown = [...new Set([...withPerson, ...decided])];
  const mayHand = gate.you_may_set.the_gate_as_a_whole;
  const base = `/gates/${gate.gate_id}`;
  if (shown.length === 0) return null;
  return (
    <section className="w-card">
      <div className="w-card-h">
        <span className="w-row" style={{ gap: 6 }}>
          Toward the Redactor deciding
          <Tip>
            Every gate starts with a person approving what the Redactor proposes, so that you can see its work before you rely on it. The aim
            is the Redactor deciding alone: refine the policy until its proposals are ones you would approve as they stand, then hand the
            kind on. What the policy&apos;s guidelines name, and anything it finds a close call, the Redactor still refers to a person.
          </Tip>
        </span>
        <span className="w-spacer w-row" style={{ gap: 8 }}>
          <ButtonLink href={`${base}?tab=policy`}>Refine policy</ButtonLink>
          <ButtonLink href={`${base}?tab=try`}>Try the Redactor</ButtonLink>
        </span>
      </div>
      <div className="w-help" style={{ padding: "0 14px 8px" }}>
        {withPerson.length === 0
          ? "The Redactor decides every kind that carries text here. It still refers what the policy's guidelines name, and close calls, to a person."
          : (agreement?.in_words ?? "")}
      </div>
      <table className="w-t">
        <thead>
          <tr>
            <th>Kind</th>
            <th>Now</th>
            <th className="w-num">Decided by a person</th>
            <th className="w-num">Let through as proposed</th>
            <th className="w-act" />
          </tr>
        </thead>
        <tbody>
          {shown.map((k) => {
            const r = record(k);
            const mode = modeOfKind(gate, k);
            return (
              <tr key={k}>
                <td title={capital(gates.kinds[k] ?? k)}>{kindName(k, gates.kinds)}</td>
                <td>
                  <ModePill mode={mode} modes={gates.modes} />
                </td>
                <td className="w-num">{r?.decided ?? 0}</td>
                <td className="w-num">
                  {r && r.decided > 0 ? (
                    <span>
                      {r.as_proposed} <span className="w-faint">({Math.round((100 * r.as_proposed) / r.decided)}%)</span>{" "}
                      {r.suggests_the_redactor && mode === "person" && <Pill tone="ok">Ready to hand on</Pill>}
                    </span>
                  ) : (
                    <span className="w-faint">—</span>
                  )}
                </td>
                <td className="w-act">
                  {mayHand && mode === "person" && (
                    <WorkForm action={addRuleAction} submit="Hand to the Redactor" inline>
                      <input type="hidden" name="gate_id" value={gate.gate_id} />
                      <input type="hidden" name="kind" value={k} />
                      <input type="hidden" name="mode" value="redactor" />
                      <input type="hidden" name="scope" value="boundary" />
                    </WorkForm>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function Scope({ setting: s, mandates, nodes }: { setting: GateSetting; mandates: MandateListRow[]; nodes: Map<string, string> }) {
  if (s.scope === "boundary" || !s.scope_ref) return <span className="w-muted">{SCOPE_SHORT[s.scope] ?? capital(s.scope_in_words)}</span>;
  const ref = s.scope_ref;
  let named = <span className="w-mono w-small">{ref.slice(0, 8)}</span>;
  if (s.scope === "mandate") {
    const m = mandates.find((x) => x.id === ref);
    named = <Link href={`/mandates/${ref}`}>{m ? m.title : <span className="w-mono w-small">{ref.slice(0, 8)}</span>}</Link>;
  } else if (s.scope === "under") {
    const text = nodes.get(ref);
    named = (
      <Link href={`/claims/${ref}`}>
        {text ? <span className="w-node w-sm">{text}</span> : <span className="w-mono w-small">{ref.slice(0, 8)}</span>}
      </Link>
    );
  }
  return (
    <span title={`${capital(s.scope_in_words)} (${ref})`}>
      <span className="w-muted w-small">{SCOPE_SHORT[s.scope] ?? capital(s.scope)}</span> {named}
    </span>
  );
}

function RuleForm({ gate, gates, mandates, from }: { gate: Gate; gates: Gates; mandates: MandateListRow[]; from: string | null }) {
  const atFrom = mandates.filter((m) => !m.label || m.label === gate.from);
  const whole = gate.you_may_set.the_gate_as_a_whole;
  const only = !whole && gate.you_may_set.for_parties.length === 1 ? gate.you_may_set.for_parties[0] : null;
  const ofGraph = !!gate.graph_id;
  return (
    <WorkForm
      action={addRuleAction}
      submit="Add rule"
      primary
      extra={
        <Link className="w-btn w-ghost" href={`/gates/${gate.gate_id}?tab=rules`} scroll={false}>
          Cancel
        </Link>
      }
    >
      <input type="hidden" name="gate_id" value={gate.gate_id} />
      <div className="w-row w-muted w-small" style={{ marginTop: -6 }}>
        <Boundary from={from} to={gate.to_outside ? "outside" : gate.to} words={gate.graph_id ? { from: gate.from_in_words, to: gate.to_in_words } : undefined} />
      </div>
      <fieldset className="w-field" style={{ border: 0, margin: 0, padding: 0 }}>
        <legend
          className="w-label"
          style={{
            fontWeight: 500,
            fontSize: 12.5,
            marginBottom: 6,
            padding: 0,
          }}
        >
          Mode
        </legend>
        <div className="w-options">
          {Object.keys(gates.modes)
            // Every wording a private graph offers is read by the Redactor: its gate is not opened.
            .filter((mode) => !(ofGraph && mode === "open"))
            .map((mode) => (
            <label className="w-option" key={mode} title={gates.modes[mode]}>
              <input type="radio" name="mode" value={mode} required />
              <span style={{ fontSize: "inherit", color: "inherit" }}>
                <b>{MODES[mode]?.label ?? capital(mode)}</b>
                <span>{ofGraph && mode === "person" ? "Redactor proposes, the graph's administrators decide" : (MODES[mode]?.line ?? gates.modes[mode])}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {ofGraph ? (
        <>
          {/* A rule added here is for the graph as a whole; views are set under their own tab. */}
          <div className="w-field">
            <label htmlFor="r-graph-kind">Applies to</label>
            <select id="r-graph-kind" className="w-select" name="kind" defaultValue="proposal">
              <option value="proposal">The wording of new nodes</option>
              <option value="payment_words">The words sent with a payment</option>
            </select>
          </div>
          <input type="hidden" name="scope" value="boundary" />
          <div className="w-field">
            <label htmlFor="r-hold">Wait before it goes (hours)</label>
            <input id="r-hold" className="w-input" type="number" name="delay_hours" min="0" max="2160" step="1" placeholder="0" />
            <span className="w-help">
              Where the Redactor decides, what it lets through waits this long first, and until then you can keep it in your graph. Left
              empty, it goes as soon as it is ready.
            </span>
          </div>
        </>
      ) : (
        <>
      <div className="w-gates-pair">
        <div className="w-field">
          <label htmlFor="r-kind">Applies to</label>
          <select id="r-kind" className="w-select" name="kind" defaultValue="*">
            <option value="*">Everything</option>
            {Object.keys(gates.kinds).map((k) => (
              <option key={k} value={k}>
                {KIND_SHORT[k] ?? capital(gates.kinds[k])}
              </option>
            ))}
          </select>
        </div>
        <div className="w-field">
          <label htmlFor="r-party">Party</label>
          <select id="r-party" className="w-select" name="party_id" defaultValue={whole ? "" : (gate.you_may_set.for_parties[0]?.id ?? "")}>
            {whole && <option value="">Any party</option>}
            {gate.you_may_set.for_parties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="w-field">
        <span className="w-label">Scope</span>
        <div className="w-seg w-gates-seg" role="radiogroup" aria-label="Scope">
          {(["boundary", "mandate", "under", "request"] as const).map((sc) => (
            <label key={sc} title={capital(gates.scopes[sc] ?? sc)}>
              <input type="radio" name="scope" value={sc} defaultChecked={sc === "boundary"} />
              {SCOPE_SHORT[sc]}
            </label>
          ))}
        </div>
      </div>
      <div className="w-field w-gates-ref w-gates-ref-mandate">
        <label htmlFor="r-mandate">Mandate</label>
        {atFrom.length > 0 ? (
          <select id="r-mandate" className="w-select" name="scope_ref_mandate" defaultValue="">
            <option value="" disabled>
              Choose a mandate
            </option>
            {atFrom.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
                {m.label ? ` · ${m.label}` : ""}
              </option>
            ))}
          </select>
        ) : (
          <input id="r-mandate" className="w-input w-mono" name="scope_ref_mandate" placeholder="The mandate's id" />
        )}
        <span className="w-help">Everything this mandate&apos;s work produced.</span>
      </div>
      <div className="w-field w-gates-ref w-gates-ref-under">
        <label htmlFor="r-node">Node</label>
        <input id="r-node" className="w-input w-mono" name="scope_ref_node" placeholder="The node's id" />
        <span className="w-help">The id from the node&apos;s address; the rule covers it and everything under it.</span>
      </div>
      <div className="w-field w-gates-ref w-gates-ref-request">
        <label htmlFor="r-request">Request</label>
        <input id="r-request" className="w-input w-mono" name="scope_ref_request" placeholder="The request's id" />
        <span className="w-help">The id of one request taken up here.</span>
      </div>
      <div className="w-gates-pair">
        <div className="w-field">
          <label htmlFor="r-hold">Hold for (hours)</label>
          <input id="r-hold" className="w-input" type="number" name="delay_hours" min="0" max="2160" step="1" placeholder="0" />
        </div>
        <div className="w-field">
          <label htmlFor="r-batch">Batch every (hours)</label>
          <input id="r-batch" className="w-input" type="number" name="batch_hours" min="0" max="2160" step="1" placeholder="0" />
        </div>
      </div>
      <div className="w-help" style={{ marginTop: -8 }}>
        So arrival time does not tell when a thing was made{" "}
        <Tip>
          Hold keeps each item back for a time; batching then sends what is ready together, every so many hours. Left empty, neither.
        </Tip>
      </div>
        </>
      )}
      {only && <div className="w-help">You consent for {only.name}: a rule you add is for its material.</div>}
      {gate.to_outside && <Lock>Changes show publicly, with their date, on each mandate your organisation has published</Lock>}
    </WorkForm>
  );
}

// ---- policy --------------------------------------------------------------

async function PolicyTab({
  row,
  administers,
  externalId,
  asked,
  version,
  saved,
}: {
  row: BoundaryRow;
  administers: boolean;
  externalId: string;
  /** A version by its id (`?policy=<id>`), as a release's record links to it. */
  asked?: string;
  /** A version by its number (`?version=N`), as the versions rail links to it. */
  version?: string;
  saved: boolean;
}) {
  const summary = row.policy!;
  const versions: PolicySummary[] = await fetchPolicyVersions(externalId, row.id).catch(() => [summary]);
  const listed = versions.length > 0 ? versions : [summary];
  const inForceRow = listed.find((v) => v.in_force) ?? listed[0];
  const byNumber = version && /^\d+$/.test(version) ? listed.find((v) => v.version === Number(version)) : undefined;
  const askedId = byNumber?.policy_id ?? (asked && !listed.some((v) => v.policy_id === asked && v.in_force) ? asked : undefined);
  const [inForce, older] = await Promise.all([
    fetchPolicy(externalId, inForceRow.policy_id).catch(() => null),
    askedId && askedId !== inForceRow.policy_id ? fetchPolicy(externalId, askedId).catch(() => null) : null,
  ]);
  if (!inForce) return <Banner tone="warn">The policy could not be read just now.</Banner>;
  const viewing: PolicyFull = older && older.boundary_id === row.id && older.version !== inForce.version ? older : inForce;
  const current = viewing === inForce;
  const mayEdit = current && administers && !!summary.from_label;
  const base = `/gates/${row.id}?tab=policy`;
  const savedBy = (v: { saved_by: string | null; starting_text: boolean }) =>
    v.saved_by ?? (v.starting_text ? "Starting text" : "The system");

  return (
    <div className="w-grid2">
      <div className="w-col" style={{ gap: 12, minWidth: 0 }}>
        {saved && current && <Banner tone="ok">Saved as version {inForce.version}. It is in force at this boundary from now.</Banner>}
        {!current && (
          <Banner>
            You are reading version {viewing.version}, an earlier one. <Link href={base}>Version {inForce.version}</Link> is in force.
          </Banner>
        )}
        <div className="w-sec-h">
          <h2>Categories</h2>
          <span className="w-muted">
            {viewing.categories.length}
            {mayEdit ? ` · editing v${viewing.version}` : ""}
          </span>
          <Tip>
            The Redactor removes the passages a category covers and leaves its mark where each stood. Everyone on the other side reads the
            whole policy; Audit reads every removal.
          </Tip>
        </div>
        {mayEdit ? (
          <PolicyEditor
            key={inForce.policy_id}
            action={savePolicyVersionAction}
            gateId={row.id}
            fromLabel={summary.from_label!}
            to={row.outside ? "outside" : row.to}
            version={inForce.version}
            categories={inForce.categories}
            referWhen={inForce.refer_when ?? []}
          />
        ) : (
          <>
            <div className="w-help">
              {!current
                ? "An earlier version is not changed; the next version is saved from the one in force."
                : !administers
                  ? "A new version is saved by an administrator who reads the label the pages are written at."
                  : "You do not read the label these pages are written at, so you cannot save a version here; an administrator who reads it can."}
            </div>
            {viewing.categories.length === 0 ? (
              <Card>
                <Empty>No categories: nothing is removed at this boundary.</Empty>
              </Card>
            ) : (
              <Table label="Categories">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Covers</th>
                    <th>Examples</th>
                  </tr>
                </thead>
                <tbody>
                  {viewing.categories.map((c, i) => (
                    <tr key={i}>
                      <td className="w-top" style={{ width: "30%" }}>
                        <div>{c.name}</div>
                        <span className="w-mono w-faint w-small">[redacted: {c.name}]</span>
                      </td>
                      <td className="w-top">{c.covers}</td>
                      <td className="w-top w-muted">{c.examples || <span className="w-faint">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
            <Card title="When the Redactor asks a person">
              {(viewing.refer_when ?? []).length === 0 ? (
                <Empty>No guidelines: the Redactor refers what it finds a close call.</Empty>
              ) : (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {(viewing.refer_when ?? []).map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
            </Card>
          </>
        )}
        <div className="w-gates-fixed">
          <Lock>
            <span className="w-muted">
              How removal works and what is always shown are written by the system, the same at every boundary
            </span>
          </Lock>
          <details>
            <summary>Full policy text</summary>
            <pre className="w-code">{viewing.text}</pre>
          </details>
        </div>
      </div>

      <aside className="w-col" style={{ gap: 14 }}>
        <Card
          flush
          title={
            <span className="w-row" style={{ gap: 6 }}>
              Versions <span className="w-faint">{listed.length}</span>{" "}
              <Tip>
                Saving makes a new version, in force from then. Earlier versions stay on record, and a removal keeps the version it was made
                under. A version the system saved is the starting text, or the same categories saved again because the sections every
                version shares were reworded.
              </Tip>
            </span>
          }
        >
          <div className="w-gates-versions">
            {listed.map((v) => (
              <Link
                key={v.policy_id}
                className="w-gates-ver"
                href={v.in_force ? base : `${base}&version=${v.version}`}
                aria-current={v.version === viewing.version ? "page" : undefined}
              >
                <b>v{v.version}</b>
                <span className="w-row" style={{ gap: 8 }}>
                  {v.in_force && <Pill tone="ok">In force</Pill>}
                  <span className="w-small w-muted">{shortDay(v.saved_at)}</span>
                </span>
                <span />
                <span className="w-small w-muted">
                  {savedBy(v)}{" "}
                  <span className="w-mono w-faint" title={v.hash}>
                    · {shortHash(v.hash)}
                  </span>
                </span>
              </Link>
            ))}
          </div>
        </Card>
        <div className="w-gates-kv">
          <Kv
            rows={[
              [
                "Read by",
                <span className="w-row" style={{ gap: 6 }} key="r">
                  {row.outside ? (
                    "Everyone outside"
                  ) : (
                    <>
                      Everyone at <Lbl name={row.to} />
                    </>
                  )}
                  <Tip>
                    The policy in force is read in full by everyone a page is released to across this boundary; a page released outside carries
                    the whole text with it.
                  </Tip>
                </span>,
              ],
              [
                `v${viewing.version} saved by`,
                <span key="b">
                  {savedBy(viewing)} <span className="w-faint">· {shortDay(viewing.saved_at)}</span>
                </span>,
              ],
              [
                "Who saves",
                <span className="w-row" style={{ gap: 6 }} key="s">
                  {row.gate?.graph_id ? "The graph's administrators" : <>Administrators who read {row.from ? <Lbl name={row.from} /> : "the label it is written at"}</>}
                </span>,
              ],
              [
                "Fingerprint",
                <span className="w-mono w-small" style={{ wordBreak: "break-all" }} key="h">
                  {viewing.hash}
                </span>,
              ],
            ]}
          />
        </div>
      </aside>
    </div>
  );
}

// ---- trying the Redactor ---------------------------------------------------

async function TryTab({ row, administers, externalId }: { row: BoundaryRow; administers: boolean; externalId: string }) {
  const summary = row.policy!;
  const inForce = await fetchPolicy(externalId, summary.policy_id).catch(() => null);
  if (!inForce) return <Banner tone="warn">The policy could not be read just now.</Banner>;
  return (
    <TrialBench
      tryAction={tryRedactorAction}
      saveAction={savePolicyVersionAction}
      gateId={row.id}
      fromLabel={summary.from_label!}
      to={row.outside ? "outside" : row.to}
      version={inForce.version}
      categories={inForce.categories}
      referWhen={inForce.refer_when ?? []}
      maySave={administers}
    />
  );
}

// ---- settings ------------------------------------------------------------

/** What a private graph's gate has to set as a whole: whether the wording of new nodes is offered at all. */
function GraphSettings({ gate }: { gate: Gate }) {
  const to = gate.to_in_words ?? "the other side";
  if (!gate.you_may_set.the_gate_as_a_whole) {
    return (
      <Card title="Settings">
        <div className="w-gates-kv">
          <Kv rows={[["Offered", gate.flow_in_words]]} />
        </div>
        <div className="w-help" style={{ marginTop: 10 }}>
          This is set by the graph&apos;s administrators.
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <WorkForm action={gateSettingsAction} submit="Save" primary>
        <input type="hidden" name="gate_id" value={gate.gate_id} />
        <input type="hidden" name="graph" value="yes" />
        <fieldset className="w-field" style={{ border: 0, margin: 0, padding: 0 }}>
          <legend className="w-label" style={{ fontWeight: 500, fontSize: 12.5, marginBottom: 6, padding: 0 }}>
            What is offered to {to}
          </legend>
          <div className="w-options">
            <label className="w-option">
              <input type="radio" name="flow" value="everything" defaultChecked={gate.flow === "everything"} />
              <span style={{ fontSize: "inherit", color: "inherit" }}>
                <b>The wording of each new node</b>
                <span>
                  Each claim, quantity or question made in the graph from now on is offered as a proposal, in its own words and nothing
                  else: not the document it came from, the passage, or what the graph concluded about it. It goes as the rules here say.
                </span>
              </span>
            </label>
            <label className="w-option">
              <input type="radio" name="flow" value="asked" defaultChecked={gate.flow === "asked"} />
              <span style={{ fontSize: "inherit", color: "inherit" }}>
                <b>Nothing</b>
                <span>No wording is offered. What was proposed before stays proposed. A view is released from its own page, whatever is set here.</span>
              </span>
            </label>
          </div>
        </fieldset>
      </WorkForm>
    </Card>
  );
}

function Settings({ gate, gates, mandates }: { gate: Gate; gates: Gates; mandates: MandateListRow[] }) {
  const atFrom = mandates.filter((m) => m.label === gate.from);
  const current = gate.keep_current_mandate;
  const named = current ? mandates.find((m) => m.id === current) : undefined;
  const facts = (
    <div className="w-gates-kv">
      <Kv
        rows={[
          ["Flow", <span key="f">{gate.flow_in_words}</span>],
          ["Backlog", gate.backlog_visible_to_the_other_side ? "Shown to the other side, in counts" : "Kept to the gate's authorities"],
          gate.to_outside && ["Sending", gate.send_as_released ? "Automatic, as it is released" : "By a person, package by package"],
          [
            "Keeping current",
            <span key="k">
              {british(gate.keeps_the_other_side_current)}
              {named && (
                <>
                  {" "}
                  <Link href={`/mandates/${named.id}`}>{named.title}</Link>
                </>
              )}
            </span>,
          ],
        ]}
      />
    </div>
  );
  if (gate.graph_id) return <GraphSettings gate={gate} />;
  if (!gate.you_may_set.the_gate_as_a_whole) {
    return (
      <Card title="Settings">
        {facts}
        <div className="w-help" style={{ marginTop: 10 }}>
          The gate as a whole is set by an administrator.
        </div>
      </Card>
    );
  }
  return (
    <div className="w-grid2">
      <Card>
        <WorkForm action={gateSettingsAction} submit="Save" primary>
          <input type="hidden" name="gate_id" value={gate.gate_id} />
          {gate.to_outside && <input type="hidden" name="outside" value="yes" />}
          <fieldset className="w-field" style={{ border: 0, margin: 0, padding: 0 }}>
            <legend
              className="w-label"
              style={{
                fontWeight: 500,
                fontSize: 12.5,
                marginBottom: 6,
                padding: 0,
              }}
            >
              Flow
            </legend>
            <div className="w-options">
              <label className="w-option" title={gates.flows.asked}>
                <input type="radio" name="flow" value="asked" defaultChecked={gate.flow === "asked"} />
                <span style={{ fontSize: "inherit", color: "inherit" }}>
                  <b>Only what is asked for</b>
                  <span>
                    Replies to what the other side asked (that a request was taken up, the answer to it, the answer to a message), and the pages
                    someone releases from Releases or a node&apos;s page. Nothing else comes to this gate.
                  </span>
                </span>
              </label>
              <label className="w-option" title={gates.flows.everything}>
                <input type="radio" name="flow" value="everything" defaultChecked={gate.flow === "everything"} />
                <span style={{ fontSize: "inherit", color: "inherit" }}>
                  <b>Everything</b>
                  <span>
                    Every page at {gate.from}, each time an assessment there finishes{gate.to_outside ? "" : ", and each mandate there with its terms"}. Each
                    costs a Redactor run and Audit&apos;s check, paid from the budget of the work that made it, and then waits here as this gate&apos;s
                    rules say.
                  </span>
                </span>
              </label>
            </div>
          </fieldset>
          <label className="w-check">
            <input type="checkbox" name="backlog_visible" defaultChecked={gate.backlog_visible_to_the_other_side} />
            <span>
              Show the other side how many items wait at this gate, and on what
              <span className="w-help" style={{ display: "block" }}>Counts only: no item, node or text is named.</span>
            </span>
          </label>
          {gate.to_outside && (
            <label className="w-check">
              <input type="checkbox" name="send_as_released" defaultChecked={gate.send_as_released === true} />
              <span>
                Send to the public graph as soon as something gets through
                <span className="w-help" style={{ display: "block" }}>Off: what gets through waits in the Outbox until a person sends it.</span>
              </span>
            </label>
          )}
          <div className="w-field">
            <label htmlFor="g-keep">
              {gate.to_outside ? "Ask for a fresh public assessment when a page here changes" : `Ask for a fresh assessment at ${gate.to} when a page here changes`}
            </label>
            <span className="w-help">
              {gate.to_outside
                ? "Name a public mandate your organisation funds on the public graph. Each time a node the public graph holds gets a new assessment here, that mandate is asked to pay for a fresh public assessment of it. Each asking goes through this gate as funding, so it shows outside which nodes are worked on here and when. Empty: nothing is asked."
                : `Name a mandate at ${gate.from}. Each time a node ${gate.to} has assessed gets a new assessment here, the mandate pays for a fresh assessment of it there. Each asking goes through this gate as funding. None: nothing is asked.`}
            </span>
            {gate.to_outside || atFrom.length === 0 ? (
              <input
                id="g-keep"
                className="w-input w-mono"
                type="text"
                name="keep_current_mandate"
                defaultValue={current ?? ""}
                placeholder={gate.to_outside ? "The public mandate's id; empty for none" : "The mandate's id; empty for none"}
              />
            ) : (
              <select id="g-keep" className="w-select" name="keep_current_mandate" defaultValue={current ?? ""}>
                <option value="">None: nothing is asked</option>
                {current && !atFrom.some((m) => m.id === current) && <option value={current}>{named?.title ?? current}</option>}
                {atFrom.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
              </select>
            )}
          </div>
          {!gate.to_outside && (
            <div className="w-field">
              <label htmlFor="g-owls">Pays each time, in owls</label>
              <input
                id="g-owls"
                className="w-input w-narrow"
                type="number"
                name="keep_current_owls"
                min="0"
                step="0.01"
                defaultValue={gate.keep_current_owls ?? 0}
              />
            </div>
          )}
        </WorkForm>
      </Card>
      <aside className="w-col">
        <Card title="Now">{facts}</Card>
      </aside>
    </div>
  );
}
