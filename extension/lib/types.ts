/** Wire types shared with the Minerval API (see src/services/extension-service.ts). */

export type Verdict =
  | "egregious"
  | "contested"
  | "oversimplified"
  | "noteworthy"
  | "fine"
  | "unknown"
  /**
   * Not a judgment of the page: the graph read this page as a source and
   * holds the passage as an instance of the node (see RecordedPage). Set by
   * the extension, never by an analysis.
   */
  | "recorded"
  /**
   * A note Minerval posted to Common Notes on this passage (see
   * CommonNote). Set by the extension, never by an analysis.
   */
  | "note";

export interface AnnotationClaim {
  id: string;
  canonical_form: string;
  status: string;
  /** Null while the claim has no assessment: not yet assessed is not 0. */
  status_confidence: number | null;
  subclaim_count: number;
  url: string;
  /** claim, quantity or question. Present on passages the graph recorded. */
  kind?: string;
  /** The graph's reader-facing summary of the node, on recorded passages. */
  summary?: string | null;
}

/**
 * What the graph recorded from this page when it read it as a source
 * (GET /extension/recorded/:url_hash): each passage it took, with the claim,
 * quantity or question the passage states as the graph holds it now. No
 * analysis ran and nothing judged the page's wording.
 */
export interface RecordedPage {
  sources: Array<{ id: string; title: string; url: string; retrieved_at: string }>;
  passages: Array<{
    verbatim_text: string;
    stance: string;
    instance_id: string;
    source_id: string;
    claim: AnnotationClaim & { kind: string; summary: string | null };
  }>;
  /** Passages the graph holds from the page; more than `passages` when capped. */
  total: number;
  /**
   * Notes Minerval posted to Common Notes on this page. Only posted notes:
   * never one still held for a person to decide. Absent from an older API.
   */
  notes?: CommonNote[];
}

/**
 * A note Minerval posted to Common Notes beside a passage of this page,
 * from what the graph holds (docs/common-notes.md).
 */
export interface CommonNote {
  id: string;
  /** The page's words the note sits beside. */
  passage: string;
  note: string;
  sources: Array<{ url: string; quote?: string; explanation?: string }>;
  posted_at: string;
  /** The graph's judgment of the claim has moved since the note was written. */
  stale: boolean;
  judgment_then: { status: string | null; credence: number | null };
  votes: { helpful: number; somewhat_helpful: number; not_helpful: number };
  claim: AnnotationClaim & { kind: string; summary: string | null };
}

/** What a page lookup found: another reader's analysis, the graph's own record, or neither. */
export interface PageLookup {
  analysis: PageAnalysis | null;
  recorded: RecordedPage | null;
}

export interface PageAnnotation {
  verbatim_text: string;
  context: string | null;
  source_location: string | null;
  verdict: Verdict;
  why: string;
  /** The assessor's confidence in the verdict; null where nothing was judged. */
  confidence: number | null;
  /**
   * affirms or denies from an analysis; a recorded passage carries whatever
   * its instance records (also poses, mentions, states, asks, answers).
   */
  stance: string;
  /** The graph's page for the source this recorded passage came from. */
  source_url?: string;
  /** On verdict "note": the note Minerval posted to Common Notes here. */
  note?: CommonNote;
  /** How the claim would be worded if added (unmatched claims only). */
  proposed_canonical_form?: string | null;
  claim: AnnotationClaim | null;
}

export interface PageAnalysis {
  url: string;
  content_hash: string;
  cached: boolean;
  annotations: PageAnnotation[];
  stats: { extracted: number; matched: number };
  analyzed_at: string;
  /** Served from the shared cache: another reader's analysis of this page. */
  shared?: boolean;
}

export interface ChatCitation {
  id: string;
  canonical_form: string;
  status: string | null;
  url: string;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ChatResponse {
  reply: string;
  citations: ChatCitation[];
  /** The Assistant conversation the reply belongs to, kept on minerval.ai. */
  conversation_id?: string;
  /** What the reply cost, in millionths of an owl. */
  cost_micro_usd?: number;
  /** Actions the Assistant prepared that wait for the user on minerval.ai. */
  waiting?: number;
  /** Pages the Assistant saved for the user while replying. */
  pages?: string[];
  /** Set when the reply ended early. */
  stopped?: "user" | "balance";
}

/** Markup levels, most→least conservative. Controls which verdicts render. */
export type MarkupLevel = "off" | "conservative" | "moderate" | "aggressive";

export const LEVEL_VERDICTS: Record<MarkupLevel, Verdict[]> = {
  off: [],
  conservative: ["egregious"],
  moderate: ["egregious", "contested"],
  aggressive: ["egregious", "contested", "oversimplified", "noteworthy"],
};

export type SitePolicy = "default" | "auto" | "manual" | "disabled";

/**
 * The graph's statuses of a claim (assessmentStatusEnum, src/schemas/common.ts),
 * plus "unassessed" for a claim nothing has assessed yet. A passage the graph
 * recorded from the page is underlined in its claim's status color, and the
 * reader can leave any of them unmarked (Settings.hiddenStatuses).
 */
export const GRAPH_STATUSES = [
  "verified",
  "supported",
  "inconclusive",
  "doubtful",
  "contradicted",
  "unknown",
  "unassessed",
] as const;
export type GraphStatus = (typeof GRAPH_STATUSES)[number];

/**
 * How a recorded passage is underlined, by its claim's graph status: green
 * where the graph holds the claim, red where it holds the reverse, amber where
 * the evidence leaves it open, and grey and faint where nothing has judged it.
 * A CSS text-decoration, used by the overlay's marks and the settings' swatches.
 * Underline only, no background: the page's wording was not judged.
 */
export const STATUS_UNDERLINE: Record<GraphStatus, string> = {
  verified: "underline 2px solid #2d6a2d",
  supported: "underline 2px solid rgba(45, 106, 45, 0.45)",
  inconclusive: "underline 2px dotted #a07c14",
  doubtful: "underline 2px solid rgba(179, 38, 30, 0.45)",
  contradicted: "underline 2px solid #b3261e",
  unknown: "underline 1px dashed rgba(160, 124, 20, 0.7)",
  unassessed: "underline 1px dotted rgba(110, 110, 110, 0.6)",
};

export interface Settings {
  /**
   * Where the API lives. Users never set this: it is the hosted API unless a
   * developer overrides it under Settings → Developer. Only an override is
   * stored (lib/settings.ts), so a change to the default reaches every install.
   */
  apiBaseUrl: string;
  apiKey: string;
  markupLevel: MarkupLevel;
  /**
   * Analyze pages without being asked. Off by default: page text is sent to
   * the Minerval API, so sending is opt-in (globally or per site).
   */
  autoAnalyze: boolean;
  /** Per-host overrides of the global behavior. */
  siteOverrides: Record<string, SitePolicy>;
  /**
   * Faintly mark claims the graph doesn't hold yet, so it's visible what the
   * analysis found and that they can be added.
   */
  showNewClaims: boolean;
  /**
   * Check whether another reader already analyzed the page you're on, or
   * the graph itself read it. Sends only a short prefix of the page
   * address's hash.
   */
  sharedLookups: boolean;
  /**
   * Mark the passages the graph recorded from a page it read as a source.
   * They arrive through the same lookup, so this is off whenever that is.
   */
  showRecorded: boolean;
  /**
   * Graph statuses whose recorded passages are left unmarked, e.g.
   * "unassessed" for a reader who wants only claims the graph has judged.
   * Kept as what is hidden, so a status added later shows by default.
   */
  hiddenStatuses: GraphStatus[];
  /**
   * Mark the passages Minerval posted a Common Notes note on, with
   * the note. They arrive through the same lookup.
   */
  showNotes: boolean;
  /**
   * Offer your analyses to other readers. The server keeps one only if it
   * can confirm the page is public; drafts you're editing are never offered.
   */
  shareAnalyses: boolean;
}

/** The hosted API. */
export const DEFAULT_API_BASE_URL = "https://api.claimgraph.io";

/**
 * The old default, before the hosted API existed. Installs that saved any
 * setting back then stored it along with everything else, so it reads as if
 * the user had chosen it; lib/settings.ts drops it from pre-v2 storage.
 */
export const LEGACY_DEFAULT_API_BASE_URL = "http://localhost:3000";

export const DEFAULT_SETTINGS: Settings = {
  // This defaulted to localhost, so a fresh install pointed at a port with
  // nothing on it and every call died as a bare "Failed to fetch".
  apiBaseUrl: DEFAULT_API_BASE_URL,
  apiKey: "",
  markupLevel: "conservative",
  autoAnalyze: false,
  siteOverrides: {},
  showNewClaims: true,
  sharedLookups: true,
  showRecorded: true,
  hiddenStatuses: [],
  showNotes: true,
  shareAnalyses: true,
};

// --- Adding to the graph ------------------------------------------------------

/**
 * A reader's proposal of a claim found on the page. Only the claim's neutral
 * wording (and the reader's own note) is sent: nothing else from the page,
 * not its address, title or text. It goes through governed intake: nothing
 * enters the graph until the Contribution Reviewer accepts it, and a
 * declined proposal's charge is refunded.
 */
export interface Submission {
  contribution_id: string | null;
  submitted_at: string;
  /**
   * Where the review stands, as GET /contributions/:id last reported it:
   * pending, checking, escalated or human_review while it is open; accepted
   * or rejected once decided. Absent until first checked.
   */
  review_status?: string;
  /**
   * The claim an accepted proposal became or landed on, with its current
   * status. Null while the proposal is open, declined, or accepted but not
   * yet admitted.
   */
  claim?: AnnotationClaim | null;
}

/** What GET /contributions/:id says about a proposal now. */
export interface SubmissionProgress {
  review_status: string;
  claim: AnnotationClaim | null;
}

/** The parts of GET /usage the extension shows before a paid submission. */
export interface Entitlement {
  owl_balance: number;
  caps_owls: Partial<Record<"claim_proposal" | "assessment", number>>;
}

/**
 * An assessment ordered from the page (POST /claims/:id/order): it runs at
 * once and is charged when the run starts. Status is pending, running, done,
 * failed or cancelled.
 */
export interface AssessmentOrder {
  id: string;
  status: string;
  charged: boolean;
  error: string | null;
}

// --- Messages between popup / content script / background -------------------

/**
 * Analyze is asynchronous end-to-end (#93): the API answers 202 + content
 * hash when the pipeline outlasts its grace window, and the content script
 * polls via short "check-analysis" messages (each one a quick request, so no
 * load-balancer timeout and no long-lived message channels for MV3's service
 * worker to die under).
 */
export type AnalyzeProgress =
  | { done: true; analysis: PageAnalysis }
  | { done: false; content_hash: string };

/** What the chat tells the agent about the page it is asked from. */
export interface ChatPageContext {
  url: string | null;
  title: string | null;
  claims: Array<{
    verbatim_text: string;
    verdict: string;
    /** The one-line reason for the verdict, where there is one. */
    why: string | null;
    /** Whether the page affirms, denies or poses the claim. */
    stance: string | null;
    claim_id: string | null;
    canonical_form: string | null;
    status: string | null;
  }>;
}

export type BackgroundRequest =
  | { type: "analyze"; url: string; title: string; content: string; share: boolean }
  | { type: "shared-lookup"; urlHash: string }
  | { type: "check-analysis"; contentHash: string }
  | {
      type: "chat";
      messages: ChatTurn[];
      page: ChatPageContext;
      /** The conversation to continue; absent, a new one is opened. */
      conversationId?: string | null;
    }
  /** Ask the Assistant's running reply in a tab to stop at its next step. */
  | { type: "chat-stop"; tabId: number; page: string }
  /**
   * Ask the next question in a tab's chat (lib/chat-store.ts). Answered once
   * the question is stored; the answer is written to the stored chat.
   */
  | {
      type: "chat-ask";
      tabId: number;
      page: string;
      question: string;
      context: ChatPageContext;
    }
  | { type: "claim-detail"; claimId: string }
  | { type: "badge"; count: number }
  | { type: "propose-claim"; claim: string; argument: string }
  | { type: "submission-progress"; contributionId: string }
  | { type: "order-assessment"; claimId: string }
  | { type: "order-progress"; orderId: string }
  | { type: "entitlement" };

export type ContentRequest =
  | { type: "get-page-state" }
  | { type: "run-analysis" }
  | { type: "propose-claim"; verbatimText: string; argument?: string }
  | { type: "reveal-claim"; verbatimText: string }
  | { type: "refresh-submissions" }
  | { type: "set-share"; share: boolean };

export interface PageState {
  url: string;
  title: string;
  analyzed: boolean;
  running: boolean;
  error: string | null;
  annotations: PageAnnotation[];
  /** When the shown analysis ran, and whether it was another reader's. */
  analyzedAt: string | null;
  shared: boolean;
  /**
   * Passages the graph recorded from this page as a source, as annotations
   * with verdict "recorded"; empty when it holds none. Independent of
   * `analyzed`: no analysis is needed for these.
   */
  recorded: PageAnnotation[];
  /** The graph's pages for the source(s) this page is. */
  recordedSources: Array<{ title: string; url: string }>;
  /** Notes Minerval posted to Common Notes on this page, as annotations with verdict "note". */
  notes: PageAnnotation[];
  /** The page looks like a draft being edited: never shared. */
  isDraft: boolean;
  /** Whether analyzing this page will offer the result for sharing. */
  share: boolean;
  /** Unmatched claims proposed from this page, keyed by verbatim text. */
  claimSubmissions: Record<string, Submission>;
}

export type Ok<T> = { ok: true; data: T };
export type Err = { ok: false; error: string };
export type Result<T> = Ok<T> | Err;
