/**
 * A verified domain for an organization (docs/organizations.md, "A verified
 * domain").
 *
 * An admin adds a domain, and is shown a TXT record to put at
 * `_minerval.<domain>`: `minerval-organization=<token>`, the token made for
 * this organization and this domain. Two things are then settled, and the
 * domain is shown beside the organization's name while both hold:
 *
 * - DNS holds the record, so the admin controls the domain. The public graph
 *   checks when the admin asks, and once a day after that. After a check
 *   fails the domain stays shown for seven days, marked as unconfirmed since
 *   then, and the admins are told on the organization's page and log; after
 *   seven days of failures it is not shown. The record of when it was
 *   verified stays.
 * - The domain is that of the organization the account's name names. DNS
 *   cannot say that: anyone can register a domain, put a site on it, and
 *   call their account Microsoft. An agent judges it (the Domain Checker,
 *   llm/agents/domain-checker.ts) once the record is found. Its finding is
 *   about one name (judged_name), so a renamed organization's domain is not
 *   shown until it has been judged for the new name.
 *
 * One organization holds a domain at a time: a check that finds the record
 * while another organization's claim to the domain is still shown is refused.
 *
 * A shown domain says who the account belongs to. It is not a reason to
 * believe anything the organization says, and no agent is told to weigh it.
 */
import { randomBytes } from "node:crypto";
import { resolveTxt } from "node:dns/promises";
import { rawQuery } from "../db/client.js";
import { withPassBudget } from "../llm/usage-context.js";
import { OrganizationError, isLiveAdmin, requireMember } from "./organization-service.js";

/** How long a confirmed domain stays shown, as unconfirmed, after its checks start failing. */
export const DOMAIN_GRACE_DAYS = 7;
/** How often each domain is checked again. */
export const DOMAIN_CHECK_EVERY_HOURS = 24;
/**
 * How many times in 24 hours an agent looks at one domain, whoever asks. A
 * count and not a price because nobody who asks pays (Minerval does), and
 * because asking again until one run says yes would defeat the check. Three
 * leaves room to correct a name or a site and ask again the same day.
 */
export const DOMAIN_LOOKS_PER_DAY = 3;
/** What one look may spend. Minerval pays, as it does for the DNS checks. */
const LOOK_BUDGET_MICRO_USD = 1_000_000;
/** After this long a look that has not ended is taken to have died with its process, and is begun again. */
const LOOK_STALE_MINUTES = 15;
const RECORD_PREFIX = "_minerval.";
const VALUE_PREFIX = "minerval-organization=";

/** How TXT records are read; a test sets its own. */
let txtResolver: (name: string) => Promise<string[][]> = (name) => resolveTxt(name);
export function setTxtResolver(impl: ((name: string) => Promise<string[][]>) | null): void {
  txtResolver = impl ?? ((name) => resolveTxt(name));
}

/** A domain as a person may write it (with a scheme, a path, a trailing dot, capitals), as it is kept, or null where it is not one. */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let d = input.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.+$/, "");
  if (d.startsWith("www.")) d = d.slice(4);
  if (d.length > 253 || !d.includes(".")) return null;
  const labels = d.split(".");
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  // An address is not a domain, and the last label is a name, not a number.
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null;
  return d;
}

interface DomainRow {
  id: string;
  organization_id: string;
  domain: string;
  token: string;
  added_at: Date;
  verified_at: Date | null;
  confirmed_at: Date | null;
  failing_since: Date | null;
  last_checked_at: Date | null;
  last_error: string | null;
  judged_name: string | null;
  judged_theirs: boolean | null;
  judged_reason: string | null;
  judging: boolean;
  /** The organization's name now. */
  name: string;
}

const COLUMNS = `id, organization_id, domain, token, added_at, verified_at, confirmed_at, failing_since, last_checked_at, last_error,
  judged_name, judged_theirs, judged_reason,
  COALESCE(judging_since > now() - interval '${LOOK_STALE_MINUTES} minutes', false) AS judging,
  (SELECT n.display_name FROM contributors n WHERE n.id = organization_id) AS name`;

/**
 * Whether a domain is shown, as SQL over an `organization_domains` row
 * aliased `alias`: not removed, found in DNS and failing for no longer than
 * the grace period, and found to be the organization's under the name it
 * has now. Every read of a shown domain uses this.
 */
export function domainShownSql(alias: string): string {
  return `(${alias}.removed_at IS NULL AND ${alias}.confirmed_at IS NOT NULL
    AND (${alias}.failing_since IS NULL OR ${alias}.failing_since > now() - interval '${DOMAIN_GRACE_DAYS} days')
    AND ${alias}.judged_theirs
    AND ${alias}.judged_name = (SELECT n.display_name FROM contributors n WHERE n.id = ${alias}.organization_id))`;
}

export interface DomainView {
  id: string;
  domain: string;
  /** The record to put in DNS. */
  record: { name: string; type: "TXT"; value: string };
  /**
   * 'waiting' (the record is not found), 'looking' (found, and an agent is to
   * judge whether the domain is the named organization's), 'not_theirs' (it
   * did not find so; not shown), 'confirmed', 'unconfirmed' (failing, still
   * shown), or 'lapsed' (failing too long, not shown).
   */
  state: "waiting" | "looking" | "not_theirs" | "confirmed" | "unconfirmed" | "lapsed";
  added_at: string;
  verified_at: string | null;
  confirmed_at: string | null;
  unconfirmed_since: string | null;
  last_checked_at: string | null;
  last_error: string | null;
  /** The agent's reason, where its finding is about the name the organization has now. */
  finding: string | null;
  in_words: string;
}

function graceEnds(row: Pick<DomainRow, "failing_since">): number {
  return row.failing_since ? new Date(row.failing_since).getTime() + DOMAIN_GRACE_DAYS * 86_400_000 : Infinity;
}

function stateOf(row: DomainRow, now = Date.now()): DomainView["state"] {
  if (!row.confirmed_at) return "waiting";
  const judged = row.judged_name === row.name && row.judged_theirs !== null;
  if (judged && row.judged_theirs) return !row.failing_since ? "confirmed" : now < graceEnds(row) ? "unconfirmed" : "lapsed";
  // Not shown, so the record has to be there before there is anything to judge.
  if (row.failing_since) return "waiting";
  return judged && !row.judging ? "not_theirs" : "looking";
}

const day = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : "");

const LOOKS_IN_WORDS =
  `An agent looks at one domain at most ${DOMAIN_LOOKS_PER_DAY} times in 24 hours, since asking again until it said yes would make the check worthless.`;

function view(row: DomainRow): DomainView {
  const state = stateOf(row);
  return {
    id: row.id,
    domain: row.domain,
    record: { name: `${RECORD_PREFIX}${row.domain}`, type: "TXT", value: `${VALUE_PREFIX}${row.token}` },
    state,
    added_at: new Date(row.added_at).toISOString(),
    verified_at: row.verified_at ? new Date(row.verified_at).toISOString() : null,
    confirmed_at: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
    unconfirmed_since: row.failing_since ? new Date(row.failing_since).toISOString() : null,
    last_checked_at: row.last_checked_at ? new Date(row.last_checked_at).toISOString() : null,
    last_error: row.last_error,
    finding: row.judged_name === row.name ? row.judged_reason : null,
    in_words:
      state === "waiting"
        ? `Not yet found. Put a TXT record at ${RECORD_PREFIX}${row.domain} saying ${VALUE_PREFIX}${row.token}, then check it.`
        : state === "looking"
          ? `The record is found. An agent is to look at whether ${row.domain} is the domain of the organization named "${row.name}", which usually ` +
            `takes a few minutes, and it is shown once it finds so. ${LOOKS_IN_WORDS}`
        : state === "not_theirs"
          ? `Not shown. The record is found, and an agent did not find ${row.domain} to be the domain of the organization named "${row.name}": ` +
            `${row.judged_reason} If the name or the site has been put right, check it again. ${LOOKS_IN_WORDS}`
        : state === "confirmed"
          ? `Shown beside the organization's name: last confirmed ${day(row.confirmed_at)}.`
          : state === "unconfirmed"
            ? `Shown as unconfirmed since ${day(row.failing_since)}: the record was not found. It stops being shown on ${day(new Date(graceEnds(row)))} unless a check finds it again.`
            : `Not shown: the record has not been found since ${day(row.failing_since)}. Put it back and check it, and it is shown again.`,
  };
}

async function row(organizationId: string, domainId: string): Promise<DomainRow> {
  const [r] = await rawQuery<DomainRow>(
    `SELECT ${COLUMNS} FROM organization_domains WHERE id = $1 AND organization_id = $2 AND removed_at IS NULL`,
    [domainId, organizationId]
  );
  if (!r) throw new OrganizationError("DOMAIN_NOT_FOUND", "The organization has no such domain.", 404);
  return r;
}

async function log(organizationId: string, actorId: string | null, kind: string, detail: Record<string, unknown>): Promise<void> {
  await rawQuery(
    `INSERT INTO organization_log (organization_id, actor_id, credential, kind, detail) VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [organizationId, actorId, actorId ? "session" : "operator", kind, JSON.stringify(detail)]
  );
}

const isUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

/** An organization's domains, for its members. */
export async function listDomains(organizationId: string, by: string): Promise<DomainView[]> {
  await requireMember(organizationId, by);
  const rows = await rawQuery<DomainRow>(
    `SELECT ${COLUMNS} FROM organization_domains WHERE organization_id = $1 AND removed_at IS NULL ORDER BY added_at`,
    [organizationId]
  );
  return rows.map(view);
}

async function requireAdmin(organizationId: string, by: string): Promise<void> {
  if (!isUuid(organizationId) || !(await isLiveAdmin(organizationId, by))) {
    throw new OrganizationError("ADMIN_REQUIRED", "Only an admin of the organization adds, checks or removes its domains.", 403);
  }
}

/** An admin adds a domain, and is answered the record to put in DNS. */
export async function addDomain(organizationId: string, domain: unknown, by: string): Promise<DomainView> {
  await requireAdmin(organizationId, by);
  const d = normalizeDomain(domain);
  if (!d) throw new OrganizationError("BAD_DOMAIN", "Give a domain name, such as acme.com.", 422);
  const token = randomBytes(18).toString("base64url");
  const rows = await rawQuery<DomainRow>(
    `INSERT INTO organization_domains (organization_id, domain, token, added_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, domain) WHERE removed_at IS NULL DO NOTHING
     RETURNING ${COLUMNS}`,
    [organizationId, d, token, by]
  );
  if (rows.length === 0) throw new OrganizationError("DOMAIN_ADDED", `${d} is added already. Its record is below.`, 409);
  await log(organizationId, by, "domain_added", { domain: d });
  return view(rows[0]!);
}

/** An admin removes a domain: it is no longer shown or checked. The record of it stays. */
export async function removeDomain(organizationId: string, domainId: string, by: string): Promise<void> {
  await requireAdmin(organizationId, by);
  if (!isUuid(domainId)) throw new OrganizationError("DOMAIN_NOT_FOUND", "The organization has no such domain.", 404);
  const r = await row(organizationId, domainId);
  await rawQuery(`UPDATE organization_domains SET removed_at = now() WHERE id = $1`, [r.id]);
  await log(organizationId, by, "domain_removed", { domain: r.domain });
}

/** Whether DNS holds this domain's record now, and if not, why, in words. */
async function lookUp(r: DomainRow): Promise<{ found: boolean; error: string | null }> {
  let records: string[][];
  try {
    records = await txtResolver(`${RECORD_PREFIX}${r.domain}`);
  } catch (err) {
    const code = (err as { code?: string }).code;
    return {
      found: false,
      error:
        code === "ENOTFOUND" || code === "ENODATA"
          ? `No TXT record at ${RECORD_PREFIX}${r.domain}.`
          : `DNS could not be read for ${RECORD_PREFIX}${r.domain} (${code ?? (err instanceof Error ? err.message : "no answer")}).`,
    };
  }
  const want = `${VALUE_PREFIX}${r.token}`;
  if (records.some((parts) => parts.join("").trim() === want)) return { found: true, error: null };
  return {
    found: false,
    error: records.some((parts) => parts.join("").startsWith(VALUE_PREFIX))
      ? `The TXT record at ${RECORD_PREFIX}${r.domain} names another token. Put this one: ${want}.`
      : `The TXT records at ${RECORD_PREFIX}${r.domain} do not include ${want}.`,
  };
}

const heldByAnother = (domain: string, name: string) =>
  `${domain} is shown for another organization, ${name}, whose record was found there. One organization holds a domain at a time.`;

/** Put a change in what is shown on the organization's log. */
async function logChange(before: DomainView["state"], after: DomainRow, by: string | null): Promise<void> {
  const now = stateOf(after);
  if (now === before) return;
  const kind = now === "confirmed" ? "domain_confirmed" : now === "unconfirmed" ? "domain_unconfirmed" : now === "lapsed" ? "domain_lapsed" : null;
  if (kind) await log(after.organization_id, by, kind, { domain: after.domain, ...(after.last_error ? { said: after.last_error } : {}) });
}

/**
 * Check one domain's record now, and keep what was found. A found record confirms it,
 * unless another organization's claim to the same domain is still shown.
 */
async function check(r: DomainRow, by: string | null): Promise<DomainRow> {
  const before = stateOf(r);
  let { found, error } = await lookUp(r);
  if (found) {
    const [other] = await rawQuery<{ name: string }>(
      `SELECT c.display_name AS name FROM organization_domains d JOIN contributors c ON c.id = d.organization_id
        WHERE d.domain = $1 AND d.organization_id <> $2 AND ${domainShownSql("d")}`,
      [r.domain, r.organization_id]
    );
    if (other) {
      found = false;
      error = heldByAnother(r.domain, other.name);
    }
  }
  const [after] = found
    ? await rawQuery<DomainRow>(
        `UPDATE organization_domains SET verified_at = COALESCE(verified_at, now()), confirmed_at = now(), failing_since = NULL,
           last_checked_at = now(), last_error = NULL WHERE id = $1 RETURNING ${COLUMNS}`,
        [r.id]
      )
    : await rawQuery<DomainRow>(
        `UPDATE organization_domains SET failing_since = CASE WHEN confirmed_at IS NULL THEN NULL ELSE COALESCE(failing_since, now()) END,
           last_checked_at = now(), last_error = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
        [r.id, error]
      );
  await logChange(before, after!, by);
  return after!;
}

/** Whether an agent has looked at this domain as often as it may in a day, whoever asked. */
async function lookedAtEnough(domain: string): Promise<boolean> {
  const [{ n } = { n: 0 }] = await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM organization_log
      WHERE kind = 'domain_judged' AND detail->>'domain' = $1 AND created_at > now() - interval '24 hours'`,
    [domain]
  );
  return n >= DOMAIN_LOOKS_PER_DAY;
}

/** Take a domain for one look, so that no other task begins the same one. Null where one is under way. */
async function takeForLook(r: DomainRow): Promise<DomainRow | null> {
  const [taken] = await rawQuery<DomainRow>(
    `UPDATE organization_domains SET judging_since = now()
      WHERE id = $1 AND removed_at IS NULL AND confirmed_at IS NOT NULL AND failing_since IS NULL
        AND (judging_since IS NULL OR judging_since <= now() - interval '${LOOK_STALE_MINUTES} minutes')
      RETURNING ${COLUMNS}`,
    [r.id]
  );
  return taken ?? null;
}

/**
 * Have the Domain Checker judge a domain taken for a look, and keep what it
 * found, for the name it was asked about. A run that could not be made (a
 * provider down) leaves the domain to be looked at on a later tick.
 */
async function look(r: DomainRow): Promise<void> {
  try {
    const { runDomainChecker } = await import("../llm/agents/domain-checker.js");
    const { value: finding } = await withPassBudget(
      { microUsd: LOOK_BUDGET_MICRO_USD, source: "Minerval, which pays for checking organizations' domains" },
      () => runDomainChecker({ name: r.name, domain: r.domain })
    );
    // A run that ended without a finding was paid for, so it counts as a look.
    await log(r.organization_id, null, "domain_judged", {
      domain: r.domain,
      name: r.name,
      theirs: finding?.theirs ?? null,
      said: finding?.reason ?? "The agent ended without a finding.",
    });
    if (!finding) return;
    const [other] = finding.theirs
      ? await rawQuery<{ name: string }>(
          `SELECT c.display_name AS name FROM organization_domains d JOIN contributors c ON c.id = d.organization_id
            WHERE d.domain = $1 AND d.organization_id <> $2 AND ${domainShownSql("d")}`,
          [r.domain, r.organization_id]
        )
      : [];
    if (other) {
      // Another organization's claim came to be shown while the agent looked.
      await rawQuery(`UPDATE organization_domains SET confirmed_at = NULL, last_error = $2 WHERE id = $1`, [r.id, heldByAnother(r.domain, other.name)]);
      return;
    }
    const [after] = await rawQuery<DomainRow>(
      `UPDATE organization_domains SET judged_name = $2, judged_theirs = $3, judged_reason = $4, judged_at = now(), judging_since = NULL
        WHERE id = $1 AND removed_at IS NULL RETURNING ${COLUMNS}`,
      [r.id, r.name, finding.theirs, finding.reason]
    );
    if (after) await logChange("looking", after, null);
  } finally {
    await rawQuery(`UPDATE organization_domains SET judging_since = NULL WHERE id = $1`, [r.id]);
  }
}

/** Looks begun by a request, which outlive it. */
const underWay = new Set<Promise<void>>();

function lookInBackground(r: DomainRow): void {
  const running = look(r)
    .catch((err) => console.error(`[domains] looking at ${r.domain} failed:`, err))
    .finally(() => underWay.delete(running));
  underWay.add(running);
}

/** Wait for the looks begun by requests: a test's way to see what they found. */
export async function settleDomainLooks(): Promise<void> {
  await Promise.all(underWay);
}

/**
 * An admin asks for a domain to be checked now: its record at once, and,
 * where it is found and the domain is not found to be the organization's, a
 * look by the agent, which goes on after the answer.
 */
export async function checkDomain(organizationId: string, domainId: string, by: string): Promise<DomainView> {
  await requireAdmin(organizationId, by);
  if (!isUuid(domainId)) throw new OrganizationError("DOMAIN_NOT_FOUND", "The organization has no such domain.", 404);
  const checked = await check(await row(organizationId, domainId), by);
  const state = stateOf(checked);
  if (checked.judging || (state !== "looking" && state !== "not_theirs")) return view(checked);
  if (await lookedAtEnough(checked.domain)) {
    throw new OrganizationError("DOMAIN_LOOKED_AT", `The record is found. ${LOOKS_IN_WORDS} Check ${checked.domain} again tomorrow.`, 429);
  }
  const taken = await takeForLook(checked);
  if (!taken) return view(await row(organizationId, domainId));
  lookInBackground(taken);
  return view(taken);
}

/** Domains whose record is found and which no agent has judged under the organization's name as it is now. */
async function unjudged(organizationId: string | null): Promise<DomainRow[]> {
  return rawQuery<DomainRow>(
    `SELECT ${COLUMNS} FROM organization_domains
      WHERE removed_at IS NULL AND confirmed_at IS NOT NULL AND failing_since IS NULL
        AND ($1::uuid IS NULL OR organization_id = $1::uuid)
        AND judged_name IS DISTINCT FROM (SELECT n.display_name FROM contributors n WHERE n.id = organization_id)
      ORDER BY added_at`,
    [organizationId]
  );
}

/** An organization has been renamed: its domains are looked at again, for the new name. */
export async function lookAgainAfterRename(organizationId: string): Promise<void> {
  for (const r of await unjudged(organizationId)) {
    if (await lookedAtEnough(r.domain)) continue;
    const taken = await takeForLook(r);
    if (taken) lookInBackground(taken);
  }
}

/** Look at every domain waiting for it, one after another. Answers how many were looked at. */
export async function lookAtWaitingDomains(): Promise<number> {
  let looked = 0;
  for (const r of await unjudged(null)) {
    if (await lookedAtEnough(r.domain)) continue;
    const taken = await takeForLook(r);
    if (!taken) continue;
    await look(taken).catch((err) => console.error(`[domains] looking at ${r.domain} failed:`, err));
    looked++;
  }
  return looked;
}

/** The daily check: every domain checked once before that is due again. Answers how many were checked. */
export async function checkDueDomains(): Promise<number> {
  const due = await rawQuery<DomainRow>(
    `SELECT ${COLUMNS} FROM organization_domains
      WHERE removed_at IS NULL AND last_checked_at IS NOT NULL AND last_checked_at < now() - ($1 || ' hours')::interval
      ORDER BY last_checked_at LIMIT 500`,
    [String(DOMAIN_CHECK_EVERY_HOURS)]
  );
  for (const r of due) await check(r, null).catch(() => undefined);
  return due.length;
}

/**
 * The domain shown beside an organization's name, where one is: confirmed,
 * or unconfirmed within its seven days, the most lately confirmed first.
 */
export async function shownDomain(organizationId: string): Promise<{ domain: string; confirmed_at: string; unconfirmed_since: string | null } | null> {
  const [r] = await rawQuery<{ domain: string; confirmed_at: Date; failing_since: Date | null }>(
    `SELECT od.domain, od.confirmed_at, od.failing_since FROM organization_domains od
      WHERE od.organization_id = $1 AND ${domainShownSql("od")}
      ORDER BY od.failing_since IS NOT NULL, od.confirmed_at DESC LIMIT 1`,
    [organizationId]
  );
  if (!r) return null;
  return {
    domain: r.domain,
    confirmed_at: new Date(r.confirmed_at).toISOString(),
    unconfirmed_since: r.failing_since ? new Date(r.failing_since).toISOString() : null,
  };
}
