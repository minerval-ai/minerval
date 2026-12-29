import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import type { MyPermissions } from "../../lib/account-api";
import { permissionPhrase } from "../../lib/admin-words";
import { loadStanding } from "../../lib/standing";
import { Empty, WorkHead, WorkPage } from "../work/ui";

// Who is looking at an administration page, and whether they may.
//
// The API decides what a person may do; a page asks first so that it can say
// which permission it needs instead of showing a refused read. A person who
// lacks a permission is shown no control that needs it, and a page reached
// directly says which one it needs and who grants it.

export interface Viewer {
  externalId: string;
  mine: MyPermissions;
}

/** The signed-in member looking at the page, or null where the gate is already standing in for it. */
export async function viewer(): Promise<Viewer | null> {
  const standing = await loadStanding();
  // These pages are part of a members-only build. Started as anything else,
  // it has no such page.
  if (standing.state === "open") notFound();
  if (standing.state !== "signed_in" || !standing.mine.member) return null;
  return { externalId: standing.externalId, mine: standing.mine };
}

/** Who is looking at one of the gate's pages (Review, Boundaries), which a private graph's administrators use too. */
export interface GateViewer extends Viewer {
  /** The private graphs the person administers: their gates are theirs to set and decide at, with no grant. */
  graphs: string[];
}

/**
 * The person looking at a gate's page. In a members-only deployment, the
 * member, with the graphs they administer besides. On the public graph,
 * where the only gates are private graphs' (docs/private-graphs.md, "What
 * leaves a graph"), a signed-in person who administers one; anyone else has
 * no such page, and someone not signed in is sent to sign in and back.
 */
export async function gateViewer(page: string): Promise<GateViewer | null> {
  const standing = await loadStanding();
  if (standing.state === "open") {
    const { auth } = await import("../../auth");
    const session = await auth();
    if (!session?.externalId) redirect(`/signin?callbackUrl=${encodeURIComponent(page)}`);
    const graphs = await administered(session.externalId);
    if (graphs.length === 0) notFound();
    return {
      externalId: session.externalId,
      graphs,
      mine: { account: { id: "", display_name: null, external_id: session.externalId }, member: false, permissions: [], grants: [], clearance: [], raw_source_labels: [], groups: [] } as unknown as MyPermissions,
    };
  }
  const who = await viewer();
  return who ? { ...who, graphs: await administered(who.externalId) } : null;
}

async function administered(externalId: string): Promise<string[]> {
  const { listMyGraphs } = await import("../../lib/your-graph");
  return (await listMyGraphs(externalId).catch(() => [])).filter((g) => g.you_administer).map((g) => g.id);
}

/** Whether the person has a say at some gate: the permission, or a private graph of their own. */
export function canAtAGate(viewer: GateViewer, permission: "consent" | "administer"): boolean {
  return can(viewer, permission) || viewer.graphs.length > 0;
}

export function can(viewer: Viewer, permission: string): boolean {
  return viewer.mine.permissions.includes(permission);
}

/** What a page shows a member who reached it without the permission it needs. */
export function NeedsPermission({ title, permission }: { title: string; permission: string }) {
  return (
    <WorkPage>
      <WorkHead title={title} />
      <div className="w-card">
        <Empty>
          <p style={{ margin: "0 0 6px", color: "var(--w-ink)", fontWeight: 500 }}>
            You need the permission to {permissionPhrase(permission)}.
          </p>
          <p style={{ margin: 0 }}>
            An administrator grants it. <Link href="/admin/people">See your access</Link>
          </p>
        </Empty>
      </div>
    </WorkPage>
  );
}

/** A date and time as the log writes them: the day, the minute, and that it is UTC. */
export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function Notice({ children }: { children: ReactNode }) {
  return <p className="admin-notice">{children}</p>;
}
