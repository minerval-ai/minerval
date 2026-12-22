import Link from "next/link";
import type { ClaimDetail } from "@/lib/types";
import type { DataSource } from "@/lib/data";
import { ALL_FEATURES_ON, type Features } from "@/lib/features";
import { ClaimView } from "@/components/ClaimView";
import { DecompositionCompass, DecompositionState } from "./DecompositionCompass";
import { MapCard } from "./MapCard";
import { DependentsRail } from "./DependentsRail";
import { RelatedRail } from "./RelatedRail";
import { StickyRail } from "./StickyRail";
import { QuestionView, QuestionRail } from "@/components/question/QuestionView";
import { ListView, ListRail } from "@/components/list/ListView";
import { TimelineView, TimelineRail } from "@/components/timeline/TimelineView";
import { CaseView, CaseRail } from "@/components/case/CaseView";
import { ModelView, ModelRail } from "@/components/model/ModelView";
import { ViewArtifactView, ViewArtifactRail } from "@/components/artifact/ViewArtifactView";
import { OtherArtifactView, OtherArtifactRail } from "@/components/artifact/OtherArtifactView";
import { RequestsRail } from "@/components/request/Requests";
import { WaitingMessagesRail } from "./WaitingMessages";
import type { PublishedPageSummary, PublishedPageView } from "@/lib/published";
import { ClaimTabs, publishedDetail } from "./PublishedPage";
import { detailAt, detailWithoutJudgment, type InsideNode } from "@/lib/inside-node";
import { LabelStrip, SeveralInForce, VersionsInFull } from "./InsideVersions";
import { isStatus } from "@/lib/ontology";
import styles from "./margins.module.css";
import type { NodeAtLayer } from "@/lib/published-layers";
import { LayerDecompositionNote } from "@/components/published/LayerDecomposition";

// The claim page in its full three-column form (issue #42): the decomposition
// compass in the left margin, the dependents in the right, and ClaimView's
// reading column in the centre. On narrow screens the rails fold inline above
// and below the reading column. Assessment history lives at the bottom of the
// reading column (#196), not in a rail.
//
// `features` says which optional parts this deployment has on. The claim's
// own data already arrives without what is off (lib/data.ts, loadClaim); the
// reading column takes the list for the links that lead to a feature's pages.
export function ClaimMargins({
  detail, source, features = ALL_FEATURES_ON, publishedPages = [], published = null, inside = null, atLayer = null,
}: {
  /** On the public graph, read at a publisher's layer (?at=): the node there, and its subclaims composed there. */
  atLayer?: NodeAtLayer | null;
  /**
   * Only inside a private deployment that holds material at more than one
   * label: the assessments of this node the reader may read, the pages of it
   * shown to a label they read, and which the page is open on
   * (lib/inside-node.ts). Null on the public graph, where nothing below that
   * names it runs.
   */
  inside?: InsideNode | null;
  detail: ClaimDetail;
  source: DataSource;
  features?: Features;
  /** Pages other graphs publish of this node, and the one the second tab shows (docs/published-pages.md). */
  publishedPages?: PublishedPageSummary[];
  published?: PublishedPageView | null;
}) {
  // The second tab is the same reading column fed the published page. The
  // rails are about the public node's own structure, so they stay with the
  // first tab.
  if (inside?.open.kind === "released") {
    const view = inside.open.view;
    return (
      <div className={styles.bleed}>
        <div className={styles.grid}>
          <div className={styles.leftRail} />
          <div className={styles.center}>
            <LabelStrip claimId={detail.claim.id} detail={detail} inside={inside} />
            <ClaimView detail={publishedDetail(detail, view)} features={features} published={view} />
          </div>
          <div className={styles.rightRail} />
        </div>
      </div>
    );
  }
  // The assessment the page is open on, where the node carries one at more
  // than one label: the ordinary page, reading that assessment.
  const open = inside?.open;
  const shownDetail =
    open?.kind === "version" ? detailAt(detail, open.version) : open?.kind === "several" ? detailWithoutJudgment(detail) : detail;
  const above = inside && <LabelStrip claimId={detail.claim.id} detail={detail} inside={inside} />;
  if (published) {
    return (
      <div className={styles.bleed}>
        <div className={styles.grid}>
          <div className={styles.leftRail}>
            {atLayer && (detail.tree?.children?.length ?? 0) > 0 && <DecompositionCompass tree={detail.tree!} />}
            {atLayer && <LayerDecompositionNote at={atLayer} />}
          </div>
          <div className={styles.center}>
            <ClaimTabs claimId={detail.claim.id} published={publishedPages} current={published.publisher.account_id} />
            <ClaimView detail={publishedDetail(detail, published)} features={features} published={published} atLayer={atLayer} />
          </div>
          <div className={styles.rightRail} />
        </div>
      </div>
    );
  }
  // A question is a node of its own kind (constitution §II.5), with a page of
  // its own shape in the same frame.
  const isQuestion = detail.claim.kind === "question" && !!detail.question;
  // A list is an artifact (constitution §II.6): made from other nodes and
  // judged for fidelity, with a page of its own shape in the same frame.
  const isList = detail.claim.kind === "artifact" && !!detail.list;
  // A timeline is a list whose entries are dated, read in the order of their dates.
  const isTimeline = detail.claim.kind === "artifact" && !isList && !!detail.timeline;
  // A safety case is the other artifact (#1211): an argument for one
  // conclusion to a stated standard, with a verdict of its own that is never
  // the conclusion's status.
  const isCase = detail.claim.kind === "artifact" && !isList && !isTimeline && !!detail.safety_case;
  // A model (#488) and an artifact of another kind (#1324) keep a
  // document; a model's page adds its gears, its relations and its regimes.
  const isModel = detail.claim.kind === "artifact" && !isList && !isTimeline && !isCase && !!detail.model;
  // A view (#1807) is content in a stated form, which other sites read.
  const isView = detail.claim.kind === "artifact" && !!detail.view;
  const isOther = detail.claim.kind === "artifact" && !isList && !isTimeline && !isCase && !isModel && !isView && !!detail.artifact;
  const hasSubclaims = (detail.tree?.children?.length ?? 0) > 0;
  return (
    <div className={styles.bleed}>
      <div className={styles.grid}>
        {/* LEFT — decomposition compass, with the map view as its structural
            counterpart: the same decomposition seen as a navigable figure */}
        <StickyRail className={styles.leftRail}>
          {isList ? (
            <ListRail detail={detail} />
          ) : isTimeline ? (
            <TimelineRail detail={detail} />
          ) : isCase ? (
            <CaseRail detail={detail} />
          ) : isModel ? (
            <ModelRail detail={detail} />
          ) : isView ? (
            <ViewArtifactRail detail={detail} />
          ) : isOther ? (
            <OtherArtifactRail detail={detail} />
          ) : isQuestion ? (
            <QuestionRail detail={detail} />
          ) : hasSubclaims ? (
            <DecompositionCompass tree={detail.tree!} />
          ) : (
            // No subclaims: the rail says why, where the reading column
            // used to give it a section of its own.
            <DecompositionState
              claimId={detail.claim.id}
              decompositionStatus={shownDetail.claim.decomposition_status}
              assessed={
                open?.kind === "several" ||
                isStatus(shownDetail.assessment?.status) ||
                !!shownDetail.quantity?.assessed?.summary
              }
              stewardState={shownDetail.claim.steward_state}
            />
          )}
          {atLayer && <LayerDecompositionNote at={atLayer} />}
          <MapCard claimId={detail.claim.id} tree={detail.tree} />
          {shownDetail.claim.last_pass && (
            // What the last finished pass concluded (#1027), so that a pass
            // having run is not read as a pass having judged.
            <p className={styles.stateNote} style={{ marginTop: "0.55rem" }}>
              Last pass, {shownDetail.claim.last_pass.ended_at.slice(0, 10)}: {shownDetail.claim.last_pass.summary}
            </p>
          )}
          <p style={{ marginTop: "0.55rem" }}>
            <Link className={styles.railLink} href={`/claims/${detail.claim.id}/history`}>
              view history →
            </Link>
          </p>
        </StickyRail>

        {/* CENTRE — the reading column */}
        <div className={styles.center}>
          <ClaimTabs claimId={detail.claim.id} published={publishedPages} current={null} />
          {above}
          {isList ? (
            <ListView detail={detail} fixture={source === "fixture"} />
          ) : isTimeline ? (
            <TimelineView detail={detail} fixture={source === "fixture"} />
          ) : isCase ? (
            <CaseView detail={detail} fixture={source === "fixture"} />
          ) : isModel ? (
            <ModelView detail={detail} fixture={source === "fixture"} />
          ) : isView ? (
            <ViewArtifactView detail={detail} fixture={source === "fixture"} />
          ) : isOther ? (
            <OtherArtifactView detail={detail} fixture={source === "fixture"} />
          ) : isQuestion ? (
            <>
              {/* A question's page reads its answer from the question's own
                  fields, so each assessment the reader may read is set out in
                  full above it. */}
              {inside && open && open.kind !== "none" && inside.versions.length > 1 && (
                <VersionsInFull
                  claimId={detail.claim.id}
                  detail={detail}
                  versions={open.kind === "version" ? [open.version] : open.kind === "several" ? open.versions : []}
                  layers={inside.layers}
                />
              )}
              <QuestionView detail={detail} fixture={source === "fixture"} />
            </>
          ) : (
            <ClaimView
              detail={shownDetail}
              fixture={source === "fixture"}
              features={features}
              publishedPages={publishedPages}
              atLayer={atLayer}
              judgedAbove={open?.kind === "several"}
              versionsAbove={
                open?.kind === "several" ? <SeveralInForce claimId={detail.claim.id} detail={detail} versions={open.versions} layers={inside?.layers} /> : undefined
              }
            />
          )}
        </div>

        {/* RIGHT — what depends on this claim */}
        <StickyRail className={styles.rightRail}>
          <WaitingMessagesRail messages={detail.waiting_messages ?? []} />
          <DependentsRail dependents={detail.dependents ?? []} />
          {/* Requests appear where the API serves them (or offline); a page
              with none says so only once requests exist at all. */}
          {detail.requests && <RequestsRail requests={detail.requests} />}
          <RelatedRail related={detail.related ?? []} />
        </StickyRail>
      </div>
    </div>
  );
}
