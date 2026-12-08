"use client";

import { ActingLine, useActingBlocked } from "@/components/account/ActingAs";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ClaimPreview, Cited, Owls, Prose } from "./prose";
import { PageView } from "./pages/[id]/PageView";
import { WorkProgress, workOf } from "./WorkProgress";
import { PUBLIC_GRAPH_CHOICE, StartAtLabel, labelReady } from "../../components/inside/StartAtLabel";
import type { MyLabels } from "../../lib/admin-api";
import { GettingOwls } from "../../components/GettingOwls";
import type { OwlSource } from "../../lib/owl-source";
import {
  MandateProposal,
  type MandateView,
} from "../../components/account/MandateProposal";
import type {
  AssistantCitationView,
  AssistantConversationView,
  PageView as PageData,
  AssistantHeldActionView,
  AssistantMessageView,
  AssistantModelView,
  GuestTermsView,
} from "../../lib/account-api";

// A conversation with the Assistant: the agent that works for the signed-in
// user with their account's tools. The transcript is the page. Under a reply
// sit what it cites from the graph, what the run did and cost, and cards:
// an action waiting on the user (one that spends owls on the graph or
// publishes under their name), a receipt for one that ran, and a granting
// conversation the Assistant held for them.
//
// The Assistant has no cap: its work is charged as it runs, so the page
// always shows what the conversation has cost, what the running reply has
// cost so far, the balance, and a stop button.

type Convo = AssistantConversationView;

const POLL_MS = 1_500;

/** A tool's input as the person would check it: one line per field. */
function InputFields({ input }: { input: Record<string, unknown> }) {
  const entries = Object.entries(input);
  if (entries.length === 0) return null;
  return (
    <dl className="ask-fields">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{key.replace(/_/g, " ")}</dt>
          <dd>{typeof value === "string" ? value : JSON.stringify(value, null, 1)}</dd>
        </div>
      ))}
    </dl>
  );
}

function resultText(action: AssistantHeldActionView): string {
  const text = action.result?.text ?? "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function HeldCard({
  conversationId,
  action,
  onChange,
}: {
  conversationId: string;
  action: AssistantHeldActionView;
  onChange: (convo: Convo) => void;
}) {
  const [busy, setBusy] = useState<"run" | "decline" | null>(null);
  const [allow, setAllow] = useState<"" | "conversation" | "always">("");
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: "run" | "decline") => {
    if (busy) return;
    setBusy(decision);
    setError(null);
    try {
      const res = await fetch(
        `/api/assistant/conversations/${conversationId}/held/${action.id}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            decision,
            ...(decision === "run" && allow ? { allow: { scope: allow } } : {}),
          }),
        }
      );
      const data = await res.json();
      if (data.conversation) onChange(data.conversation);
      if (!res.ok) setError(data.error ?? "That did not go through. Nothing was done.");
    } catch {
      setError("That did not go through. Nothing was done.");
    } finally {
      setBusy(null);
    }
  };

  const waiting = action.status === "held";
  // What the action set going in the graph, followed live in the card.
  const work = action.status === "done" ? workOf(action.result?.text) : null;
  const state = waiting
    ? "Waiting for you"
    : action.status === "running"
      ? "Running"
      : action.status === "declined"
        ? "You declined this"
        : action.ran_without_asking
          ? action.status === "done"
            ? "Ran without asking"
            : "Tried without asking; it failed"
          : action.status === "done"
            ? "You ran this"
            : "You ran this; it failed";

  return (
    <aside className={`ask-card ask-card-${action.status}`}>
      <p className="sc">{state}</p>
      <p className="ask-card-title">
        {action.label} <code>{action.tool}</code>
      </p>
      <InputFields input={action.input} />
      {waiting && (
        <div className="ask-card-actions">
          <button className="order-button" onClick={() => void decide("run")} disabled={!!busy}>
            {busy === "run" ? "running…" : "Run it"}
          </button>
          <button className="linklike" onClick={() => void decide("decline")} disabled={!!busy}>
            {busy === "decline" ? "declining…" : "Decline"}
          </button>
          <label className="ask-allow">
            <select
              value={allow}
              onChange={(e) => setAllow(e.target.value as typeof allow)}
              disabled={!!busy}
              aria-label={`Whether to ask again before: ${action.kind_label}`}
            >
              <option value="">Ask me each time</option>
              <option value="conversation">Don&rsquo;t ask again in this conversation</option>
              <option value="always">Don&rsquo;t ask again, in any conversation</option>
            </select>
            {allow && <span>Applies to: {action.kind_label.toLowerCase()}.</span>}
          </label>
        </div>
      )}
      {waiting && (
        <span className="order-caption">
          Nothing has happened yet. The Assistant prepared this and cannot run it: it waits
          for you because it spends owls or publishes under your name. The Assistant learns
          what you chose with your next message.
        </span>
      )}
      {action.ran_without_asking && (
        <span className="order-caption">
          You allow this kind of action to run without asking ({action.kind_label.toLowerCase()}).
        </span>
      )}
      {work && <WorkProgress work={work} />}
      {action.result?.text && (
        <details className="ask-result">
          <summary>
            {action.status === "failed" ? "What came back" : work ? "The record as returned" : "The result"}
          </summary>
          <pre>{resultText(action)}</pre>
        </details>
      )}
      {error && <p className="form-error">{error}</p>}
    </aside>
  );
}

interface GrantThreadView {
  id: string;
  status: "active" | "proposed" | "funded" | "declined" | "abandoned";
  messages: Array<{ role: "user" | "assistant"; content: string; at: string; via?: "assistant" }>;
  mandate: MandateView | null;
  grant_id: string | null;
  turn?: { state: "replying" | "idle" | "failed"; partial?: string | null; error?: string | null };
}

/** A granting conversation the Assistant held for the user, read in place. */
function GrantThread({ id }: { id: string }) {
  const [thread, setThread] = useState<GrantThreadView | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const res = await fetch(`/api/grant-conversations/${id}`, { cache: "no-store" });
        if (cancelled) return;
        if (!res.ok) {
          setMissing(true);
          return;
        }
        const data = (await res.json()) as { conversation: GrantThreadView };
        setThread(data.conversation);
        if (data.conversation.turn?.state === "replying") timer = setTimeout(read, POLL_MS);
      } catch {
        if (!cancelled) timer = setTimeout(read, POLL_MS * 2);
      }
    };
    void read();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [id]);

  if (missing) return null;
  return (
    <aside className="ask-card">
      <p className="sc">With the Grantmaker</p>
      {!thread && <p className="convo-thinking">loading the conversation…</p>}
      {thread && (
        <div className="ask-thread" role="log">
          {thread.messages.map((m, i) => (
            <div
              key={`${m.at}-${i}`}
              className={m.role === "user" ? "convo-msg convo-user" : "convo-msg convo-agent"}
            >
              <span className="sc convo-who">
                {m.role !== "user" ? "grantmaker" : m.via === "assistant" ? "your assistant" : "you"}
              </span>
              {m.role === "user" ? (
                <div className="convo-body">{m.content}</div>
              ) : (
                <Prose content={m.content} />
              )}
            </div>
          ))}
          {thread.turn?.state === "replying" && (
            <div className="convo-msg convo-agent">
              <span className="sc convo-who">grantmaker</span>
              {thread.turn.partial ? (
                <Prose content={thread.turn.partial} />
              ) : (
                <div className="convo-body convo-thinking">surveying the graph…</div>
              )}
            </div>
          )}
        </div>
      )}
      {thread?.turn?.state === "failed" && (
        <p className="form-error">
          The Grantmaker could not reply{thread.turn.error ? ` (${thread.turn.error})` : ""}.
        </p>
      )}
      {thread?.status === "proposed" && thread.mandate && (
        <MandateProposal
          key={JSON.stringify(thread.mandate)}
          conversationId={thread.id}
          mandate={thread.mandate}
        />
      )}
      {thread?.status === "funded" && thread.grant_id && (
        <p className="order-line">
          Funded. <Link href={`/mandates/${thread.grant_id}`}>See the mandate</Link>.
        </p>
      )}
    </aside>
  );
}

/** A page the Assistant saved: opens beside the chat. A deleted page shows nothing. */
function PageCard({ id, onOpen }: { id: string; onOpen: (id: string) => void }) {
  const [title, setTitle] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/assistant/pages/${id}`, { cache: "no-store" })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) return setMissing(true);
        setTitle(((await res.json()) as { page: { title: string } }).page.title);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [id]);
  if (missing) return null;
  return (
    <aside className="ask-card ask-card-page">
      <p className="sc">Saved as a page</p>
      <p className="ask-card-title">
        <Link
          href={`/ask/pages/${id}`}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey) return;
            if (!window.matchMedia("(min-width: 1100px)").matches) return;
            e.preventDefault();
            onOpen(id);
          }}
        >
          {title ?? "Open the page"}
        </Link>
      </p>
    </aside>
  );
}

/** A saved page, read beside the chat. */
function PagePanel({ id }: { id: string }) {
  const [page, setPage] = useState<PageData | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setPage(null);
    setMissing(false);
    fetch(`/api/assistant/pages/${id}`, { cache: "no-store" })
      .then(async (res) => {
        if (cancelled) return;
        if (!res.ok) return setMissing(true);
        setPage(((await res.json()) as { page: PageData }).page);
      })
      .catch(() => !cancelled && setMissing(true));
    return () => {
      cancelled = true;
    };
  }, [id]);
  if (missing) return <p className="order-line">This page is no longer there.</p>;
  if (!page) return <p className="convo-thinking">loading the page…</p>;
  return (
    <>
      <h2 className="ask-panel-title">{page.title}</h2>
      <PageView page={page} embedded />
    </>
  );
}

function ReplyFoot({ message }: { message: AssistantMessageView }) {
  const parts: ReactNode[] = [];
  if (message.stopped) {
    parts.push(
      <span key="stopped" className="ask-stopped">
        {message.stopped === "user" ? "You stopped this reply" : "Stopped: your balance ran out"}
      </span>
    );
  }
  if (message.worked && message.worked.length > 0) {
    const steps = message.worked.reduce((n, w) => n + w.count, 0);
    parts.push(
      <span
        key="worked"
        title={message.worked
          .map((w) => (w.count > 1 ? `${w.tool} ×${w.count}` : w.tool))
          .join(", ")}
      >
        {steps} {steps === 1 ? "step" : "steps"}
      </span>
    );
  }
  if (typeof message.cost_micro_usd === "number") {
    parts.push(
      <span key="cost">
        <Owls microUsd={message.cost_micro_usd} /> owls
      </span>
    );
  }
  if (parts.length === 0) return null;
  return <p className="ask-foot">{parts}</p>;
}

/** A tool's name as a phrase: "search_claims" reads "search claims". */
function toolPhrase(tool: string): string {
  return tool.replace(/_/g, " ");
}

/**
 * The latest steps, a run of the same call shown once with its count: a
 * read that waits on the Grantmaker repeats until the reply lands.
 */
function collapsedSteps(
  activity: Array<{ tool: string; about: string | null }>
): Array<{ tool: string; about: string | null; times: number }> {
  const out: Array<{ tool: string; about: string | null; times: number }> = [];
  for (const a of activity) {
    const last = out.at(-1);
    if (last && last.tool === a.tool && last.about === a.about) last.times += 1;
    else out.push({ ...a, times: 1 });
  }
  return out;
}

/** A running turn as its event stream reports it. */
interface Live {
  partial: string;
  /** The model turn the text belongs to; a new one starts the text over. */
  turn: number;
  note: string | null;
  activity: Array<{ tool: string; about: string | null }>;
}
const EMPTY_LIVE: Live = { partial: "", turn: -1, note: null, activity: [] };

/** Signing in, coming back to where the visitor is. */
function SignInLink({ children }: { children: ReactNode }) {
  const [here, setHere] = useState("/ask");
  useEffect(() => setHere(window.location.pathname + window.location.search), []);
  return <Link href={`/signin?callbackUrl=${encodeURIComponent(here)}`}>{children}</Link>;
}

/**
 * What a guest is told beside the composer: that they are a guest, what
 * they have, the bounds, and that an account keeps the conversation.
 */
function GuestLine({
  terms,
  balanceMicroUsd,
  started,
  modelName,
}: {
  terms: GuestTermsView;
  modelName: string | undefined;
  balanceMicroUsd: number;
  started: boolean;
}) {
  return (
    <p className="ask-guest">
      {started ? (
        <>
          Guest · <Owls microUsd={balanceMicroUsd} /> left.
        </>
      ) : (
        <>
          Try it without an account: {terms.owls} free owls{modelName ? ` on ${modelName}` : ""}.
        </>
      )}{" "}
      <SignInLink>Make an account</SignInLink>
      {terms.signup_owls > 0 ? ` for ${terms.signup_owls} more` : ""} and to keep{" "}
      {started ? "this conversation" : "your conversations"}.
    </p>
  );
}

type Panel = { type: "claim"; citation: AssistantCitationView } | { type: "page"; id: string } | null;

export function AssistantConversation({
  initial,
  models,
  balanceMicroUsd,
  allowedAlways,
  kindLabels,
  nodeId,
  question,
  sendOnOpen = false,
  startLabels,
  publicGraph,
  owlSource,
  guest,
  children,
}: {
  initial: Convo | null;
  models: AssistantModelView[];
  balanceMicroUsd: number;
  allowedAlways: string[];
  kindLabels: Record<string, string>;
  /** The node whose page the conversation is being opened from, if any. */
  nodeId?: string;
  /** A question written on another page's ask box, not yet sent. */
  question?: string;
  /**
   * Send the question as the page opens (the home page's box), where nothing
   * is left for the person to choose: a label to start at, owls to spend.
   * Otherwise it waits in the composer.
   */
  sendOnOpen?: boolean;
  /** Where the deployment holds material at more than one label: the labels a new conversation may start at. */
  startLabels?: MyLabels | null;
  /**
   * Set where the person may ask the public graph's own Assistant as the
   * organisation from here (docs/outward-acts.md, "Asking the public
   * Assistant"): offered beside the labels for a new conversation.
   */
  publicGraph?: { organisation: string | null } | null;
  /** Where the person gets more owls here: bought, or created by an administrator (#1095). */
  owlSource: OwlSource;
  /**
   * Set for a visitor with no account (docs/accounts.md, "Guests"): the
   * terms they use the Assistant on, which the page states before the first
   * message and keeps beside the composer, with the way to make an account.
   */
  guest?: GuestTermsView | null;
  /** What an empty conversation shows above the composer. */
  children?: ReactNode;
}) {
  const router = useRouter();
  const [convo, setConvo] = useState<Convo | null>(initial);
  // Acting as an organization, the Assistant's work is its spend (docs/organizations.md).
  const blocked = useActingBlocked("spend");
  const [draft, setDraft] = useState(question ?? "");
  const [label, setLabel] = useState("");
  const [model, setModel] = useState(
    initial?.model ?? models.find((m) => m.default)?.id ?? models[0]?.id ?? ""
  );
  const [always, setAlways] = useState(initial?.allowed_kinds.always ?? allowedAlways);
  const [sending, setSending] = useState(false);
  // A message written while a reply runs: kept here and sent when the turn
  // ends, whether it finishes or is stopped, as chat composers do.
  const [queued, setQueued] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The side panel: what is kept open there, and what a hovered citation
  // shows over it for as long as the pointer stays.
  const [pinned, setPinned] = useState<Panel>(null);
  const [preview, setPreview] = useState<AssistantCitationView | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);

  const replying = convo?.turn.state === "replying";
  const balance = convo?.balance_micro_usd ?? balanceMicroUsd;
  const heldById = new Map((convo?.held_actions ?? []).map((h) => [h.id, h]));
  const cite = { onPreview: setPreview, onPick: (c: AssistantCitationView) => setPinned({ type: "claim", citation: c }) };

  // Read the conversation while its turn runs: what it is doing, the reply
  // as it forms, and the bill.
  const id = convo?.id;
  useEffect(() => {
    if (!id || !replying) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/assistant/conversations/${id}`, { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { conversation?: Convo };
        if (data.conversation && !cancelled) {
          setConvo(data.conversation);
          // The sidebar's list shows the conversation's title and state.
          if (data.conversation.turn.state !== "replying") router.refresh();
        }
      } catch {
        // a dropped read; the next tick tries again
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [id, replying, router]);

  // The same turn as a stream: text as it is written and steps as they
  // start, ahead of the once-a-second saved state the reads above return.
  // If the stream cannot be opened or drops, the reads carry on alone.
  const [live, setLive] = useState<Live | null>(null);
  useEffect(() => {
    if (!id || !replying || typeof EventSource === "undefined") return;
    let closed = false;
    let retries = 0;
    let source: EventSource | null = null;
    const connect = () => {
      if (closed) return;
      source = new EventSource(`/api/assistant/conversations/${id}/stream`);
      const on = (name: string, handle: (data: never) => void) =>
        source!.addEventListener(name, (e) => {
          try {
            handle(JSON.parse((e as MessageEvent).data) as never);
          } catch {
            // an event that does not parse is skipped
          }
        });
      on("state", (turn: Convo["turn"] & { turn?: number }) =>
        setLive({
          partial: turn.partial ?? "",
          turn: turn.turn ?? -1,
          note: turn.note,
          activity: turn.activity ?? [],
        })
      );
      on("text", (e: { turn: number; delta: string }) =>
        setLive((l) => {
          const base = l ?? EMPTY_LIVE;
          // Text already held with no turn yet came from the opening state:
          // the first delta continues it.
          const same = base.turn === e.turn || (base.turn === -1 && base.partial !== "");
          return { ...base, turn: e.turn, partial: same ? base.partial + e.delta : e.delta };
        })
      );
      on("activity", (e: { tool: string; about: string | null }) =>
        setLive((l) => ({ ...(l ?? EMPTY_LIVE), activity: [...(l ?? EMPTY_LIVE).activity, e].slice(-12) }))
      );
      on("note", (e: { note: string }) => setLive((l) => ({ ...(l ?? EMPTY_LIVE), note: e.note })));
      on("done", () => {
        closed = true;
        source?.close();
        // The turn has ended and is saved: read it now, not on the next tick.
        void fetch(`/api/assistant/conversations/${id}`, { cache: "no-store" })
          .then((res) => (res.ok ? res.json() : null))
          .then((data: { conversation?: Convo } | null) => {
            if (data?.conversation) {
              setConvo(data.conversation);
              router.refresh();
            }
          })
          .catch(() => undefined);
      });
      source.onerror = () => {
        source?.close();
        // A stream cut by a time limit is reopened; one that never opens is left.
        if (!closed && retries++ < 5) setTimeout(connect, 1_000 * retries);
        else setLive(null);
      };
    };
    connect();
    return () => {
      closed = true;
      source?.close();
      setLive(null);
    };
  }, [id, replying, router]);

  // Follow the reply down the page unless the reader has scrolled up.
  const activityCount = (live?.activity ?? convo?.turn.activity)?.length ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [convo?.messages.length, convo?.turn.partial, live?.partial, activityCount, replying]);

  const send = async (text?: string) => {
    const message = (text ?? draft).trim();
    if (!message || sending) return;
    if (replying) {
      setQueued((q) => (q ? `${q}\n\n${message}` : message));
      setDraft("");
      return;
    }
    if (!convo && !labelReady(startLabels, label)) {
      setError("Choose the label this conversation works at first.");
      return;
    }
    setSending(true);
    setError(null);
    atBottom.current = true;
    if (!convo && label === PUBLIC_GRAPH_CHOICE) {
      // The public graph's own Assistant: the conversation is held there, under the organisation's account.
      try {
        const res = await fetch(`/api/outside/assistant/conversations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message }),
        });
        const data = await res.json();
        if (!res.ok || !data.conversation_id) {
          setError(data.error ?? "Your message was not sent to the public graph.");
          return;
        }
        router.push(`/ask/public/${data.conversation_id}`);
        router.refresh();
      } catch {
        setError("The public graph could not be reached. Your message was not sent.");
      } finally {
        setSending(false);
      }
      return;
    }
    try {
      const res = convo
        ? await fetch(`/api/assistant/conversations/${convo.id}/messages`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ message }),
          })
        : await fetch(`/api/assistant/conversations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              message,
              model,
              ...(nodeId ? { node_id: nodeId } : {}),
              ...(label ? { label } : {}),
            }),
          });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Your message was not sent.");
        // A queued message that did not go goes back to the composer.
        if (text !== undefined) setDraft((d) => (d ? `${message}\n\n${d}` : message));
      } else if (!convo) {
        // The conversation has an address of its own from its first message.
        // One sent as the page opened takes the place of the page's address,
        // so that going back does not send it again.
        const to = `/ask/c/${data.conversation.id}`;
        if (openedWith.current) router.replace(to);
        else router.push(to);
        router.refresh();
        return;
      } else {
        if (text === undefined) setDraft("");
        setConvo(data.conversation);
      }
    } catch {
      setError("The Assistant could not be reached. Your message was not sent.");
      if (text !== undefined) setDraft((d) => (d ? `${message}\n\n${d}` : message));
    } finally {
      setSending(false);
    }
  };

  // The home page's question, sent once as the page opens.
  const openedWith = useRef(false);
  useEffect(() => {
    if (!sendOnOpen || openedWith.current || convo || blocked) return;
    if (!draft.trim() || balance <= 0 || !labelReady(startLabels, label)) return;
    openedWith.current = true;
    void send();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendOnOpen, blocked]);

  // The turn has ended: send what was written while it ran.
  useEffect(() => {
    if (replying || sending || !queued || !convo) return;
    const message = queued;
    setQueued(null);
    void send(message);
  }, [replying, sending, queued, convo?.id]);

  const stop = async () => {
    if (!convo) return;
    setConvo({ ...convo, turn: { ...convo.turn, stopping: true } });
    await fetch(`/api/assistant/conversations/${convo.id}/stop`, { method: "POST" }).catch(
      () => undefined
    );
  };

  const chooseModel = async (next: string) => {
    setModel(next);
    if (!convo) return;
    try {
      const res = await fetch(`/api/assistant/conversations/${convo.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: next }),
      });
      const data = await res.json();
      if (res.ok && data.conversation) setConvo(data.conversation);
      else setError(data.error ?? "The model was not changed.");
    } catch {
      setError("The model was not changed.");
    }
  };

  const toggleAlways = async (kind: string, on: boolean) => {
    const next = on ? [...new Set([...always, kind])] : always.filter((k) => k !== kind);
    const before = always;
    setAlways(next);
    try {
      const res = await fetch(`/api/assistant/allowance`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kinds: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setAlways(data.kinds);
    } catch {
      setAlways(before);
      setError("That setting was not saved.");
    }
  };

  const remove = async () => {
    if (!convo) return;
    if (!window.confirm("Delete this conversation? What it cost stays in your owl history.")) return;
    const res = await fetch(`/api/assistant/conversations/${convo.id}`, { method: "DELETE" });
    if (res.ok) {
      router.push("/ask");
      router.refresh();
    } else setError("The conversation was not deleted.");
  };

  const labels = convo?.allowed_kinds.labels ?? kindLabels;
  const inConversation = convo?.allowed_kinds.conversation ?? [];
  const allowedCount = new Set([...always, ...inConversation]).size;
  const offered = convo?.models ?? models;
  const shown: Panel = preview ? { type: "claim", citation: preview } : pinned;
  // The right panel is there only when it has something to show, or might at
  // a pointer's touch: a reply with citations keeps it, so that pointing at
  // one does not narrow the column under the pointer.
  const hasPanel = !!shown || (convo?.messages ?? []).some((m) => (m.citations?.length ?? 0) > 0);
  // What the running turn shows: the stream's, where there is one.
  const activity = live?.activity ?? convo?.turn.activity ?? [];
  const runningNote = live ? live.note : (convo?.turn.note ?? null);
  const runningText = live ? live.partial : (convo?.turn.partial ?? "");

  return (
    <div
      className={`ask-chat${!hasPanel ? " ask-chat-no-panel" : pinned?.type === "page" ? " ask-chat-wide-panel" : ""}`}
    >
      <div className="ask-col">
        {convo && (
          <div className="ask-bar">
            <span className="ask-bar-title" title={convo.title}>
              {convo.title}
            </span>
            <button className="linklike danger" onClick={() => void remove()} disabled={replying}>
              Delete
            </button>
          </div>
        )}

        <div
          className="ask-scroll"
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          <div className="ask-transcript" role="log">
            {!convo && children}
            {convo?.messages.map((m, i) =>
              m.role === "user" ? (
                <div key={`${m.at}-${i}`} className="ask-msg ask-msg-user">
                  <div className="ask-bubble">{m.content}</div>
                </div>
              ) : (
                <div key={`${m.at}-${i}`} className="ask-msg ask-msg-assistant">
                  {m.content ? (
                    <Prose content={m.content} citations={m.citations} cite={cite} />
                  ) : (
                    <div className="convo-body convo-thinking">(no text)</div>
                  )}
                  {/* without a side panel, the cited nodes are listed */}
                  <div className="ask-cited-narrow">
                    <Cited citations={m.citations ?? []} />
                  </div>
                  {(m.cards ?? []).map((card) =>
                    card.type === "held" ? (
                      heldById.has(card.id) && (
                        <HeldCard
                          key={card.id}
                          conversationId={convo.id}
                          action={heldById.get(card.id)!}
                          onChange={setConvo}
                        />
                      )
                    ) : card.type === "page" ? (
                      <PageCard
                        key={card.id}
                        id={card.id}
                        onOpen={(pageId) => setPinned({ type: "page", id: pageId })}
                      />
                    ) : (
                      <GrantThread key={card.id} id={card.id} />
                    )
                  )}
                  <ReplyFoot message={m} />
                </div>
              )
            )}
            {replying && convo && (
              <div className="ask-msg ask-msg-assistant" aria-live="polite">
                {/* what it is doing: its own line, then its latest steps */}
                <ul className="ask-activity">
                  {runningNote && <li className="ask-activity-note">{runningNote}</li>}
                  {collapsedSteps(activity)
                    .slice(-4)
                    .map((a, i) => (
                      <li key={`${activity.length}-${i}`}>
                        {toolPhrase(a.tool)}
                        {a.about && <span> {a.about}</span>}
                        {a.times > 1 && <span className="ask-step-times"> ×{a.times}</span>}
                      </li>
                    ))}
                  {!runningNote && activity.length === 0 && !runningText && (
                    <li className="ask-activity-note">Starting…</li>
                  )}
                </ul>
                {runningText && <Prose content={runningText} />}
              </div>
            )}
            {queued && (
              <div className="ask-msg ask-msg-user ask-msg-queued">
                <div className="ask-bubble">{queued}</div>
                <p className="ask-queued-note">
                  {convo?.turn.stopping ? "Sends once the reply has stopped" : "Sends when this reply ends"} ·{" "}
                  <button
                    className="linklike"
                    onClick={() => {
                      setDraft((d) => (d ? `${queued}\n\n${d}` : queued));
                      setQueued(null);
                    }}
                  >
                    Edit
                  </button>
                </p>
              </div>
            )}
            {convo?.turn.state === "failed" && (
              <p className="form-error">
                The Assistant could not reply{convo.turn.error ? ` (${convo.turn.error})` : ""}.
                Your message is saved; send a short follow-up to ask again.
              </p>
            )}
          </div>
        </div>

        <div className="ask-dock">
          {guest && <GuestLine
              terms={guest}
              balanceMicroUsd={balance}
              started={Boolean(convo)}
              modelName={(convo?.models ?? models)[0]?.name}
            />}
          {guest && balance <= 0 && convo ? (
            <p className="ask-notice">
              Your guest owls are spent. <SignInLink>Make an account</SignInLink> to go on
              {guest.signup_owls > 0 ? ` (${guest.signup_owls} free owls)` : ""}; this conversation
              comes with you.
            </p>
          ) : balance <= 0 && !guest ? (
            <p className="ask-notice">
              Your balance is 0 owls. The Assistant&rsquo;s work is charged in owls at what it
              costs, so it needs some to reply. Searching and reading the graph stay free.{" "}
              <GettingOwls source={owlSource} />
            </p>
          ) : (
            <div className="ask-composer">
              {!convo && (
                <StartAtLabel
                  mine={startLabels}
                  value={label}
                  onChange={setLabel}
                  disabled={sending}
                  publicGraph={publicGraph}
                  what="The Assistant works at this label for the whole conversation: it reads what the label reads, and anything it adds for you is filed there."
                />
              )}
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
                rows={2}
                placeholder={
                  replying
                    ? "Reply… (sends when this reply ends)"
                    : convo
                      ? "Reply…"
                      : "What do you want to know or do?"
                }
                aria-label="Your message"
                autoFocus
              />
              <ActingLine permission="spend" />
              <div className="ask-composer-row">
                {!convo && label === PUBLIC_GRAPH_CHOICE ? (
                  <span className="ask-model">The public graph&rsquo;s Assistant</span>
                ) : offered.length > 1 ? (
                  <select
                    className="ask-model"
                    value={model}
                    onChange={(e) => void chooseModel(e.target.value)}
                    disabled={replying}
                    aria-label="Model"
                  >
                    {offered.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="ask-model">{offered[0]?.name ?? model}</span>
                )}
                {replying ? (
                  <button
                    className="order-button"
                    onClick={() => void stop()}
                    disabled={convo?.turn.stopping}
                  >
                    {convo?.turn.stopping ? "Stopping…" : "Stop"}
                  </button>
                ) : (
                  <button
                    className="order-button"
                    onClick={() => void send()}
                    disabled={sending || blocked || !draft.trim()}
                  >
                    {sending ? "Sending…" : "Send"}
                  </button>
                )}
              </div>
            </div>
          )}
          {error && (
            <p className="form-error">
              {error}
              {guest && (
                <>
                  {" "}
                  <SignInLink>Sign in</SignInLink>
                </>
              )}
            </p>
          )}
          <div className="ask-bill">
            <span>
              {convo ? (
                <>
                  <Owls microUsd={convo.spent_micro_usd} /> owls so far ·{" "}
                </>
              ) : (
                <>Charged at what the work costs, as it runs · </>
              )}
              balance <Owls microUsd={balance} />
            </span>
            {!guest && (
            <details className="ask-allowed">
              <summary>
                {allowedCount === 0
                  ? "Asks before spending or publishing"
                  : `Runs ${allowedCount} kind${allowedCount === 1 ? "" : "s"} of action without asking`}
              </summary>
              <div className="ask-allowed-pop">
                <p className="order-caption">
                  When the Assistant wants to spend owls on the graph or publish under your name,
                  it prepares the action and waits for you to run it. You can let kinds of action
                  run without asking, in every conversation; each still leaves a receipt.
                </p>
                {Object.entries(labels).map(([kind, label]) => (
                  <label key={kind} className="ask-allow-kind">
                    <input
                      type="checkbox"
                      checked={always.includes(kind)}
                      onChange={(e) => void toggleAlways(kind, e.target.checked)}
                    />{" "}
                    {label}
                    {!always.includes(kind) && inConversation.includes(kind) && (
                      <span className="order-caption"> allowed in this conversation</span>
                    )}
                  </label>
                ))}
              </div>
            </details>
            )}
          </div>
        </div>
      </div>

      {hasPanel && (
        <aside className="ask-panel" aria-label="Details">
          {shown?.type === "claim" && <ClaimPreview citation={shown.citation} />}
          {shown?.type === "page" && <PagePanel id={shown.id} />}
          {pinned && !preview && (
            <button className="linklike ask-panel-close" onClick={() => setPinned(null)}>
              Close
            </button>
          )}
        </aside>
      )}
    </div>
  );
}
