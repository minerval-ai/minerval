"use client";

import { useState } from "react";
import { useViewerSession } from "../useViewerSession";
import { ActingLine, useActing, useActingBlocked } from "@/components/account/ActingAs";

// A challenge to a published page of a node the public graph does not hold
// (docs/outward-acts.md, "What the public says back"). There is no node here
// to make it on, so it is made on the page alone. It is reviewed like any
// contribution, and once admitted the graph that published the page takes it
// from the public record and gives it to the agent that wrote the page.

type SubmitState = { kind: "idle" } | { kind: "sending" } | { kind: "sent"; contributionId: string | null } | { kind: "error"; message: string };

export function ChallengePublishedPage({ publishedPageId, publisher }: { publishedPageId: string; publisher: string }) {
  const session = useViewerSession();
  const acting = useActing();
  const blocked = useActingBlocked("speak");
  const [status, setStatus] = useState<SubmitState>({ kind: "idle" });

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setStatus({ kind: "sending" });
    try {
      const res = await fetch("/api/contributions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contribution_type: "challenge",
          about_published_page_id: publishedPageId,
          content: data.get("content"),
          evidence_urls: String(data.get("evidence") ?? "")
            .split(/\n+/)
            .map((s) => s.trim())
            .filter(Boolean),
        }),
      });
      const body = (await res.json().catch(() => null)) as { contribution?: { id?: string }; error?: string } | null;
      if (res.ok) setStatus({ kind: "sent", contributionId: body?.contribution?.id ?? null });
      else setStatus({ kind: "error", message: body?.error ?? "The challenge could not be submitted." });
    } catch {
      setStatus({ kind: "error", message: "The challenge could not be submitted. Please try again later." });
    }
  }

  const callback = typeof window === "undefined" ? `/published/${publishedPageId}` : `${window.location.pathname}#challenge`;

  return (
    <section id="challenge">
      <h2>Challenge this page</h2>
      <p className="contribute-lede">
        A challenge to what the page says or to how it was made. It is reviewed here like any contribution. Once admitted, {publisher}&rsquo;s graph
        reads it from this graph&rsquo;s public record and gives it, as written, to the agent that wrote the page.
      </p>
      {session.kind === "signed-out" && (
        <div className="contribute-box">
          <p style={{ margin: 0 }}>
            Contributing requires an account, so that every challenge is signed, answerable, and appealable. Reading never does.
          </p>
          <p style={{ margin: ".6rem 0 0" }}>
            <a className="signin-button" style={{ display: "inline-block", textDecoration: "none" }} href={`/signin?callbackUrl=${encodeURIComponent(callback)}`}>
              Sign in to challenge it
            </a>
          </p>
        </div>
      )}
      {session.kind === "signed-in" && status.kind === "sent" && (
        <div className="contribute-box">
          <p style={{ margin: 0 }}>
            <strong>Received.</strong> The challenge is awaiting review on its merits.{" "}
            {status.contributionId ? (
              <>
                The decision and its reasoning will appear on <a href={`/contributions/${status.contributionId}`}>its public record</a>.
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
          <label className="contribute-label" htmlFor="challenge-content">
            Your challenge
          </label>
          <textarea
            className="contribute-field"
            id="challenge-content"
            name="content"
            rows={6}
            maxLength={10000}
            placeholder="What does the page get wrong, or what does its record leave unshown, and what shows it?"
            required
          />
          <label className="contribute-label" htmlFor="challenge-evidence">
            Evidence links <span className="contribute-optional">(one per line, optional)</span>
          </label>
          <textarea className="contribute-field" id="challenge-evidence" name="evidence" rows={2} placeholder={"https://…"} />
          <ActingLine permission="speak" />
          <div className="contribute-actions">
            <button className="signin-button" type="submit" disabled={status.kind === "sending" || blocked}>
              {status.kind === "sending" ? "Submitting…" : "Submit for review"}
            </button>
            <span className="contribute-hint" style={{ margin: 0 }}>
              contributing as {acting?.name ?? session.name ?? "you"}
            </span>
          </div>
          {status.kind === "error" && <p className="contribute-error">{status.message}</p>}
        </form>
      )}
    </section>
  );
}
