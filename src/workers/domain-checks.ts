/**
 * The daily check of organizations' domains (docs/organizations.md, "A
 * verified domain"): every domain checked once before is looked up again
 * when its last check is a day old. A domain whose record has gone is shown
 * as unconfirmed for seven days, then not at all; one that comes back is
 * shown again. Each check is a row's own update, so every task may run it.
 * The same tick has an agent look at each domain whose record is found and
 * which has not been judged under the organization's present name: one whose
 * look failed or died with its process. Each is taken by one task.
 */
import { checkDueDomains, lookAtWaitingDomains } from "../services/organization-domains.js";

const TICK_MS = 60 * 60 * 1000;

export function startDomainChecks(options: { logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void } }): {
  stop: () => void;
} {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const checked = await checkDueDomains();
      if (checked > 0) options.logger.info(`Domains: checked ${checked} organization domain${checked === 1 ? "" : "s"} again`);
      const looked = await lookAtWaitingDomains();
      if (looked > 0) options.logger.info(`Domains: an agent looked at ${looked} organization domain${looked === 1 ? "" : "s"}`);
    } catch (err) {
      options.logger.error("Domains: the daily check failed:", err);
    } finally {
      busy = false;
    }
  };
  // At the start too: a look cut short by a restart is not left for an hour.
  void tick();
  const timer = setInterval(() => void tick(), TICK_MS);
  return { stop: () => clearInterval(timer) };
}
