import Link from "next/link";
import { SeveralAssessments } from "@/components/SeveralAssessments";
import { claimTypeMeta, DEFINED_IN } from "@/lib/ontology";
import { StatusBadge, StandingBadge, Unassessed, Importance } from "@/components/Assessment";
import { Term } from "@/components/Term";
import { TopicChips } from "@/components/Topics";
import { PrizeChip } from "@/components/claim/PrizeChip";
import { MachineChecked } from "@/components/claim/MachineChecked";
import { describeEstimate } from "@/lib/quantity";
import type { NodeKind, SearchResultItem } from "@/lib/types";
import { FidelityBadge } from "@/components/list/ListView";
import { AdequacyMark } from "@/components/model/ModelView";
import { Lbl } from "@/components/work/ui";

// The result list of a search of the graph (/graph?q=…, docs/graph-view.md,
// "Searching the graph"): each node as a card with its verdict, its kind or
// claim type, and its topics.

// The kind tag on a question's or quantity's card (constitution §II.1, §II.5). A
// claim carries its claim type there instead; a question or quantity has no
// proposition type to show, so its kind takes that place.
const KIND_TAG: Record<Exclude<NodeKind, "claim">, { label: string; gloss: string; href: string }> = {
  question: {
    label: "Question",
    gloss: "A question: answered rather than affirmed or denied, with its candidate answers beneath it. Its standing says how well answered it is.",
    href: DEFINED_IN.question,
  },
  quantity: {
    label: "Quantity",
    gloss: "A quantity: a value the graph estimates rather than a proposition it affirms or denies. Its estimate stands where a claim's status would.",
    href: DEFINED_IN.quantity,
  },
  artifact: {
    label: "List",
    gloss: "A list: entries that meet criteria a reader can check, nodes of the graph or things it holds no node for. It is judged for fidelity to those criteria, not for truth (constitution §II.6).",
    href: DEFINED_IN.list,
  },
};

// A safety case is an artifact too (constitution §II.6), and its row says which artifact it is.
const CASE_TAG = {
  label: "Safety case",
  gloss:
    "A safety case: it argues one conclusion about one system in one deployment, to a stated standard. It is judged for how far it can be relied on, and for whether it establishes that conclusion, which is not the conclusion's own status (constitution §II.6).",
  href: DEFINED_IN.list,
};

// A model (#488) and an artifact of another kind (#1324) say which they are too.
const MODEL_TAG = {
  label: "Model",
  gloss:
    "A model: a gears-level account of how something works, held by a field, school or tradition. It is judged for whether its description is faithful to the model as held, and for how well it does in each regime it is used for (constitution §II.6).",
  href: DEFINED_IN.artifact,
};
const OTHER_TAG = {
  label: "Artifact",
  gloss:
    "An artifact of a kind the graph keeps no structure for: a document its Steward keeps, presenting nodes as the graph holds them, judged for how far it can be relied on (constitution §II.6).",
  href: DEFINED_IN.artifact,
};
const TIMELINE_TAG = {
  label: "Timeline",
  gloss:
    "A timeline: dated events that meet criteria a reader can check, in the order of their dates, nodes of the graph or things it holds no node for. It is judged for fidelity to those criteria, not for truth (constitution §II.6).",
  href: DEFINED_IN.artifact,
};
const ARTIFACT_TAG: Record<string, typeof CASE_TAG> = { safety_case: CASE_TAG, timeline: TIMELINE_TAG, model: MODEL_TAG, other: OTHER_TAG };
const FIDELITY_OF: Record<string, "list" | "timeline" | "case" | "model" | "artifact"> = { safety_case: "case", list: "list", timeline: "timeline", model: "model", other: "artifact" };

// What stands where a claim's status would: a question's standing, a
// quantity's estimate, or a claim's verdict.
function Verdict({ c, href }: { c: SearchResultItem; href: string }) {
  if (c.kind === "question") return <StandingBadge standing={c.standing ?? null} linkTo={href} />;
  if (c.kind === "artifact") {
    return (
      <>
        {c.artifact_subtype === "model" && c.model_headline && <AdequacyMark value={c.model_headline} />}{" "}
        <FidelityBadge fidelity={c.fidelity ?? null} of={FIDELITY_OF[c.artifact_subtype ?? ""] ?? "list"} />
      </>
    );
  }
  if (c.kind === "quantity") {
    return c.estimate && c.unit ? (
      <span className="qty-chip" title="This is a quantity; its estimate stands where a status would.">
        {describeEstimate(c.estimate, c.unit).lead}
      </span>
    ) : (
      <Unassessed linkTo={href} />
    );
  }
  return c.assessment_status ? <StatusBadge status={c.assessment_status} linkTo={href} /> : <Unassessed linkTo={href} />;
}

export function ClaimResults({
  claims,
  showLabels,
  tagSlug,
  prizesOn,
}: {
  claims: SearchResultItem[];
  /** Whether each card names the label it is filed at: where there is more than one, and the list is not narrowed to one. */
  showLabels: boolean;
  /** The topic the list is narrowed to, whose chip each card leaves out. */
  tagSlug?: string;
  prizesOn: boolean;
}) {
  return (
    <div className="cards">
      {claims.map((c) => {
        const typeMeta = claimTypeMeta(c.claim_type);
        const kindTag =
          c.kind && c.kind !== "claim" ? (c.kind === "artifact" ? (ARTIFACT_TAG[c.artifact_subtype ?? ""] ?? KIND_TAG.artifact) : KIND_TAG[c.kind]) : null;
        const claimHref = `/claims/${c.id}`;
        return (
          // A div with a stretched link, not a Link: the footer's ontology
          // terms are themselves clickable (#198), and interactive elements
          // may not nest inside an anchor. Each term is given the claim's own
          // href (`linkTo`) so a click opens the claim like the rest of the
          // card, while hover still reveals the definition (#247).
          <div className="card" key={c.id}>
            <Link href={claimHref} className="card-link">
              <div className="card-claim">{c.text}</div>
            </Link>
            <div className="card-foot">
              <Verdict c={c} href={claimHref} />
              <SeveralAssessments id={c.id} n={c.judgments_in_force} />
              {kindTag ? (
                <Term gloss={kindTag.gloss} href={kindTag.href} linkTo={claimHref} className="tag kind">
                  {kindTag.label}
                </Term>
              ) : typeMeta ? (
                <Term gloss={typeMeta.gloss} href={DEFINED_IN.claimType} linkTo={claimHref} className="tag kind">
                  {typeMeta.label}
                </Term>
              ) : (
                <span className="tag kind">{c.claim_type?.replace(/_/g, " ")}</span>
              )}
              {c.state !== "active" && <span className="tag">{c.state.replace(/_/g, " ")}</span>}
              {/* the label it is filed at, where there is more than one
                  to tell apart and the list is not already narrowed to one */}
              {showLabels && c.label && <Lbl name={c.label} />}
              {/* mathematics (§8.3): the prize chip after the type tag
                  and the small machine-checked badge; the importance
                  figure stays alone at the far right */}
              {c.prize_micro_usd != null && <PrizeChip micro={c.prize_micro_usd} linkTo={claimHref} />}
              {c.checked && <MachineChecked kind={c.checked} size="sm" linkTo={claimHref} rules={prizesOn} />}
              {/* topic tags (#272): each chip narrows the list to its
                  topic; the active one is not repeated */}
              <TopicChips tags={(c.tags ?? []).filter((t) => t.slug !== tagSlug)} limit={3} />
              <span style={{ marginLeft: "auto" }}>
                {/* No numbers in this corner. Verdict confidence sat here
                    as a bare figure and read as P(claim true) (#160); the
                    raw cosine then did the same, a muted number fused with
                    a muted meter. Rank order already carries relevance —
                    the exact score meant nothing to readers. */}
                <Importance value={c.importance} linkTo={claimHref} />
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
