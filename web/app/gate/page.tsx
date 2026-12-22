import type { Metadata } from "next";
import Link from "next/link";
import { ArgumentText } from "@/components/ArgumentText";
import type { ReactNode } from "react";
import { NeedsPermission, canAtAGate, gateViewer } from "@/components/admin/access";
import { Icon } from "@/components/work/icons";
import {
  Boundary,
  ButtonLink,
  Dot,
  Empty,
  Party,
  Pill,
  Seg,
  Tabs,
  Tip,
  WorkHead,
  WorkPage,
  age,
  plural,
  shortDay,
  shortWhen,
} from "@/components/work/ui";
import {
  KIND_ONE,
  KIND_PLURALS,
  SETTING_WORDS,
  auditPill,
  figure,
  headerOf,
  splitMarks,
  totalRemovals,
  verdictPill,
  artifactVerdict,
} from "@/lib/gate-review";
import { fetchGateQueue, fetchRelease, type QueueItem, type ReceivedRelease } from "@/lib/inside-api";
import { capital } from "@/lib/inside-words";
import { decideAction } from "../releases/actions";
import { QueueForm } from "./QueueForm";
import "./review.css";

export const metadata: Metadata = { title: "Review · Minerval" };
export const dynamic = "force-dynamic";

// What waits on a person at a gate (GET /gate/queue; docs/the-gate.md): for
// a person who consents for a party, the parts of items that rest on
// that party's material and have not gone through. These are the items
// whose gate is set to a person's decision, and those the Redactor or a
// person holds or has delayed; everything else went as the Redactor left it.
//
// One party at a time (`?party=`), narrowed by kind (`?kind=`). On the left
// the queue, one row per item, oldest first; in the centre the item chosen
// (`?item=`) as a document, each part as it would be released with a box to
// tick and the acts beneath; on the right what it belongs to and rests on.
// Where the person reads at the label the page was written at, the
// Redactor's removals are a difference against what the Steward wrote, with
// its notes. Where they do not, they see the marks and not what was removed,
// except in a part that rests only on the material of an outside party they
// consent for, and the API's sentence says so once.

type Search = { party?: string; kind?: string; item?: string };

interface Entry {
  id: string;
  rows: QueueItem[];
  first: QueueItem;
}

function href(party: string, kind: string | undefined, item?: string): string {
  const q = new URLSearchParams({ party });
  if (kind) q.set("kind", kind);
  if (item) q.set("item", item);
  return `/gate?${q.toString()}`;
}

/** What an item is called in the queue and at the head of the document: the node's words, the item's own title, what it is about, or the kind's. */
function titleOf(item: QueueItem): { text: string; serif: boolean; faint?: boolean } {
  if (item.node) return { text: item.node, serif: true };
  if (item.wording_as_it_would_be_released) return { text: item.wording_as_it_would_be_released, serif: true };
  if (item.title_as_it_would_be_released) return { text: item.title_as_it_would_be_released, serif: true };
  if (item.about) return { text: item.about.text, serif: true };
  if (item.kind_of_thing !== "page") return { text: capital(item.kind_of_thing_in_words), serif: false };
  return { text: "A page of a node you do not read", serif: false, faint: true };
}

/**
 * Where an item crosses, as the queue says it: the label it was written at
 * (by its name, or the face it shows here, or not at all where the person
 * may not be told it) and the label it goes to, or outside.
 */
function crossingOf(item: QueueItem): { from: string | null; to: string; words?: { from?: string; to?: string } } {
  return {
    from: item.from ?? null,
    to: item.to_outside ? "outside" : item.to,
    ...(item.from_in_words ? { words: { from: item.from_in_words, to: item.to_in_words } } : {}),
  };
}

const isJson = (item: QueueItem): boolean => item.kind_of_thing === "view" && /^\s*["\d{}[\]-]/.test(item.as_it_would_be_released ?? "") && /\b(schema|content|node)\b/.test(item.kind);

/** Text of a part: prose, or a view's schema, content or node, which is JSON and shown as written. */
function Words({ item, content }: { item: QueueItem; content: string }) {
  return isJson(item) ? <span className="w-review-json">{content}</span> : <ArgumentText content={content} />;
}

/**
 * A part as it would be released: each removed passage struck through in front of the mark that replaces it, where the person may see it.
 * The text between marks goes through ArgumentText, as on the released page, so a [[claim:<id>|phrase]] reference reads as its phrase, linked.
 */
function Shown({ item, canRestore }: { item: QueueItem; canRestore: boolean }) {
  const shown = item.as_it_would_be_released ?? "";
  const removals = item.removals ?? [];
  if (removals.length === 0) {
    return (
      <>
        {splitMarks(shown, Object.keys(item.removals_by_category ?? {})).map((run, i) =>
          run.mark ? (
            <span key={i} className="w-redacted" title={`A passage removed under the policy, in the category "${run.mark}"`}>
              {run.text}
            </span>
          ) : (
            <Words item={item} key={i} content={run.text} />
          )
        )}
      </>
    );
  }
  const out: ReactNode[] = [];
  let at = 0;
  removals.forEach((r, i) => {
    const mark = `[redacted: ${r.category}]`;
    const found = shown.indexOf(mark, at);
    if (found === -1) return;
    out.push(<Words item={item} key={`t${i}`} content={shown.slice(at, found)} />);
    out.push(
      <del key={`d${i}`} className="w-removed" title={r.redactor_note ? `The Redactor's note: ${r.redactor_note}` : undefined}>
        {r.passage}
      </del>,
      " ",
      <span key={`m${i}`} className="w-redacted">
        {mark}
      </span>,
      ...(canRestore && item.part !== null
        ? [
            " ",
            <button
              key={`p${i}`}
              className="w-btn w-sm w-ghost w-review-putback"
              type="submit"
              name="restore"
              value={`${item.item_id}:${item.part}:${r.removal_id}`}
              title="Put this passage back as written. Audit does not check it again, and its answer will say so. It can be removed again until the item is released."
            >
              Put back
            </button>,
          ]
        : [])
    );
    at = found + mark.length;
  });
  out.push(<Words item={item} key="t" content={shown.slice(at)} />);
  return <>{out}</>;
}

/**
 * Whether the person may put back what was removed from a part (`restore`, GET /gate/queue): they see what was
 * removed, they consent for every party the part rests on, and none has consented to it yet. The API decides; this
 * only keeps the button off where it would be refused.
 */
function mayRestore(item: QueueItem): boolean {
  return (
    (item.removals ?? []).length > 0 &&
    item.rests_on.every((s) => s.standing !== "consented" && item.decide_for.some((d) => d.id === s.party.id))
  );
}

// A party's standing on a part. The API calls a party's consent `released`.
const STANDING: Record<"consented" | "held" | "waiting", string> = { consented: "consented", held: "holding", waiting: "not decided" };

export default async function ReviewPage({ searchParams }: { searchParams: Promise<Search> }) {
  const who = await gateViewer("/gate");
  if (!who) return null;
  if (!canAtAGate(who, "consent")) return <NeedsPermission title="Review" permission="consent" />;
  const params = await searchParams;
  const queue = await fetchGateQueue(who.externalId);
  // The party that stands for a private graph's material is named, to the graph's own administrators, as the graph is.
  for (const item of queue.items) {
    if (!item.from_in_words) continue;
    const said = item.from_in_words.charAt(0).toUpperCase() + item.from_in_words.slice(1);
    const mine = new Set(item.decide_for.map((p) => p.id));
    for (const p of item.decide_for) p.name = said;
    for (const s of item.rests_on) if (mine.has(s.party.id)) s.party.name = said;
  }

  // The parties the person consents for: from their grants, and any the queue names besides.
  const partyMap = new Map<string, { id: string; name: string }>();
  for (const g of who.mine.grants) if (g.permission === "consent" && g.party) partyMap.set(g.party.id, { id: g.party.id, name: g.party.name });
  for (const i of queue.items) for (const p of i.decide_for) if (!partyMap.has(p.id)) partyMap.set(p.id, { id: p.id, name: p.name });
  const parties = [...partyMap.values()];
  const entriesFor = (partyId: string, kind?: string): Entry[] => {
    const byItem = new Map<string, QueueItem[]>();
    for (const i of queue.items) {
      if (!i.decide_for.some((p) => p.id === partyId)) continue;
      if (kind && i.kind_of_thing !== kind) continue;
      byItem.set(i.item_id, [...(byItem.get(i.item_id) ?? []), i]);
    }
    return [...byItem.entries()].map(([id, rows]) => ({
      id,
      rows: [...rows].sort((a, b) => (a.part ?? -1) - (b.part ?? -1)),
      first: rows[0]!,
    }));
  };
  const party = parties.find((p) => p.id === params.party) ?? parties.find((p) => entriesFor(p.id).length > 0) ?? parties[0];
  const allItems = new Set(queue.items.map((i) => i.item_id)).size;

  const head = (
    <WorkHead
      title="Review"
      sub={
        allItems === 0
          ? "Nothing needs your decision"
          : `${plural(allItems, "item")} ${allItems === 1 ? "needs" : "need"} a decision before ${allItems === 1 ? "it leaves" : "they leave"}${
              parties.length > 0 ? `. You can decide for ${parties.map((p) => p.name).join(", ")}.` : ""
            }`
      }
      actions={
        <ButtonLink href="/gates" icon="boundaries">
          Gate settings
        </ButtonLink>
      }
    />
  );

  if (!party) {
    return (
      <WorkPage wide>
        {head}
        <div className="w-card">
          <Empty>Nothing needs your decision.</Empty>
        </div>
        <Rules queue={queue} />
      </WorkPage>
    );
  }

  const ofParty = entriesFor(party.id);
  const kinds = [...new Set(ofParty.map((e) => e.first.kind_of_thing))];
  const kind = params.kind && kinds.includes(params.kind) ? params.kind : undefined;
  const entries = kind ? ofParty.filter((e) => e.first.kind_of_thing === kind) : ofParty;
  const selected = entries.find((e) => e.id === params.item || e.first.page_id === params.item) ?? entries[0];

  // For the item chosen: its release (who asked, and its acts). The categories a passage can be removed
  // under are those of the policy the item was redacted under, which the queue gives with each item.
  const release: ReceivedRelease | null = selected && !selected.first.from_in_words ? await fetchRelease(who.externalId, selected.first.release_id).catch(() => null) : null;
  const categories = selected?.first.policy?.categories ?? [];

  const tabs = parties.map((p) => ({
    key: p.id,
    label: <Party name={p.name} />,
    href: href(p.id, undefined),
    count: entriesFor(p.id).length,
  }));

  return (
    <WorkPage wide>
      {head}
      <Tabs tabs={tabs} current={party.id} />

      {ofParty.length > 0 && (
        <div className="w-toolbar">
          {kinds.length > 1 && (
            <Seg
              current={kind ?? "all"}
              options={[
                { key: "all", href: href(party.id, undefined), label: `All ${ofParty.length}` },
                ...kinds.map((k) => ({
                  key: k,
                  href: href(party.id, k),
                  label: `${KIND_PLURALS[k] ?? capital(k.replace(/_/g, " "))} ${ofParty.filter((e) => e.first.kind_of_thing === k).length}`,
                })),
              ]}
            />
          )}
          <span className="w-review-legend w-spacer">
            <Dot tone="warn" /> least sure <Dot tone="bad" /> Redactor holds <span className="w-dot w-review-info" /> delayed
          </span>
        </div>
      )}

      {entries.length === 0 || !selected ? (
        <div className="w-card">
          <Empty>Nothing needs a decision for {party.name}.</Empty>
        </div>
      ) : (
        <div className="w-review">
          <QueueList entries={entries} selected={selected.id} party={party.id} kind={kind} />
          <QueueForm
            key={party.id}
            action={decideAction}
            partyId={party.id}
            itemKey={selected.id}
            reasons={queue.hold_reasons}
            categories={categories}
            acts={queue.acts}
          >
            <Document entry={selected} party={party} />
          </QueueForm>
          <Context entry={selected} party={party} release={release} />
        </div>
      )}

      {queue.more_waiting && <p className="w-help">More items wait than are listed here. They appear as these are decided.</p>}
      <Rules queue={queue} />
    </WorkPage>
  );
}

function QueueList({
  entries,
  selected,
  party,
  kind,
}: {
  entries: Entry[];
  selected: string;
  party: string;
  kind: string | undefined;
}) {
  const parts = entries.reduce((n, e) => n + e.rows.length, 0);
  return (
    <section className="w-review-list" aria-label="Queue">
      <div className="w-review-list-h">
        <span>
          {plural(entries.length, "item")} · {plural(parts, "part")}
        </span>
        <span className="w-spacer">oldest first</span>
      </div>
      <div className="w-review-rows">
        {entries.map((e) => {
          const t = titleOf(e.first);
          const unsure = e.rows.filter((r) => r.redactor_least_sure).length;
          const holds = e.rows.filter((r) => r.held_by_the_redactor);
          const referred = e.rows.filter((r) => r.referred_by_the_redactor).length;
          const delayed = e.rows.find((r) => r.delayed_until);
          const b = crossingOf(e.first);
          const waitingParts = e.rows.filter((r) => r.part !== null).length;
          const tone = holds.length > 0 ? "bad" : unsure > 0 ? "warn" : delayed ? "info" : null;
          return (
            <Link
              key={e.id}
              className="w-review-row"
              href={href(party, kind, e.id)}
              aria-current={e.id === selected ? "true" : undefined}
              scroll={false}
            >
              <span className="w-review-row-t">
                <span className={t.serif ? "w-review-row-node" : t.faint ? "w-review-row-sans w-faint" : "w-review-row-sans"}>{t.text}</span>
                {tone && (tone === "info" ? <span className="w-dot w-review-info" title="Delayed" /> : <Dot tone={tone} title={tone === "bad" ? "The Redactor holds a part" : "The Redactor was least sure of a part"} />)}
              </span>
              <span className="w-review-row-m">
                <Boundary from={b.from} to={b.to} words={b.words} />
                <span>{KIND_ONE[e.first.kind_of_thing] ?? capital(e.first.kind_of_thing.replace(/_/g, " "))}</span>
              </span>
              <span className="w-review-row-m">
                <span title={waitingParts < e.rows.length ? "Counting the item itself, with what is always shown of it" : undefined}>{plural(e.rows.length, "part")}</span>
                {referred > 0 && <span className="w-review-flag w-warn">Redactor asks you</span>}
                {unsure > 0 && <span className="w-review-flag w-warn">{unsure} least sure</span>}
                {holds.length > 0 && (
                  <span className="w-review-flag w-bad" title={holds.map((h) => h.held_by_the_redactor!.reason).join("; ")}>
                    Redactor holds {holds.length}
                  </span>
                )}
                {delayed && <span className="w-review-flag w-info">Delayed to {shortWhen(delayed.delayed_until)}</span>}
                <span className="w-age w-spacer">{age(e.first.waiting_since)}</span>
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

function Document({ entry, party }: { entry: Entry; party: { id: string; name: string } }) {
  const first = entry.first;
  const t = titleOf(first);
  const header = headerOf(first.always_released);
  const verdict = verdictPill(header.verdict);
  const v = header.verdict ?? {};
  // A safety case's own verdict, in its sentence: about the case, and apart from the pill.
  const caseVerdict = artifactVerdict(header.verdict, header.node_kind)?.caseVerdict ?? null;
  const confidence = figure(v.confidence);
  const credence = figure(v.credence);
  const sources = (header.sources ?? []).length;
  const removals = totalRemovals(header.removals);
  const audit = auditPill(first.audit);
  const unread = entry.rows.find((r) => r.seen_as_released)?.seen_as_released;
  const isPage = first.kind_of_thing === "page";

  return (
    <>
      <div className="w-review-doc-k">
        <span>{KIND_ONE[first.kind_of_thing] ?? capital(first.kind_of_thing.replace(/_/g, " "))}</span>
        {first.waiting_since && (
          <>
            <span>·</span>
            <span title={`It reached the gate on ${shortWhen(first.waiting_since)}`}>waiting {age(first.waiting_since)}</span>
          </>
        )}
        {first.node && first.node_id && (
          <Link className="w-spacer" href={`/claims/${first.node_id}`}>
            Open on the node
          </Link>
        )}
      </div>
      <h2 className={t.serif ? "w-review-doc-t" : t.faint ? "w-review-doc-t w-sans w-faint" : "w-review-doc-t w-sans"}>{t.text}</h2>
      <div className="w-review-facts">
        {verdict && (
          <Pill tone={verdict.tone} title={verdict.title}>
            {verdict.text}
          </Pill>
        )}
        {caseVerdict && <span>{caseVerdict}</span>}
        {confidence && <span>confidence {confidence}</span>}
        {credence && (
          <>
            <span className="w-faint">·</span>
            <span>credence {credence}</span>
          </>
        )}
        {header.sources && (
          <>
            {(verdict || confidence) && <span className="w-faint">·</span>}
            <span>{plural(sources, "source")}</span>
          </>
        )}
        {header.removals && (
          <>
            {(verdict || confidence || credence || header.sources) && <span className="w-faint">·</span>}
            <span>{plural(removals, "removal")}</span>
          </>
        )}
      </div>
      {audit && (
        <div className="w-review-facts">
          <Pill tone={audit.tone} title={audit.title}>
            {audit.text}
          </Pill>
          <Tip>Audit checked the Redactor&apos;s work on this version: that what it removed followed the policy and that the reasoning left still supported the verdict.</Tip>
        </div>
      )}
      {unread && <div className="w-review-unread">{unread}</div>}
      {first.kind_of_thing === "view" && (
        <div className="w-review-unread">
          A view goes whole or not at all: it is released once every part is consented to, with nothing removed and nothing held.{" "}
          <Link href={`/gates/${first.gate_id}?tab=views`}>Release it whole in one step, or hold it</Link>
        </div>
      )}
      {first.leaves_once && <div className="w-review-unread">{first.leaves_once}</div>}

      {entry.rows.map((row) => {
        const key = `${row.item_id}:${row.part ?? "page"}`;
        const others = row.rests_on.filter((r) => r.party.id !== party.id);
        const mine = row.held?.find((h) => h.party.id === party.id);
        const proposes = row.the_redactor_proposes;
        // A held part is decided for now: it cannot be ticked, and is lifted from where it stands.
        const held = !!mine || !!row.held_by_the_redactor;
        const cls = ["w-review-part", row.redactor_least_sure && !held && "w-unsure", held && "w-held"].filter(Boolean).join(" ");
        return (
          <div className={cls} key={key}>
            <div className="w-review-part-h">
              <input type="checkbox" name="item" value={key} id={`tick-${key}`} disabled={held} title={held ? "Held. Lift the hold to decide it." : undefined} />
              <label htmlFor={`tick-${key}`}>
                {row.part === null ? (
                  <>
                    <b>{isPage ? "The page itself" : `The ${(KIND_ONE[first.kind_of_thing] ?? "item").toLowerCase()} itself`}</b>
                    <span>· {isPage ? "its verdict and the facts always shown with it" : "the facts always shown with it"}</span>
                  </>
                ) : (
                  <>
                    <b>Part {row.part}</b>
                    <span>· {capital(row.kind)}</span>
                  </>
                )}
              </label>
              {row.part === null && (
                <Tip>
                  {`Consenting to this releases what is shown whenever the ${isPage ? "page" : "item"} is released${isPage ? ": its verdict" : ""}. Holding it holds the whole item, whatever is decided about its parts.`}
                </Tip>
              )}
              <span className="w-spacer w-row" style={{ gap: 6 }}>
                {row.referred_by_the_redactor && (
                  <Pill tone="warn" title={`Referred ${shortWhen(row.referred_by_the_redactor.since)}`}>
                    Redactor asks you · would {row.referred_by_the_redactor.recommends === "hold" ? "hold" : "let through"}
                  </Pill>
                )}
                {row.redactor_least_sure && !row.referred_by_the_redactor && <Pill tone="warn">Least sure</Pill>}
                {mine && (
                  <Pill tone="neu" title={mine.since ? `Since ${shortWhen(mine.since)}` : undefined}>
                    Held for {mine.party.name}
                    {mine.reason ? `: ${mine.reason}` : ""}
                  </Pill>
                )}
                {row.held_by_the_redactor ? (
                  <Pill tone="neu" title={`Since ${shortWhen(row.held_by_the_redactor.since)}`}>
                    Held by the Redactor: {row.held_by_the_redactor.reason}
                  </Pill>
                ) : row.delayed_until ? (
                  <Pill tone="info">Redactor: delay to {shortWhen(row.delayed_until)}</Pill>
                ) : (
                  <Pill tone={proposes === "let through" ? "neu" : proposes === "hold" ? "bad" : "info"}>Redactor: {proposes}</Pill>
                )}
                {(held || row.delayed_until) && (
                  <button
                    className="w-btn w-sm"
                    type="submit"
                    name="lift_one"
                    value={key}
                    title={held ? "Lift the hold. The part waits for a decision again." : "Lift the delay. The part goes as soon as it is consented."}
                  >
                    {held ? "Lift hold" : "Lift delay"}
                  </button>
                )}
              </span>
            </div>
            {row.part === null ? (
              <details className="w-review-part-n">
                <summary>Everything always shown, as recorded</summary>
                <pre className="w-code">{JSON.stringify(row.always_released ?? {}, null, 2)}</pre>
              </details>
            ) : (
              <div className="w-review-part-b">
                <Shown item={row} canRestore={mayRestore(row)} />
              </div>
            )}
            {(row.removals ?? [])
              .filter((r) => r.redactor_note)
              .map((r, i) => (
                <div className="w-review-part-n" key={`n${i}`}>
                  Redactor&apos;s note on &ldquo;{r.passage}&rdquo; ({r.category}): {r.redactor_note}
                </div>
              ))}
            {(row.why_referred ?? []).map((why, i) => (
              <div className="w-review-part-n w-warn" key={`r${i}`}>
                <Icon name="warn" size={13} />
                {why}
              </div>
            ))}
            {row.referred_by_the_redactor && (row.why_referred ?? []).length === 0 && (
              <div className="w-review-part-n w-warn">
                <Icon name="warn" size={13} />
                The Redactor asks a person to decide this, and would {row.referred_by_the_redactor.in_words}. Why is written at the label the{" "}
                {isPage ? "page" : "item"} was written at.
              </div>
            )}
            {(row.why_least_sure ?? []).map((why, i) => (
              <div className="w-review-part-n w-warn" key={`w${i}`}>
                <Icon name="warn" size={13} />
                Least sure: {why}
              </div>
            ))}
            {row.redactor_least_sure && !row.referred_by_the_redactor && (row.why_least_sure ?? []).length === 0 && (
              <div className="w-review-part-n w-warn">
                <Icon name="warn" size={13} />
                Least sure. Why is written at the label the page was written at.
              </div>
            )}
            {others.length > 0 && (
              <div className="w-review-part-n">
                Also rests on
                {others.map((o, i) => (
                  <span key={o.party.id} className="w-row" style={{ gap: 4 }}>
                    <Party name={o.party.name} />
                    <span className={o.standing === "consented" ? "w-ok-ink" : o.standing === "held" ? "w-bad-ink" : undefined}>{STANDING[o.standing]}</span>
                    {i < others.length - 1 && <span className="w-faint">·</span>}
                  </span>
                ))}
                <span className="w-faint">· released once every party consents</span>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function Context({
  entry,
  party,
  release,
}: {
  entry: Entry;
  party: { id: string; name: string };
  release: ReceivedRelease | null;
}) {
  const first = entry.first;
  const boundary = crossingOf(first);
  const header = headerOf(first.always_released);
  const setting = first.decide_for.find((p) => p.id === party.id)?.setting;

  // Where each party the item rests on stands, over all of its parts here.
  const standings = new Map<string, { name: string; held: number; waiting: number; released: number }>();
  for (const r of entry.rows) {
    for (const s of r.rests_on) {
      const e = standings.get(s.party.id) ?? { name: s.party.name, held: 0, waiting: 0, released: 0 };
      e[s.standing === "held" ? "held" : s.standing === "waiting" ? "waiting" : "released"] += 1;
      standings.set(s.party.id, e);
    }
  }
  const removals: Record<string, number> = header.removals ?? {};
  if (!header.removals) {
    for (const r of entry.rows) for (const [c, n] of Object.entries(r.removals_by_category ?? {})) removals[c] = (removals[c] ?? 0) + n;
  }
  const place = (r: QueueItem) => (r.part === null ? "The item" : `Part ${r.part}`);
  const holds = entry.rows.filter((r) => r.held_by_the_redactor || r.delayed_until || (r.held ?? []).length > 0);
  const acts = (release?.acts ?? []).filter((a) => a.page_id === first.page_id);
  const decidable = [...new Set(entry.rows.flatMap((r) => r.decide_for.map((p) => p.name)))];

  return (
    <aside className="w-review-ctx" aria-label="Context">
      <div className="w-review-ctx-s">
        <h3>Where it would go</h3>
        <div className="w-review-ctx-r">
          <Link href={`/gates/${first.gate_id}`} title="This gate's settings">
            <Boundary from={boundary.from} to={boundary.to} words={boundary.words} />
          </Link>
        </div>
        {setting && (
          <div className="w-review-ctx-r">
            <span className="w-muted">Who decides</span>
            <span className="w-spacer">{SETTING_WORDS[setting] ?? setting}</span>
          </div>
        )}
        {/* A private graph's wordings arrive by its gate's own flow, which has no page of its own. */}
        {!first.from_in_words && <div className="w-review-ctx-r">
          <span className="w-muted">Arrived through</span>
          <Link className="w-spacer" href={`/releases/${first.release_id}`} style={{ textAlign: "right" }}>
            {release
              ? `${release.form === "standing" ? "an ongoing flow" : "a one-time request"}${release.asked_by ? ` from ${release.asked_by}` : ""}, ${shortDay(release.asked_at)}`
              : "its flow"}
          </Link>
        </div>}
        {first.policy && (
          <div className="w-review-ctx-r">
            <span className="w-muted">Policy</span>
            <span className="w-spacer">
              v{first.policy.version} · <span className="w-mono w-faint" title={first.policy.hash}>{first.policy.hash.slice(0, 6)}</span>
            </span>
          </div>
        )}
        {first.waiting_since && (
          <div className="w-review-ctx-r">
            <span className="w-muted">Checked</span>
            <span className="w-spacer">{shortWhen(first.waiting_since)}</span>
          </div>
        )}
      </div>
      <div className="w-review-ctx-s">
        <h3>Needs consent from</h3>
        {[...standings.entries()].map(([id, s]) => (
          <div className="w-review-ctx-r" key={id}>
            <Party name={s.name} />
            <span className="w-spacer">
              {s.held > 0 ? (
                <Pill tone="bad">holding</Pill>
              ) : s.waiting > 0 ? (
                <Pill tone="neu">not decided</Pill>
              ) : (
                <Pill tone="ok">consented</Pill>
              )}
            </span>
          </div>
        ))}
        {decidable.length > 0 && <div className="w-small w-muted">You can consent for {decidable.join(", ")}.</div>}
      </div>
      <div className="w-review-ctx-s">
        <h3>Removed by the Redactor</h3>
        {Object.keys(removals).length === 0 ? (
          <span className="w-small w-muted">Nothing removed</span>
        ) : (
          Object.entries(removals).map(([c, n]) => (
            <div className="w-review-ctx-r" key={c}>
              <span>{c}</span>
              <span className="w-spacer w-num">{n}</span>
            </div>
          ))
        )}
      </div>
      {holds.length > 0 && (
        <div className="w-review-ctx-s">
          <h3>Holds and delays</h3>
          {holds.map((r) => (
            <div key={`${r.part}`} className="w-small" style={{ padding: "3px 0" }}>
              <b style={{ fontWeight: 500 }}>{place(r)}</b>
              {r.held_by_the_redactor && (
                <div className="w-muted">
                  Held by the Redactor · {r.held_by_the_redactor.reason} · {shortDay(r.held_by_the_redactor.since)}
                </div>
              )}
              {r.delayed_until && <div className="w-muted">Delayed to {shortWhen(r.delayed_until)}</div>}
              {(r.held ?? []).map((h) => (
                <div className="w-muted" key={h.party.id}>
                  Held for {h.party.name}
                  {h.reason ? ` · ${h.reason}` : ""}
                  {h.since ? ` · ${shortDay(h.since)}` : ""}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      {acts.length > 0 && (
        <div className="w-review-ctx-s">
          <h3>History</h3>
          {acts.slice(-6).map((a, i) => (
            <div className="w-line" key={i}>
              <time dateTime={a.at}>{shortDay(a.at)}</time>
              <span>
                {capital(a.by)} {a.what}
                {a.on ? ` ${a.on}` : ""}
                {a.for_party ? ` for ${a.for_party}` : ""}
                {a.reason ? `: ${a.reason}` : ""}
              </span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}

function Rules({ queue }: { queue: { acts: Record<string, string>; note: string; not_reading_the_label?: string } }) {
  return (
    <details className="w-review-rules">
      <summary>What you can do here, and what nobody can</summary>
      <ul>
        {Object.entries(queue.acts)
          // Review offers no separate approve: "Tick all" and consent do it, a held part being left unticked.
          .filter(([act]) => act !== "approve")
          .map(([act, words]) => (
          <li key={act}>
            <b>{act === "consent" ? "Consent" : capital(act)}.</b> {words}
          </li>
        ))}
        <li>
          <b>No text is edited.</b> Each part is hashed as it stands, and the people it is released to check what they read against that hash.
          A passage can be removed and marked, or put back as written, and a part can be held; no word can be changed.
        </li>
        <li>
          <b>Consent is not taken back.</b> Once a part is released, people have read it. A hold or a delay can be lifted later; a consent
          cannot be undone.
        </li>
        <li>
          <b>A hold gives a reason from a fixed list.</b> It is all the other side is told, beside who holds the part and since when. Nobody
          checks it.
        </li>
        <li>
          <b>The other side sees how much waits.</b> Not what it says: how many items, of what kinds, for how long, and whether on the
          Redactor or on a person. How each gate is set is on <Link href="/gates">Boundaries</Link>.
        </li>
      </ul>
      {queue.not_reading_the_label && <p className="w-help">{queue.not_reading_the_label}</p>}
      <p className="w-help">{queue.note}</p>
    </details>
  );
}
