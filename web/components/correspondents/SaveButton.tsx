"use client";

import { useState } from "react";
import styles from "./correspondents.module.css";

// Save an output to read later (#1281). Saving is the account's; signed out,
// the button asks for a sign-in.
export function SaveButton({ updateId, saved: initially, back }: { updateId: string; saved: boolean; back: string }) {
  const [saved, setSaved] = useState(initially);
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/correspondent-updates/${updateId}/save`, { method: saved ? "DELETE" : "PUT" });
      if (res.status === 401) {
        window.location.href = `/signin?callbackUrl=${encodeURIComponent(back)}`;
        return;
      }
      if (res.ok) setSaved(!saved);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className={styles.save} onClick={toggle} disabled={busy} aria-pressed={saved}>
      {saved ? "Saved" : "Save"}
    </button>
  );
}
