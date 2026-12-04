import { resetFollowingFeedKey } from "../../../../../lib/account-api";
import { asSignedIn } from "../../../../../lib/correspondent-proxy";

// A new private address for the combined feed of what the person follows;
// the old address stops working (#1281).
export async function POST() {
  return asSignedIn("get a feed address", (who) => resetFollowingFeedKey(who));
}
