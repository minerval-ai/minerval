import "server-only";
import { fetchRequestsPageAs, type MyPermissions } from "./account-api";
import { fetchConnections, fetchParties, fetchSetupChecklist, type SetupChecklist } from "./admin-api";
import { attentionItems } from "./health";
import { fetchGateQueue, fetchGates, fetchOutbound, fetchReleases, type QueueItem } from "./inside-api";
import { fetchPublicRequests, fetchSaidBack } from "./outside-api";
import type { WorkCounts } from "./work-counts";

// What waits on a member of a private deployment, from every part of it: the
// inbox page (app/inbox) lists it, and the sidebar counts it
// (app/api/work/counts). Every read is the API's, made as the person, and
// each is asked only of a person whose permissions can act on what it
// answers. A read that fails leaves its part out; it never stops the rest.

export type InboxGroup = "decisions" | "setup" | "sharing" | "public";
export type Tone = "info" | "warn" | "bad" | "plain";

export interface InboxItem {
  key: string;
  group: InboxGroup;
  icon: "review" | "warn" | "money" | "globe" | "replies" | "outbox" | "file";
  tone: Tone;
  title: string;
  /** Node text, shown in the serif beside the title's facts. */
  node?: string | null;
  /** A boundary: the label written at, and the label or "outside" it goes to. */
  boundary?: { from: string; to: string };
  party?: string;
  facts: string[];
  pill?: { text: string; tone: "ok" | "warn" | "bad" | "info" | "neu" };
  /** Since when it has waited (ISO), for the age column. */
  since?: string | null;
  action: { href: string; label: string };
}

export interface Inbox {
  items: InboxItem[];
  checklist: SetupChecklist | null;
  deployment: string | null;
  /**
   * Open requests on the public graph that concern this deployment in
   * particular and that nobody here has adopted or passed on. The rest are
   * asked of anyone, and wait on nobody here.
   */
  openPublicRequests: number;
}

const has = (mine: MyPermissions, ...ps: string[]) => ps.some((p) => mine.permissions.includes(p));
const safe = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);
const oldest = (dates: Array<string | null | undefined>) =>
  dates.filter((d): d is string => !!d).sort()[0] ?? null;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

export async function loadInbox(who: string, mine: MyPermissions): Promise<Inbox> {
  const consents = has(mine, "consent");
  const directs = has(mine, "direct");
  const administers = has(mine, "administer");
  const outward = has(mine, "direct", "consent");

  const [queue, checklist, releases, requests, saidBack, outbound, parties, askedOfMe] = await Promise.all([
    consents ? safe(fetchGateQueue(who)) : null,
    administers ? safe(fetchSetupChecklist(who)) : null,
    directs ? safe(fetchReleases(who)) : null,
    outward ? safe(fetchPublicRequests(who)) : null,
    outward ? safe(fetchSaidBack(who)) : null,
    directs ? safe(fetchOutbound(who)) : null,
    safe(fetchParties(who)),
    // Requests on this graph asked of the person, or of an organization they are a member of (request-addressee.ts).
    safe(fetchRequestsPageAs(who, new URLSearchParams({ asked: "me", state: "live", limit: "50" }))),
  ]);

  const items: InboxItem[] = [];
  let openPublicRequests = 0;

  // What waits at a gate on the person's decision, one line for each party they consent for.
  if (queue) {
    const byParty = new Map<string, { name: string; items: QueueItem[] }>();
    for (const item of queue.items) {
      const party = item.decide_for[0];
      if (!party) continue;
      const entry = byParty.get(party.id) ?? { name: party.name, items: [] };
      entry.items.push(item);
      byParty.set(party.id, entry);
    }
    for (const [id, { name, items: waiting }] of byParty) {
      const pages = new Set(waiting.map((i) => i.page_id ?? i.item_id));
      const reports = waiting.filter((i) => i.kind_of_thing === "report").length;
      items.push({
        key: `gate-${id}`,
        group: "decisions",
        icon: "review",
        tone: "info",
        title: `${plural(pages.size, "item")} wait for your consent`,
        party: name,
        facts: [
          plural(waiting.length, "part"),
          ...(reports > 0 ? [`${plural(reports, "agent's report", "agents' reports")}`] : []),
        ],
        since: oldest(waiting.map((i) => i.waiting_since)),
        action: { href: `/gate?party=${encodeURIComponent(id)}`, label: "Review" },
      });
    }
  }

  // What the deployment needs from an administrator, each in a short line (lib/health.ts).
  if (checklist) {
    const gates = await fetchGates(who).then((g) => g.gates).catch(() => []);
    for (const a of attentionItems(checklist, gates)) {
      items.push({
        key: `setup-${a.key}`,
        // What waits on the organization on minerval.ai is about the public graph (docs/organizations.md).
        group: a.owner === "organization" || a.key.startsWith("mirror-") ? "public" : "setup",
        icon: "warn",
        tone: a.tone,
        title: a.title,
        facts: [a.consequence],
        pill:
          a.owner === "operator"
            ? { text: "Operator", tone: "neu" }
            : a.owner === "organization"
              ? { text: "Organization", tone: "warn" }
              : undefined,
        action: { href: a.href, label: a.action },
      });
    }
  }

  // Pages whose redaction or check waits for money.
  if (releases) {
    for (const row of releases.asked) {
      if (row.ended_at) continue;
      const unpaid = row.pages.filter(
        (p) => (p.stage === "to_redact" || p.stage === "to_check") && /fund/i.test(p.stage_in_words),
      );
      if (unpaid.length === 0) continue;
      items.push({
        key: `unpaid-${row.release_id}`,
        group: "sharing",
        icon: "money",
        tone: "plain",
        title: unpaid.some((p) => p.stage === "to_check") ? "Check of a redaction unpaid" : "Redaction unpaid",
        node: row.node,
        boundary: { from: row.page_label, to: row.released_to },
        facts: [],
        action: { href: `/releases/${row.release_id}`, label: "Pay" },
      });
    }
  }

  if (requests) {
    // The mirror brings every public node, so every public request bears on a node held here. What waits on
    // this deployment is the few the API marks as its own (concerns_this_graph): addressed to a mandate it
    // published, or bearing on a node it has worked on. The button opens the list; adopting is decided there.
    const mine = requests.requests.filter(
      (r) =>
        r.concerns_this_graph &&
        !r.passed_on &&
        r.here.length === 0 &&
        ["open", "addressed", "in_progress"].includes(r.state_on_the_public_graph),
    );
    openPublicRequests = mine.length;
    if (mine.length > 0) {
      const asked = mine.filter((r) => r.asked_of_this_graph).length;
      const ask = mine[0].ask.length > 140 ? `${mine[0].ask.slice(0, 137).trimEnd()}…` : mine[0].ask;
      items.push({
        key: "public-requests",
        group: "public",
        icon: "globe",
        tone: "plain",
        title: mine.length === 1 ? `Public request: ${ask}` : `${plural(mine.length, "public request")} concern this graph`,
        facts: [
          ...(asked > 0 ? [`${asked === mine.length && asked === 1 ? "addressed" : `${asked} addressed`} to a mandate this graph published`] : []),
          ...(asked < mine.length ? [mine.length === 1 ? "bears on a node this graph has worked on" : "on nodes this graph has worked on"] : []),
        ],
        since: oldest(mine.map((r) => r.filed_at)),
        action: { href: "/admin/outside/requests", label: "View" },
      });
    }
  }

  if (askedOfMe && askedOfMe.total > 0) {
    const first = askedOfMe.requests[0]!;
    const ask = first.ask.length > 140 ? `${first.ask.slice(0, 137).trimEnd()}…` : first.ask;
    items.push({
      key: "requests-asked-of-me",
      group: "decisions",
      icon: "review",
      tone: "plain",
      title: askedOfMe.total === 1 ? `A request asked of ${first.addressed_to ?? "you"}: ${ask}` : `${plural(askedOfMe.total, "request")} asked of you or your organization`,
      facts: ["take it up or decline it on its record"],
      since: oldest(askedOfMe.requests.map((r) => r.filed_at)),
      action: askedOfMe.total === 1 ? { href: `/requests/${first.id}`, label: "Open" } : { href: "/requests?asked=me", label: "View" },
    });
  }

  if (saidBack) {
    for (const c of saidBack.contributions) {
      if (c.repeats || c.reassessment !== "not paid for") continue;
      items.push({
        key: `reply-${c.id}`,
        group: "public",
        icon: "replies",
        tone: "plain",
        title: `${c.type.replace(/_/g, " ").replace(/^./, (s) => s.toUpperCase())} from a reader`,
        node: c.node,
        facts: [],
        pill: { text: "reassessment unpaid", tone: "warn" },
        since: c.received_at,
        action: { href: "/admin/outside/said-back", label: "Fund" },
      });
    }
  }

  if (outbound) {
    const byRelease = new Map<string, { node: string | null; waiting: number }>();
    for (const n of outbound.nodes) {
      const waiting = n.packages.filter((p) => p.sends.length === 0).length;
      if (n.sent !== "by_a_person_each_time" || waiting === 0) continue;
      const entry = byRelease.get(n.release_id) ?? { node: n.node, waiting: 0 };
      entry.waiting += waiting;
      byRelease.set(n.release_id, entry);
    }
    for (const [id, { node, waiting }] of byRelease) {
      items.push({
        key: `outbox-${id}`,
        group: "public",
        icon: "outbox",
        tone: "plain",
        title: `${plural(waiting, "package")} ready to send outside`,
        node,
        facts: [],
        action: { href: `/outbound#release-${id}`, label: "Send" },
      });
    }
  }

  const own = parties?.find((p) => p.is_own_organization);
  return {
    items,
    checklist,
    deployment: own && own.name !== "This organization" ? own.name : null,
    openPublicRequests,
  };
}

/** The counts beside the sidebar's entries. */
export async function loadWorkCounts(who: string, mine: MyPermissions): Promise<WorkCounts> {
  const inbox = await loadInbox(who, mine);
  const administers = has(mine, "administer");
  const checklist = inbox.checklist;
  const connections = administers ? await safe(fetchConnections(who)) : null;
  const review = inbox.items
    .filter((i) => i.group === "decisions")
    .reduce((n, i) => n + Number(/^(\d+)/.exec(i.title)?.[1] ?? 0), 0);
  const health: WorkCounts["health"] = !checklist
    ? null
    : checklist.preflight?.agent_work === "refused"
      ? "bad"
      : attentionItems(checklist).length > 0
        ? "warn"
        : "ok";
  const failing = connections?.connections.some((c) => c.enabled && c.state.status === "failing");
  const withdrawn = connections?.connections.some((c) => c.tools.some((t) => t.withdrawn && t.offered === false && t.listed));
  return {
    deployment: inbox.deployment,
    inbox: inbox.items.length,
    review,
    public_requests: inbox.openPublicRequests,
    replies: inbox.items.filter((i) => i.key.startsWith("reply-")).length,
    health,
    connections: connections ? (failing ? "bad" : withdrawn ? "warn" : "ok") : null,
    public_graph: publicGraphSignal(checklist),
    mirror: mirrorSignal(checklist),
  };
}

/** The Mirror entry's dot: a batch refused, or the feed's key waiting to be accepted (docs/organizations.md, "The mirror"). */
function mirrorSignal(checklist: Inbox["checklist"]): "ok" | "warn" | "bad" | null {
  const m = checklist?.mirror;
  if (!m) return null;
  if (m.refusal) return "bad";
  if (m.key_waiting || m.check_error) return "warn";
  return "ok";
}

/** The Overview's dot: this deployment's connection to minerval.ai, from the checklist (docs/organizations.md). */
function publicGraphSignal(checklist: Inbox["checklist"]): "ok" | "warn" | "bad" | null {
  const pg = checklist?.public_graph;
  if (!pg || pg.connection === undefined) return null;
  const c = pg.connection;
  if (!c) return pg.account_set ? "ok" : null;
  if (c.state === "connected") return c.problem ? "bad" : c.missing_grants.length > 0 ? "warn" : "ok";
  return "warn";
}
