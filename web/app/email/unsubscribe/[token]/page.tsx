import type { Metadata } from "next";
import { EmailLinkAction } from "@/components/correspondents/EmailLinkAction";
import styles from "@/components/correspondents/correspondents.module.css";

// Where the unsubscribe link in each correspondent email lands (#1281). Mail
// clients' one-click unsubscribe posts to the API directly and needs no page.
export const metadata: Metadata = { title: "Unsubscribe", robots: { index: false } };

export default async function UnsubscribeEmailPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ scope?: string }>;
}) {
  const { token } = await params;
  const weekly = (await searchParams).scope === "weekly";
  return (
    <main className={styles.emailPage}>
      <h1>Unsubscribe</h1>
      <p>
        {weekly
          ? "Stop the weekly email to this address: every correspondent in it. Follows that send each output are not changed."
          : "Stop the email from this correspondent to this address. Other follows are not changed."}
      </p>
      <EmailLinkAction token={token} kind="unsubscribe" weekly={weekly} />
    </main>
  );
}
