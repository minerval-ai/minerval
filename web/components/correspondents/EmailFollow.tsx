"use client";

import { useState } from "react";
import { useFollows } from "./FollowButton";
import styles from "./correspondents.module.css";

// Follow a correspondent by email (#1281): each output as it is published, or
// in one weekly email with everything else the address follows weekly.
// Signed in, the account's verified address is used. Signed out, the reader
// gives an address and nothing is sent until they follow the link mailed to it.
export function EmailFollow({ correspondentId, name }: { correspondentId: string; name: string }) {
  const [state] = useFollows();
  const [open, setOpen] = useState(false);
  const [address, setAddress] = useState("");
  const [cadence, setCadence] = useState<"each" | "weekly">("each");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button type="button" className={styles.save} onClick={() => setOpen(true)} aria-label={`Follow ${name} by email`}>
        By email
      </button>
    );
  }

  const signedIn = state?.signedIn ?? false;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/correspondents/${correspondentId}/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signedIn && !address.trim() ? { cadence } : { cadence, address }),
      });
      const data = (await res.json().catch(() => ({}))) as { outcome?: string; error?: string; code?: string };
      if (!res.ok) {
        setError(
          data.code === "NO_ADDRESS"
            ? "Your account has no verified address. Give one, and confirm it from the link we send."
            : (data.error ?? "That did not go through; please try again.")
        );
        return;
      }
      setDone(
        data.outcome === "subscribed"
          ? `Done: ${cadence === "weekly" ? "it will be in your weekly email" : "each output will be emailed to you"}.`
          : "Check your inbox: nothing is sent until you follow the link we mailed."
      );
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <p role="status" className={styles.note}>
        {done}
      </p>
    );
  }

  return (
    <form className={styles.emailForm} onSubmit={submit} aria-label={`Follow ${name} by email`}>
      <fieldset>
        <legend className="visually-hidden">How often</legend>
        <label>
          <input type="radio" name="cadence" checked={cadence === "each"} onChange={() => setCadence("each")} /> Each output
        </label>
        <label>
          <input type="radio" name="cadence" checked={cadence === "weekly"} onChange={() => setCadence("weekly")} /> Weekly
          email
        </label>
      </fieldset>
      <label>
        <span className="visually-hidden">Email address</span>
        <input
          type="email"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder={signedIn ? "Your account's address, or another" : "you@example.org"}
          required={!signedIn}
          autoComplete="email"
        />
      </label>
      <button type="submit" className={styles.follow} disabled={busy || !state}>
        Send it to me
      </button>
      {error && (
        <span role="status" className={styles.error}>
          {error}
        </span>
      )}
    </form>
  );
}
