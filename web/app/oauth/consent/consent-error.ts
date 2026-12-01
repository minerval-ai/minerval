import { AccountApiError } from "../../../lib/account-api";

export type ConsentError = "gone" | "label" | "forbidden" | "failed";

/**
 * Which note the consent page shows after a refused approval. Only a known
 * word goes in the URL, never the API's own message, so nobody can send a
 * person a consent link that prints text of their choosing.
 */
export function consentError(err: unknown): ConsentError {
  if (!(err instanceof AccountApiError)) return "failed";
  if (err.status === 410) return "gone";
  if (err.code?.startsWith("LABEL_")) return "label";
  if (err.status === 403) return "forbidden";
  return "failed";
}
