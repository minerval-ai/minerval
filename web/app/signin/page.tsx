import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth, oidcName } from "../../auth";
import { signInRefusal } from "../../lib/sign-in";
import { signInOptions } from "../../components/sign-in-options";
import { isSafeRelativePath } from "../../lib/safe-redirect";
import { membersOnly } from "../../lib/members";
import { PageHead } from "../../components/PageHead";
import { loadFeatures } from "../../lib/data";
import { featureOn } from "../../lib/features";

export const metadata: Metadata = { title: "Sign in · Minerval" };

// One account for everything: consuming the API and contributing to the
// graph. Sessions are cookie-based; OAuth providers hold the credentials.
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string; error?: string; with?: string }>;
}) {
  const { callbackUrl, error, with: withProviders } = await searchParams;
  // Why the last sign-in was turned back, when it was (auth.ts, signIn).
  const refusal = signInRefusal(error, withProviders, oidcName());
  // Same-site relative paths only — never an open redirect.
  // With nowhere named, a person lands on their own home on the public site
  // (app/home), and on their account in a members-only deployment, whose
  // front page is the deployment's.
  const redirectTo = isSafeRelativePath(callbackUrl) ? callbackUrl : membersOnly() ? "/account" : "/home";

  const session = await auth();
  if (session?.externalId) redirect(redirectTo);

  // The extension is named among what an account is for only where this
  // deployment has it.
  const extensionOn = featureOn(await loadFeatures(), "extension");

  return (
    <div className="col">
      <PageHead
        title="Sign in"
        lede={
          <>
            One account serves both roles: <em>consumer</em> (API keys, usage
            {extensionOn && <>, the coming browser extension</>}) and <em>contributor</em> (challenges,
            evidence, reputation). Reading the graph never requires an account.
          </>
        }
      />

      {refusal && (
        <p className="form-error" role="alert">
          {refusal}
        </p>
      )}

      {signInOptions({ redirectTo })}
    </div>
  );
}
