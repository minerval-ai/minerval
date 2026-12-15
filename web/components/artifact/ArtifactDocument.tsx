"use client";

import Link from "next/link";
import { StandingBadge, StatusBadge, Unassessed } from "@/components/Assessment";
import { SeveralAssessments } from "@/components/SeveralAssessments";
import { Term } from "@/components/Term";
import { describeEstimate } from "@/lib/quantity";
import type { ArtifactDocument as Doc, PresentedNode } from "@/lib/types";
import { Prose, type NamedNode } from "@/app/ask/prose";
import "katex/dist/katex.min.css";
import { DEFINED_IN, QUESTION_STANDING, isStanding, statusMeta } from "@/lib/ontology";
import styles from "./artifact.module.css";

// The document a model's or another artifact's Steward writes
// (constitution §II.6): markdown with figures (a fenced block whose info
// string is svg), and the nodes it draws on named two ways. In a sentence,
// as an argument's written form names a claim: [[claim:<uuid>|phrase]] is
// the phrase linked to the node, and [[claim:<uuid>]], or the [claim:<uuid>]
// documents were first written with, the node's own words linked. On a line
// of its own, as a saved page sets one out: {{node}}, {{nodes}} and
// {{decomposition}} show each node with its judgment. A source is cited the
// way an assessment cites one: [[source:<uuid>|phrase]] is the phrase linked
// to the source's page.

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BLOCK_RE = new RegExp(
  `^[ \\t]*\\{\\{\\s*(node|nodes|decomposition)\\s+((?:${UUID}[\\s,]*)+)\\}\\}[ \\t]*$`,
  "i"
);
// A node named in a sentence: [[claim:<uuid>|phrase]], [[claim:<uuid>]], or [claim:<uuid>].
const NAMED_RE = new RegExp(`\\[\\[claim:(${UUID})(?:\\|([^\\]]*))?\\]\\]|\\[claim:(${UUID})\\]`, "gi");

// A source cited in a sentence: [[source:<uuid>|phrase]], or [[source:<uuid>]].
const SOURCE_RE = new RegExp(`\\[\\[source:(${UUID})(?:\\|([^\\]]*))?\\]\\]`, "gi");

/** Markdown-safe words for a link's text. */
const linkWords = (s: string) => s.replace(/([\[\]\\])/g, "\\$1");

/**
 * Each node named in a sentence as a markdown link titled "node", which Prose
 * shows as an argument's written form shows a claim. A node the graph no
 * longer holds keeps the writer's phrase, unlinked, or is left out.
 *
 * [claim:<uuid>] follows words that already say what the node does, as a
 * citation follows its sentence: it is a mark after them, titled
 * "node-mark", and the node's own words are its hover.
 */
function nameNodes(text: string, nodes: Map<string, PresentedNode>): string {
  return text.replace(NAMED_RE, (_m, id1: string | undefined, phrase: string | undefined, id2: string | undefined) => {
    const id = (id1 ?? id2)!.toLowerCase();
    const node = nodes.get(id);
    if (id2) return node ? `[↗](/claims/${id} "node-mark")` : "";
    const words = phrase?.trim() || node?.text;
    if (!words) return "";
    return node ? `[${linkWords(words)}](/claims/${id} "node")` : linkWords(words);
  });
}

/**
 * Each source cited in a sentence as a plain link to its page. Without a
 * phrase it is a mark after the words it supports, as a citation is.
 */
function citeSources(text: string): string {
  return text.replace(SOURCE_RE, (_m, id: string, phrase: string | undefined) => {
    const href = `/sources/${id.toLowerCase()}`;
    const words = phrase?.trim();
    return words ? `[${linkWords(words)}](${href})` : `[↗](${href} "source-mark")`;
  });
}

/** What a named node's link says on hover: its words and its judgment. */
function namedNode(node: PresentedNode): NamedNode {
  let judgment: string | null = null;
  if (node.kind === "quantity") judgment = node.estimate && node.unit ? describeEstimate(node.estimate, node.unit).lead : null;
  else if (node.kind === "question") judgment = isStanding(node.standing) ? QUESTION_STANDING[node.standing].label : null;
  else judgment = node.status ? statusMeta(node.status).label : null;
  return { text: node.text, judgment };
}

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
  const named = new Map<string, NamedNode>();
  for (const [id, n] of nodes) named.set(id, namedNode(n));
  return (
    <div className={styles.document}>
      {parts.map((part, i) => {
        if (part.type === "prose") return <Prose key={i} content={citeSources(nameNodes(part.text, nodes))} named={named} math />;
        if (part.type === "figure") return <Figure key={i} svg={part.svg} caption={part.caption} />;
        if (part.type === "nodes") {
          return (
            <ul key={i} className={styles.nodes}>
              {part.ids.map((id) => {
                const n = nodes.get(id);
                return n ? (
                  <li key={id}>
                    <Link href={`/claims/${id}`}>{n.text}</Link>
                    {/* A set of nodes reads as a list of what the text rests on: its judgment is
                        a word after it, and a node not yet judged carries none, so the list is
                        not a wall of badges or of "unassessed". */}
                    {(() => {
                      const word = namedNode(n).judgment;
                      return word ? <span className={styles.nodeMark}> · {word.toLowerCase()}</span> : null;
                    })()}
                    {n.changed_since && (
                      <span className={styles.nodeMark}>
                        {" · "}
                        <ChangedSince node={n} noun={noun} />
                      </span>
                    )}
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
