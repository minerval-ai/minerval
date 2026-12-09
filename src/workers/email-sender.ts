/**
 * The email sender (docs/allocation.md, "Email"): each minute, sends the
 * outputs published since the last tick to their "each" subscribers and the
 * weekly emails that are due (services/email-service.ts). It does nothing
 * while EMAIL_ENABLED is off, which it reads on every tick. Each send is
 * claimed in the database before it goes, so every task may run this.
 */
import { emailTick } from "../services/email-service.js";

const INTERVAL_MS = 60_000;

export function startEmailSender(options: {
  intervalMs?: number;
  logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
}): { stop: () => void } {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await emailTick();
      if (r.outputs + r.weekly + r.failed > 0) {
        options.logger.info(`Email: sent ${r.outputs} outputs and ${r.weekly} weekly emails; ${r.failed} failed`);
      }
    } catch (err) {
      options.logger.error("Email tick failed:", err);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs ?? INTERVAL_MS);
  return { stop: () => clearInterval(timer) };
}
