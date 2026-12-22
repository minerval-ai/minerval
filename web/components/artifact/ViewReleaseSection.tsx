import Link from "next/link";
import { auth } from "@/auth";
import { accountApiConfigured } from "@/lib/account-api";
import { fetchGraphGate, listMyGraphs } from "@/lib/your-graph";
import { ReleaseView } from "./ViewReleaseForms";
import { ViewStanding } from "./ViewStanding";

// On the page of a view held in a private graph (docs/private-graphs.md,
// "A view released to everyone"): whether its graph releases it, where its
// last version stands, and for the graph's administrators the button that
// starts it or stops it. Nothing is drawn on a view anyone reads, or for a
// reader who does not belong to the graph that holds it.
export async function ViewReleaseSection({ viewId, label }: { viewId: string; label?: string }) {
  const session = await auth();
  if (!label || !session?.externalId || !accountApiConfigured()) return null;
  const externalId = session.externalId;
  const graph = (await listMyGraphs(externalId).catch(() => [])).find((g) => g.labels.some((l) => l.name === label));
  const gate = graph ? await fetchGraphGate(externalId, graph.id).catch(() => null) : null;
  // Each label of a graph has a gate of its own, and the view goes through its label's.
  const mode = gate?.boundaries.find((b) => b.label === label)?.view_mode;
  if (!graph || !gate || !mode) return null;
  const view = gate.views?.find((v) => v.view_id === viewId) ?? null;
  const there = gate.destination.in_words;
  return (
    <section id="release">
      <h2>Releasing it to everyone</h2>
      {view ? (
        <ViewStanding graphId={graph.id} view={view} mayDecide={gate.you_administer} />
      ) : (
        <p>Only the readers of this private graph read this view.</p>
      )}
      {!view?.releasing && (
        <p>
          Released, it is read by anyone at an address of its own, as this private graph&rsquo;s assessment and not {there}&rsquo;s: its title,
          specification and content, the wording and judgment of each node in it, and the summary of its assessment. Its reasoning is not.
        </p>
      )}
      {gate.you_administer && (
        <>
          <p style={{ marginTop: "0.9rem" }}>
            {view?.releasing
              ? "Stopped, no later version is released, and what was released stays where anyone reads it."
              : `${
                  mode === "person"
                    ? "Each version its Steward has judged is read by the Redactor and then waits for you"
                    : mode === "redactor"
                      ? "Each version its Steward has judged goes if the Redactor lets it through"
                      : "Each version goes as soon as its Steward has judged it"
                }. What has been released cannot be taken back.${
                  mode === "open" ? "" : ` A run of the Redactor costs about ${gate.redactor_run_estimate_owls} owls, from the balance of the graph's owner.`
                }`}{" "}
            <Link href="/gates">Who decides</Link>
          </p>
          <ReleaseView graphId={graph.id} viewId={viewId} releasing={Boolean(view?.releasing)} />
        </>
      )}
    </section>
  );
}
