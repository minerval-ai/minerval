import Link from "next/link";
import type { InsideNode, ReleasedTab } from "@/lib/inside-node";
import { modelDisplayName } from "@/lib/model-names";
import { isStatus } from "@/lib/ontology";
import { leftStandingLines, notExaminedLine, versionRef } from "@/lib/inside-versions";
import { ONE_LAYER, anAssessmentAt, assessmentName, isOpenLabel, layerOf, type LabelLayers } from "@/lib/label-layers";
import { day, stateWords, type PublishedPageView } from "@/lib/published";
import type { ClaimDetail, NodeVersion } from "@/lib/types";
import { Credence, StatusBadge } from "../Assessment";
import { AssessmentText } from "../AssessmentText";
import { CheckReleasedPage } from "./CheckReleasedPage";
import { labelColour } from "../work/ui";
import { pipelineOf, type PipelineTone } from "@/lib/pipeline";
import type { OutgoingRelease } from "@/lib/inside-node";
import { estimateAsRecorded } from "@/lib/quantity";

// A node's page inside a private deployment (lib/inside-node.ts). The page
// is the ordinary one. A deployment that holds material at more than one
// label adds three things, and this file draws them:
//
//   - a strip of labels (LabelStrip, at the foot): where the node was
//     assessed, each a link to that assessment, where nobody has looked, the
//     pages of it released to the reader, and where its own page is going,
//     with what each was made on and beside a click away;
//   - where a reader holds two labels that do not read each other, both
//     assessments in full, with nothing choosing between them.
//
// Every sentence here is read by a member who may be new to all of it, so
// none of them leans on a word the page has not explained.

const quiet = { color: "var(--muted)", fontFamily: "var(--sans)", fontSize: ".8rem", margin: ".35rem 0 0" } as const;

/** What a tab is called. Outside, the second tab is "Redacted assessment on sealed evidence"; inside, the evidence is open to colleagues at another label, so it is named by what it is to this reader. */
export const RELEASED_TAB_INSIDE = "Redacted assessment on evidence you cannot read";
export const RELEASED_TAB_OUTSIDE = "Redacted assessment, as released outside";

export function versionTabName(label: string, layers: LabelLayers = ONE_LAYER): string {
  return assessmentName(label, layers);
}

function releasedTabName(tab: ReleasedTab): string {
  if (tab.outside) return RELEASED_TAB_OUTSIDE;
  // A reader of the label the page was written at can read the evidence: to them it is the page as others are shown it.
  return tab.from_label ? `Redacted assessment, as released to ${tab.released_to}` : RELEASED_TAB_INSIDE;
}


const NUMBER_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six"];
const numberWord = (n: number) => NUMBER_WORDS[n] ?? String(n);

function listOf(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What an assessment was made on, in a sentence: the label it was made at, said in ordinary words. */
function madeOn(version: NodeVersion, detail: ClaimDetail, layers: LabelLayers): string {
  const layer = layerOf(version.label, layers);
  const publicGraphs = `This is the public graph's own assessment, read from the copy of the public graph this deployment keeps${detail.mirrored?.public_graph_as_of ? `, as it stood on ${day(detail.mirrored.public_graph_as_of)}` : ""}. Nothing held in this deployment went into it.`;
  // Where the bottom layers are labels of their own, the label says which it is.
  if (layers.split) {
    if (layer === "public_graph") return publicGraphs;
    if (layer === "base") {
      return detail.mirrored
        ? "This assessment was made in this deployment, on what every member of it may read and on what the public graph holds. It stands beside the public graph's own assessment and does not replace it."
        : "This assessment was made on what every member of this deployment may read, and on nothing filed more narrowly.";
    }
    if (layer === "published") return "This assessment is among what this organization released outside: anyone may read it.";
  } else if (version.label === layers.public_graph) {
    return detail.mirrored ? publicGraphs : "This assessment was made on what every member of this deployment may read, and on nothing filed more narrowly.";
  }
  return `This assessment was made by this node's Steward working at the label ${version.label}: on what is filed at ${version.label} and at the labels ${version.label} reads, and on nothing else.`;
}

/** What it was made beside, and whether that has since changed. */
function madeBeside(version: NodeVersion, layers: LabelLayers): string[] {
  const lines: string[] = [];
  for (const b of version.made_beside) {
    const other = anAssessmentAt(b.label, layers);
    lines.push(
      b.replaced
        ? `When it was made, ${other} was in front of it. That one has been replaced since, so this assessment has not taken the newer one into account. The deployment opens a fresh assessment at ${version.label} when that happens, and it runs when someone pays for it.`
        : `When it was made, ${other} was in front of it, and that one still stands.`,
    );
  }
  for (const label of version.versions_since) {
    const since = anAssessmentAt(label, layers);
    lines.push(`${since.startsWith("the assessment at ") ? `An${since.slice(3)}` : `${since.charAt(0).toUpperCase()}${since.slice(1)}`} has been made since. This one was made without it.`);
  }
  return lines;
}

/**
 * Under the tabs, for one assessment: what it was made on, why it is the
 * one shown first or that it is not, and what it was made beside.
 */
export function VersionNote({ claimId, detail, inside, version }: { claimId: string; detail: ClaimDetail; inside: InsideNode; version: NodeVersion }) {
  const others = inside.versions.filter((v) => v.id !== version.id);
  const first = inside.versions.filter((v) => v.in_force);
  return (
    <div className="version-note">
      <p style={{ ...quiet, margin: 0 }}>
        {madeOn(version, detail, inside.layers)}{" "}
        {others.length > 0 &&
          (version.in_force ? (
            first.length === 1 ? (
              <>
                It is shown first because it was made on the most that you may read. {numberWord(others.length)} other assessment
                {others.length === 1 ? " of this node is" : "s of this node are"} a tab away, each made on less and each with the date it was made.
              </>
            ) : (
              <>
                You also read <Link href={`/claims/${claimId}`}>{listOf(first.filter((v) => v.id !== version.id).map((v) => versionRef(v.label, inside.layers)))}</Link>, made on
                evidence this one did not see. Neither replaces the other.
              </>
            )
          ) : (
            <>
              It is not the one shown first:{" "}
              {listOf(first.map((v) => versionRef(v.label, inside.layers)))} {first.length === 1 ? "was" : "were"} made on more that you may read.
            </>
          ))}
      </p>
      {madeBeside(version, inside.layers).map((line, i) => (
        <p key={i} style={quiet}>
          {line}
        </p>
      ))}
      <ExaminedNote inside={inside} />
    </div>
  );
}

/**
 * Where the node was examined at a label this reader reads and another
 * label's assessment was left standing, and where it has not been examined
 * at all. The two are different things to a reader: the first is a Steward's
 * decision with its reasons, and the second is nobody having looked.
 */
export function ExaminedNote({ inside }: { inside: InsideNode }) {
  const { leftStanding, notExaminedAt } = inside;
  const notExamined = notExaminedLine(notExaminedAt);
  if (leftStanding.length === 0 && !notExamined) return null;
  return (
    <>
      {leftStanding.map((e) => {
        const lines = leftStandingLines(e, day(e.examined_at), inside.layers);
        return (
          <div key={e.label} className="left-standing">
            <p style={quiet}>
              {lines.examined}{" "}
              {e.run_id ? (
                <>
                  (<a href={`/runs/${e.run_id}`}>The run</a>.){" "}
                </>
              ) : null}
              {lines.since}
            </p>
            <details className="reasoning-detail">
              <summary>What the Steward at {e.label} looked at, and its reasons</summary>
              <div className="reasoning">
                <AssessmentText content={e.reasoning} />
              </div>
            </details>
          </div>
        );
      })}
      {notExamined && <p style={quiet}>{notExamined}</p>}
    </>
  );
}

/** A version's verdict in the fields its kind has, drawn with the claim page's own badge and meters. */
function VersionBand({ version }: { version: NodeVersion }) {
  return (
    <div className="claim-assess">
      {typeof version.status === "string" && isStatus(version.status) ? (
        <>
          <StatusBadge status={version.status} size="lg" />
          <Credence value={version.claim_credence} />
        </>
      ) : "estimate" in version ? (
        <span>Estimate: {estimateAsRecorded(version.estimate)}</span>
      ) : (
        <span>Standing: {String(version.standing ?? "not recorded").replace(/_/g, " ")}</span>
      )}
      <span className="assess-when">
        last assessed {day(version.assessed_at)}
        {version.model ? ` · ${modelDisplayName(version.model)}` : ""}
        {version.run_id ? (
          <>
            {" · "}
            <a href={`/runs/${version.run_id}`}>the run</a>
          </>
        ) : null}
      </span>
    </div>
  );
}

/** Each of the given assessments in full: the verdict, what it was made on and beside, the summary and the reasoning. */
export function VersionsInFull({
  claimId, detail, versions, texts, withMadeOn = true, layers = ONE_LAYER,
}: {
  /** Which labels are the deployment's bottom layers (inside.layers). */
  layers?: LabelLayers;
  claimId: string;
  detail: ClaimDetail;
  versions: NodeVersion[];
  texts?: Map<string, string>;
  /** Whether each says what it was made on. Left off where the page has said it once for all of them. */
  withMadeOn?: boolean;
}) {
  return (
    <div className="versions-columns">
        {versions.map((v) => {
          const summary = v.summary ?? v.reasoning_trace ?? "";
          const more = v.reasoning_trace ?? v.work ?? "";
          return (
            <article key={v.id} className="version-column">
              <h2 className="version-head">
                <Link href={`/claims/${claimId}?at=${encodeURIComponent(v.label)}`}>{versionTabName(v.label, layers)}</Link>
              </h2>
              <VersionBand version={v} />
              {withMadeOn && <p style={quiet}>{madeOn(v, detail, layers)}</p>}
              {madeBeside(v, layers).map((line, i) => (
                <p key={i} style={quiet}>
                  {line}
                </p>
              ))}
              <div className="assessment-body">
                <AssessmentText content={summary} texts={texts} />
              </div>
              {more && more !== summary && (
                <details className="reasoning-detail">
                  <summary>Full reasoning</summary>
                  <div className="reasoning">
                    <AssessmentText content={more} texts={texts} />
                  </div>
                </details>
              )}
            </article>
          );
        })}
      </div>
  );
}

/**
 * Two or more assessments in force for one reader, at labels that do not
 * read each other: each in full, one beside the other where the
 * column has room and one after the other where it has not, in the order of
 * the labels' names.
 */
export function SeveralInForce({ claimId, detail, versions, texts, layers = ONE_LAYER }: { claimId: string; detail: ClaimDetail; versions: NodeVersion[]; texts?: Map<string, string>; layers?: LabelLayers }) {
  const labels = versions.map((v) => v.label);
  return (
    <section className="versions-several" aria-label="The assessments that stand for you">
      <p style={{ ...quiet, margin: "0 0 .9rem" }}>
        You read at {listOf(labels)}, and {labels.length === 2 ? "neither of those labels reads the other" : "none of those labels reads another"}. Each
        assessment below was made on what is filed at its own label and at the labels that one reads, without sight of the evidence behind
        the {labels.length === 2 ? "other" : "others"}. Neither replaces the other, and nothing here combines them or puts one first for being
        newer: they are in the order of the labels&rsquo; names.
      </p>
      <VersionsInFull claimId={claimId} detail={detail} versions={versions} texts={texts} withMadeOn={false} layers={layers} />
      <p style={{ ...quiet, margin: "1rem 0 0" }}>
        What follows is everything else on this node that you may read, at every label you read. Each argument is shown there with one
        evaluation; where an argument has been evaluated at more than one of your labels, its own page has each.
      </p>
    </section>
  );
}

/** Under the title on the tab of a page released from a label the reader does not read. */
export function ReleasedIntro({ view }: { view: PublishedPageView }) {
  const inside = view.inside!;
  const shape = view.page;
  return (
    <div className="published-intro">
      <p className="sc" style={{ color: "var(--muted)", margin: "0 0 .3rem" }}>{releasedTabName(inside.tab)}</p>
      <p style={{ ...quiet, margin: 0 }}>
        {inside.tab.outside ? (
          <>
            This is the page as it was released to people outside this deployment. It is this node&rsquo;s Steward&rsquo;s page as written at one of this
            deployment&rsquo;s labels, after redaction under the policy for releasing pages outside: each passage removed is marked where it stood, and
            each part held back is named in its place. On the public graph it is a source that the node&rsquo;s Steward there weighs.
          </>
        ) : inside.tab.from_label ? (
          <>
            This is the page written at {inside.tab.from_label} as it was released to {inside.tab.released_to}: this node&rsquo;s Steward&rsquo;s page as
            written, after redaction under the policy for that boundary. Each passage removed is marked where it stood, and each part held
            back is named in its place. You read at {inside.tab.from_label}, so the page without marks is on its own tab.
          </>
        ) : (
          <>
            This page was written by this node&rsquo;s Steward working at a label you do not read, on evidence filed there. It is that
            Steward&rsquo;s page as written, released to {inside.tab.released_to} after redaction under the policy for that boundary: each passage removed is
            marked where it stood, and each part held back is named in its place. The assessment made at your own label weighs it as a source
            and is not bound by it.
          </>
        )}
      </p>
      {shape?.wording && !shape.wording.held && (
        <div className="published-wording">
          <span className="sc">Assessed there in these words</span>
          <p>{shape.wording.text}</p>
        </div>
      )}
      {!shape && <p style={quiet}>No page has been released. {stateWords(view)}.</p>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** How the page was released, closed to one line at the foot like Full reasoning, opening to the record and the check. */
export function ReceivedRecord({ view }: { view: PublishedPageView }) {
  const { release, page, tab } = view.inside!;
  const shape = view.page;
  const node = release.nodes.find((n) => n.versions.some((v) => v.page_id === tab.page_id));
  const acts = release.acts.filter((a) => !a.page_id || a.page_id === tab.page_id);
  return (
    <details className="reasoning-detail publication-record">
      <summary>
        How this page was released: asked for on {day(release.asked_at)}
        {release.asked_by ? ` by ${release.asked_by}` : ""};{" "}
        {shape ? (shape.held_parts === 0 ? `all ${shape.parts} parts released` : `${shape.held_parts} of ${shape.parts} parts held`) : "nothing released"}; the
        fingerprint {page.verification?.ok ? "matched" : "did not match"} when the page was read for you
      </summary>
      <dl className="record-rows">
        <Row label="Released to">{release.released_to === "outside this deployment" ? "People outside this deployment." : `${release.released_to.charAt(0).toUpperCase()}${release.released_to.slice(1)}.`}</Row>
        <Row label="Asked for">
          On {day(release.asked_at)}
          {release.asked_by ? ` by ${release.asked_by}` : ""}, who then held: {release.asked_holding.join(", ") || "nothing recorded"}.{" "}
          {release.form === "standing"
            ? "It is a standing release: each later assessment follows, and one that is not released shows as held."
            : "The page was released once, as it stood, and nothing is undertaken about later assessments."}{" "}
          It covers {release.scope}.{node ? ` The release began ${node.release_began}.` : ""}
          {release.ended_at ? ` It ended on ${day(release.ended_at)}: ${release.ended_because}. What was released stays released.` : ""}
        </Row>
        {release.policy && (
          <Row label="Redaction policy">
            <Link href={`/redaction-policies/${release.policy.policy_id}`}>Version {release.policy.version}</Link> (
            <span className="mono">{release.policy.hash.slice(0, 16)}</span>), which everyone this page is released to can read in full.
          </Row>
        )}
        <Row label="Audit's check">{page.audit ?? "Not recorded."} It was made of the redaction, before any party consented.</Row>
        <Row label="Fingerprint">
          <span className="mono">{page.fingerprint?.slice(0, 16)}</span>, recorded when the redaction finished and before any party
          consented.
          {(page.earlier_fingerprints ?? []).length > 1 ? ` An earlier round of redaction was returned by the check; its fingerprint is kept too.` : ""}
        </Row>
        <Row label="Who acted">
          <ul>
            {acts.map((a, i) => (
              <li key={i}>
                {day(a.at)}: {a.by} {a.what}
                {a.on ? ` ${a.on}` : ""}
                {a.for_party ? ` for ${a.for_party}` : ""}
                {a.reason ? ` (${a.reason})` : ""}
                {a.holding.length > 0 ? `, holding ${a.holding.join(", ")}` : ""}.
              </li>
            ))}
          </ul>
          Where one person both directs and consents, whoever directed the work also consented to it.
        </Row>
        {node && (
          <Row label="Assessments">
            <ul>
              {node.versions.map((v) => (
                <li key={v.page_id}>
                  The assessment of {day(v.version_of)}: {stateWords({ state: v.state, parts: v.of_parts, parts_held: v.parts_held, held_kinds: v.held_kinds, held: v.held_because ? { because: `${v.held_because}, for ${v.held_for}`, since: null } : undefined }).toLowerCase()}.
                </li>
              ))}
            </ul>
            Every assessment made while the release stood is listed, the held ones as held.
          </Row>
        )}
        <Row label="Check">
          <CheckReleasedPage releaseId={release.release_id} pageId={tab.page_id} arrivedOk={page.verification?.ok ?? false} />
        </Row>
      </dl>
      <p style={quiet}>
        The whole record, with each part&rsquo;s place and who consented to it, is on <Link href={`/releases/${release.release_id}`}>the release&rsquo;s own page</Link>.
      </p>
    </details>
  );
}

// ---- the label strip ----------------------------------------------------------------

/** A label's name with its colour square, as the workspace draws it; "outside" as a dashed square. */
function LabelName({ name }: { name: string }) {
  return (
    <span className={name === "outside" ? "label-name label-out" : "label-name"} style={name === "outside" ? undefined : { ["--label" as string]: labelColour(name) }}>
      {name}
    </span>
  );
}

const TONE_CLASS: Record<PipelineTone, string> = { ok: "chip-ok", warn: "chip-warn", bad: "chip-bad", info: "chip-info", neu: "" };

/** Where a release stands for this node: at the gate and on what, or through it. */
function outgoingPill(o: OutgoingRelease): { text: string; tone: PipelineTone } {
  // Where the reader reads the side it goes to, that side says whether it was released, held or delayed.
  if (o.state && o.state !== "not_yet_assessed") return pipelineOf({ stage: o.stage, stageInWords: o.stage_in_words, waitingOn: o.waiting_on, state: o.state as never }).pill;
  const unpaid = /^waiting for funds/i.test(o.stage_in_words ?? "");
  switch (o.stage) {
    case null:
      return { text: "joins at its first assessment", tone: "neu" };
    case "to_redact":
      return unpaid ? { text: "at the gate · waiting for funds", tone: "warn" } : { text: "at the gate · Redactor working", tone: "info" };
    case "to_check":
      return unpaid ? { text: "at the gate · waiting for funds", tone: "warn" } : { text: "at the gate · Audit checking", tone: "info" };
    case "at_gate":
      return (o.waiting_on ?? []).length > 0 ? { text: "at the gate · waiting for a person", tone: "warn" } : { text: "through the gate", tone: "ok" };
    case "cannot_cross":
      return { text: "cannot cross under the policy", tone: "bad" };
    default:
      return { text: "a later version took its place", tone: "neu" };
  }
}

/**
 * Above a node's page in a deployment with more than one label: one line for
 * where the node has been assessed (each a link to that assessment, the one
 * open marked), where nobody has looked yet, and pages of it released to the
 * reader; and one line for where its page is going, with the way to send it.
 * What each means in full is a click away, under the lines.
 */
export function LabelStrip({ claimId, detail, inside }: { claimId: string; detail: ClaimDetail; inside: InsideNode }) {
  const { versions, released, open, layers, notExaminedAt, leftStanding, outgoing } = inside;
  const openVersion = open.kind === "version" ? open.version : null;
  const sorted = [...versions].sort((a, b) => Number(b.in_force) - Number(a.in_force));
  const stale = openVersion ? madeBeside(openVersion, layers).filter((_, i) => openVersion.made_beside[i]?.replaced || i >= openVersion.made_beside.length) : [];
  // What the open assessment can be released from: a label not everyone may read.
  const releasable = openVersion && !isOpenLabel(openVersion.label, layers) ? openVersion : sorted.find((v) => !isOpenLabel(v.label, layers));
  const toOutside = releasable && layers.split && releasable.label === layers.base;
  const goingOutside = outgoing.some((o) => o.released_to === "outside this deployment" && o.page_label === releasable?.label);
  const showSend = inside.mayAsk && releasable && !(toOutside && goingOutside);
  const hasAbout = !!openVersion || leftStanding.length > 0 || notExaminedAt.length > 0 || open.kind === "several";

  return (
    <div className="label-strip">
      <div className="label-row">
        <span className="label-row-head">Assessed at</span>
        {open.kind === "several" || sorted.filter((v) => v.in_force).length > 1 ? (
          <Link href={`/claims/${claimId}`} className={open.kind === "several" ? "label-chip on" : "label-chip"} aria-current={open.kind === "several" ? "page" : undefined}>
            Side by side
          </Link>
        ) : null}
        {sorted.map((v) => {
          const on = openVersion?.id === v.id;
          return (
            <Link
              key={v.id}
              href={`/claims/${claimId}?at=${encodeURIComponent(v.label)}`}
              className={on ? "label-chip on" : "label-chip"}
              aria-current={on ? "page" : undefined}
              title={madeOn(v, detail, layers)}
            >
              <LabelName name={v.label} />
              <span className="label-chip-note">{day(v.assessed_at)}</span>
            </Link>
          );
        })}
        {leftStanding.map((e) => (
          <span key={`left-${e.label}`} className="label-chip quiet" title={leftStandingLines(e, day(e.examined_at), layers).examined}>
            <LabelName name={e.label} />
            <span className="label-chip-note">left the other standing</span>
          </span>
        ))}
        {notExaminedAt.map((l) => (
          <span key={`not-${l}`} className="label-chip quiet" title={notExaminedLine([l]) ?? undefined}>
            <LabelName name={l} />
            <span className="label-chip-note">not examined</span>
          </span>
        ))}
        {versions.length === 0 && notExaminedAt.length === 0 && <span className="label-chip-note">nowhere yet</span>}
        {released.map((t) => {
          const on = open.kind === "released" && open.tab.page_id === t.page_id;
          return (
            <Link
              key={t.page_id}
              href={`/claims/${claimId}?released=${t.page_id}`}
              className={on ? "label-chip on" : "label-chip"}
              aria-current={on ? "page" : undefined}
              title={releasedTabName(t)}
            >
              <span className="label-chip-note">{t.outside ? "as released outside" : t.from_label ? `as released to ${t.released_to}` : "released to you"}</span>
            </Link>
          );
        })}
      </div>

      {(outgoing.length > 0 || showSend || (inside.mayDirect && !releasable)) && (
        <div className="label-row">
          <span className="label-row-head">Release</span>
          {outgoing.map((o) => {
            const pill = outgoingPill(o);
            const to = o.released_to === "outside this deployment" ? "outside" : o.released_to;
            // A page waiting on a person goes to where people decide it; anything else to the release.
            const waitsOnPerson = o.stage === "at_gate" && (o.waiting_on ?? []).length > 0 && !o.state;
            return (
              <Link
                key={o.release_id}
                href={waitsOnPerson ? "/gate" : `/releases/${o.release_id}`}
                className="label-chip"
                title={`${o.form === "standing" ? "A standing release: each later assessment follows" : "Released once, as it stood"}${o.here ? "" : ", as part of a release of a node above this one"}. ${o.stage_in_words ?? ""}`.trim()}
              >
                <LabelName name={to} />
                <span className={`label-chip-state ${TONE_CLASS[pill.tone]}`}>{pill.text}</span>
              </Link>
            );
          })}
          {inside.mayDirect && !releasable && outgoing.length === 0 && (
            <span className="label-chip-note">Nothing to release until it is assessed at a label not everyone reads.</span>
          )}
          {showSend && (
            <Link className="order-button label-send" href={`/releases/new?node=${claimId}&at=${encodeURIComponent(releasable!.label)}`}>
              {toOutside ? "Release outside…" : "Release…"}
            </Link>
          )}
        </div>
      )}

      {stale.map((line, i) => (
        <p key={i} className="label-strip-warn">
          {line}
        </p>
      ))}

      {hasAbout && (
        <details className="label-strip-about">
          <summary>What these mean</summary>
          {openVersion ? <VersionNote claimId={claimId} detail={detail} inside={inside} version={openVersion} /> : <ExaminedNote inside={inside} />}
          {inside.mayAsk && releasable && (
            <p style={quiet}>
              {toOutside ? "Nobody outside this deployment can read this assessment." : `People who do not read at ${releasable.label} cannot read this assessment.`} Releasing it
              sends its page to the gate, where the Redactor marks what the boundary&rsquo;s policy removes and Audit checks that; nothing crosses until the gate lets it through.
            </p>
          )}
        </details>
      )}
    </div>
  );
}
