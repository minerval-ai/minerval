"use client";

import { useState } from "react";
import { useViewerSession } from "../useViewerSession";
import { ActingLine, useActing, useActingBlocked } from "@/components/account/ActingAs";

// "Ask this mandate": a request put to a mandate another graph published here
// (docs/published-pages.md, "A published mandate"). It is a propose_request
// addressed to the mandate, reviewed like any contribution. Once admitted it
// is filed as an ordinary request on this graph, addressed to the mandate, and
// its record shows what the publisher did about it.

type SubmitState = { kind: "idle" } | { kind: "sending" } | { kind: "sent"; contributionId: string | null } | { kind: "error"; message: string };

export function AskPublishedMandate({ faceId, name, publisher }: { faceId: string; name: string; publisher: string }) {
  const session = useViewerSession();
  const acting = useActing();
  const blocked = useActingBlocked("speak");
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SubmitState>({ kind: "idle" });
  const field = (id: string) => `ask-${faceId}-${id}`;

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const said = (k: string) => String(data.get(k) ?? "").trim();
    setStatus({ kind: "sending" });
    try {
      const res = await fetch("/api/contributions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contribution_type: "propose_request",
          addressed_to_mandate: faceId,
          content: [
            `A request put to "${name}", a mandate ${publisher} published here.`,
            `What it asks: ${said("ask")}`,
            `Why it matters: ${said("why")}`,
            `What would satisfy it: ${said("satisfied_by")}`,
          ].join("\n\n"),
          evidence_urls: said("evidence")
            .split(/\n+/)
            .map((s) => s.trim())
            .filter(Boolean),
        }),
      });
      const body = (await res.json().catch(() => null)) as { contribution?: { id?: string }; error?: string } | null;
      if (res.ok) setStatus({ kind: "sent", contributionId: body?.contribution?.id ?? null });
      else setStatus({ kind: "error", message: body?.error ?? "The request could not be submitted." });
    } catch {
      setStatus({ kind: "error", message: "The request could not be submitted. Please try again later." });
    }
  }

  if (!open) {
    return (
      <p style={{ margin: ".4rem 0 0" }}>
        <button type="button" className="signin-button" onClick={() => setOpen(true)}>
          Ask this mandate
        </button>
      </p>
    );
  }

  const callback = typeof window === "undefined" ? "/" : `${window.location.pathname}#mandate-${faceId}`;

  return (
    <div style={{ marginTop: ".4rem" }}>
      <p className="contribute-lede">
        Your request is reviewed here like any contribution: that it says what it asks, why, and what would satisfy it, and that it is made in good
        faith. Once admitted it is filed on this graph as an ordinary request, addressed to this mandate. Anyone may fund or meet it. Whether this
        mandate takes it up is {publisher}&rsquo;s decision, under the terms above, and the request&rsquo;s page shows what it did.
      </p>
      {session.kind === "signed-out" && (
        <div className="contribute-box">
          <p style={{ margin: 0 }}>Asking requires an account, so that every request is signed and answerable. Reading never does.</p>
          <p style={{ margin: ".6rem 0 0" }}>
            <a className="signin-button" style={{ display: "inline-block", textDecoration: "none" }} href={`/signin?callbackUrl=${encodeURIComponent(callback)}`}>
              Sign in to ask
            </a>
          </p>
        </div>
      )}
      {session.kind === "signed-in" && status.kind === "sent" && (
        <div className="contribute-box">
          <p style={{ margin: 0 }}>
            <strong>Received.</strong> The request is awaiting review.{" "}
            {status.contributionId ? (
              <>
                The decision and its reasoning will appear on <a href={`/contributions/${status.contributionId}`}>its public record</a>. Once it is
                filed, the request is listed on <a href="/requests">Requests</a>.
              </>
            ) : (
              <>
                The decision and its reasoning are tracked in <a href="/account">your account</a>.
              </>
            )}
          </p>
        </div>
      )}
      {session.kind === "signed-in" && status.kind !== "sent" && (
        <form className="contribute-box" onSubmit={onSubmit}>
          <label className="contribute-label" htmlFor={field("ask")}>
            What you ask
          </label>
          <textarea
            className="contribute-field"
            id={field("ask")}
            name="ask"
            rows={3}
            maxLength={3000}
            placeholder="The question or the work, in a sentence or two. Ask for what would decide the matter, not for a particular answer."
            required
          />
          <label className="contribute-label" htmlFor={field("why")}>
            Why it matters
          </label>
          <textarea className="contribute-field" id={field("why")} name="why" rows={2} maxLength={3000} required />
          <label className="contribute-label" htmlFor={field("satisfied_by")}>
            What would satisfy it
          </label>
          <textarea
            className="contribute-field"
            id={field("satisfied_by")}
            name="satisfied_by"
            rows={2}
            maxLength={3000}
            placeholder="What an answer would have to show, or what material would settle it."
            required
          />
          <label className="contribute-label" htmlFor={field("evidence")}>
            Links <span className="contribute-optional">(one per line, optional)</span>
          </label>
          <textarea className="contribute-field" id={field("evidence")} name="evidence" rows={2} placeholder={"https://…"} />
          <ActingLine permission="speak" />
          <div className="contribute-actions">
            <button className="signin-button" type="submit" disabled={status.kind === "sending" || blocked}>
              {status.kind === "sending" ? "Submitting…" : "Submit for review"}
            </button>
            <button type="button" className="contribute-hint" style={{ background: "none", border: 0, cursor: "pointer" }} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <span className="contribute-hint" style={{ margin: 0 }}>
              asking as {acting?.name ?? session.name ?? "you"}
            </span>
          </div>
          {status.kind === "error" && <p className="contribute-error">{status.message}</p>}
        </form>
      )}
    </div>
  );
}
