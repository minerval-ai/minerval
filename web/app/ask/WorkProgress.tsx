"use client";

import { SourceProgress } from "@/components/source/SourceProgress";
import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ClaimPreview } from "./prose";
import type {
  ClaimCard,
  ContributionDetail,
  OrderProgress,
  PassProgress,
  RunActivity,
} from "../../lib/types";

// What an action the Assistant ran set going in the graph, followed as it
// happens: a contribution through the Contribution Reviewer's review and,
// once a proposal is accepted, the node it became and the Steward's first
// pass on it; an assessment order through its Steward pass. Each stage
// shows what the agent's run is doing as it does it (its latest turns, read
// from the run log under the log's own rule), and the node's card sits in
// the card as soon as there is a node, a link to its page, re-read until the
// assessment lands so its verdict shows here.
//
// Reads GET /contributions/:id?progress=true or GET /orders/:id?progress=true
// through the web tier (services/work-progress.ts), again every few seconds
// while something is under way, and stops once nothing more will change.

export type WorkRef = { kind: "contribution"; id: string } | { kind: "order"; id: string } | { kind: "source"; id: string };

/** Which piece of work an action's result names, if it names one. */
export function workOf(resultText: string | undefined | null): WorkRef | null {
  if (!resultText) return null;
  try {
    const parsed = JSON.parse(resultText) as {
      contribution?: { id?: unknown; review_status?: unknown };
      order?: { id?: unknown; claim_id?: unknown };
      source_id?: unknown;
      contribution_id?: unknown;
    };
    // A submitted source (submit_source): followed from review through
    // reading to the assessment of its claims.
    if (typeof parsed.source_id === "string" && typeof parsed.contribution_id === "string") {
      return { kind: "source", id: parsed.source_id };
    }
    if (typeof parsed.contribution?.id === "string" && typeof parsed.contribution.review_status === "string") {
      return { kind: "contribution", id: parsed.contribution.id };
    }
    if (typeof parsed.order?.id === "string" && typeof parsed.order.claim_id === "string") {
      return { kind: "order", id: parsed.order.id };
    }
  } catch {
    // Not JSON: nothing to follow.
  }
  return null;
}

/** While a run is open, read again this often. */
const LIVE_MS = 2_500;
/** While work waits on a queue or a person, read less often. */
const WAITING_MS = 8_000;
/** Stop following after this long; the node's page carries it from there. */
const GIVE_UP_MS = 45 * 60_000;
/** After acceptance, how long to wait for the assessment the charge paid for to appear. */
const ORDER_GRACE_MS = 30_000;

const PASS_OPEN = new Set(["pending", "running"]);

type Data =
  | { kind: "contribution"; detail: ContributionDetail }
  | { kind: "order"; detail: { progress?: OrderProgress } };

/** What to do next: read again soon, read again later, or stop. */
function nextRead(data: Data, acceptedAt: number | null): number | null {
  if (data.kind === "order") {
    const pass = data.detail.progress?.assessment;
    if (!pass) return null;
    return pass.status === "running" ? LIVE_MS : pass.status === "pending" ? WAITING_MS : null;
  }
  const p = data.detail.progress;
  if (!p) return null;
  switch (p.stage) {
    case "reviewing":
      return LIVE_MS;
    case "waiting_for_review":
    case "checking":
      return WAITING_MS;
    case "escalated":
    case "human_review":
      return WAITING_MS * 2;
    case "rejected":
      return null;
    case "accepted": {
      const pass = p.assessment;
      if (pass) return pass.status === "running" ? LIVE_MS : pass.status === "pending" ? WAITING_MS : null;
      // An accepted proposal whose charge paid for its assessment has an
      // order from the moment it is accepted; a while without one means none
      // was paid for (assess: false, or a contribution that buys none).
      return acceptedAt !== null && Date.now() - acceptedAt > ORDER_GRACE_MS ? null : LIVE_MS;
    }
  }
}

export function WorkProgress({ work }: { work: WorkRef }) {
  if (work.kind === "source") return <SourceProgress sourceId={work.id} always />;
  return <NodeWorkProgress work={work} />;
}

function NodeWorkProgress({ work }: { work: Exclude<WorkRef, { kind: "source" }> }) {
  const [data, setData] = useState<Data | null>(null);
  const [lost, setLost] = useState(false);
  const acceptedAt = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    const url =
      work.kind === "contribution"
        ? `/api/contributions/${work.id}?progress=1`
        : `/api/orders/${work.id}`;

    const read = async () => {
      let next: number | null = WAITING_MS;
      // A tab in the background is not read; it catches up when it is shown.
      if (typeof document === "undefined" || !document.hidden) {
        try {
          const res = await fetch(url, { cache: "no-store" });
          if (cancelled) return;
          if (res.ok) {
            const detail = await res.json();
            const fresh = { kind: work.kind, detail } as Data;
            if (fresh.kind === "contribution" && fresh.detail.progress?.stage === "accepted") {
              acceptedAt.current ??= Date.now();
            }
            setData(fresh);
            setLost(false);
            next = nextRead(fresh, acceptedAt.current);
          } else if (res.status === 404 || res.status === 401) {
            setLost(true);
            next = null;
          }
        } catch {
          // Transient: read again on the next tick.
        }
      }
      if (cancelled || next === null || Date.now() - startedAt > GIVE_UP_MS) return;
      timer = setTimeout(() => void read(), next);
    };
    void read();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [work.kind, work.id]);

  if (lost) return null;
  if (!data) {
    return (
      <ol className="ask-progress">
        <Stage state="current" title="Reading where it has got to…" />
      </ol>
    );
  }
  return data.kind === "contribution" ? (
    <ContributionStages detail={data.detail} />
  ) : (
    <OrderStages progress={data.detail.progress ?? null} />
  );
}

type StageState = "done" | "current" | "waiting" | "failed";

function Stage({ state, title, children }: { state: StageState; title: ReactNode; children?: ReactNode }) {
  return (
    <li className={`ask-stage ask-stage-${state}`}>
      <span className="ask-stage-mark" aria-hidden="true" />
      <div className="ask-stage-body">
        <p className="ask-stage-title">{title}</p>
        {children}
      </div>
    </li>
  );
}

/** What the card says in place of a verdict while the pass is open. */
function pendingWord(pass: PassProgress | null | undefined): string | undefined {
  return pass?.status === "running" ? "Being assessed" : pass?.status === "pending" ? "Assessment queued" : undefined;
}

function NodeCard({ card, pass }: { card: ClaimCard; pass?: PassProgress | null }) {
  return (
    <ClaimPreview
      pending={pendingWord(pass)}
      citation={{
        id: card.id,
        kind: card.kind,
        text: card.text,
        status: card.assessment_status,
        standing: card.standing,
        contestation: card.contestation,
        confidence: card.assessment_confidence,
        assessed_at: card.assessed_at,
        url: card.page_url,
      }}
    />
  );
}

const KIND_WORD: Record<string, string> = { claim: "claim", question: "question", quantity: "quantity", artifact: "artifact" };

function ContributionStages({ detail }: { detail: ContributionDetail }) {
  const p = detail.progress;
  const c = detail.contribution;
  if (!p) return null;
  const proposal = c.contribution_type.startsWith("propose_") && c.contribution_type !== "propose_source";
  const nodeWord = p.node ? (KIND_WORD[p.node.kind] ?? "node") : (KIND_WORD[c.contribution_type.slice(8)] ?? "node");
  const review = p.review;
  const reasoning = detail.review?.reasoning;

  let reviewStage: ReactNode;
  switch (p.stage) {
    case "waiting_for_review":
      reviewStage = (
        <Stage state="current" title={review ? "Waiting for the Contribution Reviewer to try again" : "Waiting for the Contribution Reviewer"}>
          {review && <RunFeed run={review} />}
        </Stage>
      );
      break;
    case "reviewing":
      reviewStage = (
        <Stage state="current" title={<>The Contribution Reviewer is reviewing it <Since at={review?.started_at} /></>}>
          {review && <RunFeed run={review} />}
        </Stage>
      );
      break;
    case "checking":
      reviewStage = <Stage state="current" title="Being checked before review" />;
      break;
    case "accepted":
      reviewStage = (
        <Stage state="done" title="Accepted by the Contribution Reviewer">
          <Decision reasoning={reasoning} run={review} />
        </Stage>
      );
      break;
    case "rejected":
      reviewStage = (
        <Stage state="failed" title="Not accepted by the Contribution Reviewer">
          {reasoning && <p className="ask-stage-reason">{reasoning}</p>}
          {review && <RunLink run={review} />}
        </Stage>
      );
      break;
    case "escalated":
    case "human_review":
      reviewStage = (
        <Stage
          state="waiting"
          title={p.stage === "escalated" ? "Escalated: the Contribution Reviewer passed it up for a decision" : "Waiting for a person to review it"}
        >
          <Decision reasoning={reasoning} run={review} />
        </Stage>
      );
      break;
  }

  return (
    <ol className="ask-progress">
      <Stage state="done" title="Sent to the graph" />
      {reviewStage}
      {p.node && (
        <li className="ask-stage-node">
          {!proposal && <p className="ask-stage-on">On</p>}
          <NodeCard card={p.node} pass={p.assessment} />
        </li>
      )}
      {p.assessment ? (
        <PassStage pass={p.assessment} nodeWord={nodeWord} first />
      ) : (
        p.stage === "accepted" &&
        proposal && <Stage state="waiting" title={`The ${nodeWord} is in the graph; its first assessment has not been ordered`} />
      )}
    </ol>
  );
}

function OrderStages({ progress }: { progress: OrderProgress | null }) {
  if (!progress) return null;
  const nodeWord = progress.node ? (KIND_WORD[progress.node.kind] ?? "node") : "node";
  return (
    <ol className="ask-progress">
      {progress.node && (
        <li className="ask-stage-node">
          <NodeCard card={progress.node} pass={progress.assessment} />
        </li>
      )}
      <PassStage pass={progress.assessment} nodeWord={nodeWord} />
    </ol>
  );
}

function PassStage({ pass, nodeWord, first = false }: { pass: PassProgress; nodeWord: string; first?: boolean }) {
  const what = first ? "its first assessment" : "an assessment";
  switch (pass.status) {
    case "pending":
      return <Stage state="current" title={`Queued for ${what}`} />;
    case "running":
      return (
        <Stage state="current" title={<>The Steward is assessing the {nodeWord} <Since at={pass.run?.started_at ?? pass.started_at} /></>}>
          {pass.run && <RunFeed run={pass.run} />}
        </Stage>
      );
    case "done":
      return (
        <Stage state="done" title={pass.outcome ? `The Steward ${pass.outcome}` : "The Steward has finished"}>
          {pass.run && <RunLink run={pass.run} />}
        </Stage>
      );
    case "cancelled":
      return <Stage state="failed" title="The assessment was cancelled" />;
    default:
      return (
        <Stage state="failed" title={pass.outcome ? `The Steward ${pass.outcome}` : "The assessment did not finish"}>
          {pass.run && <RunLink run={pass.run} />}
        </Stage>
      );
  }
}

/** The reviewer's reasoning, folded: it is long, and the verdict is in the line above. */
function Decision({ reasoning, run }: { reasoning?: string | null; run: RunActivity | null }) {
  if (!reasoning && !run) return null;
  return (
    <div className="ask-stage-more">
      {reasoning && (
        <details>
          <summary>Why</summary>
          <p className="ask-stage-reason">{reasoning}</p>
        </details>
      )}
      {run && <RunLink run={run} />}
    </div>
  );
}

function RunLink({ run }: { run: RunActivity }) {
  return (
    <Link href={`/runs/${run.id}`} className="ask-stage-log">
      {run.finished_at ? "The whole run" : "Follow the whole run"}
    </Link>
  );
}

/** How long ago the stage began, kept current while it shows. */
function Since({ at }: { at: string | null | undefined }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!at) return null;
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  return <span className="ask-stage-since">{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`}</span>;
}

/** Tools named as what the agent is doing. */
const DOING: Record<string, string> = {
  web_search: "searching the web for",
  read_page: "reading",
  search_claims: "searching the graph for",
  match_claim: "matching it against the graph:",
  get_claim: "reading a node",
  get_decomposition: "reading a decomposition",
  get_argument: "reading an argument",
  get_dependents: "reading what depends on it",
  get_contribution_details: "reading the contribution",
  record_review_decision: "recording its decision:",
  load_skill: "loading the skill",
  provenance_read_source: "reading a source",
  update_claim_assessment: "recording its assessment",
  log_stewardship_decision: "recording its decision",
  write_argument: "writing an argument",
  add_argument: "adding an argument",
  evaluate_argument: "weighing an argument",
  add_decomposition_edge: "linking a subclaim",
  record_claim_instance: "recording where the claim is made",
};

function callPhrase(tool: string): string {
  return DOING[tool] ?? tool.replace(/_/g, " ");
}

/** A run's latest turns: what it said, and what it called. */
function RunFeed({ run }: { run: RunActivity }) {
  if (run.withheld) {
    return <p className="ask-stage-note">Its run log is not open to you.</p>;
  }
  const lines: Array<{ key: string; said?: string; tool?: string; about?: string | null }> = [];
  for (const t of run.turns) {
    if (t.said) lines.push({ key: `${t.seq}-s`, said: t.said });
    t.calls.forEach((call, i) => lines.push({ key: `${t.seq}-${i}`, tool: call.tool, about: call.about }));
  }
  const open = !run.finished_at;
  if (lines.length === 0) {
    return open ? <p className="ask-stage-note">Starting…</p> : <RunLink run={run} />;
  }
  return (
    <>
      <ul className={`ask-activity ask-stage-feed${open ? "" : " ask-activity-done"}`}>
        {lines.slice(-5).map((l) =>
          l.said ? (
            <li key={l.key} className="ask-stage-said">
              {l.said}
            </li>
          ) : (
            <li key={l.key}>
              {callPhrase(l.tool!)}
              {l.about && <span> {l.about}</span>}
            </li>
          )
        )}
      </ul>
      <RunLink run={run} />
    </>
  );
}
