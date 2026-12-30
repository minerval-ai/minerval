import type { Metadata } from "next";
import Link from "next/link";
import { PageHead } from "@/components/PageHead";
import { ClaimResults } from "@/components/ClaimResults";
import { ClaimsControls } from "@/components/ClaimsControls";
import { ProposeClaim } from "@/components/ProposeClaim";
import { LayerClaims } from "@/components/published/LayerClaims";
import { WholeGraph } from "@/components/whole-graph/WholeGraph";
import { TagGraph } from "@/components/whole-graph/TagGraph";
import { ReadingAt } from "@/components/whole-graph/ReadingAt";
import { labelColour } from "@/components/work/ui";
import { loadClaims, loadFeatures, loadTag } from "@/lib/data";
import { featureOn } from "@/lib/features";
import { claimTypeMeta, IMPORTANCE_FLOORS, importanceFloorMin, type ImportanceFloor } from "@/lib/ontology";
import type { AssessedFilter, ClaimType, NodeKind } from "@/lib/types";
import { fetchMyLabels, type MyLabels } from "@/lib/admin-api";
import { membersOnly } from "@/lib/members";
import { loadGraphTag, loadWholeGraph } from "@/lib/graph-data";
import { TAG_LIMIT, graphHref, type GraphLabel } from "@/lib/graph";
import { layersOf } from "@/lib/label-layers";
import { graphLabelNames, graphReadAt } from "@/lib/graph-names";
import { loadStanding } from "@/lib/standing";
import { viewerExternalId } from "@/lib/viewer";
import { listMyGraphs } from "@/lib/your-graph";
import styles from "@/components/whole-graph/whole-graph.module.css";

// The whole graph (docs/graph-view.md): every node the reader may read, on
// one map placed by meaning and named by its topics, and one topic of it
// laid out (?tag=). A node opens its claim's map view (/claims/:id/map),
// which shows one claim's neighbourhood. On a phone there is no map: the
// page is browsing by topic.
//
// Inside a deployment the map may be read at one label (?at=): what that
// label's readers read, its own nodes drawn as squares and the nodes below
// that it judges ringed, the rest in grey.
//
// A search (?q=, or any of the list's filters) shows what it found as a list
// in the map's place, one line a node, best match first; ?view=map shows it
// ringed on the map instead (not on a phone, which has no map). A
// topic with a filter (?tag=…&assessed=all) is a search narrowed to that
// topic; a topic alone is its own view. On the public graph, ?at=<account id>
// reads a publisher's layer instead (docs/published-pages.md).
//
// Also on the public graph, ?at=<a label of a private graph> is that graph's
// own page (docs/private-graphs.md, "Seeing a graph"): it is headed by whose
// graph it is, opens on the list of what is filed there, assessed or not,
// and a search there looks among those nodes. ?view=map lays it over the
// public graph's map.

export const dynamic = "force-dynamic";

type Search = Promise<{
  tag?: string; limit?: string; focus?: string; at?: string;
  q?: string; assessed?: string; imp?: string; prizes?: string; type?: string; kind?: string; label?: string;
  compared?: string; here?: string; on_public?: string; offset?: string; view?: string;
}>;

/** This page's address with `view` set, or taken off; every other parameter kept. */
function withView(sp: Awaited<Search>, view: "map" | null): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string" && k !== "view") p.set(k, v);
  if (view) p.set("view", view);
  return `/graph?${p.toString()}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NODE_KINDS: readonly NodeKind[] = ["claim", "question", "quantity", "artifact"];

/** The search the link asks for, or null where it asks for none. */
function searchOf(sp: Awaited<Search>, prizesOn: boolean, showing: AssessedFilter = "assessed") {
  const q = sp.q?.trim() || undefined;
  // The list defaults to assessed nodes (the unassessed long tail is mostly
  // queued stubs); "all" and "unassessed" are asked for.
  const assessed: AssessedFilter = sp.assessed === "all" || sp.assessed === "unassessed" || sp.assessed === "assessed" ? sp.assessed : showing;
  const imp: ImportanceFloor = IMPORTANCE_FLOORS.find((f) => f.value === sp.imp)?.value ?? "any";
  // Where prizes are off a link that still carries the filter is read as if it did not.
  const withPrizes = prizesOn && (sp.prizes === "1" || sp.prizes === "true");
  const type: ClaimType | undefined = sp.type && claimTypeMeta(sp.type) ? (sp.type as ClaimType) : undefined;
  const kind = NODE_KINDS.find((k) => k === sp.kind);
  const label = sp.label?.trim() || undefined;
  const filtered = assessed !== showing || imp !== "any" || withPrizes || !!type || !!kind || !!label;
  if (!q && !filtered) return null;
  return { q, assessed, imp, withPrizes, type, kind, label, tag: sp.tag?.trim() || undefined };
}

/** What a private graph's page lists before anything is asked of it: everything filed there. */
const NOTHING_ASKED = { q: undefined, assessed: "all", imp: "any", withPrizes: false, type: undefined, kind: undefined, label: undefined } as const;
/** How many a list with no search gives (loadClaims). */
const LISTED = 40;

/** Each label's colour, as every page of the deployment draws it. */
async function coloursOf(labels: GraphLabel[]): Promise<Record<string, string>> {
  const standing = await loadStanding();
  const layers = layersOf(standing.state === "signed_in" ? standing.mine : null);
  return Object.fromEntries(labels.map((l) => [l.name, labelColour(l.name, layers)]));
}

export async function generateMetadata({ searchParams }: { searchParams: Search }): Promise<Metadata> {
  const { tag } = await searchParams;
  return {
    title: tag ? `${tag.replace(/-/g, " ")} · the graph · Minerval` : "The graph · Minerval",
    description: "The whole claim graph on one map, by topic, and searched by meaning.",
  };
}

export default async function GraphPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const { tag, limit: limitRaw, focus, at: atRaw } = sp;
  const slug = tag?.trim();
  const at = atRaw?.trim() || null;

  // Read at a publisher's layer (docs/published-pages.md, "A publisher's layer"): on the public graph only,
  // where `at` names a publisher's account. Inside a deployment the graph is read at a label instead.
  if (at && UUID.test(at) && !membersOnly()) {
    const q = sp.q?.trim() || undefined;
    return (
      <LayerClaims accountId={at} q={q} compared={sp.compared} here={sp.here} onPublic={sp.on_public} offset={Math.max(Number(sp.offset) || 0, 0)} />
    );
  }

  const features = await loadFeatures();
  const prizesOn = featureOn(features, "prizes");
  // On the public site, the private graphs the reader belongs to, by the names people call them.
  const viewer = membersOnly() ? null : await viewerExternalId();
  const graphs = viewer ? await listMyGraphs(viewer).catch(() => []) : [];
  const names = graphLabelNames(graphs);
  const mine = graphReadAt(graphs, at);
  const back = { href: graphHref(at), label: mine ? mine.title : at ? `the whole graph at ${at}` : "the whole graph" };
  const asked = searchOf(sp, prizesOn, mine ? "all" : "assessed");

  if (slug && !asked) {
    const limit = Math.min(1000, Math.max(1, Number(limitRaw) || TAG_LIMIT));
    const { view, failed } = await loadGraphTag(slug, limit, at);
    if (!view) {
      return (
        <div className="col">
          <PageHead back={back} title="Topic not found." />
          <p style={{ color: "var(--muted)" }}>
            {failed
              ? "The graph could not be read just now. Try again in a moment."
              : at
                ? `There is no topic at this address that you read at ${mine?.name ?? at}.`
                : "There is no topic at this address."}
          </p>
        </div>
      );
    }
    const colour = at ? (await coloursOf([{ name: at, nodes: 0 }]))[at] : undefined;
    return (
      <div className={styles.bleed}>
        <PageHead
          back={back}
          kicker={at ? `Topic, read at ${mine?.name ?? at}` : "Topic"}
          title={view.tag.name}
          meta={`${view.count.toLocaleString()} ${view.count === 1 ? "node" : "nodes"}${
            at && view.own !== undefined ? ` · ${view.own.toLocaleString()} ${mine?.name ?? at}'s own` : ""
          }`}
        />
        <TagGraph view={view} limit={limit} focus={focus} at={at} atColour={colour} {...(mine ? { atName: mine.name } : {})} />
      </div>
    );
  }

  // A members-only deployment with more than one label asks which one a proposed
  // node is filed at, and offers the list narrowed to one (null on the public graph).
  const standing = await loadStanding();
  const myLabels: MyLabels | null =
    standing.state === "signed_in" ? await fetchMyLabels(standing.externalId).catch(() => null) : null;
  const labelChoices = myLabels?.must_choose ? myLabels.labels.map((l) => l.name) : [];

  // A private graph's own page is the list of what it holds until something is searched for.
  const search = asked ?? (mine ? { ...NOTHING_ASKED, tag: undefined } : null);
  // A search's list takes the map's place, and reads no map.
  const onMap = !search || sp.view === "map";
  const [{ layout, edges, tags, failed }, found, tagInfo] = await Promise.all([
    onMap ? loadWholeGraph(at) : Promise.resolve({ layout: null, edges: null, tags: null, failed: false }),
    search
      ? loadClaims(search.q, {
          assessed: search.assessed,
          minImportance: importanceFloorMin(search.imp),
          withPrizes: search.withPrizes,
          claimType: search.type,
          tag: search.tag,
          kind: search.kind,
          atLabel: search.label ?? (mine ? at! : undefined),
        })
      : null,
    search?.tag ? loadTag(search.tag) : null,
  ]);
  const labels = layout?.labels ?? [];
  const colours = labels.length > 1 ? await coloursOf(labels) : {};
  // A graph's own nodes are read from the graph or not shown: never the design fixtures.
  const unread = mine !== null && (found?.failed === true || found?.source === "fixture");
  const results = unread ? [] : (found?.results ?? null);
  const listed = results?.length ?? 0;
  return (
    <div className={styles.bleed}>
      {mine ? (
        <PageHead
          back={{ href: "/graph", label: "the whole graph" }}
          title={mine.title}
          meta={
            <>
              {mine.graph.owner.kind === "person"
                ? "Read only by you and anyone you gave reading here"
                : mine.graph.base_label === at
                  ? `Read only by the members of ${mine.graph.owner.display_name}`
                  : `Read only by those ${mine.graph.owner.display_name} gave reading at this label`}
              {" · "}
              <Link href={`/home?for=${encodeURIComponent(at!)}#material`}>add a source</Link>
              {" · "}
              <Link href="/home/graph">labels and people</Link>
              {" · "}
              <Link href="/home/upkeep">upkeep</Link>
            </>
          }
        />
      ) : (
        <PageHead title="The graph" />
      )}
      <ClaimsControls
        path="/graph"
        at={at}
        filters={!!asked}
        defaultAssessed={mine ? "all" : "assessed"}
        q={search?.q ?? ""}
        assessed={search?.assessed ?? "assessed"}
        imp={search?.imp ?? "any"}
        prizes={search?.withPrizes ?? false}
        prizeFilter={prizesOn}
        type={search?.type}
        tag={search?.tag ? { slug: search.tag, name: tagInfo?.name ?? search.tag.replace(/-/g, " ") } : undefined}
        kind={search?.kind}
        labels={labelChoices}
        label={search?.label}
        suggest={!membersOnly() && !mine}
        {...(results && !unread ? { resultCount: results.length } : {})}
      />
      {search && results && (results.length > 0 || (mine && onMap)) && (
        <nav className={styles.viewSwitch} aria-label="Show the search as">
          {onMap ? <Link href={withView(sp, null)}>List</Link> : <strong aria-current="page">List</strong>}
          {onMap ? <strong aria-current="page">On the map</strong> : <Link href={withView(sp, "map")}>On the map</Link>}
        </nav>
      )}
      {onMap && labels.length > 1 && <ReadingAt labels={labels} at={layout?.at ?? null} colours={colours} names={names} />}
      {onMap && (layout ? (
        <WholeGraph
          layout={layout}
          edges={edges}
          tags={tags}
          atColour={layout.at ? colours[layout.at] : undefined}
          {...(mine ? { atName: mine.name } : {})}
          {...(results && asked ? { found: results.map((c) => c.id) } : {})}
        />
      ) : (
        <p style={{ color: "var(--muted)", fontFamily: "var(--sans)" }}>
          {failed ? (
            "The graph could not be read just now. Try again in a moment."
          ) : at ? (
            <>
              {mine ? `Nothing you read is filed in ${mine.title} yet.` : `No node you read is at a label called “${at}”.`} <Link href="/graph">Read the whole graph</Link>.
            </>
          ) : (
            "This preview is not connected to the live graph, so there is no map to show."
          )}
        </p>
      ))}
      <div className="col-wide" style={{ marginTop: search && !onMap ? "0.4rem" : "1.6rem" }}>
        {search && results && !onMap && (
          <>
            {tagInfo?.description && (
              <p style={{ marginBottom: "1.2rem", fontFamily: "var(--sans)", fontSize: ".86rem", color: "var(--muted)", maxWidth: "40rem" }}>
                {tagInfo.description}
              </p>
            )}
            {found?.source === "fixture" && !mine && (
              <p style={{ marginBottom: "1.4rem" }}>
                <span className="tag" title="The API is not connected; showing design fixtures.">
                  fixture data
                </span>
              </p>
            )}
            {found?.wordsOnly && (
              <p style={{ marginBottom: "1.2rem", fontFamily: "var(--sans)", fontSize: ".86rem", color: "var(--muted)", maxWidth: "40rem" }}>
                Search by meaning is unavailable just now, so this looks only for the words you typed. The graph may
                hold what you are looking for in other words.
              </p>
            )}
            {results.length === 0 ? (
              <p style={{ color: "var(--muted)", fontFamily: "var(--sans)", maxWidth: "40rem" }}>
                {unread
                  ? "This graph could not be read just now. Nothing is lost; try again in a moment."
                  : mine && !asked
                  ? "Nothing is filed here yet. A source you add is read by the graph’s agents, who file the claims it turns on here; the graph’s upkeep pays for assessing them. You can also propose a claim or a question below."
                  : search.tag && !tagInfo
                  ? "There is no topic by that name."
                  : search.q
                    ? "Nothing matches that search."
                    : "Nothing matches these filters."}
              </p>
            ) : (
              <>
                {mine && !asked && listed === LISTED && (
                  <p style={{ marginBottom: "0.8rem", fontFamily: "var(--sans)", fontSize: ".86rem", color: "var(--muted)" }}>
                    The {LISTED} most recent. Search above, or open the map, for the rest.
                  </p>
                )}
                <ClaimResults
                  claims={results}
                  showLabels={(labelChoices.length > 0 && !search.label) || (graphs.length > 0 && !mine)}
                  {...(graphs.length > 0 ? { labelNames: names } : {})}
                  prizesOn={prizesOn}
                />
              </>
            )}
          </>
        )}
        {/* the "I know something the graph is missing" entry (#174); it carries
            the search whether or not anything matched: results near the query
            but not it are the usual reason to propose. */}
        {!(search && onMap) && <ProposeClaim {...(search?.q ? { searchQuery: search.q } : {})} labels={myLabels} {...(mine ? { into: { label: at!, name: mine.title } } : {})} />}
      </div>
    </div>
  );
}
