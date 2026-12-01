import type { ListFidelity } from "@/lib/types";
import { CASE_FIDELITY_DEF, DEFINED_IN, LIST_FIDELITY, isFidelity } from "@/lib/ontology";
import { Term } from "@/components/Term";
import styles from "./list.module.css";

// An artifact's fidelity badge, on its own so the map (a client component)
// can show it without the list page's server parts.
// `of` says which artifact the fidelity is of: the four words are every
// artifact's, and what each means is said of a list or of a safety case.
export function FidelityBadge({
  fidelity, size = "sm", of = "list",
}: { fidelity: ListFidelity | string | null; size?: "sm" | "lg"; of?: "list" | "case" }) {
  if (!isFidelity(fidelity)) {
    return (
      <Term gloss={of === "case" ? "No Steward has judged this case yet." : "No Steward has judged this list yet."} href={DEFINED_IN.list} className="badge standing unassessed">
        Unjudged
      </Term>
    );
  }
  const f = LIST_FIDELITY[fidelity];
  return (
    <Term gloss={of === "case" ? CASE_FIDELITY_DEF[fidelity] : f.def} href={DEFINED_IN.list} className={`badge standing ${styles.fidelity} ${styles[`f_${fidelity}`] ?? ""}${size === "lg" ? " lg" : ""}`}>
      <span className="badge-glyph" aria-hidden>{f.glyph}</span>
      {f.label}
    </Term>
  );
}
