/**
 * Who a request is asked of (#1330; constitution Part VII, "Requests": a
 * request "may be open to anyone or addressed to whoever can supply what it
 * asks for").
 *
 * An address is always one identifiable party, never a kind of party: the
 * kind of party that would be well placed is `who_could`, which stays free
 * text. `addressed_to` holds the party's name in words, always. Where it can
 * be said which party that is, the request also holds one of:
 *  - an account or an organization on this graph (addressee_account_id);
 *  - a party this deployment deals with (addressee_party_id, parties);
 *  - for a party that is not here, a stable outside identifier
 *    (addressee_identifier): `orcid:` for a person, `ror:` for an
 *    institution, `domain:` for an organization, `doi:` for the authors of
 *    a work.
 * A request asked of a mandate another graph published, or of a label
 * above, is addressed by its face (requests.asked_of_face_id), as before.
 *
 * Most parties best placed to answer a request are not on Minerval, so an
 * address in words is the main case. Two things follow:
 *  - It is linked when its party arrives. An address by domain is read as
 *    the organization that holds that domain here (organization-domains.ts),
 *    once one does, at read time: nothing has to fire when it arrives.
 *    Accounts carry no ORCID, so an ORCID is kept and links to nobody yet.
 *  - Nobody here can tell a party that is not here of the request. An
 *    account says on the record that it sent the request to them, and by
 *    what means, in fixed words (sayRequestSent); until one does, the
 *    record says that nobody has, so being addressed never reads as being
 *    handled.
 *
 * Who a request is asked of is not a state: the request's state says how far
 * its work has got, and anyone may still take it up or fund it.
 */
import { rawQuery, type TxQuery } from "../db/client.js";
import { currentLabel } from "../llm/usage-context.js";
import { CLOSED_REQUEST_STATES } from "../schemas/kinds.js";
import { normalizeDomain } from "./organization-domains.js";

export class AddresseeError extends Error {
  constructor(
    public code: "BAD_IDENTIFIER" | "NO_SUCH_ACCOUNT" | "NO_SUCH_PARTY" | "UNNAMED" | "REQUEST_NOT_FOUND" | "CLOSED" | "NOT_ADDRESSED" | "ON_MINERVAL" | "UNKNOWN_CHANNEL",
    message: string
  ) {
    super(message);
  }
}

/** How an account says it sent a request to the party it is asked of: a fixed list, chosen by the account and checked by nobody. */
export const SENT_CHANNELS = {
  email: "by email",
  issue_tracker: "on their issue tracker",
  contact_form: "through their contact form",
  in_person: "in person",
  other: "by other means",
} as const;
export type SentChannel = keyof typeof SENT_CHANNELS;

export const SENT_SUMMARY = "Says it sent this request to the party it is asked of, who is not on Minerval.";

const IDENTIFIER_FORMS =
  "An addressee identifier is an ORCID (orcid:0000-0002-1825-0097 or its orcid.org address) for a person, a ROR id " +
  "(ror:05dxps055 or its ror.org address) for an institution, a domain (domain:example.org, or the organization's web " +
  "address) for an organization, or a DOI (doi:10.1000/xyz or its doi.org address) for the authors of that work.";

/** ISO 7064 11,2: the last character of an ORCID. */
function orcidCheckOk(digits: string): boolean {
  let total = 0;
  for (const ch of digits.slice(0, -1)) total = (total + Number(ch)) * 2;
  const r = (12 - (total % 11)) % 11;
  return digits.at(-1) === (r === 10 ? "X" : String(r));
}

/**
 * An outside identifier as a person or agent may write it, as it is kept,
 * or null where none was given. Throws on one that is none of the forms.
 */
export function normalizeAddresseeIdentifier(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  const orcid = /^(?:orcid:\s*|https?:\/\/(?:www\.)?orcid\.org\/)(\d{4})-?(\d{4})-?(\d{4})-?(\d{3}[\dXx])\/?$/i.exec(v);
  if (orcid) {
    const digits = orcid.slice(1).join("").toUpperCase();
    if (!orcidCheckOk(digits)) throw new AddresseeError("BAD_IDENTIFIER", `${v} is not an ORCID: its check digit does not match.`);
    return `orcid:${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  const ror = /^(?:ror:\s*|https?:\/\/(?:www\.)?ror\.org\/)(0[a-z0-9]{6}\d{2})\/?$/i.exec(v);
  if (ror) return `ror:${ror[1]!.toLowerCase()}`;
  const doi = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/\S+)$/i.exec(v);
  if (doi) return `doi:${doi[1]!.toLowerCase()}`;
  if (/^(orcid|ror|doi):/i.test(v)) throw new AddresseeError("BAD_IDENTIFIER", `${v} is not one of the forms. ${IDENTIFIER_FORMS}`);
  const domain = normalizeDomain(v.replace(/^domain:\s*/i, ""));
  if (domain) return `domain:${domain}`;
  throw new AddresseeError("BAD_IDENTIFIER", `${v} is not one of the forms. ${IDENTIFIER_FORMS}`);
}

/**
 * The account a request is asked of, as SQL over a `requests` row aliased
 * `alias`: the account or organization named, else the organization that
 * holds the domain it is addressed by, once one shows it (the test
 * publisher pages use: confirmed, not removed, and failing for no longer
 * than the grace period). Null where it is asked of nobody here.
 */
export function addresseeAccountSql(alias = "r"): string {
  return `COALESCE(${alias}.addressee_account_id, (
    SELECT od.organization_id FROM organization_domains od
     WHERE ${alias}.addressee_identifier = 'domain:' || od.domain
       AND od.removed_at IS NULL AND od.confirmed_at IS NOT NULL
       AND (od.failing_since IS NULL OR od.failing_since > now() - interval '7 days')
     ORDER BY od.confirmed_at LIMIT 1))`;
}

/** The accounts a request asked of this account reaches: itself and the organizations it is a member of. */
export function askedOfAccountSql(alias: string, param: string): string {
  return `${addresseeAccountSql(alias)} IN (SELECT ${param}::uuid UNION SELECT organization_id FROM organization_members WHERE account_id = ${param}::uuid AND removed_at IS NULL)`;
}

export interface AddresseeInput {
  /** An account or organization on this graph. */
  accountId?: string | null;
  /** A party this deployment deals with. */
  partyId?: string | null;
  /** An outside identifier for a party that is not here. */
  identifier?: string | null;
}

export interface ResolvedAddressee {
  addressedTo: string | null;
  accountId: string | null;
  partyId: string | null;
  identifier: string | null;
}

/**
 * What a filing or a revision writes for who the request is asked of, from
 * the party's name in words (already read by addressedParty, so null where
 * the words name nobody) and what says which party it is.
 */
export async function resolveAddressee(q: Pick<TxQuery, "query"> | null, words: string | null, input: AddresseeInput): Promise<ResolvedAddressee> {
  const query = <T,>(text: string, params: unknown[]) => (q ? q.query<T>(text, params) : rawQuery<T>(text, params));
  const identifier = normalizeAddresseeIdentifier(input.identifier);
  let addressedTo = words;
  let accountId: string | null = null;
  let partyId: string | null = null;
  if (input.accountId) {
    const [a] = await query<{ display_name: string; kind: string }>(`SELECT display_name, kind FROM contributors WHERE id = $1`, [input.accountId]);
    if (!a || a.kind === "platform") throw new AddresseeError("NO_SUCH_ACCOUNT", `No account or organization has the id ${input.accountId}.`);
    accountId = input.accountId;
    addressedTo ??= a.display_name;
  }
  if (input.partyId) {
    const [p] = await query<{ name: string }>(`SELECT name FROM parties WHERE id = $1`, [input.partyId]);
    if (!p) throw new AddresseeError("NO_SUCH_PARTY", `No party has the id ${input.partyId}.`);
    partyId = input.partyId;
    addressedTo ??= p.name;
  }
  if (identifier && !addressedTo) {
    throw new AddresseeError(
      "UNNAMED",
      "An addressee identifier goes with the party's name: give it in addressed_to (a person's or organization's name, never a kind of party)."
    );
  }
  return { addressedTo, accountId, partyId, identifier };
}

export interface AddresseeRow {
  id: string;
  addressed_to: string | null;
  asked_of_face_id: string | null;
  addressee_identifier: string | null;
  addressee_account_id: string | null;
  addressee_resolved_id: string | null;
  addressee_resolved_name: string | null;
  addressee_resolved_kind: string | null;
  addressee_party_name: string | null;
}

/** The columns AddresseeRow reads, for a select over `requests r`. */
export const ADDRESSEE_COLUMNS = `r.addressee_identifier, r.addressee_account_id,
         aa.id AS addressee_resolved_id, aa.display_name AS addressee_resolved_name, aa.kind AS addressee_resolved_kind,
         ap.name AS addressee_party_name`;
/** The joins ADDRESSEE_COLUMNS reads from. */
export const ADDRESSEE_JOINS = `
    LEFT JOIN contributors aa ON aa.id = ${addresseeAccountSql("r")}
    LEFT JOIN parties ap ON ap.id = r.addressee_party_id`;

export interface SentStatement {
  by: string;
  account_id: string;
  channel: SentChannel;
  at: Date;
}

/** Who a request is asked of, on its read. */
export interface RequestAddress {
  /** The party's name, as the request gives it. */
  name: string;
  /** account or organization: on Minerval. party: one this deployment deals with. outside: named in words, with an identifier or without. */
  kind: "account" | "organization" | "party" | "outside";
  on_minerval: boolean;
  /** The account or organization it reaches here. */
  account_id?: string;
  /** The outside identifier it was addressed by (orcid:, ror:, domain:, doi:). */
  identifier?: string;
  /** True where it was addressed by a domain and reaches the organization that has since verified it. */
  linked_by_domain?: boolean;
  /** Accounts that said they sent it to a party that is not here. */
  sent: SentStatement[];
  in_words: string;
}

const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

function identifierInWords(id: string): string {
  const [scheme, rest] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
  switch (scheme) {
    case "orcid":
      return `ORCID ${rest}`;
    case "ror":
      return `ROR ${rest}`;
    case "doi":
      return `the authors of doi:${rest}`;
    default:
      return rest;
  }
}

/** Who a request is asked of, read from its row and the accounts' statements that they sent it. Absent where it is open to anyone, or addressed by a face. */
export function requestAddress(r: AddresseeRow, sent: SentStatement[]): RequestAddress | undefined {
  if (!r.addressed_to || r.asked_of_face_id) return undefined;
  const name = r.addressed_to;
  const ident = r.addressee_identifier ? ` (${identifierInWords(r.addressee_identifier)})` : "";
  if (r.addressee_resolved_id) {
    const organization = r.addressee_resolved_kind === "organization";
    const linked = !r.addressee_account_id;
    return {
      name,
      kind: organization ? "organization" : "account",
      on_minerval: true,
      account_id: r.addressee_resolved_id,
      ...(r.addressee_identifier ? { identifier: r.addressee_identifier } : {}),
      ...(linked ? { linked_by_domain: true } : {}),
      sent: [],
      in_words:
        `Asked of ${name}${linked ? `, by the domain ${r.addressee_identifier!.slice(7)}, which ${r.addressee_resolved_name ?? "an organization"} has since verified here` : ""}. ` +
        `${organization ? "It is" : "They are"} on Minerval: the request reaches ${organization ? "its members" : "them"} here, ` +
        `and ${organization ? "it" : "they"} can take it up or decline it on this record.`,
    };
  }
  const where = r.addressee_party_name ? "a party this graph deals with, not on Minerval" : "not on Minerval";
  const told = sent.length
    ? `${sent[0]!.by} said on ${day(sent[0]!.at)} that they sent it to them ${SENT_CHANNELS[sent[0]!.channel]}` +
      (sent.length > 1 ? `, and ${sent.length - 1} other account${sent.length > 2 ? "s" : ""} said the same.` : ".")
    : "Nobody has said they sent it to them, so they may not know of it.";
  return {
    name,
    kind: r.addressee_party_name ? "party" : "outside",
    on_minerval: false,
    ...(r.addressee_identifier ? { identifier: r.addressee_identifier } : {}),
    sent,
    in_words: `Asked of ${name}${ident}, ${where}. ${told}`,
  };
}

/** The accounts' statements that they sent each request to the party it is asked of. */
export async function sentStatements(requestIds: string[]): Promise<Map<string, SentStatement[]>> {
  const out = new Map<string, SentStatement[]>();
  if (requestIds.length === 0) return out;
  const rows = await rawQuery<{ request_id: string; by_label: string; contributor_id: string; sent_channel: SentChannel; created_at: Date }>(
    `SELECT request_id, by_label, contributor_id, sent_channel, created_at FROM request_work
      WHERE request_id = ANY($1::uuid[]) AND sent_channel IS NOT NULL AND contributor_id IS NOT NULL ORDER BY created_at, id`,
    [requestIds]
  );
  for (const w of rows) {
    const list = out.get(w.request_id) ?? [];
    list.push({ by: w.by_label, account_id: w.contributor_id, channel: w.sent_channel, at: w.created_at });
    out.set(w.request_id, list);
  }
  return out;
}

/**
 * An account says on a request's record that it sent the request to the
 * party it is asked of, and by what means. Only for a party that is not on
 * Minerval: one that is has the request here already. Fixed words, as a
 * take-up is: it says who, when and how, and nothing the account wrote.
 * One statement per account and request.
 */
export async function sayRequestSent(input: { requestId: string; accountId: string; channel: string }): Promise<{ already: boolean; in_words: string }> {
  if (!(input.channel in SENT_CHANNELS)) {
    throw new AddresseeError("UNKNOWN_CHANNEL", `How it was sent is one of: ${Object.keys(SENT_CHANNELS).join(", ")}.`);
  }
  const [req] = await rawQuery<{ state: string; addressed_to: string | null; asked_of_face_id: string | null; reaches: string | null }>(
    `SELECT r.state, r.addressed_to, r.asked_of_face_id, ${addresseeAccountSql("r")} AS reaches FROM requests r WHERE r.id = $1`,
    [input.requestId]
  );
  if (!req) throw new AddresseeError("REQUEST_NOT_FOUND", "No request has that id.");
  if ((CLOSED_REQUEST_STATES as readonly string[]).includes(req.state)) {
    throw new AddresseeError("CLOSED", `This request is ${req.state}, so there is nothing left to send.`);
  }
  if (!req.addressed_to || req.asked_of_face_id) {
    throw new AddresseeError("NOT_ADDRESSED", "This request is not asked of a party outside Minerval, so there is nobody to send it to: it is open to anyone here.");
  }
  if (req.reaches) {
    throw new AddresseeError("ON_MINERVAL", `${req.addressed_to} is on Minerval, and the request reaches them here already.`);
  }
  const [account] = await rawQuery<{ display_name: string }>(`SELECT display_name FROM contributors WHERE id = $1`, [input.accountId]);
  const [row] = await rawQuery<{ id: string }>(
    `INSERT INTO request_work (request_id, by_label, contributor_id, summary, sent_channel, sensitivity_label)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (request_id, contributor_id, sensitivity_label) WHERE sent_channel IS NOT NULL DO NOTHING RETURNING id`,
    [input.requestId, account?.display_name ?? "An account", input.accountId, SENT_SUMMARY, input.channel, currentLabel()]
  );
  if (!row) return { already: true, in_words: "This account is already on the request's record as having sent it. Nothing changed." };
  return {
    already: false,
    in_words:
      `The request's record now says that this account sent it to ${req.addressed_to} ${SENT_CHANNELS[input.channel as SentChannel]}, with today's date. ` +
      "It is your own statement, and nobody checks it.",
  };
}
