/**
 * Permissions: who may do what in a members-only deployment
 * (docs/accounts.md, "Members-only deployments").
 *
 * One setting, READS, says who a deployment serves. At its starting value,
 * "open", this is the public graph: a read needs no account, and each act
 * is guarded by the rules its route already carries. Nothing in this file
 * binds there. At "members" the deployment is private: nothing is served to
 * anyone who is not signed in, and what a signed-in person may do follows
 * from the permissions the deployment's own administrators granted them.
 *
 * The permissions are separate, and an administrator grants each on its
 * own, to an account, to a group the identity provider names, or to a
 * verified email domain (docs/accounts.md, "Granting to an email domain"). One person
 * may hold several. Nothing here decides who should hold what: whether the
 * people who direct the graph are also the people who consent to what leaves it is
 * for the administrators, and every grant and removal is a row that is
 * never deleted (permission_grants), so who held what, and when, can
 * always be read.
 *
 * A request's standing is resolved once, when it arrives
 * (server/plugins/members-only.ts): the grants that reach its account, and
 * the clearance they add up to. Clearance is the set of labels the request
 * may read: `public`, every label a `read` grant names, and every label
 * those read (the pairs in label_reads, followed to the end). It is put on
 * the request's async context (currentClearance in llm/usage-context.ts) so
 * that what holds reads to a clearance can pick it up without a
 * parameter. The database does: where a deployment has more than one
 * label, a request's queries run on a connection that reads those labels
 * and no others (db/clearance.ts).
 *
 * A member is an account that holds at least one live grant. An account
 * that has signed in and holds none is not a member, and is served nothing
 * but who it is.
 */
import { loadConfig } from "./config.js";
import { memberLabels } from "./labels.js";

export const PERMISSIONS = [
  "direct",
  "consent",
  "fund",
  "read",
  "read_sources",
  "administer",
  "clear_providers",
  "support",
  "operate",
] as const;

export type PermissionName = (typeof PERMISSIONS)[number];

export function isPermissionName(value: unknown): value is PermissionName {
  return typeof value === "string" && (PERMISSIONS as readonly string[]).includes(value);
}

/** What a grant of the permission is held at or for. */
export type PermissionScope = "none" | "label" | "party";

interface PermissionDefinition {
  scope: PermissionScope;
  /**
   * The permission as a phrase that completes "the permission to ...":
   * used in refusals, and in what an agent is told when its user lacks it.
   */
  phrase: string;
  /** What holding it lets a person do, as one sentence for whoever grants it. */
  covers: string;
  /** What it never lets anyone do. */
  never: string;
}

/**
 * Each permission in words. `covers` states what the permission guards in
 * the code as it stands, and grows as the acts it is meant for are built.
 */
export const PERMISSION_DEFINITIONS: Record<PermissionName, PermissionDefinition> = {
  direct: {
    scope: "none",
    phrase: "direct the graph",
    covers:
      "Open a mandate and shape it with its Grantmaker, approve its plan, ask a mandate's " +
      "Correspondent for an update, add sources, among them sets of files they upload, state the organization's own view on a node, " +
      "release a node's page to readers " +
      "who do not read its label, end a standing release, hold a page that has not been released, send the pages " +
      "a release outside has released to the public graph, and write the words a node is proposed there in. " +
      "Adopt a request from the public graph, and leave a mandate or a node out of keeping public versions current. " +
      "Unless the deployment names another permission for it: act on the public graph in the organization's name, which is to " +
      "say there that the graph is taking a request up, open and fund public mandates with public owls, pay for a public node's " +
      "assessment, and set whether public versions are kept current.",
    never: "Edit an assessment or a run's log.",
  },
  consent: {
    scope: "party",
    phrase: "consent for one party",
    covers:
      "Act at a gate on what rests on one party's material: consent, approve, remove a passage from, hold or delay " +
      "each part of a page or other item going to readers who do not read its label, set the gate for that " +
      "party's material, and consent to the words a node is proposed " +
      "to the public graph in. For the organization's own material: send an agent's report, as redacted, to Minerval's " +
      "maintainers. It is granted for that party alone.",
    never: "Edit what the agents wrote, or consent for another party.",
  },
  fund: {
    scope: "none",
    phrase: "fund work",
    covers:
      "Put owls behind work: fund a drafted mandate, add to a mandate or a funded job, back a " +
      "mandate, and order or fund work on a node or a request.",
    never: "Decide what the work concludes. A Grantmaker can decline a mandate.",
  },
  read: {
    scope: "label",
    phrase: "read at a label",
    covers: "Read what the agents wrote at one label and at the labels that label reads.",
    never: "Change anything the agents wrote.",
  },
  read_sources: {
    scope: "label",
    phrase: "open raw sources at a label",
    covers:
      "Open the sources themselves at one label, and not only what the agents wrote from them.",
    never: "Change a source. A later edit is a new source.",
  },
  administer: {
    scope: "none",
    phrase: "administer the deployment",
    covers:
      "Grant and remove permissions, define labels and which label reads which, add parties, " +
      "say whose material a source is, save the redaction policy of a boundary, sign the statement that " +
      "registers the deployment's key to an account on the public graph, connect the deployment to an " +
      "organization's systems and pick which of their tools agents are offered, and register a directory on " +
      "the deployment's disk as a set of files. Set up the deployment's General and Governance " +
      "mandates, and create owls where the deployment creates its own. Read the usage reports " +
      "the deployment makes to the public graph, and send them.",
    never:
      "Act under a permission they have not also been granted, or change who may do what " +
      "without a log entry.",
  },
  clear_providers: {
    scope: "none",
    phrase: "clear model providers and outside services for a label",
    covers:
      "Choose, for each label besides public, which model providers and outside services may be sent the text " +
      "of work at it, on the labels page, where the deployment's settings do not fix that. Nothing is cleared " +
      "for a label until a holder of this permission clears it, and each change is logged.",
    never:
      "Read at a label they have not been granted, or clear a provider where the deployment's settings " +
      "(PROVIDER_LABELS) fix the clearance.",
  },
  support: {
    scope: "none",
    phrase: "support accounts",
    covers:
      "Find an account and read its owls, purchases, paid work, keys and tokens, contributions and organizations; answer its " +
      "requests for help. Return owls against an entry on its ledger, release a stuck job's escrow, credit a purchase Stripe " +
      "says was paid, revoke a key or token, and hold an account's spending. Each act takes a reason, is logged, and is " +
      "shown to the account. Granted on the public graph only with the operator key.",
    never:
      "Change a node's status, an assessment, a contribution's decision or an appeal's outcome; return more owls than the " +
      "ceilings allow, or any not against a debit on the account's ledger; read what a person wrote unless they shared it " +
      "in a request for help that is still open.",
  },
  operate: {
    scope: "none",
    phrase: "operate the deployment's support and reports",
    covers:
      "Read and triage the reports agents and callers raise about the machinery, including those that are never filed as " +
      "a public issue; grant and remove the permission to support accounts; read every supporter's acts and the operator " +
      "key's corrections. Granted on the public graph only with the operator key.",
    never:
      "Grant itself or any permission but support; correct a balance above the supporters' ceilings, which takes the " +
      "operator key; change a node, an assessment or a decision.",
  },
};

/**
 * The permissions that bind on the public graph too. Every other permission
 * binds only where READS=members; support is how the public graph's
 * operators help its users, and operate is how they oversee that support
 * and read what is reported about the machinery, so a grant of either is
 * checked in both modes (server/require-permission.ts). On the public graph
 * only the operator key grants operate; support is granted with the key or
 * by a holder of operate (docs/operating.md).
 */
export const BINDS_IN_BOTH_MODES: readonly PermissionName[] = ["support", "operate"];

export function bindsInBothModes(permission: PermissionName): boolean {
  return BINDS_IN_BOTH_MODES.includes(permission);
}

/** One live grant that reaches an account, directly or through a group or an email domain. */
export interface HeldGrant {
  permission: PermissionName;
  /** The label a reading permission is held at; null for the others. */
  label: string | null;
  /** The party a grant of consent is held for; null for the others. */
  partyId: string | null;
  /** The group the grant was made to, when it reaches the account that way. */
  group: string | null;
  /** The email domain the grant was made to, when it reaches the account that way. */
  emailDomain: string | null;
}

/** What a request may do and read, resolved once when it arrives. */
export interface Standing {
  /** Holds at least one live grant the deployment's administrators made. */
  member: boolean;
  /**
   * The live grants, and with them what the account reads in private
   * graphs with no grant (services/private-graph-service.ts): its own
   * graph's labels, and the base label of each organization's graph it is
   * a member of.
   */
  grants: readonly HeldGrant[];
  /** The private graphs the account belongs to, and whether it administers each. */
  graphs?: readonly { id: string; administers: boolean }[];
  /**
   * The labels the request may read: `public`, each label a `read` grant
   * names, and every label those read. Sorted.
   */
  clearance: readonly string[];
  /**
   * The labels whose sources the request may open raw: `public`, and each
   * label a `read_sources` grant names. A grant is for its own label and is
   * not followed through label_reads, so opening the sources of a second
   * label is always a second grant. Sorted.
   */
  rawSourceLabels: readonly string[];
  /** The groups the account's latest sign-in carried, while that sign-in still vouches for them. */
  groups: readonly string[];
  /** The verified email domain the account's latest sign-in carried, while that sign-in still vouches for it. */
  emailDomain: string | null;
}

/**
 * The standing of a request on the public graph, and of any request no
 * standing was resolved for: no grants, and to read what every account
 * here reads with none (memberLabels in src/labels.ts: `public`, and on a
 * members-only deployment that has been split what was published and the
 * members' own label). A missing standing is never read as a wide one. The
 * two lists are read when asked for, since which labels those are is the
 * deployment's data.
 */
export const PUBLIC_STANDING: Standing = Object.freeze({
  member: false,
  grants: Object.freeze([]),
  get clearance(): readonly string[] {
    return memberLabels();
  },
  get rawSourceLabels(): readonly string[] {
    return memberLabels();
  },
  groups: Object.freeze([]),
  emailDomain: null,
});

/** The standing a request carries, or the public one when none was resolved. */
export function standingOf(auth: { standing?: Standing } | null | undefined): Standing {
  return auth?.standing ?? PUBLIC_STANDING;
}

/**
 * Whether a standing holds a permission. With `scope`, the grant must be at
 * that label or for that party; without, any grant of the permission counts.
 */
export function holdsPermission(
  standing: Standing,
  permission: PermissionName,
  scope?: { label?: string; partyId?: string }
): boolean {
  return standing.grants.some(
    (g) =>
      g.permission === permission &&
      (scope?.label === undefined || g.label === scope.label) &&
      (scope?.partyId === undefined || g.partyId === scope.partyId)
  );
}

/** The permissions a standing holds, each once, in the list's order. */
export function heldPermissions(standing: Standing): PermissionName[] {
  return PERMISSIONS.filter((p) => standing.grants.some((g) => g.permission === p));
}

/** The part of the config the setting lives in. */
export interface ReadsConfig {
  reads?: "open" | "members";
}

/**
 * Whether this deployment is members-only. A config without the setting (a
 * test's partial config) is open, as a deployment that sets nothing is.
 */
export function membersOnly(config: ReadsConfig = loadConfig()): boolean {
  return config?.reads === "members";
}

/** What a refusal says where any one of several permissions would do. */
export function anyPermissionRefusal(permissions: readonly PermissionName[]): string {
  const phrases = permissions.map((p) => `the permission to ${PERMISSION_DEFINITIONS[p].phrase}`);
  const listed = phrases.length <= 1 ? (phrases[0] ?? "") : `${phrases.slice(0, -1).join(", ")} or ${phrases[phrases.length - 1]!}`;
  return `This needs ${listed}, and this account holds ${phrases.length === 2 ? "neither" : "none of them"}. An administrator of this deployment grants them.`;
}

/** What a refusal for a missing permission says. */
export function permissionRefusal(permission: PermissionName): string {
  if (permission === "support" && !membersOnly()) {
    return (
      "This needs the permission to support accounts, which this account does not hold. " +
      "On the public graph it is granted with the operator key, or by whoever the operator lets oversee support."
    );
  }
  if (permission === "operate" && !membersOnly()) {
    return (
      `This needs the permission to ${PERMISSION_DEFINITIONS.operate.phrase}, which this account does not hold. ` +
      "On the public graph it is granted only with the operator key."
    );
  }
  return (
    `This needs the permission to ${PERMISSION_DEFINITIONS[permission].phrase}, which this ` +
    `account does not hold. An administrator of this deployment grants it.`
  );
}
