"use client";

import Link from "next/link";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { remarkMathGuard } from "../../lib/remark-math-guard";
import { OwlMark } from "../../components/OwlMark";
import { StandingBadge, StatusBadge } from "../../components/Assessment";
import { statusMeta, UNASSESSED_META } from "../../lib/ontology";
import type { AssistantCitationView } from "../../lib/account-api";

// What a reply and a page share: markdown in which [claim:<uuid>] is a
// numbered citation of the graph, carrying the node's current status.

const CITE_RE = /(\s*)\[claim:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi;

/** Micro-USD of metered cost as owls (one owl covers $1.00). */
export function owls(microUsd: number): string {
  const n = Math.max(0, microUsd) / 1_000_000;
  if (n > 0 && n < 0.01) return "under 0.01";
  return Number(n.toFixed(2)).toString();
}

export function Owls({ microUsd }: { microUsd: number }) {
  return (
    <span className="ask-owls">
      <OwlMark size={13} className="owl-mark" />
      {owls(microUsd)}
    </span>
  );
}

/**
 * The reply's markdown with each [claim:<uuid>] turned into a numbered link.
 * A marker whose node the graph does not hold is dropped.
 */
function withCitations(content: string, citations: AssistantCitationView[]): string {
  const number = new Map(citations.map((c, i) => [c.id, i + 1]));
  return content.replace(CITE_RE, (_m, space: string, id: string) => {
    const n = number.get(id.toLowerCase());
    return n ? `${space}[${n}](/claims/${id.toLowerCase()} "cite")` : "";
  });
}

/** What a citation does when the reader points at it or picks it. */
export interface CiteHandlers {
  /** Pointed at (hover or focus), or null when the pointer leaves. */
  onPreview?: (citation: AssistantCitationView | null) => void;
  /** Picked: keep it showing. Absent, a click opens the node's page. */
  onPick?: (citation: AssistantCitationView) => void;
}

/**
 * A node named in a document's sentence (an artifact's document): what its
 * link says when the reader points at it.
 */
export interface NamedNode {
  text: string;
  /** Its judgment in a word or two, where it has one. */
  judgment: string | null;
}

export function Prose({
  content,
  citations = [],
  cite,
  named,
  math = false,
}: {
  content: string;
  citations?: AssistantCitationView[];
  cite?: CiteHandlers;
  /**
   * Nodes the content names in its sentences, as links titled "node"
   * ([words](/claims/<id> "node")): each is shown as an argument's written
   * form shows a claim it names, the words linked to the node; or, titled
   * "node-mark", as a mark after words that already say it.
   */
  named?: Map<string, NamedNode>;
  /**
   * Read $…$ and $$…$$ as TeX and typeset it (lib/remark-math-guard keeps
   * money as money). Only for a document whose writer was told it may hold
   * math (an artifact's document); the page that passes it loads KaTeX's
   * stylesheet.
   */
  math?: boolean;
}) {
  const byId = new Map(citations.map((c) => [c.id, c]));
  const components: Components = {
    a: ({ href, title, children }) => {
      if ((title === "node" || title === "node-mark") && href) {
        const node = named?.get(href.replace("/claims/", ""));
        const hover = node ? (node.judgment ? `${node.text} (${node.judgment})` : node.text) : "open this node";
        if (title === "node-mark") {
          // A mark after words that already say what the node does.
          return (
            <Link href={href} className="open-claim node-mark" title={hover} aria-label={hover}>
              ↗&#xFE0E;
            </Link>
          );
        }
        return (
          <Link href={href} className="argform-link" title={hover}>
            {children}
            <span className="open-claim" aria-hidden="true">↗&#xFE0E;</span>
          </Link>
        );
      }
      // A source cited with no words of its own: a mark after the words it
      // supports, as a citation follows its sentence.
      if (title === "source-mark" && href) {
        return (
          <Link href={href} className="open-claim node-mark" title="open this source" aria-label="open this source">
            ↗&#xFE0E;
          </Link>
        );
      }
      const cited = title === "cite" && href ? byId.get(href.replace("/claims/", "")) : undefined;
      if (cited) {
        const meta = cited.kind === "claim" ? (cited.status ? statusMeta(cited.status) : UNASSESSED_META) : null;
        return (
          <Link
            href={href!}
            className={`ask-cite${meta ? ` ${meta.cls}` : ""}`}
            aria-label={`${cited.text}${meta ? ` (${meta.label})` : ""}`}
            onMouseEnter={() => cite?.onPreview?.(cited)}
            onMouseLeave={() => cite?.onPreview?.(null)}
            onFocus={() => cite?.onPreview?.(cited)}
            onBlur={() => cite?.onPreview?.(null)}
            onClick={(e) => {
              if (!cite?.onPick || e.metaKey || e.ctrlKey || e.shiftKey) return;
              // On a narrow screen there is no side panel: follow the link.
              if (!window.matchMedia("(min-width: 1100px)").matches) return;
              e.preventDefault();
              cite.onPick(cited);
            }}
          >
            {children}
            {meta && <span aria-hidden>{meta.glyph}</span>}
          </Link>
        );
      }
      const external = !!href && /^https?:\/\//.test(href);
      return (
        <a href={href} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
          {children}
        </a>
      );
    },
  };
  return (
    <div className="ask-prose">
      <ReactMarkdown
        remarkPlugins={math ? [remarkGfm, remarkMath, remarkMathGuard] : [remarkGfm]}
        rehypePlugins={math ? [[rehypeKatex, { throwOnError: false }]] : []}
        components={components}
      >
        {withCitations(content, citations)}
      </ReactMarkdown>
    </div>
  );
}

/** A cited node as a card: what the side panel shows for a citation. */
/**
 * A claim with no assessment is pending, not the "unknown" verdict, which
 * StatusBadge would read a null status as (#160). `pending` names what is
 * happening instead, where the caller knows ("Being assessed").
 */
function UnassessedBadge({ pending }: { pending?: string }) {
  return (
    <span className="badge unassessed" title={pending ? undefined : UNASSESSED_META.def}>
      <span className="badge-glyph" aria-hidden>
        {UNASSESSED_META.glyph}
      </span>
      {pending ?? UNASSESSED_META.label}
    </span>
  );
}

export function ClaimPreview({ citation, pending }: { citation: AssistantCitationView; pending?: string }) {
  return (
    <div className="card ask-preview">
      <Link href={`/claims/${citation.id}`} className="card-link">
        <div className="card-claim">{citation.text}</div>
      </Link>
      <div className="card-foot">
        {citation.kind === "claim" ? (
          citation.status ? <StatusBadge status={citation.status} /> : <UnassessedBadge pending={pending} />
        ) : citation.kind === "question" ? (
          <StandingBadge standing={citation.standing} />
        ) : (
          <span className="tag kind">{citation.kind}</span>
        )}
        {citation.kind === "question" && <span className="tag kind">question</span>}
        {citation.assessed_at && (
          <span className="ask-fact">assessed {citation.assessed_at.slice(0, 10)}</span>
        )}
      </div>
    </div>
  );
}

export function Cited({ citations }: { citations: AssistantCitationView[] }) {
  if (citations.length === 0) return null;
  return (
    <ol className="ask-cited">
      {citations.map((c) => (
        <li key={c.id}>
          <Link href={`/claims/${c.id}`}>{c.text}</Link>{" "}
          {c.kind === "claim" ? (
            c.status ? <StatusBadge status={c.status} /> : <UnassessedBadge />
          ) : c.kind === "question" ? (
            <StandingBadge standing={c.standing} />
          ) : (
            <span className="tag kind">{c.kind}</span>
          )}
        </li>
      ))}
    </ol>
  );
}
