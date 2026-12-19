/**
 * The preflight's checks of what a private deployment adds to public
 * Minerval's settings (src/preflight.ts runs them with the rest;
 * docs/deployment.md lists them): the key and hosting a shown page is
 * signed under, the public graph the deployment acts on, owls it creates
 * and the prices it states, the usage report, the General mandate at each
 * label, connections, file sets, the sandbox, who may act outside, and how
 * the database is reached.
 *
 * They are written as the others are: plain functions of facts gathered
 * first, each answering pass, fail, to do or not applicable with a sentence for
 * whoever is installing. A setting a deployment has not used is not
 * applicable, never a failure: nothing here asks a deployment to turn
 * something on.
 *
 * Three things differ from the checks beside them, each for its reason.
 *
 *  - Some facts are counted over every label (gatherDeploymentFacts): how
 *    many pages are shown outside, whether a General mandate is set up at
 *    each label that holds material, how many connections name a credential
 *    that is not set. The preflight is read by whoever holds the operator
 *    key and by administrators, neither of whom reads every label, and the
 *    question is about the whole deployment. So it is read under system
 *    clearance and reduced, before it leaves this module, to counts and the
 *    names of labels. No row's text is read.
 *  - The sandbox is asked. No other check calls anything, but the sandbox
 *    is the deployment's own service, on a network of its own, and what
 *    matters about it (that a command cannot reach out, that the sets
 *    cannot be written) is true or false of the running container and of
 *    nothing in the configuration.
 *  - Connections are not asked. A connection's server is the organization's
 *    own system, a check of it calls out and can withdraw a tool it finds
 *    changed, and that belongs to the administrators' own check
 *    (checkConnections, services/connection-service.ts). Here only what the
 *    environment holds is looked at: whether the variable a connection
 *    names is set, and whether the key that sealed a credential given on a
 *    connection's page is (by the key's id; nothing is opened).
 */
import { readConnection } from "./services/public-graph-client.js";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { grantsSetBySettings, settingsThatDisagree, type Config } from "./config.js";
import { rawQuery } from "./db/client.js";
import { withSystemClearance } from "./db/clearance.js";
import { baseLabel, byLayerThenName, isWorkableLabel } from "./labels.js";
import { unpricedConfiguredModels } from "./llm/pricing.js";
import { CREDENTIAL_KEY_ENV, credentialKeys, keyIsHere } from "./services/connection-credential.js";
import { checkSandbox, type SandboxCheck } from "./services/sandbox-client.js";

export type DeploymentOutcome = { status: "pass" | "fail" | "to_do" | "not_applicable"; message: string };

/** What a path a setting names is, as this process finds it. */
export interface PathFacts {
  exists: boolean;
  directory: boolean;
  readable: boolean;
  writable: boolean;
}

/** What the deployment's own tables say, over every label, as counts and label names. */
export interface DeploymentTables {
  /** Standing or single releases to readers outside that have not ended. */
  releasesOutside: number;
  /** Whether the deployment has made its own signing key (publish_signing_key), for where the machine sets none. */
  madeSigningKey?: boolean;
  /** Whether a party is marked as the organization itself. */
  ownOrganization: boolean;
  /** Live grants of the permission PUBLIC_ACTS_BY names, to accounts and groups. */
  publicActsHolders: number;
  /** The role the tables' owner connects as, and whether it is a superuser. */
  owner: { role: string; superuser: boolean };
  /**
   * For each label: whether it holds nodes or judgments of the deployment's
   * own (what upkeep is paid for), whether it holds anything at all yet
   * (`held`: a source, a node or a mandate), and whether a General mandate
   * is set up there.
   */
  labels: Array<{ label: string; material: boolean; held: boolean; general: boolean }>;
  /**
   * For each label with a connection that is on: how many, how many name a
   * credential variable that is not set, and how many keep a credential
   * given on their page that no key set now opens.
   */
  connections: Array<{ label: string; on: number; credentialUnset: number; storedWithoutKey?: number }>;
  /** File sets that are on. */
  fileSets: number;
}

export interface DeploymentFacts {
  /** Null when the tables could not be read; `tablesError` then says why. */
  tables: DeploymentTables | null;
  tablesError: string | null;
  /** The sandbox as it answers now; null where the deployment names none. */
  sandbox: SandboxCheck | null;
  /** The paths the settings name, by setting; absent where the setting is empty. */
  paths: Partial<Record<"FILE_SET_STORE_DIR" | "FILE_SET_DIRECTORY_ROOT" | "USAGE_REPORT_DIR" | "DATABASE_CA_FILE", PathFacts>>;
  /** Whether DATABASE_CA_FILE holds a certificate; null where it is not set or cannot be read. */
  caFileIsCertificate: boolean | null;
  /** The free grants the deployment's own settings ask for, in owls. */
  grantsSet: { signup: number; monthly: number };
  /** What is wrong with the key credentials given on a connection's page are sealed with, as set; null when nothing is. */
  credentialKeyProblem?: string | null;
  /**
   * This deployment's connection to minerval.ai (docs/organizations.md,
   * "Connecting"): its state, address, organization and grants. Absent or
   * null where it has none.
   */
  connection?: { state: string; apiUrl: string; organizationName: string | null; grants: string[]; hosting?: string | null } | null;
}

export interface DeploymentCheckFacts {
  config: Config;
  holdsPrivate: boolean | null;
  database: { reachable: boolean; error?: string };
  deployment: DeploymentFacts;
}

const pass = (message: string): DeploymentOutcome => ({ status: "pass", message });
const fail = (message: string): DeploymentOutcome => ({ status: "fail", message });
const notApplicable = (message: string): DeploymentOutcome => ({ status: "not_applicable", message });
const toDo = (message: string): DeploymentOutcome => ({ status: "to_do", message });

const members = (config: Config) => config.reads === "members";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const quoted = (labels: readonly string[]) => labels.map((l) => `"${l}"`).join(", ");

const NOT_MEMBERS = "This deployment is open to anyone to read (READS=open), where this setting is not used.";
const tablesUnread = (facts: DeploymentCheckFacts) =>
  `This could not be checked: the deployment's tables could not be read (${facts.deployment.tablesError ?? "no reason given"}).`;

/** Whether `pem` is an Ed25519 private key. Never returns or logs the key. */
export function isEd25519PrivateKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}

function httpsUrl(text: string): boolean {
  try {
    return new URL(text).protocol === "https:";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Releasing pages outside, and the public graph
// ---------------------------------------------------------------------------

const HOSTINGS = "own_machines, minerval or third_party";

function checkPublishing(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  const tables = facts.deployment.tables;
  const key = config.publishSigningKey.trim();
  const made = tables?.madeSigningKey === true;
  const connection = facts.deployment.connection;
  // Where it runs: the operator's setting, or the answer given in the app when it was connected to minerval.ai.
  const hosting = config.minervalHostingToken ? "minerval" : config.deploymentHosting || connection?.hosting || "";
  const publishes = connection?.state === "connected" && connection.grants.includes("publish");
  const shown = tables?.releasesOutside ?? 0;
  if (!(config.publishedPageMaxBytes > 0)) {
    return fail(`PUBLISHED_PAGE_MAX_BYTES is ${config.publishedPageMaxBytes}; it is the largest package built or admitted, in bytes, and must be above zero.`);
  }
  if (!key && !made && !hosting && !publishes && shown === 0) {
    if (!tables) return fail(tablesUnread(facts));
    return notApplicable("No page is released outside this deployment and no signing key or hosting is set, so nothing is signed.");
  }
  if (!key && !made) {
    if (!tables) return fail(tablesUnread(facts));
    const makes =
      "The deployment makes its own signing key when an administrator registers it as a publisher on the public graph, on the Public graph page; " +
      "whoever runs the machine can instead set PUBLISH_SIGNING_KEY, an Ed25519 private key in PEM form, which is then the one.";
    if (shown > 0) {
      return fail(`${plural(shown, "release")} to readers outside ${shown === 1 ? "is" : "are"} open and this deployment has no signing key, so no package of a released page can be built. ${makes}`);
    }
    return toDo(`This deployment has no signing key yet, so it cannot publish a page outside. ${makes}`);
  }
  if (key && !isEd25519PrivateKey(key)) {
    return fail("PUBLISH_SIGNING_KEY is set but is not an Ed25519 private key in PEM form, so no package can be signed with it.");
  }
  const previous = config.publishSigningKeyPrevious?.trim();
  if (previous && !isEd25519PrivateKey(previous)) {
    return fail(
      "PUBLISH_SIGNING_KEY_PREVIOUS is set but is not an Ed25519 private key in PEM form, so it cannot sign that the key now continues its record."
    );
  }
  const whose = key ? "the Ed25519 key the machine sets (PUBLISH_SIGNING_KEY)" : "the Ed25519 key the deployment made for itself";
  if (!hosting) {
    return fail(
      `Packages would be signed with ${whose}, but nothing says where the deployment runs, so no package is built: every package states it. ` +
        `An administrator answers it when connecting to minerval.ai; else set publishing.hosting (DEPLOYMENT_HOSTING) to ${HOSTINGS}.`
    );
  }
  return pass(
    `Packages of released pages are signed with ${whose} and state that it runs on ${hosting.replace(/_/g, " ")}.` +
      (shown > 0 ? ` ${plural(shown, "release")} to readers outside ${shown === 1 ? "is" : "are"} open.` : "")
  );
}

function checkPublicGraph({ config, deployment }: DeploymentCheckFacts): DeploymentOutcome {
  const url = config.publicGraphApiUrl.trim();
  const signs = config.publishSigningKey.trim().length > 0;
  const connection = deployment.connection ?? null;
  // The bearer keys a deployment reached the public graph with before it had a connection are read by nothing now (docs/organizations.md, phase 9).
  const retired = config.retiredKeysSet ?? [];
  const leftOver = retired.length
    ? ` ${retired.join(", ")} ${retired.length === 1 ? "is" : "are"} set and no longer read: remove ${retired.length === 1 ? "it" : "them"}.`
    : "";
  if (url && !httpsUrl(url)) {
    return fail(`public_graph.api_url is "${url}", which is not an https address; it is the public graph's API, "https://api.claimgraph.io".`);
  }
  if (connection?.state === "connected") {
    const at = url && url.replace(/\/+$/, "") !== connection.apiUrl ? ` public_graph.api_url (${url}) overrides the connection's address, ${connection.apiUrl}.` : "";
    return pass(
      `Connected to minerval.ai${connection.organizationName ? ` for ${connection.organizationName}` : ""}, holding ${connection.grants.length ? connection.grants.join(", ") : "no grant"}. ` +
        `Every request there is signed with this deployment's own key.${leftOver}${at}`
    );
  }
  if (retired.length) {
    return fail(
      `${retired.join(", ")} ${retired.length === 1 ? "is" : "are"} set, and no longer read: this deployment reaches minerval.ai only over a connection of its own now. ` +
        `An administrator connects it on the public graph's Overview, and an admin of the organization approves it there; then remove ${retired.length === 1 ? "the setting" : "the settings"}.`
    );
  }
  if (connection?.state === "waiting") {
    return toDo("A connection to minerval.ai waits for an admin of the organization to approve its code, shown on the public graph's Overview.");
  }
  if (connection?.state === "by_hand") {
    return pass("Connected to minerval.ai by hand: nothing is sent over the network, and what this deployment sends there leaves as files a person carries.");
  }
  if (!url) {
    return signs
      ? pass("This deployment is not connected to minerval.ai, so packages of released pages are carried as files and nothing is sent or done there from here.")
      : notApplicable("This deployment is not connected to minerval.ai, so it sends nothing there and does nothing there.");
  }
  return fail(
    "public_graph.api_url is set and this deployment is not connected to minerval.ai, so nothing can be sent or done on the public graph. An administrator connects it on the public graph's Overview."
  );
}

function checkOwnOrganization(facts: DeploymentCheckFacts): DeploymentOutcome {
  if (!members(facts.config)) return notApplicable(NOT_MEMBERS.replace("this setting is", "parties are"));
  const tables = facts.deployment.tables;
  if (!tables) return fail(tablesUnread(facts));
  if (tables.ownOrganization) return pass("A party is marked as the organization itself.");
  return fail(
    "No party is marked as the organization itself, so a request to release a page is refused: a page's parts are released once each party consents, and the organization's own material has nobody to consent for it. " +
      "It is made at the first administrator's sign-in; where that came before this version, an administrator adds the organization as a party and marks it (the labels and parties page)."
  );
}

function checkPublicActs(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  if (!members(config)) return notApplicable(NOT_MEMBERS);
  const tables = facts.deployment.tables;
  if (!tables) return fail(tablesUnread(facts));
  const who = `public_graph.acts_by is "${config.publicActsBy}": holders of that permission may act on the public graph in the organization's name`;
  if (tables.publicActsHolders > 0) {
    return pass(`${who}. ${plural(tables.publicActsHolders, "grant")} of it ${tables.publicActsHolders === 1 ? "is" : "are"} live.`);
  }
  return pass(`${who}, and nobody holds it now, so nobody can act on the public graph from here until an administrator grants it.`);
}

// ---------------------------------------------------------------------------
// Owls, prices and the usage report
// ---------------------------------------------------------------------------

function checkOwls(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  const disagree = settingsThatDisagree(config, facts.deployment.grantsSet);
  if (disagree) return fail(disagree);
  if (config.owls === "created") {
    return pass("This deployment creates its own owls: an administrator creates them, each act is logged, and nothing is sold.");
  }
  const stripe = config.stripeSecretKey.startsWith("sk_") || config.stripeSecretKey.startsWith("rk_");
  if (!members(config)) return pass(stripe ? "Owls are sold through Stripe." : "Owls are sold, and no Stripe key is set, so none can be bought.");
  if (stripe && config.paymentsEnabled !== "false") return pass("Owls are sold to this deployment's members through Stripe.");
  const granted = facts.deployment.grantsSet.signup > 0 || facts.deployment.grantsSet.monthly > 0;
  return fail(
    "Owls are sold here (pricing.owls is \"sold\") and payments are off, so " +
      (granted
        ? "the only owls an account gets are the grants this deployment sets, and a mandate cannot be given a budget beyond them. "
        : "no account can get an owl and no mandate can be given a budget, and no agent work runs without one. ") +
      'Set pricing.owls = "created" (OWLS=created) for the deployment to create its own, or configure payments.'
  );
}

function checkModelPrices({ config }: DeploymentCheckFacts): DeploymentOutcome {
  const stated = config.modelPrices.length;
  const said = stated > 0 ? `${plural(stated, "model price")} ${stated === 1 ? "is" : "are"} stated (pricing.model_prices).` : "No model price is stated; the price catalog prices every call.";
  if (config.owls !== "created") return pass(said);
  const unpriced = unpricedConfiguredModels(config);
  if (unpriced.length === 0) return pass(`${said} Every model a role is set to has a price.`);
  return fail(
    `This deployment creates its own owls, where a run on a model with no price is refused, and ${plural(unpriced.length, "configured model has", "configured models have")} none, so the roles set to it do no work until it has one: ` +
      `${unpriced.map((u) => `${u.setting} (${u.model})`).join(", ")}. State a price for each in pricing.model_prices (MODEL_PRICES), 0 for a model you count as free.`
  );
}

function checkUsageReport(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  if (!members(config)) return notApplicable("The public graph reports its usage to no one.");
  if (config.publicGraphPrice === "flat") {
    return notApplicable('public_graph.price is "flat": this deployment pays a flat price for the feed and reports no usage.');
  }
  if (!(config.usageReportIntervalSeconds > 0)) {
    return fail(`USAGE_REPORT_INTERVAL_SECONDS is ${config.usageReportIntervalSeconds}; it is how often reports are prepared and sent, in seconds, and must be above zero.`);
  }
  const from = config.usageReportFrom ? ` The first day reported is ${config.usageReportFrom}.` : "";
  if (config.usageReportUrl && config.usageReportDir) return fail(settingsThatDisagree(config, { signup: 0, monthly: 0 }) ?? "USAGE_REPORT_URL and USAGE_REPORT_DIR are both set. Set one of them.");
  if (config.usageReportDir) {
    const dir = facts.deployment.paths.USAGE_REPORT_DIR;
    if (!dir?.exists || !dir.directory) return fail(`usage_report.dir is "${config.usageReportDir}", which is not a directory this process can find, so no report can be written there.`);
    if (!dir.writable) return fail(`usage_report.dir is "${config.usageReportDir}", which this process cannot write to, so no report can be written there.`);
    return pass(`Usage is reported as files written to ${config.usageReportDir}, to be handed over: one total of owls spent for each day, and nothing about what the work was on.${from}`);
  }
  const connection = facts.deployment.connection ?? null;
  const connected = connection?.state === "connected";
  const signedReports = connected && connection!.grants.includes("report_usage");
  const where = config.usageReportUrl || (connected ? `${connection!.apiUrl}/usage-reports` : "");
  if (where) {
    if (connected && !signedReports) {
      return fail(
        `This deployment is connected to minerval.ai and does not hold report_usage, so reports are prepared and none can be sent. An admin of ${connection!.organizationName ?? "the organization"} grants it on minerval.ai.`
      );
    }
    if (!signedReports) {
      return fail("usage_report.url is set and this deployment is not connected to minerval.ai, so reports are prepared and none can be sent. Connect it, with report_usage.");
    }
    return pass(
      `Usage is reported privately to ${where}, for billing, signed with this deployment's own key: one total of owls spent for each day, and nothing about what the work was on.${from}`
    );
  }
  return pass(`Usage is metered and no destination is set (usage_report.url or usage_report.dir), so reports are prepared and kept until one is.${from}`);
}

// ---------------------------------------------------------------------------
// Attention at each label
// ---------------------------------------------------------------------------

function checkStandingMandates(facts: DeploymentCheckFacts): DeploymentOutcome {
  if (!members(facts.config)) return notApplicable("The public graph's General mandate is set up by its seed script, not here.");
  const tables = facts.deployment.tables;
  if (!tables) return fail(tablesUnread(facts));
  const holding = tables.labels.filter((l) => l.material);
  const without = holding.filter((l) => !l.general).map((l) => l.label);
  const withOne = tables.labels.filter((l) => l.general).map((l) => l.label);
  if (without.length > 0) {
    return fail(
      `Nodes or judgments are held at ${quoted(without)} and no General mandate is set up there, so nobody pays for their upkeep or their audits: a mandate's work runs at its label. An administrator who reads the label sets one up (the owls page). A label that holds only work asked for from below needs none: that work is paid for by whoever asked.`
    );
  }
  if (withOne.length === 0) {
    return fail("No General mandate is set up, so upkeep and audits have no mandate to pay for them. An administrator sets one up (the owls page).");
  }
  const setUp = `A General mandate is set up at ${quoted(withOne)}${holding.length > 0 ? ", which is every label that holds nodes or judgments of this deployment's own" : ""}.`;
  // Lenient as above: a label with no General mandate fails only once it
  // holds nodes or judgments, since one that holds only work asked for from
  // below needs none. But a label that holds nothing yet is the moment its
  // administrator is deciding about it, so it is listed as to do, not
  // passed over in silence. A label that holds something and no material
  // is the lenient case itself, and passes.
  const empty = tables.labels.filter((l) => !l.general && !l.held).map((l) => l.label);
  if (empty.length > 0) {
    return toDo(
      `${setUp} None is set up at ${quoted(empty)}, which ${empty.length === 1 ? "holds" : "hold"} nothing yet. Upkeep and audits at a label are paid by a General mandate at that label, since a mandate's work runs at its label, and this check fails once nodes or judgments are held at a label with none. An administrator who reads the label sets one up (the owls page). None is needed at a label that will hold only work someone asks for and pays for.`
    );
  }
  return pass(setUp);
}

// ---------------------------------------------------------------------------
// Where agents connect over MCP
// ---------------------------------------------------------------------------

/** Public Minerval's own API, which a copied example config names. */
const PUBLIC_MINERVAL_API = "https://api.claimgraph.io";

/**
 * Whether a host can only be reached from this machine or its own network:
 * a loopback or private address, or a name with no dot (a container's name,
 * such as "api"). The web app's connect page uses the same rule
 * (web/lib/mcp-address.ts, hostIsLocal); a test holds the two together.
 */
export function hostIsLocal(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.includes(":")) return host === "::1" || /^(fc|fd|fe80:)/.test(host);
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return !host.includes(".");
}

const MCP_FIX =
  " Set hosting.api_base_url (PUBLIC_API_BASE_URL) to the HTTPS address the API is reached at from the internet, " +
  "behind a reverse proxy, and restart the API; members then connect at that address followed by /mcp. " +
  "The web app's own address does not serve: it refuses anyone not signed in, and a client registering itself is not.";

/**
 * Hosted MCP clients (Claude.ai, Cowork) connect from their provider's
 * servers, and learn where to register and sign in from the discovery
 * documents, which name api_base_url as the issuer (routes/oauth.ts). An
 * address only this network reaches makes every such client fail at
 * registration, with nothing on the deployment's side to say why.
 *
 * Not blocking: agents' work does not wait on it, and clients on the
 * deployment's own network still connect.
 */
function checkMcpAddress({ config }: DeploymentCheckFacts): DeploymentOutcome {
  if (!members(config)) return notApplicable(NOT_MEMBERS.replace("this setting is", "this check is"));
  const base = config.publicApiBaseUrl.trim().replace(/\/$/, "");
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return fail(`hosting.api_base_url is "${base}", which is not an address, so no MCP client can sign in.${MCP_FIX}`);
  }
  if (url.origin === PUBLIC_MINERVAL_API) {
    return fail(
      `hosting.api_base_url is ${url.origin}, public Minerval's API (copied from the example config?), so MCP clients are sent there to sign in, not here.${MCP_FIX}`
    );
  }
  if (hostIsLocal(url.hostname)) {
    return fail(
      `hosting.api_base_url is ${url.origin}, which only this machine or network can reach, so Claude.ai and other hosted MCP clients cannot register or sign in.${MCP_FIX}`
    );
  }
  if (url.protocol !== "https:") {
    return fail(`hosting.api_base_url is ${url.origin}, which is not HTTPS, and hosted MCP clients connect only over HTTPS.${MCP_FIX}`);
  }
  return pass(
    `MCP clients connect at ${base}/mcp. Hosted ones, such as Claude.ai, reach it from the internet, so it must answer there; this check calls no address.`
  );
}

// ---------------------------------------------------------------------------
// Connections, file sets and the sandbox
// ---------------------------------------------------------------------------

function checkConnections(facts: DeploymentCheckFacts): DeploymentOutcome {
  if (!members(facts.config)) return notApplicable(NOT_MEMBERS.replace("this setting is", "connections are"));
  const tables = facts.deployment.tables;
  if (!tables) return fail(tablesUnread(facts));
  // A key that is set and is not one is wrong whether or not anything uses
  // it yet: a credential given on a page would be refused.
  const keyProblem = facts.deployment.credentialKeyProblem ?? null;
  if (keyProblem) return fail(keyProblem);
  const on = tables.connections.reduce((n, c) => n + c.on, 0);
  if (on === 0) return notApplicable("No connection is on.");
  const unset = tables.connections.filter((c) => c.credentialUnset > 0);
  const withoutKey = tables.connections.filter((c) => (c.storedWithoutKey ?? 0) > 0);
  const note = " Whether each server answers, and which of its tools are offered, is on the connections page; this check calls no server.";
  if (unset.length === 0 && withoutKey.length === 0) {
    return pass(`${plural(on, "connection is", "connections are")} on, and every credential they take can be sent.${note}`);
  }
  const problems = [
    ...(unset.length > 0
      ? [
          `${unset.map((c) => `${c.credentialUnset} at "${c.label}"`).join(", ")} name a credential variable (CONNECTION_...) that is not set in the environment`,
        ]
      : []),
    ...(withoutKey.length > 0
      ? [
          `${withoutKey.map((c) => `${c.storedWithoutKey} at "${c.label}"`).join(", ")} keep a credential given on their page that no key set here opens (${CREDENTIAL_KEY_ENV}, or the previous keys)`,
        ]
      : []),
  ];
  return fail(
    `${plural(on, "connection is", "connections are")} on, and ${problems.join("; and ")}, so their calls would go without a credential.${note}`
  );
}

function checkFileSets(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  if (!(config.fileSetUploadMaxBytes >= 1)) {
    return fail(`FILE_SET_UPLOAD_MAX_BYTES is ${config.fileSetUploadMaxBytes}; it is the most an uploaded set may hold, in bytes, and must be a whole number above zero.`);
  }
  const store = config.fileSetStoreDir.trim();
  const root = config.fileSetDirectoryRoot.trim();
  if (!store && !root) return notApplicable("Neither file_sets.store_dir nor file_sets.directory_root is set, so no set of files can be added.");
  const said: string[] = [];
  if (store) {
    const at = facts.deployment.paths.FILE_SET_STORE_DIR;
    if (!at?.exists || !at.directory) return fail(`file_sets.store_dir is "${store}", which is not a directory this process can find, so an uploaded set has nowhere to be kept.`);
    if (!at.writable) return fail(`file_sets.store_dir is "${store}", which this process cannot write to, so an uploaded set cannot be kept.`);
    said.push(`Uploaded sets are kept in ${store}.`);
  } else {
    said.push("file_sets.store_dir is not set, so sets cannot be uploaded.");
  }
  if (root) {
    const at = facts.deployment.paths.FILE_SET_DIRECTORY_ROOT;
    if (!at?.exists || !at.directory) return fail(`file_sets.directory_root is "${root}", which is not a directory this process can find, so no directory can be registered from it.`);
    if (!at.readable) return fail(`file_sets.directory_root is "${root}", which this process cannot read, so no directory can be registered from it.`);
    said.push(
      `Directories are registered from ${root}. That directory carries no label of its own: the administrator who registers a directory under it says which label its files get.`
    );
  }
  return pass(said.join(" "));
}

function checkSandboxService(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  if (!(config.sandboxHourCostMicroUsd >= 0)) {
    return fail(`sandbox.hour_cost_micro_usd is ${config.sandboxHourCostMicroUsd}; it is what an hour of sandbox time is charged to a run, and cannot be below zero.`);
  }
  const sandbox = facts.deployment.sandbox;
  const sets = facts.deployment.tables?.fileSets ?? 0;
  if (!config.sandboxUrl.trim()) {
    if (config.sandboxToken.trim()) return fail("SANDBOX_TOKEN is set but sandbox.url (SANDBOX_URL) is not, so there is no sandbox to use it with.");
    return sets > 0
      ? pass(`No sandbox is configured (sandbox.url), so the ${plural(sets, "file set")} this deployment holds cannot be explored by agents. Everything else works.`)
      : notApplicable("No sandbox is configured (sandbox.url), and no file set is held.");
  }
  if (!config.sandboxToken.trim()) {
    return fail("sandbox.url is set and SANDBOX_TOKEN is not, so the sandbox would refuse every request. Set the token in the environment, the same one the sandbox service is given; it is a secret.");
  }
  if (!sandbox || !sandbox.answers) {
    return fail(`The sandbox at ${config.sandboxUrl} does not answer${sandbox?.failure ? ` (${sandbox.failure.message})` : ""}, so no agent can run a command over a file set.`);
  }
  const charged =
    config.sandboxHourCostMicroUsd === 0
      ? "Sandbox time is not charged to a run, and each run is told so."
      : `An hour of sandbox time is charged to a run at ${config.sandboxHourCostMicroUsd / 1_000_000} USD.`;
  return pass(
    `The sandbox answers${sandbox.version ? `, version ${sandbox.version}` : ""}${sandbox.image ? `, image ${sandbox.image}` : ""}. ${charged}`
  );
}

function checkSandboxConfinement(facts: DeploymentCheckFacts): DeploymentOutcome {
  const sandbox = facts.deployment.sandbox;
  if (!facts.config.sandboxUrl.trim()) return notApplicable("No sandbox is configured, so no command is run over a file set.");
  if (!sandbox || !sandbox.answers) return notApplicable("The sandbox does not answer (see the sandbox check), so its own checks could not be run and no command runs in it.");
  const failed = sandbox.checks.filter((c) => !c.ok);
  if (sandbox.checks.length === 0) {
    return fail(`The sandbox answered but its own checks could not be run${sandbox.failure ? ` (${sandbox.failure.message})` : ""}, so it is not known whether a command in it is confined.`);
  }
  if (failed.length === 0) {
    return pass(`The sandbox's own checks pass (${sandbox.checks.map((c) => c.check).join(", ")}): a command is held to its run's file sets, the sets cannot be written, and nothing in it reaches a network.`);
  }
  return fail(
    `The sandbox's own checks fail: ${failed.map((c) => `${c.check} (${c.detail})`).join("; ")}. ` +
      "That the files never leave rests on these, so agent work is held where the deployment holds private material until they pass (sandbox/README.md says what each needs)."
  );
}

// ---------------------------------------------------------------------------
// The database's connection and its owner
// ---------------------------------------------------------------------------

function isRdsHost(host: string): boolean {
  return /\.rds\.amazonaws\.com(\.cn)?$/i.test(host.trim());
}

function checkDatabaseTls(facts: DeploymentCheckFacts): DeploymentOutcome {
  const { config } = facts;
  if (config.databaseTls === "off") {
    return pass(
      "database.tls is \"off\": connections to the database are not encrypted. That is right only where the database is on a network of the deployment's own that nothing else can reach."
    );
  }
  if (config.databaseCaFile) {
    const at = facts.deployment.paths.DATABASE_CA_FILE;
    if (!at?.exists || !at.readable) return fail(`database.ca_file is "${config.databaseCaFile}", which this process cannot read, so the database's certificate cannot be checked against it.`);
    if (facts.deployment.caFileIsCertificate === false) return fail(`database.ca_file is "${config.databaseCaFile}", which does not hold a certificate in PEM form.`);
    return pass(`The database's certificate is checked against the authority in ${config.databaseCaFile}.`);
  }
  if (config.env !== "production") return pass("Outside production the database is reached without TLS unless database.ca_file names an authority.");
  if (isRdsHost(config.dbHost ?? "")) return pass("The database's certificate is checked against the RDS authorities that ship with the code.");
  const which =
    'give database.ca_file (DATABASE_CA_FILE) the path of the authority its certificate is signed by, or, where the database is on a network of the deployment\'s own, set database.tls = "off" (DATABASE_TLS=off)';
  if (!facts.database.reachable) {
    return fail(`The database is not on RDS and neither database.ca_file nor database.tls is set, so its certificate is checked against the RDS authorities and the connection fails: ${which}.`);
  }
  return pass(`The database is reached with its certificate checked against the authorities that ship with the code. For a database that is not on RDS, ${which}.`);
}

function checkDatabaseOwner(facts: DeploymentCheckFacts): DeploymentOutcome {
  const tables = facts.deployment.tables;
  if (facts.holdsPrivate === false) return notApplicable("Where public is the only label no read is held, so it does not matter which role owns the tables.");
  if (!tables) return fail(tablesUnread(facts));
  if (!tables.owner.superuser) {
    return pass(`The role the tables' owner connects as (${tables.owner.role}) is not a superuser. Reads are held on another role's connections, which it does not bypass.`);
  }
  return fail(
    `The role in DATABASE_URL (${tables.owner.role}) is a superuser. Reads are held by row-level security, which a superuser's connections pass, and that role should be the tables' owner and nothing more: make an owner role that may create roles and is not a superuser (deploy/postgres/10-owner.sh does this for the packaged database).`
  );
}

/** The labels that set their own fetches (LABEL_POSTURE), as a sentence for the check; "" when none does. */
function fetchesByLabel(config: DeploymentCheckFacts["config"]): string {
  const own = Object.entries(config.labelPosture ?? {}).filter(([, p]) => p.fetches && p.fetches !== config.privateRunFetches);
  if (own.length === 0) return "";
  return ` Set for a label of its own (label_posture): ${own.map(([label, p]) => `"${label}" is "${p.fetches}"`).join(", ")}.`;
}

function checkPrivateRunFetches(facts: DeploymentCheckFacts): DeploymentOutcome {
  if (facts.holdsPrivate === false) {
    return notApplicable("Public is the only label, so no run reads private material and this setting is not used.");
  }
  const byLabel = fetchesByLabel(facts.config);
  if (facts.config.privateRunFetches === "given") {
    return pass(
      'private_runs.fetches is "given": a run that reads a private label can fetch only an address the deployment was given from outside ' +
        "(a search result, an address in a page it read, a recorded source, a resolved identifier). That guards against text a run read " +
        "telling it to fetch an address with private material written into it. It narrows that way out and does not close it: a search " +
        "query is still text sent out. It costs research: a run cannot write the address for something it knows of, or reach the next " +
        "page of results by editing one. Each such run is told this in its brief." +
        byLabel
    );
  }
  return pass(
    'private_runs.fetches is "any", the starting value: a run that reads a private label fetches any address, as a run on the public ' +
      'graph does. Text such a run reads could tell it to fetch an address with private material written into it; setting it to "given" ' +
      "(PRIVATE_RUN_FETCHES=given) holds those runs to addresses the deployment was given, at a cost to their research." +
      byLabel
  );
}

/** The checks, in the order they are reported, after the ones every deployment has. */
export const DEPLOYMENT_CHECKS: ReadonlyArray<{
  name: string;
  blocking: boolean;
  run: (facts: DeploymentCheckFacts) => DeploymentOutcome;
}> = [
  { name: "database_tls", blocking: false, run: checkDatabaseTls },
  { name: "database_owner", blocking: false, run: checkDatabaseOwner },
  { name: "owls", blocking: false, run: checkOwls },
  // A run on a model with no price is refused where owls are created, and
  // what a run spent is what the usage report totals: held until every
  // configured model has a price.
  // Not blocking: a call on a model with no price is refused where it is
  // made (llm/providers getAdapter, pricing.assertModelPriced), so the roles
  // set to one fail and say why, and every other role still works.
  { name: "model_prices", blocking: false, run: checkModelPrices },
  { name: "usage_report", blocking: false, run: checkUsageReport },
  { name: "standing_mandates", blocking: false, run: checkStandingMandates },
  { name: "own_organization", blocking: false, run: checkOwnOrganization },
  { name: "publishing", blocking: false, run: checkPublishing },
  { name: "public_graph", blocking: false, run: checkPublicGraph },
  { name: "public_acts", blocking: false, run: checkPublicActs },
  { name: "private_run_fetches", blocking: false, run: checkPrivateRunFetches },
  { name: "mcp_address", blocking: false, run: checkMcpAddress },
  { name: "connections", blocking: false, run: checkConnections },
  { name: "file_sets", blocking: false, run: checkFileSets },
  { name: "sandbox", blocking: false, run: checkSandboxService },
  // That the files never leave rests on the sandbox's confinement.
  { name: "sandbox_confinement", blocking: true, run: checkSandboxConfinement },
];

// ---------------------------------------------------------------------------
// Gathering
// ---------------------------------------------------------------------------

function pathFacts(path: string): PathFacts {
  const can = (mode: number) => {
    try {
      accessSync(path, mode);
      return true;
    } catch {
      return false;
    }
  };
  let directory = false;
  let exists = false;
  try {
    directory = statSync(path).isDirectory();
    exists = true;
  } catch {
    // Left false: the path is not there, or cannot be looked at.
  }
  return { exists, directory, readable: exists && can(constants.R_OK), writable: exists && can(constants.W_OK) };
}

/** Why the deployment's tables are read past the labels (tests/unit/db/system-clearance.test.ts). */
export const DEPLOYMENT_TABLES_REASON =
  "The preflight asks about the whole deployment, whoever reads it: counts over every label of releases, mandates, connections and file sets.";

const GENERAL_SEED_KEY = "general-assessment";

async function readDeploymentTables(config: Config): Promise<DeploymentTables> {
  const [one] = await rawQuery<{
    releases_outside: number;
    own_organization: boolean;
    holders: number;
    role: string;
    superuser: boolean;
    file_sets: number;
    made_signing_key: boolean;
  }>(
    `SELECT (SELECT count(*) FROM releases WHERE to_outside AND ended_at IS NULL)::int AS releases_outside,
            EXISTS (SELECT 1 FROM parties WHERE is_own_organization) AS own_organization,
            (SELECT count(*) FROM permission_grants WHERE permission = $1 AND removed_at IS NULL)::int AS holders,
            current_user::text AS role,
            COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS superuser,
            (SELECT count(*) FROM file_sets WHERE enabled)::int AS file_sets,
            EXISTS (SELECT 1 FROM publish_signing_key) AS made_signing_key`,
    [config.publicActsBy]
  );
  const labelRows = await rawQuery<{ label: string; material: boolean; held: boolean; general: boolean }>(
    // What a General mandate pays for is upkeep: curation, audits and
    // fresh passes on nodes and judgments. So the question is whether the
    // label holds nodes or judgments of its own. A label that holds only
    // work asked for from below, and the documents that work kept, has
    // none: each piece of it was paid for by whoever asked.
    `SELECT l.name AS label,
            (EXISTS (SELECT 1 FROM claims c WHERE c.sensitivity_label = l.name AND c.origin = 'local')
             OR EXISTS (SELECT 1 FROM assessments v WHERE v.sensitivity_label = l.name)
             OR EXISTS (SELECT 1 FROM quantity_estimates v WHERE v.sensitivity_label = l.name)
             OR EXISTS (SELECT 1 FROM question_assessments v WHERE v.sensitivity_label = l.name)
             OR (l.name = $2 AND EXISTS (SELECT 1 FROM sources s WHERE s.sensitivity_label = l.name AND s.origin = 'local'))) AS material,
            -- Whether anything is in at the label yet: a source, a node or
            -- a mandate. A label that holds nothing is still being decided
            -- about, and its missing General mandate is a thing to do.
            (EXISTS (SELECT 1 FROM sources s WHERE s.sensitivity_label = l.name)
             OR EXISTS (SELECT 1 FROM claims c WHERE c.sensitivity_label = l.name)
             OR EXISTS (SELECT 1 FROM grants g WHERE g.sensitivity_label = l.name)) AS held,
            EXISTS (SELECT 1 FROM grants g
                     WHERE g.is_platform AND g.status = 'active' AND g.mandate->>'seed_key' = $1
                       AND g.sensitivity_label = l.name) AS general
       FROM labels l
      -- The deployment's own labels: a private graph's are its administrators' to set up.
      WHERE l.graph_id IS NULL`,
    [GENERAL_SEED_KEY, baseLabel()]
  );
  // Only the labels work is filed at. Once the bottom layers are split, the
  // two anyone reads are written by the mirror and the gate to outside, and
  // a General mandate cannot be set up at either, so neither wants one.
  const labels = labelRows.filter((l) => isWorkableLabel(l.label));
  // The key's id alone, never the sealed credential: whether it could be
  // opened is a question of which keys are set.
  const connections = await rawQuery<{ label: string; credential_env: string | null; credential_key_id: string | null }>(
    `SELECT sensitivity_label AS label, credential_env, credential_key_id FROM connections WHERE enabled`
  );
  const keys = credentialKeys();
  const byLabel = new Map<string, { on: number; credentialUnset: number; storedWithoutKey: number }>();
  for (const c of connections) {
    const at = byLabel.get(c.label) ?? { on: 0, credentialUnset: 0, storedWithoutKey: 0 };
    at.on += 1;
    if (c.credential_env && !process.env[c.credential_env]) at.credentialUnset += 1;
    if (c.credential_key_id && !keyIsHere(c.credential_key_id, keys)) at.storedWithoutKey += 1;
    byLabel.set(c.label, at);
  }
  const order = (a: { label: string }, b: { label: string }) => byLayerThenName(a.label, b.label);
  return {
    releasesOutside: one?.releases_outside ?? 0,
    madeSigningKey: one?.made_signing_key === true,
    ownOrganization: one?.own_organization === true,
    publicActsHolders: one?.holders ?? 0,
    owner: { role: one?.role ?? "", superuser: one?.superuser === true },
    labels: labels.sort(order),
    connections: [...byLabel.entries()].map(([label, c]) => ({ label, ...c })).sort(order),
    fileSets: one?.file_sets ?? 0,
  };
}

/** Gather what the checks above look at. `reachable` is whether the database answered the preflight's first question. */
export async function gatherDeploymentFacts(
  config: Config,
  reachable: boolean,
  options: { callOut?: boolean } = {}
): Promise<DeploymentFacts> {
  let tables: DeploymentTables | null = null;
  let tablesError: string | null = reachable ? null : "the database cannot be reached";
  if (reachable) {
    try {
      tables = await withSystemClearance(DEPLOYMENT_TABLES_REASON, () => readDeploymentTables(config));
    } catch (err) {
      tablesError = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 300);
    }
  }
  const paths: DeploymentFacts["paths"] = {};
  if (config.fileSetStoreDir.trim()) paths.FILE_SET_STORE_DIR = pathFacts(config.fileSetStoreDir.trim());
  if (config.fileSetDirectoryRoot.trim()) paths.FILE_SET_DIRECTORY_ROOT = pathFacts(config.fileSetDirectoryRoot.trim());
  if (config.usageReportDir) paths.USAGE_REPORT_DIR = pathFacts(config.usageReportDir);
  let caFileIsCertificate: boolean | null = null;
  if (config.databaseCaFile) {
    paths.DATABASE_CA_FILE = pathFacts(config.databaseCaFile);
    try {
      new X509Certificate(readFileSync(config.databaseCaFile));
      caFileIsCertificate = true;
    } catch {
      caFileIsCertificate = paths.DATABASE_CA_FILE.readable ? false : null;
    }
  }
  const sandbox =
    options.callOut !== false && config.sandboxUrl.trim() ? await checkSandbox(config).catch(() => null) : null;
  return {
    tables,
    tablesError,
    sandbox,
    paths,
    caFileIsCertificate,
    grantsSet: grantsSetBySettings(),
    credentialKeyProblem: credentialKeys().problem,
    connection: reachable
      ? await readConnection()
          .then((c) => (c ? { state: c.state, apiUrl: c.apiUrl, organizationName: c.organizationName, grants: c.grants, hosting: c.hosting } : null))
          .catch(() => null)
      : null,
  };
}

/** Facts for a deployment that uses none of this: what a test of the other checks starts from. */
export function noDeploymentFacts(): DeploymentFacts {
  return {
    tables: {
      releasesOutside: 0,
      ownOrganization: false,
      publicActsHolders: 0,
      owner: { role: "minerval_owner", superuser: false },
      labels: [],
      connections: [],
      fileSets: 0,
    },
    tablesError: null,
    sandbox: null,
    paths: {},
    caFileIsCertificate: null,
    grantsSet: { signup: 0, monthly: 0 },
  };
}
