/**
 * Bounces and complaints from SES, delivered by SNS (docs/allocation.md,
 * "Email"). A hard bounce or a complaint suppresses the address and ends its
 * subscriptions (email-service.ts, suppressAddress).
 *
 * The endpoint is open to the internet, so a message is believed only when
 * SNS's signature over it checks out with a certificate fetched from SNS
 * itself, and it came from the topic EMAIL_SNS_TOPIC_ARN names. A
 * subscription confirmation is followed only on the same terms.
 */
import { createVerify, X509Certificate } from "node:crypto";
import { loadConfig } from "../config.js";
import { suppressAddress } from "./email-service.js";

export interface SnsMessage {
  Type: string;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  SubscribeURL?: string;
  Token?: string;
}

/** A certificate's address is SNS's own: https, on sns.<region>.amazonaws.com, a .pem. */
export function isSnsCertUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(u.hostname) && u.pathname.endsWith(".pem");
  } catch {
    return false;
  }
}

/** The text SNS signs: the named fields, each as its name and value on lines, in order. */
export function snsStringToSign(m: SnsMessage): string {
  const keys =
    m.Type === "Notification"
      ? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
      : ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
  return keys
    .filter((k) => (m as unknown as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${k}\n${(m as unknown as Record<string, string>)[k]}\n`)
    .join("");
}

const certs = new Map<string, string>();

export type CertFetch = (url: string) => Promise<string>;

async function fetchCert(url: string): Promise<string> {
  const cached = certs.get(url);
  if (cached) return cached;
  const res = await fetch(url, { redirect: "error" });
  if (!res.ok) throw new Error(`certificate ${res.status}`);
  const pem = await res.text();
  certs.set(url, pem);
  return pem;
}

export async function verifySnsMessage(m: SnsMessage, getCert: CertFetch = fetchCert): Promise<boolean> {
  if (!m || typeof m.Signature !== "string" || !isSnsCertUrl(m.SigningCertURL)) return false;
  const algorithm = m.SignatureVersion === "2" ? "RSA-SHA256" : m.SignatureVersion === "1" ? "RSA-SHA1" : null;
  if (!algorithm) return false;
  try {
    const pem = await getCert(m.SigningCertURL);
    const cert = new X509Certificate(pem);
    if (!/sns\.amazonaws\.com/.test(cert.subject)) return false;
    const v = createVerify(algorithm);
    v.update(snsStringToSign(m), "utf8");
    return v.verify(cert.publicKey, m.Signature, "base64");
  } catch {
    return false;
  }
}

/** Addresses an SES notification says to suppress, with the reason. */
export function addressesToSuppress(sesMessage: unknown): Array<{ address: string; reason: string }> {
  const n = sesMessage as {
    notificationType?: string;
    eventType?: string;
    bounce?: { bounceType?: string; bouncedRecipients?: Array<{ emailAddress?: string; diagnosticCode?: string }> };
    complaint?: { complainedRecipients?: Array<{ emailAddress?: string }>; complaintFeedbackType?: string };
  };
  const kind = n?.notificationType ?? n?.eventType;
  if (kind === "Bounce" && n.bounce?.bounceType === "Permanent") {
    return (n.bounce.bouncedRecipients ?? [])
      .filter((r) => r.emailAddress)
      .map((r) => ({ address: r.emailAddress!, reason: `hard bounce${r.diagnosticCode ? `: ${r.diagnosticCode}` : ""}` }));
  }
  if (kind === "Complaint") {
    return (n.complaint?.complainedRecipients ?? [])
      .filter((r) => r.emailAddress)
      .map((r) => ({ address: r.emailAddress!, reason: `complaint${n.complaint?.complaintFeedbackType ? `: ${n.complaint.complaintFeedbackType}` : ""}` }));
  }
  return [];
}

export type FeedbackOutcome = "suppressed" | "ignored" | "confirmed" | "refused";

/** Act on one message SNS posted. */
export async function handleSnsMessage(
  m: SnsMessage,
  opts: { getCert?: CertFetch; confirm?: (url: string) => Promise<void> } = {}
): Promise<{ outcome: FeedbackOutcome; suppressed: number }> {
  const topic = loadConfig().emailSnsTopicArn;
  if (!topic || m?.TopicArn !== topic) return { outcome: "refused", suppressed: 0 };
  if (!(await verifySnsMessage(m, opts.getCert))) return { outcome: "refused", suppressed: 0 };

  if (m.Type === "SubscriptionConfirmation") {
    if (!m.SubscribeURL) return { outcome: "refused", suppressed: 0 };
    const u = new URL(m.SubscribeURL);
    if (u.protocol !== "https:" || !/^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(u.hostname)) return { outcome: "refused", suppressed: 0 };
    await (opts.confirm ?? (async (url) => void (await fetch(url, { redirect: "error" }))))(m.SubscribeURL);
    return { outcome: "confirmed", suppressed: 0 };
  }
  if (m.Type !== "Notification") return { outcome: "ignored", suppressed: 0 };

  let body: unknown;
  try {
    body = JSON.parse(m.Message);
  } catch {
    return { outcome: "ignored", suppressed: 0 };
  }
  let n = 0;
  for (const { address, reason } of addressesToSuppress(body)) {
    if (await suppressAddress(address, reason)) n++;
  }
  return { outcome: n > 0 ? "suppressed" : "ignored", suppressed: n };
}
