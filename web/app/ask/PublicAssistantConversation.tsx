"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Owls, Prose } from "./prose";

// A conversation with the public graph's own Assistant, held by this
// deployment for the organisation (docs/outward-acts.md, "Asking the public
// Assistant"). Everything here was written on minerval.ai and is read from
// there: what the person writes is sent as written, under the organisation's
// account, and each card the Assistant holds there runs only when they press
// it here. Nothing from this deployment goes with it.

export const PUBLIC_SITE = "https://minerval.ai";

interface Message {
  role: "user" | "assistant";
  content: string;
  at: string;
  cards?: Array<{ type: string; id: string }>;
}

interface Held {
  id: string;
  tool: string;
  label: string;
  kind_label: string;
  input: unknown;
  status: "held" | "running" | "done" | "failed" | "declined";
  result: { ok?: boolean; text?: string } | null;
}

export interface PublicConvo {
  id: string;
  title: string;
  messages: Message[];
  held_actions: Held[];
  turn: { state: "idle" | "replying" | "failed"; partial?: string | null; note?: string | null; error?: string | null; stopping?: boolean };
  spent_micro_usd: number;
  balance_micro_usd: number;
}

/** Links the public Assistant writes point at the public graph's own pages, which are on its site, not here. */
function onPublicGraph(content: string, site: string): string {
  return content.replace(/\]\(\/(?!\/)/g, `](${site.replace(/\/+$/, "")}/`);
}

const READ_EVERY_MS = 1500;

export function PublicAssistantConversation({
  initial,
  organisation,
  site,
}: {
  initial: PublicConvo;
  organisation: string | null;
  /** The public graph's web address, where its pages are. */
  site: string | null;
}) {
  const at = site || PUBLIC_SITE;
  const [convo, setConvo] = useState<PublicConvo>(initial);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const replying = convo.turn.state === "replying";

  const reread = useCallback(async () => {
    const res = await fetch(`/api/outside/assistant/conversations/${convo.id}`, { cache: "no-store" });
    if (!res.ok) return;
    const data = (await res.json()) as { conversation?: PublicConvo };
    if (data.conversation) setConvo(data.conversation);
  }, [convo.id]);

  // While it replies, read it again from the public graph until the turn ends.
  useEffect(() => {
    if (!replying) return;
    const timer = setInterval(() => void reread().catch(() => undefined), READ_EVERY_MS);
    return () => clearInterval(timer);
  }, [replying, reread]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [convo.messages.length, convo.turn.partial]);

  const send = async () => {
    const message = draft.trim();
    if (!message || sending || replying) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(`/api/outside/assistant/conversations/${convo.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Your message was not sent.");
        return;
      }
      setDraft("");
      const next = data.the_public_graph?.conversation as PublicConvo | undefined;
      if (next) setConvo(next);
      else await reread();
    } catch {
      setError("The public graph could not be reached. Your message was not sent.");
    } finally {
      setSending(false);
    }
  };

  const stop = async () => {
    setConvo({ ...convo, turn: { ...convo.turn, stopping: true } });
    await fetch(`/api/outside/assistant/conversations/${convo.id}/stop`, { method: "POST" }).catch(() => undefined);
  };

  const heldById = new Map(convo.held_actions.map((h) => [h.id, h]));
  const who = organisation ?? "the organisation";

  return (
    <div className="ask-chat ask-chat-no-panel">
      <div className="ask-col">
        <div className="ask-bar">
          <span className="ask-bar-title" title={convo.title}>
            {convo.title}
          </span>
          <span className="order-caption">On the public graph, as {who}</span>
        </div>

        <div className="ask-scroll" ref={scrollRef}>
          <div className="ask-transcript" role="log">
            <p className="order-caption">
              This is the public graph&rsquo;s Assistant, on minerval.ai, working for {who}. What you write here is sent there
              as you wrote it and shows the public graph what you are asking about. It reads the public graph and nothing in
              this deployment. Its work is paid from {who}&rsquo;s public owls.
            </p>
            {convo.messages.map((m, i) =>
              m.role === "user" ? (
                <div key={`${m.at}-${i}`} className="ask-msg ask-msg-user">
                  <div className="ask-bubble">{m.content}</div>
                </div>
              ) : (
                <div key={`${m.at}-${i}`} className="ask-msg ask-msg-assistant">
                  {m.content ? <Prose content={onPublicGraph(m.content, at)} /> : <div className="convo-body convo-thinking">(no text)</div>}
                  {(m.cards ?? []).map((card) =>
                    card.type === "held" && heldById.has(card.id) ? (
                      <PublicHeldCard
                        key={card.id}
                        conversationId={convo.id}
                        action={heldById.get(card.id)!}
                        organisation={who}
                        onPressed={() => void reread()}
                      />
                    ) : null
                  )}
                </div>
              )
            )}
            {replying && (
              <div className="ask-msg ask-msg-assistant" aria-live="polite">
                <ul className="ask-activity">
                  <li className="ask-activity-note">{convo.turn.note || "Working on the public graph…"}</li>
                </ul>
                {convo.turn.partial && <Prose content={onPublicGraph(convo.turn.partial, at)} />}
              </div>
            )}
            {convo.turn.state === "failed" && (
              <p className="form-error">
                The public Assistant could not reply{convo.turn.error ? ` (${convo.turn.error})` : ""}. Your message is saved
                there; send a short follow-up to ask again.
              </p>
            )}
          </div>
        </div>

        <div className="ask-dock">
          <div className="ask-composer">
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
              placeholder={replying ? "Wait for the reply to end…" : "Reply… (sent to the public graph as you write it)"}
              aria-label="Your message to the public graph's Assistant"
            />
            <div className="ask-composer-row">
              <span className="ask-model">The public graph&rsquo;s Assistant</span>
              {replying ? (
                <button className="order-button" onClick={() => void stop()} disabled={convo.turn.stopping}>
                  {convo.turn.stopping ? "Stopping…" : "Stop"}
                </button>
              ) : (
                <button className="order-button" onClick={() => void send()} disabled={sending || !draft.trim()}>
                  {sending ? "Sending…" : "Send"}
                </button>
              )}
            </div>
          </div>
          {error && <p className="form-error">{error}</p>}
          <div className="ask-bill">
            <span>
              <Owls microUsd={convo.spent_micro_usd} /> public owls so far · {who}&rsquo;s public balance{" "}
              <Owls microUsd={convo.balance_micro_usd} />
            </span>
            <span className="order-caption">Every act it holds waits for you</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function PublicHeldCard({
  conversationId,
  action,
  organisation,
  onPressed,
}: {
  conversationId: string;
  action: Held;
  organisation: string;
  onPressed: () => void;
}) {
  const [busy, setBusy] = useState<"run" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const decide = async (decision: "run" | "decline") => {
    if (busy) return;
    setBusy(decision);
    setError(null);
    try {
      const res = await fetch(`/api/outside/assistant/conversations/${conversationId}/held/${action.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error ?? "That did not go through. Nothing was done.");
      }
      onPressed();
    } catch {
      setError("That did not go through. Nothing was done.");
    } finally {
      setBusy(null);
    }
  };

  const waiting = action.status === "held";
  const state = waiting
    ? "Waiting for you"
    : action.status === "running"
      ? "Running on the public graph"
      : action.status === "declined"
        ? "Declined"
        : action.status === "done"
          ? "Ran on the public graph"
          : "Ran on the public graph; it failed";

  return (
    <aside className={`ask-card ask-card-${action.status}`}>
      <p className="sc">{state}</p>
      <p className="ask-card-title">
        {action.label} <code>{action.tool}</code>
      </p>
      <details className="ask-result">
        <summary>What it would send</summary>
        <pre>{JSON.stringify(action.input, null, 2)}</pre>
      </details>
      {waiting && (
        <>
          <div className="ask-card-actions">
            <button className="order-button" onClick={() => void decide("run")} disabled={!!busy}>
              {busy === "run" ? "running…" : "Run it"}
            </button>
            <button className="linklike" onClick={() => void decide("decline")} disabled={!!busy}>
              {busy === "decline" ? "declining…" : "Decline"}
            </button>
          </div>
          <span className="order-caption">
            Nothing has happened yet. Running it is {organisation}&rsquo;s act on the public graph, done with what its admins
            granted this deployment there, and it goes on this deployment&rsquo;s log of acts under your name.
          </span>
        </>
      )}
      {action.result?.text && (
        <details className="ask-result">
          <summary>{action.status === "failed" ? "What came back" : "The result"}</summary>
          <pre>{action.result.text}</pre>
        </details>
      )}
      {error && <p className="form-error">{error}</p>}
    </aside>
  );
}
