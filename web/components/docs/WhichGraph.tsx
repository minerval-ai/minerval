import Link from "next/link";
import { mcpAddress } from "@/lib/mcp-address";
import { membersOnly } from "@/lib/members";
import { PUBLIC_API_BASE, UNKNOWN_API } from "@/lib/public-api";

// Which graph the addresses on a docs page reach. Public Minerval and an
// organisation's private deployment are separate graphs with separate
// accounts, and each one's docs show its own API address. A reader who
// lands on the other one's docs would otherwise copy an address that
// connects them to the wrong graph without anything saying so.
export async function WhichGraph({ onConnectPage = false }: { onConnectPage?: boolean }) {
  if (!membersOnly()) {
    return (
      <div className="dc-callout">
        <b>Connecting to your organization&apos;s own Minerval?</b>
        These pages are public Minerval&apos;s, and every address in them is its API, <code>{PUBLIC_API_BASE}</code>. A private deployment is a separate graph with its own address and its own accounts. Use the address on <em>Docs → Connect an agent</em> on your deployment&apos;s own site, where every example carries it, or ask its administrator.
      </div>
    );
  }
  const apiBase = (await mcpAddress()).apiBase ?? UNKNOWN_API;
  return (
    <div className="dc-callout">
      <b>These pages are this private deployment&apos;s.</b>
      Every address in them is its API, <code>{apiBase}</code>, and connects to what is held here. Public Minerval, at <code>{PUBLIC_API_BASE}</code>, is a separate graph with separate accounts: an agent connected there does not see anything held here, and an account here does not sign anyone in there.{!onConnectPage && <> <Link href="/docs/connect">Connect an agent →</Link></>}
    </div>
  );
}
