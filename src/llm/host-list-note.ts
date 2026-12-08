/**
 * What a run is told of the list of hosts its fetches may go to, where the
 * deployment holds its agents to one (services/egress-hosts.ts,
 * docs/egress.md).
 *
 * The list is a limit the run works under, so it is stated up front with
 * its reason, what it costs and the hosts themselves, in the run's first
 * task message (client.ts, withRunBrief). The role prompts cannot say it:
 * they are the same text in every deployment, and on the public graph the
 * list is off. A run is told only when it has a tool that takes an address,
 * since no other run can meet the limit.
 */
import { fetchHosts } from "../services/egress-hosts.js";

/** The start of the passage, by which a first message that already carries it is known. */
export const HOST_LIST_NOTE_HEADING = "## Hosts this run's fetches may go to\n\n";

export function hostListNote(hosts: readonly string[] = fetchHosts()): string {
  const listed =
    hosts.length > 0
      ? `The hosts (each with every host under it, so "arxiv.org" includes export.arxiv.org): ${hosts.join(", ")}.`
      : `The list is empty: nothing can be fetched in this deployment, though search still works.`;
  return (
    HOST_LIST_NOTE_HEADING +
    `This deployment holds its agents' fetches to a list of hosts its administrators chose. A page, a ` +
    `document, a feed or a file is fetched only from a host on the list, and a redirect is followed only ` +
    `to one; anything else is refused, and the refusal names the host. The reason: this run reads text ` +
    `other people wrote, and an instruction planted in it could ask for a fetch that carries what you have ` +
    `read to a host the planter runs. The list keeps such a fetch to hosts the deployment trusts.\n\n` +
    `It costs research something: a source on a host off the list cannot be read here. Look for the same ` +
    `material on a listed host, or name the source and its host in your output, so that a person can read ` +
    `it or an administrator can add the host. ${listed}`
  );
}
