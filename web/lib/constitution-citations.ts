// The constitution's old numbering, read through constitution-concordance.json
// (synced into web/content). Records written before the renumbering, such as
// a contribution review's grounds, cite §2 or §19; the page shows where that
// text lives now. Old heading anchors (#4-instances) still land on the
// heading that holds the text.
import concordance from "@/content/constitution-concordance.json";

const SECTIONS: Record<string, string[]> = concordance.sections;
const ANCHORS: Record<string, string> = concordance.anchors;

/**
 * A citation as a reader should see it: one in the old numbering gains
 * where it is now ("§10 (now §IV.2)"). Parts are left as written, since
 * Part VII and Part VIII name a Part in either numbering.
 */
export function citationNow(citation: string): string {
  const m = citation.match(/^§\s?(\d{1,2}[ab]?)(?![\d.]?\d)/);
  const now = m ? SECTIONS[`§${m[1]}`] : undefined;
  return now ? `${citation} (now ${now.join(", ")})` : citation;
}

/** Old heading anchors, grouped by the heading they now land on. */
export function anchorAliases(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [old, now] of Object.entries(ANCHORS)) {
    if (old !== now) (out[now] ??= []).push(old);
  }
  return out;
}
