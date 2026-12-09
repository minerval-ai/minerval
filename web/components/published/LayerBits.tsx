import Link from "next/link";
import { StatusBadge, StandingBadge } from "@/components/Assessment";
import { STATUS, isStanding } from "@/lib/ontology";

// Small pieces a publisher's layer is drawn with wherever it appears
// (docs/published-pages.md, "A publisher's layer"): its square, in the
// colour of an organization speaking, and a judgment given in one word.

/** A layer's square: purple for a publisher's layer, grey for the public graph. */
export function LayerSquare({ publicGraph = false }: { publicGraph?: boolean }) {
  return <span className={publicGraph ? "layer-sq layer-sq-public" : "layer-sq"} aria-hidden />;
}

/** A publisher's name with its layer's square, linking to its layer. */
export function LayerName({ accountId, name, link = true }: { accountId: string; name: string; link?: boolean }) {
  return (
    <span className="layer-name">
      <LayerSquare />
      {link ? <Link href={`/published/graph/${accountId}`}>{name}</Link> : name}
    </span>
  );
}

/** A judgment in a word, as the layer's API gives it: a status or standing as its badge, else the word. */
export function JudgmentWord({ word }: { word: string }) {
  if (word in STATUS) return <StatusBadge status={word} />;
  if (isStanding(word)) return <StandingBadge standing={word} />;
  if (word === "estimate") return <span className="badge">Estimate</span>;
  if (word === "held") return <span className="layer-word">held</span>;
  return <span className="layer-word">{word}</span>;
}
