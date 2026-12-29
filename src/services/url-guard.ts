/**
 * SSRF guard for server-side URL fetching (#source ingestion).
 *
 * Ingest URLs are attacker-influenceable three ways: user source
 * proposals, grant plans, and the autonomous review agent extending its
 * own plan from web research. The fetcher runs inside the VPC, so an
 * unguarded fetch reaches the cloud metadata endpoint (169.254.169.254),
 * internal services, and localhost. This module is the chokepoint:
 *
 *  - only http/https, on the default or explicitly standard ports;
 *  - the hostname must resolve, and EVERY resolved address must be
 *    public — loopback, RFC1918, link-local (incl. the metadata range),
 *    CGNAT, unspecified, multicast/broadcast, and their IPv6 kin
 *    (::1, ::, fc00::/7, fe80::/10, and the forms that carry an IPv4
 *    address) are all refused;
 *  - the same check runs again on the addresses the connection itself is
 *    given, as it opens, so a name that answers differently the second
 *    time (DNS rebinding) reaches nothing;
 *  - redirects are followed manually (bounded), re-validating every hop,
 *    so a public URL cannot bounce the fetcher into the VPC.
 *
 * Where fetches leave through a proxy, the proxy opens the connection and
 * resolves the name itself, so only the first check runs here. Whether the
 * proxy refuses a non-public address is a fact about the proxy
 * (FETCH_PROXY_CHECKS_ADDRESSES).
 */
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent } from "undici";
import { bodyToText } from "./document-text.js";
import { assertProviderCleared } from "../llm/provider-clearance.js";
import { addressForRun } from "./given-addresses.js";
import { assertHostListed } from "./egress-hosts.js";
import { loadConfig } from "../config.js";
import { assertWebFetchAllowedHere } from "../llm/web-tools-off.js";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 60_000;
/** Responses larger than this are cut off — extraction reads text, and an
 * unbounded body is a memory-exhaustion vector, not a source. */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/**
 * The cap for a document fetched to be read or ingested whole: a long
 * system card, risk report or regulatory filing as one PDF runs past the
 * page-sized cap above (#1068). The body is held whole in the memory of
 * the process every agent runs on, and its text extracted there; nothing
 * meters memory, so a run's budget cannot bound it and the cap is a
 * number. Feeds and lookups keep the page-sized cap. The agents that read
 * or ingest are told this limit in their tools' descriptions.
 */
export const DOCUMENT_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
export const DOCUMENT_MAX_DOWNLOAD_MB = DOCUMENT_MAX_DOWNLOAD_BYTES / (1024 * 1024);

/** A body that ran past its fetch's `maxBytes`; nothing of it is kept. */
export class ResponseTooLargeError extends Error {
  constructor(
    readonly url: string,
    readonly maxBytes: number
  ) {
    super(`Response from ${url} exceeds ${maxBytes} bytes`);
    this.name = "ResponseTooLargeError";
  }
}

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

/**
 * A response that was neither a success nor a redirect. Carries the status
 * and any Retry-After the server sent, so a caller can tell a passing
 * refusal (429, 5xx) from one that will not change (#1034).
 */
export class HttpStatusError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
    /** The Retry-After header as sent (seconds or an HTTP date), or null. */
    readonly retryAfter: string | null,
    /**
     * The start of the body the server answered with, where it sent one: an
     * API says there why it refused (#1382). At most ERROR_BODY_BYTES.
     */
    readonly body: string | null = null
  ) {
    super(`Failed to fetch ${url}: ${status}`);
    this.name = "HttpStatusError";
  }
}

/**
 * What stopped a fetch that got no response, or lost one partway: by the code
 * Node, its TLS library or its HTTP client gives, in words an agent or the
 * public ledger can be shown. `repeats`: the fault is in how the site is set
 * up, so asking again meets it again.
 */
const FETCH_FAULTS: Array<[codes: RegExp, says: string, repeats: boolean]> = [
  [/^CERT_HAS_EXPIRED$/, "the site's certificate has expired", true],
  [/^ERR_TLS_CERT_ALTNAME_INVALID$/, "the site's certificate is for another host name", true],
  [
    /^(UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_|CERT_)/,
    "the site's certificate could not be verified (a site that leaves out an intermediate certificate fails this way, though browsers open it)",
    true,
  ],
  [/^(EPROTO|ERR_SSL_|ERR_TLS_)/, "no secure connection could be agreed with the site", true],
  [/^(HPE_|UND_ERR_HEADERS_OVERFLOW$)/, "the site's answer was not valid HTTP", true],
  [/^(ENOTFOUND|EAI_AGAIN)$/, "the host name did not resolve", false],
  [/^ECONNREFUSED$/, "the connection was refused", false],
  [/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/, "the connection was closed before the answer was complete", false],
  [/^(EHOSTUNREACH|ENETUNREACH)$/, "there was no network route to the host", false],
  [/^(ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/, "the site did not answer in time", false],
];

/** The first error code in a failure or what caused it (`fetch failed` carries its own on `cause`). */
function faultCodeOf(err: unknown): string | null {
  let e = err as { code?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; e && depth < 4; depth++) {
    // The shape of a code and nothing looser, since it is shown to readers.
    if (typeof e.code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(e.code)) return e.code;
    e = e.cause as typeof e;
  }
  return null;
}

/**
 * A fetch that got no response, or lost its connection before the body was
 * whole. `fetch` itself says only "fetch failed" (#1823). The message is ours,
 * with the bare code: the underlying error's own words name the address that
 * was dialled, which behind a proxy is one of the deployment's, so they stay
 * on `cause` and are never put in a message.
 */
export class FetchFailedError extends Error {
  readonly code: string | null;
  /** What happened, in words, with the code: "the site's certificate has expired (CERT_HAS_EXPIRED)". */
  readonly reason: string;
  /** Whether the fetcher's own time limit ended it. */
  readonly timedOut: boolean;
  /** Whether asking again is expected to meet the same fault. */
  readonly repeats: boolean;
  constructor(
    readonly url: string,
    cause: unknown
  ) {
    const timedOut = (cause as { name?: unknown } | null)?.name === "TimeoutError";
    const code = timedOut ? null : faultCodeOf(cause);
    const fault = code === null ? undefined : FETCH_FAULTS.find(([codes]) => codes.test(code));
    const says = timedOut
      ? `the site did not finish answering within ${FETCH_TIMEOUT_MS / 1000} seconds`
      : (fault?.[1] ?? "the connection failed");
    const reason = code === null ? says : `${says} (${code})`;
    super(`Failed to fetch ${url}: ${reason}`, { cause });
    this.name = "FetchFailedError";
    this.code = code;
    this.reason = reason;
    this.timedOut = timedOut;
    this.repeats = fault?.[2] ?? false;
  }
}

function ipv4ToInt(ip: string): number {
  const [a, b, c, d] = ip.split(".").map(Number);
  return ((a! << 24) | (b! << 16) | (c! << 8) | d!) >>> 0;
}

function inCidr4(ip: number, base: string, maskBits: number): boolean {
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (ip & mask) === (ipv4ToInt(base) & mask);
}

const PRIVATE_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network" / unspecified
  ["10.0.0.0", 8], // RFC1918
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata
  ["172.16.0.0", 12], // RFC1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // RFC1918
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 3], // multicast + reserved + broadcast (224.0.0.0–255.255.255.255)
];

function isPrivateV4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return PRIVATE_V4.some(([base, bits]) => inCidr4(n, base, bits));
}

/**
 * An IPv6 address as its eight 16-bit groups, however it is written: the
 * same address has many spellings, and a range is only decidable on the
 * number. Null when it is not one.
 */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().replace(/%.*$/, "");
  if (isIP(text) !== 6) return null;
  const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [number, number, number, number];
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const groups = (part: string) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const left = groups(head);
  if (tail === undefined) return left;
  const right = groups(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** Whether an address is one a server-side fetch must not reach: loopback, private, link-local and their kin. */
export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) return isPrivateV4(ip);
  const g = ipv6Groups(ip);
  if (!g) return true; // not an address this can judge
  const v4At = (i: number) => isPrivateV4(`${g[i]! >> 8}.${g[i]! & 0xff}.${g[i + 1]! >> 8}.${g[i + 1]! & 0xff}`);
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);

  // Forms that carry an IPv4 address: judged by the one they carry.
  if (zeros(0, 6)) return v4At(6); // ::a.b.c.d, and with it :: and ::1 (0.0.0.0/8)
  if (zeros(0, 5) && g[5] === 0xffff) return v4At(6); // ::ffff:a.b.c.d, v4-mapped
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return v4At(6); // ::ffff:0:a.b.c.d, v4-translated
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    // 64:ff9b::/96 is NAT64's public prefix; 64:ff9b:1::/48 is a network's own.
    return zeros(2, 6) ? v4At(6) : true;
  }
  if (g[0] === 0x2002) return v4At(1); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo, whose IPv4 address is obscured

  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local, deprecated
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * Whether this fetch goes through a proxy that resolves the host itself and
 * refuses a non-public address, so the name is left to it: the machine says
 * its proxy does (FETCH_PROXY_CHECKS_ADDRESSES, set in an eval session's
 * copy of Minerval, whose only way out is the gateway and whose network
 * resolves no outside name), Node sends fetches through the proxy
 * variables (NODE_USE_ENV_PROXY), one is set for the URL's scheme, and the
 * host is not one NO_PROXY sends direct.
 */
export function sentThroughCheckingProxy(url: URL, env: NodeJS.ProcessEnv = process.env): boolean {
  return loadConfig().fetchProxyChecksAddresses && sentThroughProxy(url, env);
}

/** Whether Node sends this fetch through the proxy its environment names, which then opens the connection. */
function sentThroughProxy(url: URL, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_USE_ENV_PROXY !== "1") return false;
  const proxy = url.protocol === "https:" ? (env.HTTPS_PROXY ?? env.https_proxy) : (env.HTTP_PROXY ?? env.http_proxy);
  if (!proxy) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const direct = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase().replace(/^\*?\./, ""))
    .filter(Boolean);
  return !direct.some((e) => e === "*" || host === e || host.endsWith(`.${e}`));
}

/**
 * Validate one URL for server-side fetching: http/https only, and every
 * address its host resolves to must be public. Throws UnsafeUrlError.
 */
export async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(`Not a valid URL: ${rawUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError(
      `Refusing to fetch non-HTTP(S) URL (${url.protocol}//…)`
    );
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("Refusing URL with embedded credentials");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateIp(host)) {
      throw new UnsafeUrlError(`Refusing non-public address: ${host}`);
    }
    return url;
  }
  if (sentThroughCheckingProxy(url)) return url;
  await publicAddressesOf(host);
  return url;
}

/** A host's addresses, resolved now. Throws UnsafeUrlError when it has none, or when any of them is not public. */
async function publicAddressesOf(host: string): Promise<Array<{ address: string; family: number }>> {
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new UnsafeUrlError(`Hostname does not resolve: ${host}`);
  }
  if (addresses.length === 0) {
    throw new UnsafeUrlError(`Hostname does not resolve: ${host}`);
  }
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new UnsafeUrlError(
        `Refusing ${host}: resolves to non-public address ${address}`
      );
    }
  }
  return addresses;
}

/**
 * The resolver a connection is opened with: the addresses it hands over are
 * the ones just checked, and the socket connects to one of those. An address
 * written out in the URL is not looked up, and assertPublicHttpUrl has
 * checked it.
 */
const lookupPublic: LookupFunction = (host, options, callback) => {
  publicAddressesOf(host).then(
    (addresses) => {
      const family = options.family === 4 || options.family === "IPv4" ? 4 : options.family === 6 || options.family === "IPv6" ? 6 : 0;
      const usable = family === 0 ? addresses : addresses.filter((a) => a.family === family);
      const first = usable[0];
      if (!first) callback(new UnsafeUrlError(`Hostname does not resolve: ${host}`), "", 0);
      else if (options.all) callback(null, usable);
      else callback(null, first.address, first.family);
    },
    (err: Error) => callback(err, "", 0)
  );
};

const publicOnly = new Agent({ connect: { lookup: lookupPublic } });

/** fetch, on a connection that opens only to a public address (unless a proxy opens it). */
async function fetchPublicHop(url: URL, init: RequestInit): Promise<Response> {
  if (sentThroughProxy(url)) return fetch(url, init);
  try {
    return await fetch(url, { ...init, dispatcher: publicOnly } as unknown as RequestInit);
  } catch (err) {
    // fetch reports whatever stopped a connection as "fetch failed", with the reason as its cause.
    if (err instanceof Error && err.cause instanceof UnsafeUrlError) throw err.cause;
    throw err;
  }
}

/** A fetched body as it arrived: its bytes, what the server called it, and where it came from. */
export interface PublicBody {
  bytes: Buffer;
  /** The Content-Type header, or null when none was sent. The server's claim, not a fact about the bytes. */
  contentType: string | null;
  /** The URL the body came from, after redirects. */
  url: string;
}

/**
 * Fetch a public URL's body as bytes: every hop validated, redirects
 * bounded, response time- and size-capped. The one sanctioned way for
 * ingestion and the agents' reading tools to touch the network. `maxBytes`
 * replaces the page-sized cap for a caller that knows it is fetching
 * something larger (a paper's source archive, a document read or ingested
 * whole: DOCUMENT_MAX_DOWNLOAD_BYTES); past it, ResponseTooLargeError.
 * A connection that fails is a FetchFailedError, which says how.
 *
 * Being the one way, it is where the `web_pages` service is held to the
 * label of the run or request fetching (src/provider-labels.ts), and where
 * a run that reads material that is not public is held to addresses it was
 * given (given-addresses.ts), where a run of a role kept off the open web
 * is refused any fetch (web-tools-off.ts), and where an agent's run is held to a list
 * of hosts (egress-hosts.ts) every hop, redirects included, goes to a host
 * on it or is refused with HostNotListedError. Such a run's address is fetched as it was
 * given, and one that was not given is refused with AddressNotGivenError
 * before anything is sent. A caller whose address is not the run's words
 * says so with `notFromTheRun`, giving the reason: an address this code
 * built at a fixed host from an identifier whose shape it checked, or one
 * it read from a row a feed or a person filled. A redirect is followed for
 * every caller: where it leads is the answering server's choice.
 */
export interface PublicFetchInit {
  userAgent?: string;
  maxBytes?: number;
  /** Why this address is not something the run in progress wrote. Present, the address is fetched as passed. */
  notFromTheRun?: string;
}

/** How much of a refusal's body HttpStatusError keeps. */
const ERROR_BODY_BYTES = 4_096;

/** The start of an error response's body as text, or null when it sent none or it could not be read. */
async function errorBodyOf(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (received < ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const text = Buffer.concat(chunks).subarray(0, ERROR_BODY_BYTES).toString("utf8").trim();
  return text === "" ? null : text;
}

export async function fetchPublicBytes(rawUrl: string, init: PublicFetchInit = {}): Promise<PublicBody> {
  // An address is text too, and a run may have composed it: nothing is
  // fetched for a run at a label the open web is not cleared for.
  await assertProviderCleared("web_pages");
  // A run whose role an administrator kept off the open web fetches
  // nothing, whichever tool asks (src/llm/web-tools-off.ts).
  assertWebFetchAllowedHere(rawUrl);
  const maxBytes = init.maxBytes ?? MAX_RESPONSE_BYTES;
  let current = init.notFromTheRun ? rawUrl : await addressForRun(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Where the deployment holds an agent's fetches to a list of hosts, each
    // hop is held to it, so a listed host's redirect cannot lead elsewhere.
    // It is asked before the host is resolved: a lookup sends the name out.
    if (URL.canParse(current)) await assertHostListed(new URL(current));
    const url = await assertPublicHttpUrl(current);
    const response = await fetchPublicHop(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        "User-Agent": init.userAgent ?? "Minerval/1.0 (Knowledge Graph Indexer)",
      },
    }).catch((err: unknown) => {
      // The guard's own refusal, met as the connection opened, stays a refusal.
      throw err instanceof UnsafeUrlError ? err : new FetchFailedError(current, err);
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      // Drain the redirect body so the connection can be reused.
      await response.arrayBuffer().catch(() => undefined);
      if (!location) {
        throw new Error(`Redirect from ${current} with no Location header`);
      }
      current = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) {
      const body = await errorBodyOf(response);
      throw new HttpStatusError(current, response.status, response.headers.get("retry-after"), body);
    }
    const contentType = response.headers.get("content-type");
    const reader = response.body?.getReader();
    if (!reader) return { bytes: Buffer.alloc(0), contentType, url: current };
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read().catch((err: unknown) => {
        throw new FetchFailedError(current, err);
      });
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(current, maxBytes);
      }
      chunks.push(value);
    }
    return { bytes: Buffer.concat(chunks), contentType, url: current };
  }
  throw new UnsafeUrlError(`Too many redirects fetching ${rawUrl}`);
}

/** Fetch a public URL's body as text, under the same guard. */
export async function fetchPublicUrl(rawUrl: string, init: PublicFetchInit = {}): Promise<string> {
  const body = await fetchPublicBytes(rawUrl, init);
  // A PDF body is extracted to text; every body is scrubbed of the NUL
  // and control characters a text column refuses (#430).
  return bodyToText(body.bytes, body.contentType, body.url);
}
