import Link from "next/link";
import type { Instance } from "@/lib/types";
import { instanceByline, stanceTag } from "@/lib/instances";
import { isReadingAddress } from "@/lib/source-address";
import { InstanceReadingLine } from "./SourceMap";
import { UnreviewedLine } from "./UnreviewedLine";

/** One source's appearance of the claim, with its stance where it is not simply affirming. */
export function InstanceCard({ inst, noun = "claim" }: { inst: Instance; noun?: string }) {
  const tag = stanceTag(inst.stance, noun);
  // Whose words, where and when. The title leads to the source's own page,
  // which holds the rest of its record (examinations, lineage, history);
  // the document itself is one link further along the byline.
  const byline = instanceByline(inst);
  // A reading kept through a connection has an address no browser opens
  // (lib/source-address.ts); its document is read on the source's page.
  const original = [inst.link, inst.source_url].find((u) => u && !isReadingAddress(u)) ?? null;
  return (
    <div className={inst.marked_unreviewed === true ? "instance unreviewed" : "instance"}>
      <blockquote>{inst.verbatim_text}</blockquote>
      <div className="instance-cite">
        <Link href={`/sources/${inst.source_id}`}>{inst.source_title}</Link>
        {!byline && original && (
          <a href={original} rel="noopener noreferrer" className="instance-original">
            original <span aria-hidden>↗</span>
          </a>
        )}
        {tag && (
          <span className="tag" title={tag.title}>{tag.word}</span>
        )}
        {inst.source_type && inst.source_type !== "unknown" && (
          <span className="tag">{inst.source_type.replace(/_/g, " ")}</span>
        )}
        {/* A stake recorded for this source on this claim (§IV.1): a fact
            about the source, shown so the reader knows it was noticed. */}
        {inst.source_interest && (
          <span
            className="tag"
            style={{ whiteSpace: "normal" }}
            title={`${inst.source_interest.stake} What this source says is evidence, and the Steward weighs it knowing the stake.`}
          >
            interest recorded · {inst.source_interest.party}
          </span>
        )}
        {/* This score is the Extractor's, not the Matcher's: it says
            "this passage states a genuine, well-formed claim", not how
            well the passage matches the canonical form (#160). Shown only
            when it is short of full: "extraction 1.00" on every card said
            nothing, and a doubtful extraction stood out less among them. */}
        {inst.confidence < 0.995 && (
          <span
            className="conf-num"
            title="The Extractor's confidence that this passage states a genuine, well-formed claim."
          >
            extraction {inst.confidence.toFixed(2)}
          </span>
        )}
      </div>
      {byline && (
        <p className="instance-byline">
          {byline}
          {original && " · "}
          {original && (
            <a href={original} rel="noopener noreferrer">
              original <span aria-hidden>↗</span>
            </a>
          )}
        </p>
      )}
      {inst.context && (
        <p style={{ fontFamily: "var(--sans)", fontSize: ".78rem", color: "var(--muted)", margin: ".35rem 0 0" }}>
          {inst.context}
        </p>
      )}
      {/* The Steward's reading of this source (#286), when recorded. */}
      <InstanceReadingLine reading={inst.reading} />
      {/* Recorded by another agent and not yet reviewed by the Steward (§VII.4). */}
      <UnreviewedLine inst={inst} noun={noun} />
    </div>
  );
}
