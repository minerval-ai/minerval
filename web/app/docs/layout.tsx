import type { ReactNode } from "react";
import { ApiBaseProvider } from "@/components/docs/ApiBase";
import { DocsNav } from "@/components/docs/DocsNav";
import { loadFeatures } from "@/lib/data";
import { docsNav } from "@/lib/docs-nav";
import { mcpAddress } from "@/lib/mcp-address";
import { membersOnly } from "@/lib/members";
import { UNKNOWN_API } from "@/lib/public-api";

// Every page under /docs sits beside one sidebar (lib/docs-nav.ts), so a
// reader can move between the guides, the reference and the governance
// documents without going back to an index first.
//
// The examples are written against public Minerval's API. On a members-only
// deployment they are shown against the deployment's own (ApiBase.tsx), so
// that what a member copies reaches the graph they are reading about. On the
// public graph nothing is fetched and the pages stay static.

export default async function DocsLayout({ children }: { children: ReactNode }) {
  const features = await loadFeatures();
  const apiBase = membersOnly() ? ((await mcpAddress()).apiBase ?? UNKNOWN_API) : null;
  const page = <div className="docs-page">{children}</div>;
  return (
    <div className="docs-shell">
      <DocsNav groups={docsNav(features)} />
      {apiBase ? <ApiBaseProvider apiBase={apiBase}>{page}</ApiBaseProvider> : page}
    </div>
  );
}
