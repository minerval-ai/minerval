// Where something new works on the public site, for a person who belongs to
// a private graph (docs/private-graphs.md, "On an open graph"): the public
// graph, which is what is chosen when nothing is, or a label of a graph of
// theirs. A person with no graph is asked nothing.
export interface GraphLabelOption {
  name: string;
  /** What the person reads it as: "Only you", "Acme", "Acme · finance". */
  word: string;
}

export function graphLabelOptions(
  graphs: Array<{
    owner: { display_name: string; kind: "person" | "organization" };
    labels: Array<{ name: string; local_name: string; is_base: boolean }>;
  }>
): GraphLabelOption[] {
  return graphs.flatMap((g) =>
    g.labels.map((l) => {
      const whose = g.owner.kind === "organization" ? g.owner.display_name : "Only you";
      return { name: l.name, word: l.is_base ? whose : `${whose} · ${l.local_name}` };
    })
  );
}

export function GraphLabelChoice({
  options,
  legend,
  publicNote,
  privateNote,
}: {
  options: GraphLabelOption[];
  legend: string;
  /** What choosing the public graph means for the thing being made. */
  publicNote: string;
  /** What choosing a label of a private graph means for it. */
  privateNote: string;
}) {
  if (options.length === 0) return null;
  return (
    <fieldset className="consent-acting">
      <legend>{legend}</legend>
      <label>
        <input type="radio" name="label" value="" defaultChecked />
        <span>
          The public graph <small className="acct-detail">{publicNote}</small>
        </span>
      </label>
      {options.map((o) => (
        <label key={o.name}>
          <input type="radio" name="label" value={o.name} />
          <span>
            {o.word} <small className="acct-detail">{privateNote}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
