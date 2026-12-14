import { unreviewedCaveat } from "@/lib/instances";

/**
 * One quiet line under an instance its node's Steward has not yet reviewed
 * (§VII.4): the instance is live, recorded by another agent, and which
 * instances the page carries remains the Steward's judgment. Nothing for a
 * reviewed instance.
 */
export function UnreviewedLine({
  inst,
  noun = "claim",
  steward,
}: {
  inst: { reviewed?: boolean; recorded_by?: string | null };
  noun?: string;
  /** Whose review it waits on, where "this <noun>'s Steward" does not fit. */
  steward?: string;
}) {
  const caveat = unreviewedCaveat(inst, noun, steward);
  if (!caveat) return null;
  return (
    <p
      className="instance-unreviewed"
      title={`Recorded by another of the graph's agents from a source it read. It shows here at once; which sources this ${noun}'s page carries is its Steward's judgment, and the Steward has not yet reviewed this one.`}
    >
      {caveat}
    </p>
  );
}
