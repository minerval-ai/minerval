import type { ListFidelity } from "@/lib/types";
import { CASE_FIDELITY_DEF, DEFINED_IN, LIST_FIDELITY, MODEL_FIDELITY_DEF, OTHER_FIDELITY_DEF, VIEW_FIDELITY_DEF, isFidelity } from "@/lib/ontology";
import { Term } from "@/components/Term";
import styles from "./list.module.css";

// An artifact's fidelity badge, on its own so the map (a client component)
// can show it without the list page's server parts.
// `of` says which artifact the fidelity is of: the four words are every
// artifact's, and what each means is said of the kind of artifact it is.
const NOUN = { list: "list", timeline: "timeline", case: "case", view: "view", model: "model", artifact: "artifact" } as const;
const DEFS = { case: CASE_FIDELITY_DEF, view: VIEW_FIDELITY_DEF, model: MODEL_FIDELITY_DEF, artifact: OTHER_FIDELITY_DEF } as const;

export function FidelityBadge({
  fidelity, size = "sm", of = "list",
}: { fidelity: ListFidelity | string | null; size?: "sm" | "lg"; of?: "list" | "timeline" | "case" | "view" | "model" | "artifact" }) {
  if (!isFidelity(fidelity)) {
    return (
      <Term gloss={`No Steward has judged this ${NOUN[of]} yet.`} href={DEFINED_IN.list} className="badge standing unassessed">
        Unjudged
      </Term>
    );
  }
  const f = LIST_FIDELITY[fidelity];
  return (
    <Term gloss={of === "list" || of === "timeline" ? f.def : DEFS[of][fidelity]} href={DEFINED_IN.list} className={`badge standing ${styles.fidelity} ${styles[`f_${fidelity}`] ?? ""}${size === "lg" ? " lg" : ""}`}>
      <span className="badge-glyph" aria-hidden>{f.glyph}</span>
      {f.label}
    </Term>
  );
}
