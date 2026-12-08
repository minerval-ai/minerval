import type { Metadata } from "next";
import { PageHead } from "@/components/PageHead";
import { EmailLinkAction } from "@/components/correspondents/EmailLinkAction";
import styles from "@/components/correspondents/correspondents.module.css";

// Where the confirmation link in a follow-by-email message lands (#1281).
export const metadata: Metadata = { title: "Confirm email follow", robots: { index: false } };

export default async function ConfirmEmailPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <main className={styles.emailPage}>
      <PageHead title="Confirm your email follow" />
      <p>
        Someone, we hope you, asked for a correspondent&apos;s outputs to be emailed to this address. Nothing is sent
        until you confirm. If it was not you, close this page and nothing will be sent.
      </p>
      <EmailLinkAction token={token} kind="confirm" />
    </main>
  );
}
