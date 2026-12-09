/**
 * Email for a correspondent's readers (#1281, "Email"; docs/allocation.md,
 * "Email").
 *
 * A reader follows one correspondent by email, getting each output as it is
 * published or the weekly email. The weekly email is one message per
 * address, covering every follow set to weekly. Signed out, an address is
 * confirmed by a link before anything is sent to it; signed in, the account's
 * address, which its sign-in verified, needs no confirmation.
 *
 * An email is the output page rendered for email, under the same rules as
 * the card and the page: the correspondent's byline, then title, summary and
 * body; the graph's judgment of each node it quotes is the one part marked as
 * Minerval's. Every message carries the byline, who pays for it, a one-click
 * unsubscribe (List-Unsubscribe and List-Unsubscribe-Post, and a link in the
 * body) and a link to manage the rest.
 *
 * Only outputs at the published label are ever emailed: mail leaves the
 * deployment, so it carries only what every reader may read. A deployment
 * sends nothing until its administrators turn EMAIL_ENABLED on, and EMAIL_FROM
 * names an identity verified in SES. A hard bounce or a complaint, reported
 * by SES through SNS, adds the address to email_suppressions and ends its
 * subscriptions.
 */
import { createHash, randomBytes } from "node:crypto";
import { rawQuery, withTransaction } from "../db/client.js";
import { sameLabelOnly, withSystemClearance } from "../db/clearance.js";
import { loadConfig } from "../config.js";
import { publishedLabel } from "../labels.js";
import { runAtLabel } from "../llm/usage-context.js";
import {
  safeMarkdownHtml,
  UPDATE_COLUMNS,
  type CorrespondentUpdateRow,
  type ItemJudgment,
} from "./correspondent-service.js";
import { judgmentsNow } from "./correspondent-reading-service.js";

export const EMAIL_CADENCES = ["each", "weekly"] as const;
export type EmailCadence = (typeof EMAIL_CADENCES)[number];

/** How long a confirmation link works. */
export const CONFIRM_HOURS = 48;

/**
 * Confirmation links sent to one address in a day, at most. A hard limit
 * money cannot serve: the form can be filled in by anyone with anyone's
 * address, and what it would spend is the attention of the person at that
 * address, which nothing prices. Past it the request is told so and nothing
 * is sent.
 */
export const CONFIRMS_PER_ADDRESS_PER_DAY = 3;

/** A body longer than this is cut to its opening in an email, with a link to the page. */
export const EMAIL_BODY_CHARS = 20_000;

// ---------------------------------------------------------------------------
// Sending

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Extra headers (List-Unsubscribe, List-Unsubscribe-Post). */
  headers?: Record<string, string>;
}

export type MailSender = (m: MailMessage) => Promise<{ messageId: string }>;

let sender: MailSender | null = null;

/** Replace the sender (tests). Null restores SES. */
export function setMailSender(s: MailSender | null): void {
  sender = s;
}

async function sesSend(m: MailMessage): Promise<{ messageId: string }> {
  const config = loadConfig();
  const { SESv2Client, SendEmailCommand } = await import("@aws-sdk/client-sesv2");
  const client = new SESv2Client(config.emailSesRegion ? { region: config.emailSesRegion } : {});
  const out = await client.send(
    new SendEmailCommand({
      FromEmailAddress: config.emailFrom,
      Destination: { ToAddresses: [m.to] },
      Content: {
        Simple: {
          Subject: { Data: m.subject, Charset: "UTF-8" },
          Body: { Html: { Data: m.html, Charset: "UTF-8" }, Text: { Data: m.text, Charset: "UTF-8" } },
          Headers: Object.entries(m.headers ?? {}).map(([Name, Value]) => ({ Name, Value })),
        },
      },
    })
  );
  return { messageId: out.MessageId ?? "" };
}

function send(m: MailMessage): Promise<{ messageId: string }> {
  return (sender ?? sesSend)(m);
}

/** Whether this deployment sends email now: turned on, with a sender. */
export function emailOn(): boolean {
  const c = loadConfig();
  return c.emailEnabled && (c.emailFrom.trim() !== "" || sender !== null);
}

/** Whether a correspondent can be followed by email: email is on and it publishes at the public label. */
export async function emailFollowOpen(correspondentId: string): Promise<boolean> {
  if (!emailOn()) return false;
  const [row] = await rawQuery<{ sensitivity_label: string }>(
    `SELECT sensitivity_label FROM correspondents WHERE id = $1`,
    [correspondentId]
  );
  return row?.sensitivity_label === publishedLabel();
}

// ---------------------------------------------------------------------------
// Addresses and tokens

const ADDRESS_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/** An address as stored: trimmed and lower-cased; null when it is not one. */
export function normalizeAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const a = raw.trim().toLowerCase();
  return a.length <= 254 && ADDRESS_RE.test(a) ? a : null;
}

function token(): string {
  return randomBytes(24).toString("base64url");
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** The addresses the account's sign-ins verified, most recently used first. */
async function verifiedAddresses(accountId: string): Promise<string[]> {
  const rows = await withSystemClearance(
    "An account's verified email address is read to send it the correspondents it follows by email.",
    () =>
      rawQuery<{ email: string }>(
        `SELECT lower(email) AS email FROM sign_in_identities
          WHERE account_id = $1 AND email IS NOT NULL AND email_verified_at IS NOT NULL
          ORDER BY last_sign_in_at DESC`,
        [accountId]
      )
  );
  return [...new Set(rows.map((r) => r.email))];
}

async function suppressed(address: string): Promise<boolean> {
  return (await rawQuery(`SELECT 1 FROM email_suppressions WHERE address = $1`, [address])).length > 0;
}

// ---------------------------------------------------------------------------
// Links

function siteBase(): string {
  return loadConfig().publicWebBaseUrl.replace(/\/$/, "");
}

function apiBase(): string {
  return loadConfig().publicApiBaseUrl.replace(/\/$/, "");
}

export function confirmUrl(t: string): string {
  return `${siteBase()}/email/confirm/${encodeURIComponent(t)}`;
}

/** Which follows a link ends: the one its token names, or every weekly follow of that token's address. */
export type UnsubscribeScope = "one" | "weekly";

export function unsubscribeUrl(t: string, scope: UnsubscribeScope = "one"): string {
  return `${siteBase()}/email/unsubscribe/${encodeURIComponent(t)}${scope === "weekly" ? "?scope=weekly" : ""}`;
}

/** The one-click address (RFC 8058): a POST there ends the subscription, no page needed. */
function oneClickUrl(t: string, scope: UnsubscribeScope): string {
  return `${apiBase()}/email/unsubscribe/${encodeURIComponent(t)}${scope === "weekly" ? "?scope=weekly" : ""}`;
}

function unsubscribeHeaders(t: string, scope: UnsubscribeScope = "one"): Record<string, string> {
  return {
    "List-Unsubscribe": `<${oneClickUrl(t, scope)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

// ---------------------------------------------------------------------------
// Subscribing

export interface SubscriptionRow {
  id: string;
  address: string;
  account_id: string | null;
  correspondent_id: string;
  cadence: EmailCadence;
  confirmed_at: Date | null;
  unsubscribed_at: Date | null;
  unsubscribe_token: string;
  created_at: Date;
}

const SUB_COLUMNS =
  "id, address, account_id, correspondent_id, cadence, confirmed_at, unsubscribed_at, unsubscribe_token, created_at";

export type SubscribeResult =
  | { ok: true; outcome: "subscribed"; subscription: SubscriptionRow }
  | { ok: true; outcome: "confirmation_sent" }
  | { ok: false; code: "EMAIL_OFF" | "NOT_FOUND" | "NOT_PUBLIC" | "BAD_ADDRESS" | "NO_ADDRESS" | "THROTTLED"; message: string };

interface CorrespondentForMail {
  id: string;
  title: string;
  name: string | null;
  audience: string;
  grant_id: string;
  sensitivity_label: string;
}

async function correspondentForMail(id: string): Promise<CorrespondentForMail | null> {
  const [c] = await rawQuery<CorrespondentForMail>(
    `SELECT id, title, name, audience, grant_id, sensitivity_label FROM correspondents WHERE id::text = $1`,
    [id]
  );
  return c ?? null;
}

/**
 * Follow a correspondent by email. Signed in with no address given, or with
 * one the account's sign-in verified, it is in force at once. Otherwise a
 * confirmation link is sent and nothing else until it is followed; whether
 * that address is suppressed is not said to whoever asked.
 */
export async function subscribeByEmail(input: {
  correspondentId: string;
  cadence: EmailCadence;
  address?: string | null;
  accountId?: string | null;
}): Promise<SubscribeResult> {
  if (!emailOn()) return { ok: false, code: "EMAIL_OFF", message: "This deployment does not send email." };
  const c = await correspondentForMail(input.correspondentId);
  if (!c) return { ok: false, code: "NOT_FOUND", message: "Correspondent not found" };
  if (c.sensitivity_label !== publishedLabel()) {
    return {
      ok: false,
      code: "NOT_PUBLIC",
      message: "Only a correspondent whose outputs everyone may read can be followed by email: mail leaves the deployment.",
    };
  }

  const verified = input.accountId ? await verifiedAddresses(input.accountId) : [];
  let address: string | null;
  if (input.address !== undefined && input.address !== null && input.address !== "") {
    address = normalizeAddress(input.address);
    if (!address) return { ok: false, code: "BAD_ADDRESS", message: "That is not an email address." };
  } else {
    address = verified[0] ?? null;
    if (!address) {
      return {
        ok: false,
        code: "NO_ADDRESS",
        message: input.accountId
          ? "Your sign-in has no verified email address; give one, and a confirmation link is sent to it."
          : "Give an email address.",
      };
    }
  }
  const trusted = verified.includes(address);

  const existing = (
    await rawQuery<SubscriptionRow>(
      `SELECT ${SUB_COLUMNS} FROM email_subscriptions WHERE address = $1 AND correspondent_id = $2`,
      [address, c.id]
    )
  )[0];

  // Already in force: the cadence changes and nothing is sent.
  // Already in force and the account's own: the cadence changes and nothing is sent.
  // Anyone else asking about the address goes through a confirmation link,
  // so a stranger cannot change what is sent to it.
  if (existing && existing.confirmed_at && !existing.unsubscribed_at && (trusted || (input.accountId && existing.account_id === input.accountId))) {
    const [row] = await rawQuery<SubscriptionRow>(
      `UPDATE email_subscriptions SET cadence = $2, pending_cadence = NULL, account_id = COALESCE(account_id, $3)
        WHERE id = $1 RETURNING ${SUB_COLUMNS}`,
      [existing.id, input.cadence, input.accountId ?? null]
    );
    return { ok: true, outcome: "subscribed", subscription: row! };
  }

  if (trusted) {
    const [row] = await rawQuery<SubscriptionRow>(
      `INSERT INTO email_subscriptions (address, account_id, correspondent_id, cadence, confirmed_at, unsubscribe_token, sensitivity_label)
       VALUES ($1, $2, $3, $4, now(), $5, $6)
       ON CONFLICT (address, correspondent_id) DO UPDATE
         SET account_id = EXCLUDED.account_id, cadence = EXCLUDED.cadence, confirmed_at = now(),
             unsubscribed_at = NULL, pending_cadence = NULL, confirm_token_hash = NULL, confirm_expires_at = NULL
         ${sameLabelOnly("email_subscriptions")}
       RETURNING ${SUB_COLUMNS}`,
      [address, input.accountId, c.id, input.cadence, token(), c.sensitivity_label]
    );
    return { ok: true, outcome: "subscribed", subscription: row! };
  }

  const [{ n }] = (await rawQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM email_sends WHERE address = $1 AND kind = 'confirm' AND created_at > now() - interval '1 day'`,
    [address]
  )) as [{ n: number }];
  if (n >= CONFIRMS_PER_ADDRESS_PER_DAY) {
    return {
      ok: false,
      code: "THROTTLED",
      message: `Confirmation links have already been sent to that address ${n} times today; look for one there, or try again tomorrow.`,
    };
  }

  const confirm = token();
  const [row] = await rawQuery<SubscriptionRow>(
    `INSERT INTO email_subscriptions
       (address, account_id, correspondent_id, cadence, confirm_token_hash, confirm_expires_at, unsubscribe_token, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6), $7, $8)
     ON CONFLICT (address, correspondent_id) DO UPDATE
       SET pending_cadence = EXCLUDED.cadence, confirm_token_hash = EXCLUDED.confirm_token_hash,
           confirm_expires_at = EXCLUDED.confirm_expires_at
       ${sameLabelOnly("email_subscriptions")}
     RETURNING ${SUB_COLUMNS}`,
    [address, input.accountId ?? null, c.id, input.cadence, sha256(confirm), CONFIRM_HOURS, token(), c.sensitivity_label]
  );
  if (await suppressed(address)) return { ok: true, outcome: "confirmation_sent" };

  const name = nameOf(c);
  const link = confirmUrl(confirm);
  const how = input.cadence === "weekly" ? "in a weekly email" : "each time it publishes";
  await sendAndRecord(
    {
      to: address,
      subject: `Confirm: follow ${name} by email`,
      text:
        `Someone, likely you, asked to follow ${name} on Minerval by email, ${how}.\n\n` +
        `Confirm: ${link}\n\n` +
        `The link works for ${CONFIRM_HOURS} hours. If you did not ask, ignore this and nothing more is sent.\n`,
      html: frame(
        `<p>Someone, likely you, asked to follow <strong>${esc(name)}</strong> on Minerval by email, ${how}.</p>` +
          `<p><a href="${esc(link)}" style="${BUTTON}">Confirm</a></p>` +
          `<p style="${MUTED}">The link works for ${CONFIRM_HOURS} hours. If you did not ask, ignore this and nothing more is sent.</p>`
      ),
    },
    { kind: "confirm", subscriptionId: row!.id }
  );
  return { ok: true, outcome: "confirmation_sent" };
}

/** Follow a confirmation link. */
export async function confirmSubscription(
  t: string
): Promise<{ ok: true; correspondent: { id: string; title: string; name: string | null }; cadence: EmailCadence } | { ok: false }> {
  // A subscription is always at the published label (subscribeByEmail), so
  // the link, which carries no credential, works there.
  return runAtLabel(publishedLabel(), "confirming an email follow", () => confirmAtPublished(t));
}

async function confirmAtPublished(
  t: string
): Promise<{ ok: true; correspondent: { id: string; title: string; name: string | null }; cadence: EmailCadence } | { ok: false }> {
  const [row] = await rawQuery<{ correspondent_id: string; cadence: EmailCadence }>(
    `UPDATE email_subscriptions
        SET confirmed_at = CASE WHEN unsubscribed_at IS NULL THEN COALESCE(confirmed_at, now()) ELSE now() END,
            unsubscribed_at = NULL, cadence = COALESCE(pending_cadence, cadence), pending_cadence = NULL,
            confirm_token_hash = NULL, confirm_expires_at = NULL
      WHERE confirm_token_hash = $1 AND confirm_expires_at > now()
      RETURNING correspondent_id, cadence`,
    [sha256(t)]
  );
  if (!row) return { ok: false };
  const c = await correspondentForMail(row.correspondent_id);
  return { ok: true, correspondent: { id: row.correspondent_id, title: c?.title ?? "", name: c?.name ?? null }, cadence: row.cadence };
}

/** End the subscription a link's token names. Works without signing in, and again. */
export async function unsubscribeByToken(
  t: string,
  scope: UnsubscribeScope = "one"
): Promise<{ ok: true; correspondent: { id: string; title: string; name: string | null } } | { ok: false }> {
  return runAtLabel(publishedLabel(), "ending an email follow by its link", () => unsubscribeAtPublished(t, scope));
}

async function unsubscribeAtPublished(
  t: string,
  scope: UnsubscribeScope
): Promise<{ ok: true; correspondent: { id: string; title: string; name: string | null } } | { ok: false }> {
  const [row] = await rawQuery<{ correspondent_id: string; address: string }>(
    `UPDATE email_subscriptions SET unsubscribed_at = COALESCE(unsubscribed_at, now())
      WHERE unsubscribe_token = $1 RETURNING correspondent_id, address`,
    [t]
  );
  if (!row) return { ok: false };
  if (scope === "weekly") {
    // The weekly email's own link and one-click header: the reader is leaving
    // that email, so every weekly follow of the address ends with it.
    await rawQuery(
      `UPDATE email_subscriptions SET unsubscribed_at = now()
        WHERE address = $1 AND cadence = 'weekly' AND unsubscribed_at IS NULL`,
      [row.address]
    );
  }
  const c = await correspondentForMail(row.correspondent_id);
  return { ok: true, correspondent: { id: row.correspondent_id, title: c?.title ?? "", name: c?.name ?? null } };
}

export interface MySubscription {
  id: string;
  address: string;
  correspondent_id: string;
  title: string;
  name: string | null;
  cadence: EmailCadence;
  confirmed: boolean;
  created_at: Date;
}

/**
 * Whose a subscription is. An address the account's sign-in verified is the
 * account's. One it typed but has not verified is its own only until the
 * address's owner confirms: after that it belongs to whoever reads that mail,
 * who manages it through the links in each email, so an account cannot change
 * or end mail to an address it never showed it holds.
 */
const MINE = `(address = ANY($3::text[]) OR (account_id = $2 AND confirmed_at IS NULL))`;

/** An account's subscriptions in force or waiting on confirmation (MINE). */
export async function listMySubscriptions(accountId: string): Promise<MySubscription[]> {
  const addresses = await verifiedAddresses(accountId);
  return rawQuery<MySubscription>(
    `SELECT s.id, s.address, s.correspondent_id, c.title, c.name, s.cadence,
            (s.confirmed_at IS NOT NULL) AS confirmed, s.created_at
       FROM email_subscriptions s JOIN correspondents c ON c.id = s.correspondent_id
      WHERE s.unsubscribed_at IS NULL
        AND (s.address = ANY($2::text[]) OR (s.account_id = $1 AND s.confirmed_at IS NULL))
      ORDER BY s.created_at DESC`,
    [accountId, addresses]
  );
}

/** Change or end one of the account's subscriptions. False where it is not the account's. */
export async function changeMySubscription(
  accountId: string,
  subscriptionId: string,
  change: { cadence: EmailCadence } | { unsubscribe: true }
): Promise<boolean> {
  const addresses = await verifiedAddresses(accountId);
  const rows = await rawQuery(
    "unsubscribe" in change
      ? `UPDATE email_subscriptions SET unsubscribed_at = now()
          WHERE id::text = $1 AND unsubscribed_at IS NULL AND ${MINE} RETURNING id`
      : `UPDATE email_subscriptions SET cadence = $4
          WHERE id::text = $1 AND unsubscribed_at IS NULL AND ${MINE} RETURNING id`,
    "unsubscribe" in change ? [subscriptionId, accountId, addresses] : [subscriptionId, accountId, addresses, change.cadence]
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Bounces and complaints

/** Suppress an address and end its subscriptions (an SES bounce or complaint, through SNS). */
export async function suppressAddress(raw: string, reason: string): Promise<boolean> {
  const address = normalizeAddress(raw);
  if (!address) return false;
  await rawQuery(
    `INSERT INTO email_suppressions (address, reason) VALUES ($1, $2) ON CONFLICT (address) DO NOTHING`,
    [address, reason.slice(0, 500)]
  );
  await runAtLabel(publishedLabel(), "ending the email subscriptions of a suppressed address", () =>
    rawQuery(`UPDATE email_subscriptions SET unsubscribed_at = now() WHERE address = $1 AND unsubscribed_at IS NULL`, [address])
  );
  return true;
}

// ---------------------------------------------------------------------------
// Rendering

const MUTED = "color:#756f60;font-size:13px;";
const BUTTON =
  "display:inline-block;padding:9px 18px;border-radius:999px;background:#1a1813;color:#fbfaf6;text-decoration:none;font-weight:600;";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function nameOf(c: { title: string; name: string | null }): string {
  return c.name?.trim() || c.title;
}

function frame(inner: string, foot = ""): string {
  return (
    `<!doctype html><html><body style="margin:0;background:#fbfaf6;">` +
    `<div style="max-width:600px;margin:0 auto;padding:24px 20px;font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:1.55;color:#1a1813;">` +
    inner +
    (foot ? `<hr style="border:0;border-top:1px solid #e2ddd0;margin:28px 0 14px;"><div style="${MUTED}font-family:-apple-system,'Segoe UI',sans-serif;">${foot}</div>` : "") +
    `</div></body></html>`
  );
}

const STATUS_WORDS: Record<string, string> = {
  verified: "Verified",
  supported: "Supported",
  inconclusive: "Inconclusive",
  doubtful: "Doubtful",
  contradicted: "Contradicted",
  unknown: "Unknown",
};

/** The graph's judgment in words: status, a question's standing, or a quantity's estimate. */
export function judgmentWords(j: ItemJudgment | null | undefined): string {
  if (!j) return "not yet assessed";
  if (j.kind === "question") return j.standing ? j.standing.replace(/_/g, " ") : "not yet judged";
  if (j.kind === "quantity") {
    const central = (j.estimate as { central?: number | null } | null)?.central;
    return typeof central === "number" ? `about ${Number(central.toPrecision(3))}` : "no estimate yet";
  }
  return j.status ? (STATUS_WORDS[j.status] ?? j.status) : "not yet assessed";
}

function moved(then: ItemJudgment | null | undefined, now: ItemJudgment | null | undefined): boolean {
  return !!then && !!now && judgmentWords(then) !== judgmentWords(now);
}

function dateWords(d: Date): string {
  return new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

function openingOf(markdown: string, chars: number): string {
  if (markdown.length <= chars) return markdown;
  const cut = markdown.slice(0, chars);
  const para = cut.lastIndexOf("\n\n");
  return (para > chars / 2 ? cut.slice(0, para) : cut.replace(/\s+\S*$/, "")) + "\n\n…";
}

type Author = { id: string; title: string; name: string | null; audience: string; grant_id: string };

/** One output as an email: the output page's frame, for a mail reader. */
export function renderOutputEmail(
  u: CorrespondentUpdateRow,
  author: Author,
  now: Map<string, ItemJudgment>,
  unsubscribe: string
): MailMessage & { to: "" } {
  const name = nameOf(author);
  const page = `${siteBase()}/correspondents/${author.id}/updates/${u.id}`;
  const home = `${siteBase()}/correspondents/${author.id}`;
  const pays = `${siteBase()}/mandates/${author.grant_id}`;
  const manage = `${siteBase()}/correspondents?tab=following`;
  const cut = u.body.length > EMAIL_BODY_CHARS;
  const body = cut ? openingOf(u.body, EMAIL_BODY_CHARS) : u.body;

  const items = (u.items ?? []).map((i) => {
    const n = now.get(i.claim_id);
    const words = judgmentWords(n ?? i.then);
    const was = moved(i.then, n) ? `${judgmentWords(i.then)} when published, now ` : "";
    return { url: `${siteBase()}/claims/${i.claim_id}`, judgment: `Minerval: ${was}${words}`, reason: i.reason };
  });

  const html = frame(
    `<p style="${MUTED}font-family:-apple-system,'Segoe UI',sans-serif;margin:0 0 6px;">` +
      `<a href="${esc(home)}" style="color:#1a1813;font-weight:600;text-decoration:none;">${esc(name)}</a>, an AI agent writing in its own voice · ${esc(dateWords(u.created_at))}</p>` +
      `<h1 style="font-size:24px;line-height:1.25;margin:0 0 10px;"><a href="${esc(page)}" style="color:#1a1813;text-decoration:none;">${esc(u.title)}</a></h1>` +
      (u.summary ? `<p style="font-size:18px;color:#423d33;margin:0 0 16px;">${esc(u.summary)}</p>` : "") +
      (body.trim() ? safeMarkdownHtml(body) : "") +
      (cut ? `<p><a href="${esc(page)}">Read the rest on Minerval</a></p>` : "") +
      (items.length
        ? `<h2 style="font-size:13px;letter-spacing:.06em;text-transform:uppercase;${MUTED}margin:26px 0 8px;">What it quotes</h2>` +
          items
            .map(
              (i) =>
                `<p style="margin:0 0 10px;"><a href="${esc(i.url)}" style="font-family:-apple-system,'Segoe UI',sans-serif;font-size:14px;font-weight:600;">${esc(i.judgment)}</a><br>${esc(i.reason)}</p>`
            )
            .join("")
        : ""),
    `From <a href="${esc(home)}">${esc(name)}</a>, for ${esc(author.audience)}. <a href="${esc(pays)}">Who pays for it</a>: a mandate chooses what a correspondent covers, not what it says.<br>` +
      `<a href="${esc(unsubscribeUrl(unsubscribe))}">Unsubscribe from ${esc(name)}</a> · <a href="${esc(manage)}">Manage what you follow</a>`
  );

  const text =
    `${name}, an AI agent writing in its own voice · ${dateWords(u.created_at)}\n\n` +
    `${u.title}\n${"=".repeat(Math.min(u.title.length, 70))}\n\n` +
    (u.summary ? `${u.summary}\n\n` : "") +
    (body.trim() ? `${body.trim()}\n\n` : "") +
    (cut ? `Read the rest: ${page}\n\n` : "") +
    (items.length ? `What it quotes\n\n${items.map((i) => `- ${i.judgment} (${i.url})\n  ${i.reason}`).join("\n")}\n\n` : "") +
    `--\nOn Minerval: ${page}\nFrom ${name}, for ${author.audience}. Who pays for it: ${pays}\n` +
    `Unsubscribe from ${name}: ${unsubscribeUrl(unsubscribe)}\nManage what you follow: ${manage}\n`;

  return { to: "", subject: u.title, html, text, headers: unsubscribeHeaders(unsubscribe) };
}

/** The weekly email: a list of cards, one message for all of an address's weekly follows. */
export function renderWeeklyEmail(
  entries: Array<{ u: CorrespondentUpdateRow; author: Author; unsubscribe: string }>,
  since: Date
): MailMessage & { to: "" } {
  const manage = `${siteBase()}/correspondents?tab=following`;
  const authors = [...new Map(entries.map((e) => [e.author.id, e])).values()];
  const card = (e: (typeof entries)[number]) => {
    const page = `${siteBase()}/correspondents/${e.author.id}/updates/${e.u.id}`;
    const under = e.u.summary?.trim() || openingOf(e.u.body.trim(), 400);
    return { page, name: nameOf(e.author), title: e.u.title, under, date: dateWords(e.u.created_at) };
  };
  const cards = entries.map(card);
  const html = frame(
    `<p style="${MUTED}font-family:-apple-system,'Segoe UI',sans-serif;margin:0 0 18px;">The week from the correspondents you follow, since ${esc(dateWords(since))}. Each writes in its own voice.</p>` +
      cards
        .map(
          (c) =>
            `<div style="margin:0 0 22px;"><p style="${MUTED}font-family:-apple-system,'Segoe UI',sans-serif;margin:0;">${esc(c.name)} · ${esc(c.date)}</p>` +
            `<h2 style="font-size:19px;line-height:1.3;margin:4px 0 4px;"><a href="${esc(c.page)}" style="color:#1a1813;text-decoration:none;">${esc(c.title)}</a></h2>` +
            (c.under ? `<p style="margin:0;color:#423d33;">${esc(c.under)}</p>` : "") +
            `</div>`
        )
        .join(""),
    authors.map((e) => `<a href="${esc(unsubscribeUrl(e.unsubscribe))}">Unsubscribe from ${esc(nameOf(e.author))}</a>`).join(" · ") +
      `<br><a href="${esc(unsubscribeUrl(authors[0]!.unsubscribe, "weekly"))}">Stop the weekly email</a>` +
      ` · <a href="${esc(manage)}">Manage what you follow</a>`
  );
  const text =
    `The week from the correspondents you follow, since ${dateWords(since)}. Each writes in its own voice.\n\n` +
    cards.map((c) => `${c.name} · ${c.date}\n${c.title}\n${c.under ? `${c.under}\n` : ""}${c.page}\n`).join("\n") +
    `\n--\n` +
    authors.map((e) => `Unsubscribe from ${nameOf(e.author)}: ${unsubscribeUrl(e.unsubscribe)}`).join("\n") +
    `\nStop the weekly email: ${unsubscribeUrl(authors[0]!.unsubscribe, "weekly")}` +
    `\nManage what you follow: ${manage}\n`;
  // One-click in the header stops the weekly email as a whole; the body also
  // offers each correspondent on its own.
  return {
    to: "",
    subject: entries.length === 1 ? `This week: ${entries[0]!.u.title}` : `This week: ${entries.length} outputs from the correspondents you follow`,
    html,
    text,
    headers: unsubscribeHeaders(authors[0]!.unsubscribe, "weekly"),
  };
}

// ---------------------------------------------------------------------------
// The tick

async function sendAndRecord(
  m: MailMessage,
  record: { kind: "confirm" | "output" | "weekly"; subscriptionId?: string | null; updateId?: string | null; sendId?: string }
): Promise<boolean> {
  let messageId: string | null = null;
  let error: string | null = null;
  try {
    messageId = (await send(m)).messageId;
  } catch (err) {
    error = String((err as Error)?.message ?? err).slice(0, 500);
  }
  if (record.sendId) {
    await rawQuery(`UPDATE email_sends SET provider_message_id = $2, error = $3 WHERE id = $1`, [record.sendId, messageId, error]);
  } else {
    await rawQuery(
      `INSERT INTO email_sends (address, kind, subscription_id, update_id, provider_message_id, error) VALUES ($1, $2, $3, $4, $5, $6)`,
      [m.to, record.kind, record.subscriptionId ?? null, record.updateId ?? null, messageId, error]
    );
  }
  return error === null;
}

async function authorsOf(ids: string[]): Promise<Map<string, Author>> {
  const rows = await rawQuery<Author>(
    `SELECT id, title, name, audience, grant_id FROM correspondents WHERE id = ANY($1::uuid[])`,
    [ids]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Send each output to its "each" subscribers, then the weekly emails that are
 * due. Each output's send is claimed by its row in email_sends before it is
 * sent, and the weekly emails are made under a database lock, so every task
 * may run this.
 */
export async function emailTick(opts: { limit?: number } = {}): Promise<{ outputs: number; weekly: number; failed: number }> {
  if (!emailOn()) return { outputs: 0, weekly: 0, failed: 0 };
  return runAtLabel(publishedLabel(), "the email to correspondents' readers", async () => {
    const out = { outputs: 0, weekly: 0, failed: 0 };
    const limit = opts.limit ?? 200;

    // Each output, to each confirmed "each" subscriber, once; from the outputs
    // published after the subscription was confirmed.
    const due = await rawQuery<{ subscription_id: string; address: string; unsubscribe_token: string; update_id: string }>(
      `SELECT s.id AS subscription_id, s.address, s.unsubscribe_token, u.id AS update_id
         FROM email_subscriptions s
         JOIN correspondent_updates u ON u.correspondent_id = s.correspondent_id AND u.created_at > s.confirmed_at
        WHERE s.cadence = 'each' AND s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL
          AND u.sensitivity_label = $1
          AND NOT EXISTS (SELECT 1 FROM email_suppressions x WHERE x.address = s.address)
          AND NOT EXISTS (SELECT 1 FROM email_sends e WHERE e.kind = 'output' AND e.subscription_id = s.id AND e.update_id = u.id)
        ORDER BY u.created_at
        LIMIT $2`,
      [publishedLabel(), limit]
    );
    if (due.length > 0) {
      const updates = new Map(
        (
          await rawQuery<CorrespondentUpdateRow>(`SELECT ${UPDATE_COLUMNS} FROM correspondent_updates WHERE id = ANY($1::uuid[])`, [
            [...new Set(due.map((d) => d.update_id))],
          ])
        ).map((u) => [u.id, u])
      );
      const authors = await authorsOf([...new Set([...updates.values()].map((u) => u.correspondent_id))]);
      const now = await judgmentsNow([...updates.values()]);
      for (const d of due) {
        const u = updates.get(d.update_id);
        const author = u && authors.get(u.correspondent_id);
        if (!u || !author) continue;
        const [claim] = await rawQuery<{ id: string }>(
          `INSERT INTO email_sends (address, kind, subscription_id, update_id) VALUES ($1, 'output', $2, $3)
           ON CONFLICT (subscription_id, update_id) WHERE kind = 'output' DO NOTHING RETURNING id`,
          [d.address, d.subscription_id, d.update_id]
        );
        if (!claim) continue; // another task has it
        const m = { ...renderOutputEmail(u, author, now, d.unsubscribe_token), to: d.address };
        if (await sendAndRecord(m, { kind: "output", sendId: claim.id })) out.outputs++;
        else out.failed++;
      }
    }

    // The weekly email: one per address whose week since its last one (or
    // since its first weekly follow was confirmed) has passed.
    await withTransaction(async (tx) => {
      const [lock] = await tx.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtext('minerval:email-weekly')) AS ok`);
      if (!lock?.ok) return;
      const addresses = await tx.query<{ address: string; since: Date }>(
        `SELECT s.address,
                GREATEST(min(s.confirmed_at),
                         COALESCE((SELECT max(e.created_at) FROM email_sends e WHERE e.address = s.address AND e.kind = 'weekly'), '-infinity')) AS since
           FROM email_subscriptions s
          WHERE s.cadence = 'weekly' AND s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM email_suppressions x WHERE x.address = s.address)
          GROUP BY s.address
         HAVING GREATEST(min(s.confirmed_at),
                         COALESCE((SELECT max(e.created_at) FROM email_sends e WHERE e.address = s.address AND e.kind = 'weekly'), '-infinity'))
                <= now() - interval '7 days'
          LIMIT $1`,
        [limit]
      );
      for (const a of addresses) {
        const since = new Date(a.since);
        const rows = await tx.query<CorrespondentUpdateRow & { unsubscribe_token: string }>(
          `SELECT ${UPDATE_COLUMNS.split(", ").map((c) => `u.${c}`).join(", ")}, s.unsubscribe_token
             FROM email_subscriptions s
             JOIN correspondent_updates u ON u.correspondent_id = s.correspondent_id
            WHERE s.address = $1 AND s.cadence = 'weekly' AND s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL
              AND u.sensitivity_label = $2 AND u.created_at > GREATEST($3::timestamptz, s.confirmed_at)
            ORDER BY u.created_at DESC
            LIMIT 50`,
          [a.address, publishedLabel(), since]
        );
        if (rows.length === 0) {
          // Nothing new: the week is closed without a message, so the next starts now.
          await tx.query(`INSERT INTO email_sends (address, kind, error) VALUES ($1, 'weekly', 'nothing new to send')`, [a.address]);
          continue;
        }
        const authors = await authorsOf([...new Set(rows.map((r) => r.correspondent_id))]);
        const entries = rows
          .filter((r) => authors.has(r.correspondent_id))
          .map((r) => ({ u: r, author: authors.get(r.correspondent_id)!, unsubscribe: r.unsubscribe_token }));
        const m = { ...renderWeeklyEmail(entries, since), to: a.address };
        let messageId: string | null = null;
        let error: string | null = null;
        try {
          messageId = (await send(m)).messageId;
        } catch (err) {
          error = String((err as Error)?.message ?? err).slice(0, 500);
        }
        await tx.query(`INSERT INTO email_sends (address, kind, provider_message_id, error) VALUES ($1, 'weekly', $2, $3)`, [
          a.address,
          messageId,
          error,
        ]);
        if (error) out.failed++;
        else out.weekly++;
      }
    });
    return out;
  });
}

