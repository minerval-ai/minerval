import Link from "next/link";
import type { Metadata } from "next";
import { accountApiConfigured } from "../../../lib/account-api";
import { fmtDateLong } from "../../../lib/format";
import { listGraphGrants, type GraphGrant } from "../../../lib/your-graph";
import { listMembers, listMyOrganizations, type MemberView, type OrganizationView } from "../../../lib/organizations-api";
import { PageHead } from "@/components/PageHead";
import { myGraphs } from "./load";
import { GraphName, Readers } from "./sections";
import { Providers } from "./Providers";
import { MakeOrganizationGraph } from "./Reading";
import styles from "../home.module.css";

export const metadata: Metadata = { title: "Your private graph · Minerval", robots: { index: false } };
export const dynamic = "force-dynamic";

// The settings of the private graphs a person belongs to on the public site
// (docs/private-graphs.md): each label with who reads it and which model
// providers and outside services are sent its text. An administrator defines a
// label, grants and removes reading and changes the providers here; an admin
// of an organization with no graph makes its graph. What leaves a graph is
// on /home/boundary and /home/review, its upkeep on /home/upkeep, its log and
// export on /home/log. Pairing two labels afterwards is done through the API.

export default async function PrivateGraphPage() {
  const { externalId, graphs } = await myGraphs("/home/graph");

  // What an administrator changes about who reads: the grants made, and for an organization's graph its members to choose among.
  const grants = await Promise.all(
    graphs.map((g) => (g.you_administer ? listGraphGrants(externalId, g.id).catch(() => [] as GraphGrant[]) : Promise.resolve([] as GraphGrant[])))
  );
  const members = await Promise.all(
    graphs.map((g) =>
      g.you_administer && g.owner.kind === "organization"
        ? listMembers(externalId, g.owner.id).catch(() => [] as MemberView[])
        : Promise.resolve(null as MemberView[] | null)
    )
  );
  // The organizations the person is an admin of that have no graph yet: theirs to make.
  const organizations = accountApiConfigured() ? await listMyOrganizations(externalId).catch(() => [] as OrganizationView[]) : [];
  const without = organizations.filter((o) => o.role === "admin" && !graphs.some((g) => g.owner.id === o.id));
  const toMake = without.length > 0 && (
    <section className={styles.section} id="organizations">
      <div className={styles.sectionHead}>
        <h2>For an organization</h2>
      </div>
      <p className={styles.note}>
        An organization&rsquo;s private graph is read by every member of it, and administered by its admins. What is
        filed there is charged to whoever files it; its upkeep and its gate are paid from the organization&rsquo;s
        balance.
      </p>
      {without.map((o) => (
        <MakeOrganizationGraph key={o.id} organizationId={o.id} name={o.name} />
      ))}
    </section>
  );

  if (graphs.length === 0) {
    return (
      <div className="col">
        <PageHead
          title="Labels and people"
          lede="You have no private graph. One is made the first time you file something for only you to read."
        />
        <p className={styles.note}>
          <Link href="/home#material">Add material</Link>
        </p>
        {toMake}
      </div>
    );
  }

  return (
    <div className="col">
      <PageHead
        title="Labels and people"
        lede="Who reads what is filed in your graph, and which model providers and outside services are sent its text when the graph's agents work on it."
      />
      {graphs.map((g, i) => (
        <div key={g.id}>
          <GraphName graph={g} several={graphs.length > 1} />
          {g.labels.map((l) => (
            <section className={styles.section} key={l.name}>
              <div className={styles.sectionHead}>
                <h2>{l.is_base ? "Everything filed here" : l.local_name}</h2>
                <span className={styles.aside}>made {fmtDateLong(l.created_at)}</span>
              </div>
              <dl className={styles.facts}>
                <dt>Read by</dt>
                <dd>
                  {g.owner.kind === "organization"
                    ? l.is_base
                      ? `Every member of ${g.owner.display_name}, and anyone its admins grant reading to`
                      : `Whoever ${g.owner.display_name}’s admins grant reading to`
                    : "You, and anyone you grant reading to"}
                </dd>
                {!l.is_base && l.description && (
                  <>
                    <dt>Described as</dt>
                    <dd>{l.description}</dd>
                  </>
                )}
                {l.reads.length > 0 && (
                  <>
                    <dt>Also reads</dt>
                    <dd>{l.reads.map((r) => g.labels.find((x) => x.name === r)?.local_name ?? r).join(", ")}</dd>
                  </>
                )}
              </dl>
              <p className={styles.note}>
                {g.providers_fixed
                  ? "Whoever runs this site fixed in its settings which of these are sent each label's text, so it is not changed here."
                  : g.you_administer
                    ? "The graph's agents read, extract and assess what is filed here by sending its text to the ones ticked. Untick one and no work at this label is sent to it; with no model provider ticked, nothing here is assessed."
                    : "The graph's agents send the text filed here to the ones ticked. Its administrators choose them."}
              </p>
              <Providers
                graphId={g.id}
                label={l.name}
                cleared={l.providers}
                here={g.providers_here}
                fixed={g.providers_fixed}
                mayChange={g.you_administer}
              />
            </section>
          ))}
          {g.you_administer && <Readers graph={g} grants={grants[i]!} members={members[i] ?? null} />}
        </div>
      ))}
      {toMake}
    </div>
  );
}
