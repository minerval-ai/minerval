import { listEmailFollows } from "../../../../lib/account-api";
import { asSignedIn } from "../../../../lib/correspondent-proxy";

// The correspondents the signed-in account follows by email (#1281).
export async function GET() {
  return asSignedIn("see your email follows", async (who) => ({ subscriptions: await listEmailFollows(who) }));
}
