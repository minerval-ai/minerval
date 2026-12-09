"use client";

import Link from "next/link";
import { useState } from "react";
import styles from "./correspondents.module.css";

// The page a confirmation or unsubscribe link opens (#1281). It acts only when
// the reader presses the button: mail scanners open links in emails, and an
// open alone must neither start nor stop anyone's mail.
export function EmailLinkAction({
  token,
  kind,
  weekly = false,
}: {
  token: string;
  kind: "confirm" | "unsubscribe";
  /** An unsubscribe link from the weekly email: it stops that email as a whole. */
  weekly?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; correspondent?: { id: string; name: string } } | null>(
    null
  );

  const go = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/email/${kind}/${encodeURIComponent(token)}${weekly ? "?scope=weekly" : ""}`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        cadence?: string;
        correspondent?: { id: string; name: string };
      };
      if (!res.ok) {
        setResult({ ok: false, text: data.error ?? "That did not go through; please try again." });
        return;
      }
      const name = data.correspondent?.name ?? "this correspondent";
      setResult({
        ok: true,
        correspondent: data.correspondent,
        text:
          kind === "confirm"
            ? data.cadence === "weekly"
              ? `Confirmed. ${name} will be in your weekly email.`
              : `Confirmed. Each output ${name} publishes will be emailed to you.`
            : weekly
              ? "Unsubscribed. The weekly email will not be sent to this address again."
              : `Unsubscribed. No more email from ${name}.`,
      });
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <div role="status">
        <p className={result.ok ? undefined : styles.error}>{result.text}</p>
        {result.correspondent && (
          <p className={styles.note}>
            <Link href={`/correspondents/${result.correspondent.id}`}>{result.correspondent.name}</Link> ·{" "}
            <Link href="/correspondents?tab=following">Manage what you follow</Link>
          </p>
        )}
      </div>
    );
  }

  return (
    <button type="button" className={styles.follow} onClick={go} disabled={busy}>
      {kind === "confirm" ? "Confirm and start sending" : weekly ? "Stop the weekly email" : "Unsubscribe"}
    </button>
  );
}
