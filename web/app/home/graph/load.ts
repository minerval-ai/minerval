import "server-only";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import { accountApiConfigured } from "../../../lib/account-api";
import { listMyGraphs, type PrivateGraph } from "../../../lib/your-graph";

// Who is reading one of a private graph's pages, and the graphs they belong
// to. Someone not signed in is sent to sign in and back to the page.
export async function myGraphs(page: string): Promise<{ externalId: string; graphs: PrivateGraph[] }> {
  const session = await auth();
  if (!session?.externalId) redirect(`/signin?callbackUrl=${encodeURIComponent(page)}`);
  const externalId = session.externalId;
  const graphs = accountApiConfigured() ? await listMyGraphs(externalId).catch(() => [] as PrivateGraph[]) : [];
  return { externalId, graphs };
}
