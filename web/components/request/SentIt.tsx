"use client";

import { useState } from "react";
import styles from "./request.module.css";

// Saying on a request's record that you sent it to the party it is asked of,
// who is not on Minerval (src/services/request-addressee.ts). Until someone
// says so, the record says they may not know of it.
const CHANNELS: Array<[string, string]> = [
  ["email", "By email"],
  ["issue_tracker", "On their issue tracker"],
  ["contact_form", "Through their contact form"],
  ["in_person", "In person"],
  ["other", "Some other way"],
];

export function SentIt({ requestId }: { requestId: string }) {
  const [channel, setChannel] = useState("email");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const say = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/requests/${requestId}/sent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && data.code === "SIGN_IN") {
        window.location.href = `/signin?callbackUrl=${encodeURIComponent(`/requests/${requestId}`)}`;
        return;
      }
      if (!res.ok) setError(data.error ?? "That did not go through; please try again.");
      else setSaid(data.in_words);
    } catch {
      setError("That did not go through; please try again.");
    } finally {
      setBusy(false);
    }
  };

  if (said) {
    return (
      <p role="status" className={styles.sideNote}>
        {said}
      </p>
    );
  }
  return (
    <>
      <label className={styles.sideNote}>
        How you sent it{" "}
        <select value={channel} onChange={(e) => setChannel(e.target.value)} disabled={busy}>
          {CHANNELS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className={styles.sideButton} onClick={say} disabled={busy}>
        {busy ? "Saying so…" : "I sent it to them"}
      </button>
      {error && (
        <p role="status" className={styles.sideNote}>
          {error}
        </p>
      )}
    </>
  );
}
