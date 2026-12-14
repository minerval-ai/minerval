/**
 * Minerval's release key (docs/releases.md, "Releases are signed").
 *
 * Every entry in the list of releases is signed with this key's private
 * half, which Minerval's release workflow holds and no deployment does. The
 * public halves are written here, in the code, so a deployment checks each
 * release it is shown against a key it already has: neither a mirror of the
 * list nor an uploaded file can invent a release, withdraw one or change
 * its facts.
 *
 * A key is the 32 raw bytes of an Ed25519 public key in base64, as the
 * mirror feed states its key (services/mirror-batch.ts). More than one may
 * be listed while a key is being replaced: the new one is added in a
 * release before anything is signed with it, and the old one is taken out
 * in a later release.
 *
 * The private half of the key below is the release workflow's secret
 * RELEASE_SIGNING_KEY. Its id is
 * 675e89e71b400b87f6e93f1f6a3d636f9ad563cd0256939e925c253f0ff290a9.
 */
export const RELEASE_PUBLIC_KEYS: readonly string[] = ["wZ3m1A6Hs8DeaK70ZXo25BX7ayEhhrU+HYinVIwkcwM="];
