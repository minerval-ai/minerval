"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { IMPORTANCE_FLOORS, claimTypeMeta, type ImportanceFloor } from "@/lib/ontology";
import type { AssessedFilter, ClaimType, NodeKind } from "@/lib/types";
import { useSuggestedClaim } from "@/components/useSuggestedClaim";

// Defaults the browse feed lands on: only assessed claims, no importance floor.
// These are the values omitted from the URL, so a shared link stays clean and
// "/graph" with no search means exactly this.
const DEFAULT_ASSESSED: AssessedFilter = "assessed";
const DEFAULT_IMP: ImportanceFloor = "any";

type PrizeFilter = "any" | "with";

const PRIZE_SEGMENTS: { value: PrizeFilter; label: string; title: string }[] = [
  { value: "any", label: "Any", title: "Every claim, with or without a prize" },
  { value: "with", label: "With a prize", title: "Claims with a live prize for a machine-checked proof or disproof" },
];

// Every kind lives in the one graph (constitution §II.1, §II.5), so search reaches
// all three; this narrows to one. "all" is the default and stays off the URL.
type KindFilter = "all" | NodeKind;

const KIND_SEGMENTS: { value: KindFilter; label: string; title: string }[] = [
  { value: "all", label: "All", title: "Claims, questions, quantities, lists and safety cases" },
  { value: "claim", label: "Claims", title: "Propositions the graph affirms or denies" },
  { value: "question", label: "Questions", title: "Questions the graph answers, with their candidate answers" },
  { value: "quantity", label: "Quantities", title: "Values the graph estimates" },
  { value: "artifact", label: "Lists and cases", title: "Lists and safety cases made from the graph's nodes, under a specification a reader can check" },
];

// The count's noun follows the kind filter; a mixed list is "results".
const COUNT_NOUN: Record<KindFilter, [string, string]> = {
  all: ["result", "results"],
  claim: ["claim", "claims"],
  question: ["question", "questions"],
  quantity: ["quantity", "quantities"],
  artifact: ["list or case", "lists and cases"],
};

const ASSESSED_SEGMENTS: { value: AssessedFilter; label: string; title: string }[] = [
  { value: "assessed", label: "Assessed", title: "Carries a current verdict: a claim's status, a question's standing, a quantity's estimate" },
  { value: "unassessed", label: "Unassessed", title: "Does not yet carry a verdict" },
  { value: "all", label: "All", title: "Everything, assessed or not" },
];

function Segmented<T extends string>({
  value, segments, onPick, ariaLabel,
}: {
  value: T;
  segments: { value: T; label: string; title?: string }[];
  onPick: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <span className="segmented" role="group" aria-label={ariaLabel}>
      {segments.map((s) => (
        <button
          key={s.value}
          type="button"
          title={s.title}
          aria-pressed={s.value === value}
          onClick={() => onPick(s.value)}
        >
          {s.label}
        </button>
      ))}
    </span>
  );
}

export function ClaimsControls({
  path = "/graph", at = null, filters = true, q, assessed, imp, prizes = false, prizeFilter = true, type, tag, kind, labels = [], label, resultCount, suggest = true, defaultAssessed = DEFAULT_ASSESSED,
}: {
  /** The page the search is on. */
  path?: string;
  /** The label the map is read at (/graph?at=), kept as the search changes. */
  at?: string | null;
  /** Whether the filters are shown at first; before a search, the box alone, with a way to open them. */
  filters?: boolean;
  q: string;
  assessed: AssessedFilter;
  imp: ImportanceFloor;
  // Only claims with a live prize (docs/mathematics.md §8.3; API with_prizes).
  prizes?: boolean;
  // Whether the prize filter is offered at all: false in a deployment with
  // prizes switched off, where no claim can carry one.
  prizeFilter?: boolean;
  // A claim-type restriction, set by a link rather than a control of its own;
  // shown as a removable lever while active.
  type?: ClaimType;
  // A topic-tag restriction (#272), set by a tag chip or the /tags page;
  // shown as a removable lever while active. `name` is the live tag name,
  // falling back to the slug when the tag is unknown.
  tag?: { slug: string; name: string };
  // Only nodes of this kind (API kind); omitted means all three.
  kind?: NodeKind;
  // The labels the reader may narrow to (API at_label): offered only where
  // the deployment holds material at more than one, so empty elsewhere.
  labels?: string[];
  // The label the list is narrowed to; omitted means every label read.
  label?: string;
  // Omitted where nothing is searched, and there is no result list to count.
  resultCount?: number;
  // Whether the placeholder suggests one of public Minerval's claims. False in
  // a members-only deployment, which holds none of them (#1092).
  suggest?: boolean;
  // What "Showing" is where the address does not say: a private graph's page lists what it holds, assessed or not.
  defaultAssessed?: AssessedFilter;
}) {
  const router = useRouter();
  const [query, setQuery] = useState(q);
  const [showFilters, setShowFilters] = useState(filters);
  const suggestedClaim = useSuggestedClaim();

  // Build a clean URL — only non-default levers appear. `next` overrides the
  // current value for whichever lever changed; the live search text comes along
  // so flipping a filter never discards what's been typed.
  function go(next: Partial<{
    q: string; assessed: AssessedFilter; imp: ImportanceFloor; prizes: boolean; type: ClaimType | null;
    tag: string | null; kind: KindFilter; label: string | null;
  }>) {
    const nq = (next.q ?? query).trim();
    const na = next.assessed ?? assessed;
    const ni = next.imp ?? imp;
    const np = next.prizes ?? prizes;
    const nt = next.type === undefined ? type : next.type;
    const ng = next.tag === undefined ? tag?.slug : next.tag;
    const nk = next.kind ?? kind ?? "all";
    const nl = next.label === undefined ? label : next.label;
    const p = new URLSearchParams();
    if (nq) p.set("q", nq);
    if (na !== defaultAssessed) p.set("assessed", na);
    if (ni !== DEFAULT_IMP) p.set("imp", ni);
    if (np) p.set("prizes", "1");
    if (nt) p.set("type", nt);
    if (ng) p.set("tag", ng);
    if (nk !== "all") p.set("kind", nk);
    if (nl) p.set("label", nl);
    if (at) p.set("at", at);
    const qs = p.toString();
    router.push(qs ? `${path}?${qs}` : path);
  }

  const isDefault =
    assessed === defaultAssessed && imp === DEFAULT_IMP && !q && !prizes && !type && !tag && !kind && !label;
  const countNoun = COUNT_NOUN[kind ?? "all"];
  const typeMeta = type ? claimTypeMeta(type) : null;

  return (
    <div className="claims-controls">
      <form role="search" onSubmit={(e) => { e.preventDefault(); go({ q: query }); }}>
        <input
          className="claims-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={
            suggest ? `Search claims and questions: try “${suggestedClaim}”` : "Search claims and questions"
          }
          aria-label="Search claims, questions and quantities"
        />
      </form>

      {!showFilters && (
        <p className="sc" style={{ margin: ".4rem 0 0" }}>
          <button type="button" className="linklike" onClick={() => setShowFilters(true)} aria-expanded={false}>
            filter by kind, assessment, importance
          </button>
        </p>
      )}
      {showFilters && <div className="filter-row">
        <span className="filter-group">
          <span className="sc">Kind</span>
          <Segmented
            ariaLabel="Filter by kind"
            value={kind ?? "all"}
            segments={KIND_SEGMENTS}
            onPick={(v) => go({ kind: v })}
          />
        </span>

        <span className="filter-group">
          <span className="sc">Showing</span>
          <Segmented
            ariaLabel="Filter by assessment status"
            value={assessed}
            segments={ASSESSED_SEGMENTS}
            onPick={(v) => go({ assessed: v })}
          />
        </span>

        <span className="filter-group">
          <span className="sc">Importance</span>
          <Segmented
            ariaLabel="Filter by minimum importance"
            value={imp}
            segments={IMPORTANCE_FLOORS.map((f) => ({ value: f.value, label: f.short, title: f.label }))}
            onPick={(v) => go({ imp: v })}
          />
        </span>

        {prizeFilter && (
          <span className="filter-group">
            <span className="sc">Prizes</span>
            <Segmented
              ariaLabel="Filter by prize"
              value={prizes ? "with" : "any"}
              segments={PRIZE_SEGMENTS}
              onPick={(v) => go({ prizes: v === "with" })}
            />
          </span>
        )}

        {(labels.length > 0 || label) && (
          <span className="filter-group">
            <span className="sc">Label</span>
            <Segmented
              ariaLabel="Filter by label"
              value={label ?? ""}
              segments={[
                { value: "", label: "All", title: "Every label you read" },
                // A label in the link that is not among the choices is kept, so
                // the control says what the list is narrowed to.
                ...[...labels, ...(label && !labels.includes(label) ? [label] : [])].map((l) => ({
                  value: l,
                  label: l,
                  title: `Only what is filed at ${l}`,
                })),
              ]}
              onPick={(v) => go({ label: v || null })}
            />
          </span>
        )}

        {type && (
          <span className="filter-group">
            <span className="sc">Type</span>
            <span className="tag kind">{typeMeta?.label ?? type.replace(/_/g, " ")}</span>
            <button type="button" className="filter-reset" onClick={() => go({ type: null })} aria-label="Remove the type filter">
              ×
            </button>
          </span>
        )}

        {tag && (
          <span className="filter-group">
            <span className="sc">Topic</span>
            <span className="tag topic">{tag.name}</span>
            <button type="button" className="filter-reset" onClick={() => go({ tag: null })} aria-label="Remove the topic filter">
              ×
            </button>
          </span>
        )}

        <span className="filter-meta">
          {typeof resultCount === "number" && (
            <>
              {resultCount} {resultCount === 1 ? countNoun[0] : countNoun[1]}
            </>
          )}
          {!isDefault && (
            <button type="button" className="filter-reset" onClick={() => { setQuery(""); router.push(at ? `${path}?${new URLSearchParams({ at })}` : path); }}>
              reset
            </button>
          )}
        </span>
      </div>}
    </div>
  );
}
