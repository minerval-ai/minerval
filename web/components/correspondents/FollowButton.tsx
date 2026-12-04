"use client";

import { useEffect, useState } from "react";
import { browserFollows, setBrowserFollows } from "@/lib/correspondents";
import styles from "./correspondents.module.css";

// Follow a correspondent (#1281): on the account when signed in, in this
// browser when not. Signing in takes the browser's follows over (see
// useFollows), so a reader never has to choose up front.

type State = { signedIn: boolean; following: Set<string>; paused: Set<string> } | null;

let shared: Promise<State> | null = null;

async function load(): Promise<State> {
  try {
    const res = await fetch("/api/correspondents/following", { cache: "no-store" });
    const data = (await res.json()) as { signed_in?: boolean; following?: Array<{ correspondent_id: string; paused: boolean }> };
    if (!data.signed_in) {
      return { signedIn: false, following: new Set(browserFollows()), paused: new Set() };
    }
    let following = data.following ?? [];
    const kept = browserFollows();
    if (kept.length > 0) {
      const merged = await fetch("/api/correspondents/following", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: kept }),
      });
      if (merged.ok) {
        setBrowserFollows([]);
        const again = await fetch("/api/correspondents/following", { cache: "no-store" });
        following = ((await again.json()) as { following?: typeof following }).following ?? following;
      }
    }
    return {
      signedIn: true,
      following: new Set(following.map((f) => f.correspondent_id)),
      paused: new Set(following.filter((f) => f.paused).map((f) => f.correspondent_id)),
    };
  } catch {
    return { signedIn: false, following: new Set(browserFollows()), paused: new Set() };
  }
}

/** Who is reading and what they follow, asked once per page. */
export function useFollows(): [State, (next: State) => void] {
  const [state, setState] = useState<State>(null);
  useEffect(() => {
    shared ??= load();
    let live = true;
    void shared.then((s) => live && setState(s));
    const onChange = () => {
      shared = load();
      void shared.then((s) => live && setState(s));
    };
    window.addEventListener("minerval:follows", onChange);
    return () => {
      live = false;
      window.removeEventListener("minerval:follows", onChange);
    };
  }, []);
  return [state, setState];
}

export function FollowButton({ correspondentId, name }: { correspondentId: string; name: string }) {
  const [state, setState] = useFollows();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = state?.following.has(correspondentId) ?? false;

  const toggle = async () => {
    if (!state) return;
    setError(null);
    if (!state.signedIn) {
      const ids = browserFollows();
      setBrowserFollows(on ? ids.filter((x) => x !== correspondentId) : [...ids, correspondentId]);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/correspondents/${correspondentId}/follow`, {
        method: on ? "DELETE" : "PUT",
        headers: { "content-type": "application/json" },
        body: on ? undefined : "{}",
      });
      if (!res.ok) {
        setError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "That did not go through.");
        return;
      }
      const following = new Set(state.following);
      if (on) following.delete(correspondentId);
      else following.add(correspondentId);
      const next = { ...state, following };
      shared = Promise.resolve(next);
      setState(next);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={styles.followWrap}>
      <button
        type="button"
        className={on ? styles.following : styles.follow}
        onClick={toggle}
        disabled={!state || busy}
        aria-pressed={on}
        aria-label={on ? `Unfollow ${name}` : `Follow ${name}`}
      >
        {on ? "Following" : "Follow"}
      </button>
      {error && (
        <span role="status" className={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
