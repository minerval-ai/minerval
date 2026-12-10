import Link from "next/link";
import { SeveralAssessments } from "@/components/SeveralAssessments";
import { loadClaims, loadFeatures, loadOpenPrizes, loadTag, loadTags, loadTerritories } from "@/lib/data";
import { featureOn } from "@/lib/features";
import { claimTypeMeta, DEFINED_IN, IMPORTANCE_FLOORS, importanceFloorMin } from "@/lib/ontology";
import type { ImportanceFloor } from "@/lib/ontology";
import { StatusBadge, StandingBadge, Unassessed, Importance } from "@/components/Assessment";
import { Term } from "@/components/Term";
import { ClaimsControls } from "@/components/ClaimsControls";
import { Territories, RecentClaims, OpenPrizes } from "@/components/Territories";
import { TopicChips, Topics } from "@/components/Topics";
import { ProposeClaim } from "@/components/ProposeClaim";
import { PrizeChip } from "@/components/claim/PrizeChip";
import { MachineChecked } from "@/components/claim/MachineChecked";
import { describeEstimate } from "@/lib/quantity";
import type { AssessedFilter, ClaimType, NodeKind, SearchResultItem } from "@/lib/types";
import { PageHead } from "@/components/PageHead";
import { fetchMyLabels, type MyLabels } from "@/lib/admin-api";
import { loadStanding } from "@/lib/standing";
import { membersOnly } from "@/lib/members";
import { FidelityBadge } from "@/components/list/ListView";
import { AdequacyMark } from "@/components/model/ModelView";
import { Lbl } from "@/components/work/ui";
import { LayerClaims } from "@/components/published/LayerClaims";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// How many newest claims the demoted "recently added" strip shows in the
// overview. Small on purpose: it is orientation, not the feed.
const RECENT_STRIP = 8;
// How many open prizes the strip under the territories shows (§8.3).
const PRIZE_STRIP = 8;
// How many topic tags the strip shows (#272): the most-used ones, with the
// whole vocabulary one click away.
const TOPIC_STRIP = 24;

const NODE_KINDS: readonly NodeKind[] = ["claim", "question", "quantity", "artifact"];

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

export default async function ClaimsIndex({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string; assessed?: string; imp?: string; prizes?: string; type?: string; tag?: string; kind?: string;
    label?: string; at?: string; compared?: string; here?: string; on_public?: string; offset?: string;
  }>;
}) {
  const {
    q, assessed: assessedRaw, imp: impRaw, prizes: prizesRaw, type: typeRaw, tag: tagRaw, kind: kindRaw,
    label: labelRaw, at, compared, here, on_public: onPublic, offset,
  } = await searchParams;

  // Read at a publisher's layer (docs/published-pages.md, "A publisher's layer"): on the public graph only,
  // where `at` names a publisher's account. Inside a deployment a node is read at a label instead.
  if (at && UUID.test(at) && !membersOnly()) {
    return <LayerClaims accountId={at} q={q?.trim() || undefined} compared={compared} here={here} onPublic={onPublic} offset={Math.max(Number(offset) || 0, 0)} />;
  }

  // The browse feed defaults to assessed-only (the unassessed long tail is mostly
  // queued stubs). "all" and "unassessed" are opt-in; anything else is the default.
  const assessed: AssessedFilter =
    assessedRaw === "all" || assessedRaw === "unassessed" ? assessedRaw : "assessed";
  const impFloor: ImportanceFloor =
    IMPORTANCE_FLOORS.find((f) => f.value === impRaw)?.value ?? "any";
  const minImportance = importanceFloorMin(impFloor);
  // Where prizes are off there is no prize filter and no prize strip, and a
  // link that still carries the filter is read as if it did not.
  const features = await loadFeatures();
  const prizesOn = featureOn(features, "prizes");
  // Only claims with a live prize (docs/mathematics.md §8.3), and a claim-type
  // restriction (the listing-backed territory's front door); an unknown type
  // is ignored rather than passed through.
  const withPrizes = prizesOn && (prizesRaw === "1" || prizesRaw === "true");
  const claimType: ClaimType | undefined =
    typeRaw && claimTypeMeta(typeRaw) ? (typeRaw as ClaimType) : undefined;
  // A topic-tag restriction (#272): the slug as given; the lever shows the
  // live name when the tag resolves.
  const tagSlug = tagRaw?.trim() || undefined;
  // One kind only (claims, questions, quantities); an unknown kind is ignored.
  const kind = NODE_KINDS.find((k) => k === kindRaw);
  // A members-only deployment with more than one label asks which one a
  // proposed node is filed at (null on the public graph, where nothing is asked).
  const standing = await loadStanding();
  const labels: MyLabels | null =
    standing.state === "signed_in" ? await fetchMyLabels(standing.externalId).catch(() => null) : null;
  // The labels a reader may narrow to: offered only where the deployment
  // holds material at more than one, as on the sources page. A label given
  // in the link is passed on as it is; one the reader does not read matches
  // nothing.
  const labelChoices = labels?.must_choose ? labels.labels.map((l) => l.name) : [];
  const atLabel = labelRaw?.trim() || undefined;
  const filtersActive =
    assessed !== "assessed" || minImportance > 0 || withPrizes || !!claimType || !!tagSlug || !!kind || !!atLabel;

  // Before any search or filter, /claims shows what the graph CONTAINS — a few
  // curated investigations — not a stack of newest claims that reads like search
  // results the user never asked for (#206). A query or an active filter switches
  // to the result list, unchanged.
  const overview = !q && !filtersActive;

  if (overview) {
    const [territories, recent, prizes, topics] = await Promise.all([
      loadTerritories(),
      loadClaims(undefined, { assessed, minImportance }),
      prizesOn ? loadOpenPrizes(PRIZE_STRIP) : null,
      loadTags(TOPIC_STRIP),
    ]);
    // The territories are public Minerval's curated investigations; a
    // members-only deployment has none (loadTerritories), so its overview
    // names none, counts none and credits none of their origins. What it
    // holds is shown by its own topics and newest claims below.
    const curated = territories.length > 0;

    return (
      <div className="col-wide">
        <PageHead
          title="Claims"
          lede={
            curated ? (
              <>
                Claimspace is every claim the graph holds, each decomposed to its bedrock and weighed
                against the evidence. Right now it gathers around a few investigations. Search it by
                meaning, or start from one below.
              </>
            ) : (
              <>
                Claimspace is every claim the graph holds, each decomposed to its bedrock and weighed
                against the evidence. Search it by meaning, or browse by topic below.
              </>
            )
          }
        />

        {curated && (
          <p className="sc" style={{ marginTop: "-0.4rem", marginBottom: "1.4rem" }}>
            {territories.length} investigations · growing as claims are ingested
          </p>
        )}

        <ClaimsControls
          q=""
          assessed={assessed}
          imp={impFloor}
          prizeFilter={prizesOn}
          labels={labelChoices}
          suggest={!membersOnly()}
        />

        {curated && <Territories territories={territories} />}

        <Topics items={topics.tags} />
        <p className="sc" style={{ marginTop: "-0.6rem" }}>
          <Link href="/graph">◎ the whole graph, by topic</Link>
        </p>

        {prizes && <OpenPrizes items={prizes.prizes.slice(0, PRIZE_STRIP)} />}

        <RecentClaims items={recent.results.slice(0, RECENT_STRIP)} />

        {/* provenance: these clusters are the FLF Epistack case studies (#78) */}
        {curated && (
          <p
            style={{
              marginTop: "2.4rem",
              fontFamily: "var(--sans)",
              fontSize: ".82rem",
              color: "var(--muted)",
            }}
          >
            The first investigations began as the case studies in the{" "}
            <a href="https://flf.org/epistack-competition/">FLF Epistack competition</a>: the origin of SARS-CoV-2, the safety
            of micro black holes, and eggs and cardiovascular risk.
          </p>
        )}

        <ProposeClaim labels={labels} />
      </div>
    );
  }

  const [{ results: claims, source }, tagInfo] = await Promise.all([
    loadClaims(q, { assessed, minImportance, withPrizes, claimType, tag: tagSlug, kind, atLabel }),
    tagSlug ? loadTag(tagSlug) : Promise.resolve(null),
  ]);
  const tagLever = tagSlug
    ? { slug: tagSlug, name: tagInfo?.name ?? tagSlug.replace(/-/g, " ") }
    : undefined;

  return (
    <div className="col-wide">
      <PageHead
        title="Claims"
        lede={
          <>
            Search the graph by meaning. Each result carries its current verdict; open one to
            see its decomposition, provenance, and the reasoning behind the assessment.
          </>
        }
      />

      <ClaimsControls
        q={q ?? ""}
        assessed={assessed}
        imp={impFloor}
        prizes={withPrizes}
        prizeFilter={prizesOn}
        type={claimType}
        tag={tagLever}
        kind={kind}
        labels={labelChoices}
        label={atLabel}
        suggest={!membersOnly()}
        resultCount={claims.length}
      />

      {tagInfo?.description && (
        <p style={{ marginTop: "-0.9rem", marginBottom: "1.2rem", fontFamily: "var(--sans)", fontSize: ".86rem", color: "var(--muted)", maxWidth: "40rem" }}>
          {tagInfo.description}
        </p>
      )}
      {tagSlug && (
        <p className="sc" style={{ marginTop: "-0.6rem", marginBottom: "1.2rem" }}>
          <Link href={`/graph?tag=${encodeURIComponent(tagSlug)}${atLabel ? `&at=${encodeURIComponent(atLabel)}` : ""}`}>
            ◎ show these on the graph
          </Link>
        </p>
      )}

      {source === "fixture" && (
        <p style={{ marginTop: "-0.6rem", marginBottom: "1.4rem" }}>
          <span className="tag" title="The API is not connected; showing design fixtures.">
            fixture data
          </span>
        </p>
      )}

      {claims.length === 0 ? (
        <p style={{ color: "var(--muted)", fontFamily: "var(--sans)" }}>
          {filtersActive
            ? tagSlug && !tagInfo
              ? "There is no topic by that name. Browse the topics the graph holds."
              : "Nothing matches these filters. Try widening the importance band, the assessment filter, the kind or the label."
            : q
              ? "Nothing matches that search. If it is a real claim the graph should hold, propose it below."
              : "No assessed claims yet."}
        </p>
      ) : (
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
                  {labelChoices.length > 0 && !atLabel && c.label && <Lbl name={c.label} />}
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
      )}

      {/* the "I know something the graph is missing" entry (#174); claim-scoped
          contributions live on each claim's own page. It carries the search
          whether or not anything matched: results that are near the query
          but not it are the usual reason to propose. */}
      <ProposeClaim searchQuery={q} labels={labels} />
    </div>
  );
}
