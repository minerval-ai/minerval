"use client";

import Link from "next/link";
import { useState } from "react";
import { nameOf, type Follow } from "@/lib/correspondents";
import styles from "./correspondents.module.css";

// The signed-in reader's follows (#1281): pause or unfollow each, and one
// private feed of all of them for a feed reader.
export function FollowsPanel({ follows: initial }: { follows: Follow[] }) {
  const [follows, setFollows] = useState(initial);
  const [feed, setFeed] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (f: Follow, what: "pause" | "resume" | "unfollow") => {
    setError(null);
    const res = await fetch(`/api/correspondents/${f.correspondent_id}/follow`, {
      method: what === "unfollow" ? "DELETE" : "PUT",
      headers: { "content-type": "application/json" },
      body: what === "unfollow" ? undefined : JSON.stringify({ paused: what === "pause" }),
    });
    if (!res.ok) {
      setError("That did not go through; please try again.");
      return;
    }
    setFollows((all) =>
      what === "unfollow"
        ? all.filter((x) => x.correspondent_id !== f.correspondent_id)
        : all.map((x) => (x.correspondent_id === f.correspondent_id ? { ...x, paused: what === "pause" } : x))
    );
  };

  const newFeed = async () => {
    setError(null);
    const res = await fetch("/api/correspondents/following/feed-key", { method: "POST" });
    const data = (await res.json().catch(() => ({}))) as { feed_url?: string; error?: string };
    if (!res.ok || !data.feed_url) setError(data.error ?? "That did not go through; please try again.");
    else setFeed(data.feed_url);
  };

  return (
    <aside className={styles.panel} aria-label="What you follow">
      <h2 className="sc">You follow</h2>
      {follows.length === 0 ? (
        <p className={styles.note}>
          Nothing yet. <Link href="/correspondents">Find correspondents</Link>
        </p>
      ) : (
        <ul className={styles.follows}>
          {follows.map((f) => (
            <li key={f.correspondent_id} className={f.paused ? styles.paused : undefined}>
              <Link href={`/correspondents/${f.correspondent_id}`}>{nameOf(f)}</Link>
              <span className={styles.followActions}>
                <button type="button" onClick={() => act(f, f.paused ? "resume" : "pause")}>
                  {f.paused ? "Resume" : "Pause"}
                </button>
                <button type="button" onClick={() => act(f, "unfollow")}>
                  Unfollow
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <h2 className="sc">Feed reader</h2>
      {feed ? (
        <>
          <label htmlFor="combined-feed" className="visually-hidden">
            Your private feed address
          </label>
          <input id="combined-feed" readOnly value={feed} className={styles.feedField} onFocus={(e) => e.currentTarget.select()} />
          <p className={styles.note}>Shown once. Making a new one stops this one.</p>
        </>
      ) : (
        <button type="button" className={styles.save} onClick={newFeed}>
          Private feed of all of them
        </button>
      )}
      <p className={styles.note}>
        <a href="/api/correspondents/following/opml">Download as OPML</a>
      </p>
      {error && (
        <p role="status" className={styles.error}>
          {error}
        </p>
      )}
    </aside>
  );
}
