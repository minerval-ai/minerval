"use client";

import Link from "next/link";
import { StandingBadge, StatusBadge, Unassessed } from "@/components/Assessment";
import { SeveralAssessments } from "@/components/SeveralAssessments";
import { Term } from "@/components/Term";
import { DEFINED_IN } from "@/lib/ontology";
import { describeEstimate } from "@/lib/quantity";
import type { AssistantCitationView } from "@/lib/account-api";
import type { ArtifactDocument as Doc, PresentedNode } from "@/lib/types";
import { Prose } from "@/app/ask/prose";
import styles from "./artifact.module.css";

// The document a model's or another artifact's Steward writes
// (constitution §II.6): markdown with the embeds a saved page uses, each
// embedded node shown as the graph holds it now, with its own judgment, and
// figures (a fenced block whose info string is svg).

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BLOCK_RE = new RegExp(
  `^[ \\t]*\\{\\{\\s*(node|nodes|decomposition)\\s+((?:${UUID}[\\s,]*)+)\\}\\}[ \\t]*$`,
  "i"
);
const INLINE_RE = new RegExp(`\\[claim:(${UUID})\\]`, "gi");

type Segment =
  | { type: "prose"; text: string }
  | { type: "node" | "nodes" | "decomposition"; ids: string[] }
  | { type: "figure"; svg: string; caption: string };

const FIGURE_OPEN = /^[ \t]*```svg(?:[ \t]+(.*))?$/i;
const FENCE_CLOSE = /^[ \t]*```[ \t]*$/;

function segments(body: string): Segment[] {
  const out: Segment[] = [];
  let prose: string[] = [];
  const flush = () => {
    if (prose.join("\n").trim()) out.push({ type: "prose", text: prose.join("\n") });
    prose = [];
  };
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fig = FIGURE_OPEN.exec(line);
    if (fig) {
      const end = lines.findIndex((l, j) => j > i && FENCE_CLOSE.test(l));
      if (end > i) {
        flush();
        out.push({ type: "figure", svg: lines.slice(i + 1, end).join("\n"), caption: (fig[1] ?? "").trim() });
        i = end;
        continue;
      }
    }
    const m = BLOCK_RE.exec(line);
    if (!m) {
      prose.push(line);
      continue;
    }
    flush();
    out.push({
      type: m[1]!.toLowerCase() as "node" | "nodes" | "decomposition",
      ids: (m[2]!.match(new RegExp(UUID, "gi")) ?? []).map((id) => id.toLowerCase()),
    });
  }
  flush();
  return out;
}

/** A presented node's own judgment, as its page shows it. */
export function NodeJudgment({ node }: { node: PresentedNode }) {
  if (node.kind === "quantity") {
    return node.estimate && node.unit ? (
      <span className="qty-chip">{describeEstimate(node.estimate, node.unit).lead}</span>
    ) : (
      <Unassessed />
    );
  }
  if (node.kind === "question") return <StandingBadge standing={node.standing ?? null} />;
  return (
    <>
      {node.status ? <StatusBadge status={node.status} /> : <Unassessed />}
      <SeveralAssessments id={node.id} n={node.judgments_in_force} />
    </>
  );
}

export function ChangedSince({ node, noun }: { node: PresentedNode; noun: string }) {
  if (!node.changed_since) return null;
  return (
    <Term
      gloss={`This node's judgment moved, or the ${noun} took it up, after the ${noun} was last judged. Its Steward has not yet looked at it as it stands.`}
      href={DEFINED_IN.artifact}
      className={styles.moved}
    >
      changed since judged
    </Term>
  );
}

function Card({ node, noun }: { node: PresentedNode; noun: string }) {
  return (
    <div className={`card ${styles.card}`}>
      <Link href={`/claims/${node.id}`} className="card-link">
        <div className="card-claim">{node.text}</div>
      </Link>
      <div className={styles.cardFoot}>
        <NodeJudgment node={node} />
        {node.kind !== "claim" && <span className={styles.kind}>{node.kind}</span>}
        <ChangedSince node={node} noun={noun} />
      </div>
    </div>
  );
}

// A figure the Steward drew, shown as an image: an SVG loaded as an image
// runs no script and fetches nothing, so what the document holds cannot act
// on the page.
function Figure({ svg, caption }: { svg: string; caption: string }) {
  const src = /\sxmlns=/.test(svg) ? svg : svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return (
    <figure className={styles.figure}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(src)}`} alt={caption || "A figure"} />
      {caption && <figcaption>{caption}</figcaption>}
    </figure>
  );
}

function Missing({ id }: { id: string }) {
  return (
    <p className={styles.missing}>
      The graph no longer holds the node <code>{id}</code> as an active node.
    </p>
  );
}

export function ArtifactDocumentBody({
  document,
  nodes,
  noun,
}: {
  document: Pick<Doc, "body">;
  /** Every node the artifact presents, by id. */
  nodes: Map<string, PresentedNode>;
  noun: string;
}) {
  const parts = segments(document.body);
  const citations: AssistantCitationView[] = [];
  for (const m of document.body.matchAll(INLINE_RE)) {
    const node = nodes.get(m[1]!.toLowerCase());
    if (!node || citations.some((c) => c.id === node.id)) continue;
    citations.push({
      id: node.id,
      kind: node.kind,
      text: node.text,
      status: node.status,
      standing: node.standing,
      contestation: null,
      url: `/claims/${node.id}`,
    });
  }
  return (
    <div className={styles.document}>
      {parts.map((part, i) => {
        if (part.type === "prose") return <Prose key={i} content={part.text} citations={citations} />;
        if (part.type === "figure") return <Figure key={i} svg={part.svg} caption={part.caption} />;
        if (part.type === "nodes") {
          return (
            <ul key={i} className={styles.nodes}>
              {part.ids.map((id) => {
                const n = nodes.get(id);
                return n ? (
                  <li key={id}>
                    <Link href={`/claims/${id}`}>{n.text}</Link>
                    <span className={styles.nodeMark}>
                      <NodeJudgment node={n} />
                      <ChangedSince node={n} noun={noun} />
                    </span>
                  </li>
                ) : (
                  <li key={id}>
                    <Missing id={id} />
                  </li>
                );
              })}
            </ul>
          );
        }
        const n = nodes.get(part.ids[0]!);
        if (!n) return <Missing key={i} id={part.ids[0]!} />;
        return (
          <div key={i}>
            <Card node={n} noun={noun} />
            {part.type === "decomposition" && (
              <p className={styles.caption}>
                <Link href={`/claims/${n.id}/map`}>Its decomposition, as a map</Link>
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
