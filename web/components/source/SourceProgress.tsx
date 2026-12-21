"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { SourceProgress as Progress } from "@/lib/api";

// A source followed from its submission to the assessment of what it
// brought in: where its reading is, and each claim it states with whether
// it is assessed, being assessed, queued or not ordered. Polls
// /api/sources/:id/progress while anything is still moving, so the person
// who added a source sees the claims arrive and their verdicts land without
// reloading, each with a link to its page.
//
// It shows nothing for a source at rest: read, with no pass under way and
// no assessments asked for. The page's own record lists its claims then.

const POLL_MS = 5000;
// A reading can wait hours in the queue; the page stops asking after this
// and says so, and reloading asks again.
const GIVE_UP_MS = 60 * 60 * 1000;

const READING: Record<Progress["reading"], string> = {
  pending_review: "Waiting for review. Nothing is read from it until it is admitted.",
  not_admitted: "Not admitted. Nothing was read, and what was held is returned.",
  queued: "Admitted and queued to be read.",
  reading: "Being read: its claims appear here as they are recorded.",
  extracted: "Read.",
  failed: "The reading failed.",
  recorded: "Held without a reading of its own.",
};

const STATE: Record<Progress["nodes"][number]["state"], string> = {
  assessed: "assessed",
  running: "being assessed",
  queued: "assessment queued",
  unassessed: "not assessed",
};

function moving(p: Progress): boolean {
  if (p.reading === "pending_review" || p.reading === "queued" || p.reading === "reading") return true;
  if (p.counts.running > 0 || p.counts.queued > 0) return true;
  // Read, with assessments asked for and their orders not yet placed.
  return p.reading === "extracted" && !!p.assess_claims && p.assess_claims.ordered === 0 && p.counts.unassessed > 0;
}

function worthShowing(p: Progress): boolean {
  return moving(p) || p.reading === "failed" || p.reading === "not_admitted" || !!p.assess_claims;
}

export function SourceProgress({
  sourceId,
  always = false,
  onClaimsChanged,
}: {
  sourceId: string;
  /** Show it even for a source at rest (the drawer, right after a submission). */
  always?: boolean;
  /** Called when the claims recorded or assessed change, so a page can refresh what it shows of them. */
  onClaimsChanged?: () => void;
}) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const seen = useRef<string | null>(null);
  const changed = useRef(onClaimsChanged);
  changed.current = onClaimsChanged;

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    const read = async () => {
      try {
        const res = await fetch(`/api/sources/${encodeURIComponent(sourceId)}/progress`, { cache: "no-store" });
        if (res.ok && !stop) {
          const p = (await res.json()) as Progress;
          setProgress(p);
          const mark = `${p.reading}:${p.counts.stated}:${p.counts.assessed}`;
          if (seen.current !== null && seen.current !== mark) changed.current?.();
          seen.current = mark;
          if (!moving(p)) return;
        }
      } catch {
        // A missed read is asked again.
      }
      if (stop) return;
      if (Date.now() - started > GIVE_UP_MS) return setGaveUp(true);
      timer = setTimeout(read, POLL_MS);
    };
    void read();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [sourceId]);

  if (!progress || (!always && !worthShowing(progress))) return null;
  const { counts, nodes, assess_claims: asked } = progress;
  const more = counts.stated - nodes.length;

  return (
    <section
      aria-live="polite"
      style={{
        border: "1px solid var(--line, #ddd)",
        borderRadius: 6,
        padding: "12px 14px",
        margin: "12px 0",
        fontSize: 14,
      }}
    >
      <div style={{ fontWeight: 600 }}>{READING[progress.reading]}</div>
      {counts.stated > 0 && (
        <div style={{ color: "var(--muted)", marginTop: 4 }}>
          {counts.stated} {counts.stated === 1 ? "claim" : "claims"} from this source: {counts.assessed} assessed
          {counts.running > 0 && `, ${counts.running} being assessed`}
          {counts.queued > 0 && `, ${counts.queued} queued`}
          {counts.unassessed > 0 && `, ${counts.unassessed} not assessed`}.
        </div>
      )}
      <div style={{ color: "var(--muted)", marginTop: 4 }}>
        {asked
          ? `You asked for up to ${asked.asked} of its claims to be assessed once it is read${
              asked.ordered > 0 ? `: ${asked.ordered} ordered` : ""
            }. Each is charged as its assessment starts, and a queued one can be cancelled from your orders.`
          : "Reading a source records its claims and assesses none of them. Open a claim to order its assessment."}
      </div>
      {nodes.length > 0 && (
        <ul style={{ listStyle: "none", padding: 0, margin: "10px 0 0" }}>
          {nodes.map((n) => (
            <li key={n.id} style={{ display: "flex", gap: 10, padding: "4px 0", alignItems: "baseline" }}>
              <span style={{ flex: "0 0 9.5em", color: n.state === "unassessed" ? "var(--muted)" : undefined }}>
                {n.state === "assessed" && n.status ? n.status : STATE[n.state]}
                {(n.state === "running" || n.state === "queued") && "…"}
              </span>
              <Link href={`/claims/${n.id}`}>{n.text}</Link>
            </li>
          ))}
        </ul>
      )}
      {more > 0 && <div style={{ color: "var(--muted)", marginTop: 6 }}>and {more} more, listed in the source&rsquo;s record below.</div>}
      {gaveUp && <div style={{ color: "var(--muted)", marginTop: 6 }}>This stopped updating after an hour. Reload the page to see where it stands.</div>}
    </section>
  );
}
