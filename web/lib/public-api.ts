// Public Minerval's API address, and how a docs example written against it
// is shown on a deployment that has its own. Plain values, so that client
// components (the docs' code blocks) can use them as well as the server.

export const PUBLIC_API_BASE = "https://api.claimgraph.io";

/** What the docs show where a members-only deployment's API address could not be read. */
export const UNKNOWN_API = "https://<this deployment's API address>";

/**
 * `text` with public Minerval's API address replaced by `apiBase`. The docs
 * write every example against the public graph; on a members-only deployment
 * the same example is shown against the deployment's own API, so that what a
 * reader copies goes to the graph they are reading about.
 */
export function atApiBase(text: string, apiBase: string): string {
  return apiBase === PUBLIC_API_BASE ? text : text.split(PUBLIC_API_BASE).join(apiBase);
}
