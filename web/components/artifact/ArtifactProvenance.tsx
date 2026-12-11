import type { ClaimDetail } from "@/lib/types";
import { splitInstances } from "@/lib/instances";
import { flatStoryLine } from "@/lib/provenance-layout";
import { Term } from "@/components/Term";
import { InstanceCard } from "@/components/claim/InstanceCard";
import { ProvenanceMap } from "@/components/claim/ProvenanceMap";
import { ProvenanceRecord, SourceMapNote } from "@/components/claim/SourceMap";

/**
 * An artifact's sources, as a claim page shows a claim's (§II.6, §II.7): the
 * sources that state it, or state it to reject it, and apart from them those
 * that only refer to it, with what its Steward recorded of where they come
 * from. Renders nothing until a source is recorded.
 */
export function ArtifactProvenance({ detail, noun }: { detail: ClaimDetail; noun: string }) {
  const { voices, mentions } = splitInstances(detail.instances ?? []);
  if (voices.length === 0 && mentions.length === 0) return null;
  const flat = flatStoryLine(detail.provenance_story);
  return (
    <section>
      <h2 className="with-meta">
        Provenance
        {flat && <span className="h2-meta">{flat}</span>}
      </h2>
      <SourceMapNote map={detail.source_map} />
      <ProvenanceMap story={detail.provenance_story} />
      {voices.length > 0 && (
        <>
          <h3 style={{ fontSize: "1rem", margin: "1rem 0 .4rem" }}>
            <Term gloss={`Sources that state the ${noun}, or state it to reject it, in their own words.`}>Stated in</Term>
          </h3>
          {voices.map((inst) => <InstanceCard key={inst.id} inst={inst} noun={noun} />)}
        </>
      )}
      {mentions.length > 0 && (
        <>
          <h3 style={{ fontSize: "1rem", margin: "1rem 0 .4rem" }}>
            <Term gloss={`Sources that refer to the ${noun} without stating it.`}>Mentioned in</Term>
          </h3>
          {mentions.map((inst) => <InstanceCard key={inst.id} inst={inst} noun={noun} />)}
        </>
      )}
      <ProvenanceRecord
        instances={detail.instances ?? []}
        edges={detail.provenance_edges}
        relationships={detail.source_relationships}
      />
    </section>
  );
}
