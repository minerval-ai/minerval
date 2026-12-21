import type {
  ClaimDetail, QuantityDefinition, QuantityEstimate, RequestItem, SearchResultItem, TimelineEntry, TreeNode,
} from "./types";

// Fixtures for the kinds of node beyond the proposition (constitution §II.1,
// §II.5; Part VII, Requests): a quantity, a claim about which side of a
// figure it lies, a question, and requests. They are built around the 1918
// influenza pandemic because its death toll is a quantity people genuinely
// argue over, with published estimates a factor of five apart.
//
// The sources are real and their figures are as published; quotations are
// from their abstracts or pages, and a figure with no quotable sentence
// carries none. Everything the graph itself says here (statuses, the
// estimate, the work, the requests and their outcomes) is illustrative
// fixture content, written to model the spec, not a finding.

const ASSESSED = "2026-10-20T10:00:00Z";
const CREATED = "2026-09-02T12:00:00Z";

// ---------------------------------------------------------------------------
// The quantity: worldwide deaths in the 1918–1920 pandemic
// ---------------------------------------------------------------------------

export const FLU_DEATHS_ID = "flu-1918-deaths";

const FLU_DEFINITION: QuantityDefinition = {
  measures: "Deaths caused by the 1918–1920 influenza pandemic",
  population: "Worldwide",
  conditions:
    "Deaths in the pandemic's waves from early 1918 to 1920, including deaths from secondary bacterial pneumonia, counted as excess over expected mortality",
  unit: { kind: "count", noun: "deaths", min: 0 },
};

// The graph's estimate: skewed upward, with its median at the geometric mean
// of the compilations' common range (see the work below).
const FLU_ESTIMATE: QuantityEstimate = {
  form: "distribution",
  quantiles: [
    { p: 0.05, v: 17e6 },
    { p: 0.25, v: 26e6 },
    { p: 0.5, v: 35e6 },
    { p: 0.75, v: 50e6 },
    { p: 0.95, v: 80e6 },
  ],
  shape:
    "Skewed upward: the extrapolation from registered deaths sets a floor near 17 million, and the uncertainty in unregistered regions stretches the upper tail.",
};

const ARG_EXTRAP_WRITTEN =
  "If [[claim:flu-registered-extrapolate|excess mortality in the countries that registered deaths carries over, region by region, to the rest of the world]], and [[claim:flu-india-series|British India's registered deaths are a fair guide to Asia]], then scaling the registered excess to the world's 1918 population gives about 17 million deaths, and totals above 25 million are hard to reach.";
const ARG_EXTRAP_EVAL =
  "Granting its premises, the arithmetic is straightforward and the figure follows closely. The weight falls on [[claim:flu-registered-extrapolate|the extrapolation]], which assumes the unregistered majority died at rates like the registered minority's.";

const ARG_COMPILE_WRITTEN =
  "Adding the best available estimate for each country and region, after correcting for [[claim:flu-undercount|official counts that undercount pandemic deaths]], gives a total in the tens of millions. Where the regional estimates are uncertain, [[claim:flu-unregistered-majority|as they are for most of the deaths]], the total inherits that uncertainty.";
const ARG_COMPILE_EVAL =
  "Sound if the regional estimates are, and only as good as its weakest large region; for several regions the estimates range widely, so the total is likely to lie in this range without being pinned within it.";

const ARG_LIMITS_WRITTEN =
  "Because [[claim:flu-unregistered-majority|most deaths occurred where nothing was registered]], and [[claim:flu-registered-lower|the countries that did register deaths died at lower rates than the world as a whole]], any global figure rests on assumptions about the unregistered majority that the records cannot test.";
const ARG_LIMITS_EVAL =
  "If both premises hold, no record-based method can narrow the toll much below a factor of three, whatever its arithmetic; the argument bears on how precise any estimate can be rather than on where the value lies.";

function premise(
  id: string, text: string, arg: { id: string; name: string; content: string; evaluation: string; verdict: string; shows: TreeNode["argument_shows"] },
  rel: TreeNode["relation_type"], status: TreeNode["assessment_status"], conf: number, reasoning: string,
): TreeNode {
  return {
    id, text, claim_type: "empirical_derived", state: "active", depth: 1,
    relation_type: rel, reasoning, confidence: 0.85,
    assessment_status: status, assessment_confidence: status ? conf : null,
    argument_id: arg.id, argument_name: arg.name, argument_stance: null,
    argument_content: arg.content, argument_verdict: arg.verdict, argument_evaluation: arg.evaluation,
    argument_shows: arg.shows,
    children: [],
  };
}

const A_EXTRAP = {
  id: "arg-flu-extrap", name: "Extrapolation from registered deaths",
  content: ARG_EXTRAP_WRITTEN, evaluation: ARG_EXTRAP_EVAL, verdict: "likely",
  shows: { text: "at most 25 million, most likely about 17 million", range: { side: "below" as const, high: 25e6, inclusive: true } },
};
const A_COMPILE = {
  id: "arg-flu-compile", name: "Compilation of national and regional estimates",
  content: ARG_COMPILE_WRITTEN, evaluation: ARG_COMPILE_EVAL, verdict: "likely",
  shows: { text: "tens of millions, most likely 25 to 50 million, with higher totals not ruled out", range: { side: "between" as const, low: 25e6, high: 50e6 } },
};
const A_LIMITS = {
  id: "arg-flu-limits", name: "What the records can settle",
  content: ARG_LIMITS_WRITTEN, evaluation: ARG_LIMITS_EVAL, verdict: "likely",
  shows: { text: "that no figure narrower than roughly a factor of three is supported" },
};

const FLU_TREE: TreeNode = {
  id: FLU_DEATHS_ID,
  text: "Worldwide deaths from the 1918–1920 influenza pandemic",
  claim_type: "empirical_derived", state: "active", depth: 0,
  relation_type: null, reasoning: null, confidence: null,
  assessment_status: null, assessment_confidence: null,
  argument_id: null, argument_name: null, argument_stance: null,
  node_kind: "quantity", estimate: FLU_ESTIMATE, unit: FLU_DEFINITION.unit,
  children: [
    premise("flu-registered-extrapolate",
      "Excess mortality in countries with complete death registration in 1918 can be extrapolated by region to the rest of the world.",
      A_EXTRAP, "requires", "doubtful", 0.62,
      "The extrapolation's figure is only as good as the assumption that unregistered populations died at rates like the registered ones."),
    premise("flu-india-series",
      "British India's registered deaths for 1918–1919 are a reliable guide to pandemic mortality across Asia.",
      A_EXTRAP, "requires", "inconclusive", 0.55,
      "Asia held most of the world's population; the extrapolation uses British India to stand for it."),
    premise("flu-undercount",
      "Official death counts for 1918–1920 substantially undercount pandemic deaths in most countries.",
      A_COMPILE, "requires", "supported", 0.8,
      "The compilations correct official counts upward; without the undercount the correction would be unwarranted."),
    premise("flu-unregistered-majority",
      "Most deaths in the 1918 influenza pandemic occurred in populations without death registration.",
      A_COMPILE, "requires", "supported", 0.78,
      "Where most deaths went unregistered, the compiled total rests on regional estimates rather than counts."),
    premise("flu-registered-lower",
      "Countries with complete death registration in 1918 had lower pandemic mortality rates than the world as a whole.",
      A_LIMITS, "requires", "supported", 0.7,
      "If the registered countries were typical, extrapolation from them would be safer and the range could narrow."),
  ],
};
// The third argument shares one premise with the second.
FLU_TREE.children.push({ ...FLU_TREE.children[3], argument_id: A_LIMITS.id, argument_name: A_LIMITS.name, argument_content: A_LIMITS.content, argument_evaluation: A_LIMITS.evaluation, argument_verdict: A_LIMITS.verdict, argument_shows: A_LIMITS.shows, subtree_collapsed: true });

const SPREEUWENBERG = {
  title: "Spreeuwenberg, Kroneman & Paget (2018), “Reassessing the Global Mortality Burden of the 1918 Influenza Pandemic”, American Journal of Epidemiology",
  url: "https://academic.oup.com/aje/article/187/12/2561/5092383",
};
const JOHNSON_MUELLER = {
  title: "Johnson & Mueller (2002), “Updating the Accounts: Global Mortality of the 1918–1920 ‘Spanish’ Influenza Pandemic”, Bulletin of the History of Medicine",
  url: "https://muse.jhu.edu/article/4826",
};

const FLU_ASSESSMENT_SUMMARY =
  "In the tens of millions: most likely about 35 million, with a 90% interval of 17 to 80 million. The lowest careful figure, about 17 million, [[claim:flu-registered-extrapolate|extrapolates from the countries that registered deaths]], and that extrapolation is doubtful because [[claim:flu-registered-lower|those countries died at lower rates than the world as a whole]]. The compilations of national and regional estimates run from about 25 to 50 million and allow more. Since [[claim:flu-unregistered-majority|most deaths occurred where nothing was registered]], the estimate is wide, and it leans upward.";

const FLU_WORK =
  "Figures: 17.4 million, with totals above 25 million judged unrealistic by its authors (extrapolation from registered deaths, 2018); 24.7 to 39.3 million (compilation, 1991); of the order of 50 million, perhaps twice that (compilation, 2002); at least 50 million (a public-health summary that restates the 2002 compilation and is not counted separately).\n\nCombination: the extrapolation is treated as a floor rather than a central figure, because [[claim:flu-registered-extrapolate|its key premise]] fails in the direction of undercounting. The two compilations share most of their regional inputs, so they count as one line of evidence with its own spread, not two. The upper tail stops at 80 million rather than 100, because the 2002 doubling is offered as a possibility rather than an estimate.\n\nArithmetic: the median is the geometric mean of the compilations' common range, √(25 × 50) ≈ 35.4 million, rounded to 35 million. The 5% point sits at the extrapolation's figure, about 17 million, and the 95% point at 80 million.";

export const FLU_DEATHS: ClaimDetail = {
  claim: {
    id: FLU_DEATHS_ID,
    kind: "quantity",
    text: "Worldwide deaths from the 1918–1920 influenza pandemic",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.55,
    contestation: 0.5,
    steward_state: "done",
    created_by: "claim_steward",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 5,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  // A quantity has no verdict; the record behind its estimate is quantity.assessed.
  assessment: null,
  arguments: [
    { id: A_EXTRAP.id, name: A_EXTRAP.name, stance: "neutral", content: A_EXTRAP.content, created_by: "claim_steward", created_at: CREATED, verdict: "likely", evaluation: A_EXTRAP.evaluation, shows: A_EXTRAP.shows },
    { id: A_COMPILE.id, name: A_COMPILE.name, stance: "neutral", content: A_COMPILE.content, created_by: "claim_steward", created_at: CREATED, verdict: "likely", evaluation: A_COMPILE.evaluation, shows: A_COMPILE.shows },
    { id: A_LIMITS.id, name: A_LIMITS.name, stance: "neutral", content: A_LIMITS.content, created_by: "claim_steward", created_at: CREATED, verdict: "likely", evaluation: A_LIMITS.evaluation, shows: A_LIMITS.shows },
  ],
  quantity: {
    assessed: { summary: FLU_ASSESSMENT_SUMMARY, work: FLU_WORK, model: "claude-opus-5-5", assessed_at: ASSESSED },
    definition: FLU_DEFINITION,
    estimate: FLU_ESTIMATE,
    estimates: [
      {
        id: "est-spreeuwenberg", argument_id: A_EXTRAP.id,
        source_title: SPREEUWENBERG.title, source_url: SPREEUWENBERG.url, source_type: "journal_article",
        stated: { form: "point", central: 17.4e6 },
        verbatim_text: "Our results suggest that the global mortality impact of the 1918 pandemic was important (17.4 million) but not as severe as most frequently cited estimates.",
      },
      {
        id: "est-spreeuwenberg-bound", argument_id: A_EXTRAP.id,
        source_title: SPREEUWENBERG.title, source_url: SPREEUWENBERG.url, source_type: "journal_article",
        stated: { form: "bound", bound: { side: "below", value: 25e6 } },
        verbatim_text: "simulations of total number of deaths being greater than 25 million are not realistic based on the underlying mortality rates included in Human Mortality Database and in British India.",
      },
      {
        id: "est-patterson-pyle", argument_id: A_COMPILE.id,
        source_title: "Patterson & Pyle (1991), “The Geography and Mortality of the 1918 Influenza Pandemic”, Bulletin of the History of Medicine",
        source_url: "https://pubmed.ncbi.nlm.nih.gov/2021692/", source_type: "journal_article",
        stated: { form: "interval", low: 24.7e6, high: 39.3e6 },
        verbatim_text: null,
      },
      {
        id: "est-johnson-mueller", argument_id: A_COMPILE.id,
        source_title: JOHNSON_MUELLER.title, source_url: JOHNSON_MUELLER.url, source_type: "journal_article",
        stated: { form: "interval", low: 50e6, high: 100e6, central: 50e6 },
        verbatim_text: "This paper suggests that it was of the order of 50 million. … even this vast figure may be substantially lower than the real toll, perhaps as much as 100 percent understated.",
      },
      {
        id: "est-cdc", argument_id: null,
        source_title: "US Centers for Disease Control and Prevention, “1918 Pandemic (H1N1 virus)”",
        source_url: "https://www.cdc.gov/flu/pandemic-resources/1918-pandemic-h1n1.html", source_type: "report",
        stated: { form: "bound", bound: { side: "above", value: 50e6 } },
        verbatim_text: "The number of deaths was estimated to be at least 50 million worldwide with about 675,000 occurring in the United States.",
      },
    ],
    readings: [
      {
        id: "rd-hmd",
        source_title: "Human Mortality Database: death registrations for the 13 countries with complete series for 1918–1919",
        source_url: "https://www.mortality.org",
        measured: "All-cause deaths registered by year in 13 countries with complete vital registration; pandemic deaths are read as the excess over trend.",
        figure: "13 national series",
        bearing: "These countries held a small share of the world's population, mostly in Europe, North America and Oceania. They speak to the global toll only through the assumption that rates elsewhere were similar, and the evidence is that rates elsewhere were higher.",
        claim: { id: "flu-registered-lower", text: "Countries with complete death registration in 1918 had lower pandemic mortality rates than the world as a whole.", status: "supported" },
      },
      {
        id: "rd-us",
        source_title: "US death registration, as summarized by the Centers for Disease Control and Prevention",
        source_url: "https://www.cdc.gov/flu/pandemic-resources/1918-pandemic-h1n1.html",
        measured: "Deaths in the United States attributed to the pandemic, from the death registration area and estimates for the states outside it.",
        figure: "about 675,000 deaths",
        bearing: "One country's toll, under 2% of any global estimate in the literature. It informs the global figure only as one of the registered countries the extrapolations start from.",
        claim: null,
      },
    ],
    cuts: [
      { id: "flu-1918-over-50m", text: "The 1918 influenza pandemic killed more than 50 million people.", direction: "above", value: 50e6, status: "doubtful", credence: 0.25 },
    ],
  },
  dependents: [
    {
      id: "flu-1918-over-50m",
      text: "The 1918 influenza pandemic killed more than 50 million people.",
      claim_type: "empirical_derived", relation_type: "cuts",
      reasoning: "Widely repeated in its own right, and relied on by claims about pandemic preparedness; its credence follows from this quantity's estimate.",
      assessment_status: "doubtful", assessment_confidence: 0.65, assessment_credence: 0.25,
      node_kind: "claim", cut: { direction: "above", value: 50e6 },
    },
    {
      id: "flu-1918-more-than-ww1",
      text: "The 1918 influenza pandemic killed more people than the First World War.",
      claim_type: "empirical_derived", relation_type: "requires",
      reasoning: "The comparison turns on this toll against the war's; the war's deaths are a quantity of their own.",
      assessment_status: "supported", assessment_confidence: 0.72, assessment_credence: 0.85,
    },
  ],
  tree: FLU_TREE,
  instances: [],
  provenance_story: null,
  requests: [],
};

// ---------------------------------------------------------------------------
// A claim about which side of a figure the quantity lies (rare: it has a
// node of its own because it is widely repeated and relied on)
// ---------------------------------------------------------------------------

export const FLU_OVER_50M: ClaimDetail = {
  claim: {
    id: "flu-1918-over-50m",
    text: "The 1918 influenza pandemic killed more than 50 million people.",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.45,
    contestation: 0.4,
    steward_state: "done",
    created_by: "extractor",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 1,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  assessment: {
    id: "a-flu-50m",
    status: "doubtful",
    confidence: 0.65,
    claim_credence: 0.25,
    summary:
      "Doubtful. The figure is widely repeated, but [[claim:flu-1918-deaths|the graph's estimate of the toll]] puts about a quarter of its weight above 50 million. The compilations that reach 50 million allow it; the extrapolation from registered deaths makes it unlikely.",
    reasoning_trace:
      "The credence is read from the quantity's estimate: 50 million is its 75th percentile, so P(toll > 50 million) ≈ 0.25.",
    subclaim_summary: {},
    assessed_at: ASSESSED,
    model: "claude-opus-5-5",
  },
  threshold_of: {
    quantity_id: FLU_DEATHS_ID,
    quantity_text: "Worldwide deaths from the 1918–1920 influenza pandemic",
    definition: FLU_DEFINITION,
    estimate: FLU_ESTIMATE,
    direction: "above",
    value: 50e6,
  },
  tree: {
    id: "flu-1918-over-50m",
    text: "The 1918 influenza pandemic killed more than 50 million people.",
    claim_type: "empirical_derived", state: "active", depth: 0,
    relation_type: null, reasoning: null, confidence: null,
    assessment_status: "doubtful", assessment_confidence: 0.65,
    argument_id: null, argument_name: null, argument_stance: null,
    children: [
      {
        id: FLU_DEATHS_ID,
        text: "Worldwide deaths from the 1918–1920 influenza pandemic",
        claim_type: "empirical_derived", state: "active", depth: 1,
        relation_type: "requires",
        reasoning: "Whether the toll exceeded 50 million is a question about this quantity's value.",
        confidence: 0.95, assessment_status: null, assessment_confidence: null,
        argument_id: null, argument_name: null, argument_stance: null,
        node_kind: "quantity", estimate: FLU_ESTIMATE, unit: FLU_DEFINITION.unit,
        children: [],
      },
    ],
  },
  dependents: [],
  instances: [
    {
      id: "inst-cdc-50m",
      source_id: "src-cdc-1918",
      verbatim_text: "The number of deaths was estimated to be at least 50 million worldwide with about 675,000 occurring in the United States.",
      context: "From the agency's page on the 1918 pandemic.",
      confidence: 0.9,
      source_title: "US Centers for Disease Control and Prevention, “1918 Pandemic (H1N1 virus)”",
      source_url: "https://www.cdc.gov/flu/pandemic-resources/1918-pandemic-h1n1.html",
      source_type: "report",
    },
  ],
};

// ---------------------------------------------------------------------------
// A question: where the pandemic began
// ---------------------------------------------------------------------------

export const FLU_ORIGIN_ID = "flu-1918-origin";

export const FLU_ORIGIN: ClaimDetail = {
  claim: {
    id: FLU_ORIGIN_ID,
    kind: "question",
    text: "Where did the 1918 influenza pandemic begin?",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.4,
    contestation: 0.55,
    steward_state: "done",
    created_by: "question_steward",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 7,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  // A question has no verdict; its assessment is question.assessment.
  assessment: null,
  question: {
    assessment: {
      standing: "open",
      summary:
        "Open. Three places of origin have serious advocates, and the evidence leaves them level: [[claim:flu-origin-kansas|rural Kansas in early 1918]], [[claim:flu-origin-france|British army camps in northern France in 1916–1917]], and [[claim:flu-origin-china|northern China, carried to Europe by the Chinese Labour Corps]]. Each rests on reports of severe respiratory outbreaks before the pandemic's recognized spread, and [[claim:flu-earliest-outbreaks|none of those outbreaks has been shown to be the pandemic virus]]. The question also presupposes [[claim:flu-single-origin|a single place of origin]], which is itself unsettled; if [[claim:flu-origin-diffuse|the virus emerged gradually in several places]], the question has no one answer.",
      reasoning_trace:
        "The answers rule each other out, so at most one is right, and the question can lean only when the evidence separates them. What would separate them is [[claim:flu-earliest-outbreaks|the identity of the virus in the pre-1918 outbreaks]] and [[claim:flu-spring-wave-same|whether the spring 1918 wave was the same virus as the autumn's]]; the first is unknown and the second leans yes, which does not favor any one place.",
      model: "claude-opus-5-5",
      assessed_at: ASSESSED,
      favored_ids: [],
    },
    standing: "open",
    presuppositions: [
      { id: "flu-single-origin", text: "The 1918 influenza pandemic spread from a single place of origin.", status: "inconclusive" },
    ],
    subquestions: [
      { id: "flu-spring-wave-same", text: "Was the spring 1918 wave caused by the same virus as the autumn wave?", standing: "leaning" },
      { id: "flu-earliest-outbreaks", text: "Which respiratory outbreaks before March 1918 were caused by the pandemic virus?", standing: "unknown" },
    ],
    answers: [
      { id: "flu-origin-kansas", text: "The 1918 influenza pandemic began in rural Kansas in early 1918.", kind: "claim", status: "inconclusive", basis: "both" },
      { id: "flu-origin-france", text: "The 1918 influenza pandemic began in British army camps in northern France in 1916–1917.", kind: "claim", status: "inconclusive", basis: "both" },
      { id: "flu-origin-china", text: "The 1918 influenza pandemic began in northern China and reached Europe with the Chinese Labour Corps.", kind: "claim", status: "inconclusive", basis: "prominence" },
      { id: "flu-origin-diffuse", text: "The 1918 pandemic virus emerged gradually in several places before the spring 1918 wave.", kind: "claim", status: null, basis: "quality" },
    ],
    relations: [
      { a: "flu-origin-kansas", b: "flu-origin-france", relation: "excludes" },
      { a: "flu-origin-kansas", b: "flu-origin-china", relation: "excludes" },
      { a: "flu-origin-france", b: "flu-origin-china", relation: "excludes" },
      { a: "flu-origin-diffuse", b: "flu-origin-kansas", relation: "excludes" },
      { a: "flu-origin-diffuse", b: "flu-origin-france", relation: "excludes" },
      { a: "flu-origin-diffuse", b: "flu-origin-china", relation: "excludes" },
    ],
    depended_on_by: [
      { id: "flu-first-wave-troops", text: "The first wave of the 1918 influenza pandemic spread along First World War troop movements.", status: "supported" },
    ],
    instances: [
      {
        id: "qi-barry", role: "asks",
        verbatim_text: "The site of origin of the 1918 influenza pandemic and its public health implications",
        source_title: "Barry (2004), Journal of Translational Medicine",
        source_url: "https://translational-medicine.biomedcentral.com/articles/10.1186/1479-5876-2-3",
        source_type: "journal_article",
      },
      {
        id: "qi-barry-a", role: "answers",
        verbatim_text: null,
        source_title: "Barry (2004), Journal of Translational Medicine",
        source_url: "https://translational-medicine.biomedcentral.com/articles/10.1186/1479-5876-2-3",
        source_type: "journal_article",
        answer_id: "flu-origin-kansas",
      },
      {
        id: "qi-oxford-a", role: "answers",
        verbatim_text: null,
        source_title: "Oxford et al. (2005), Vaccine",
        source_url: null,
        source_type: "journal_article",
        answer_id: "flu-origin-france",
      },
      {
        id: "qi-humphries", role: "asks",
        verbatim_text: "Paths of Infection: The First World War and the Origins of the 1918 Influenza Pandemic",
        source_title: "Humphries (2014), War in History",
        source_url: null,
        source_type: "journal_article",
      },
      {
        id: "qi-humphries-a", role: "answers",
        verbatim_text: null,
        source_title: "Humphries (2014), War in History",
        source_url: null,
        source_type: "journal_article",
        answer_id: "flu-origin-china",
      },
    ],
    incomplete: null,
  },
  tree: {
    id: FLU_ORIGIN_ID,
    text: "Where did the 1918 influenza pandemic begin?",
    claim_type: "empirical_derived", state: "active", depth: 0,
    relation_type: null, reasoning: null, confidence: null,
    assessment_status: null, assessment_confidence: null,
    argument_id: null, argument_name: null, argument_stance: null,
    node_kind: "question", standing: "open",
    children: [
      ...([
        ["flu-origin-kansas", "The 1918 influenza pandemic began in rural Kansas in early 1918.", "inconclusive"],
        ["flu-origin-france", "The 1918 influenza pandemic began in British army camps in northern France in 1916–1917.", "inconclusive"],
        ["flu-origin-china", "The 1918 influenza pandemic began in northern China and reached Europe with the Chinese Labour Corps.", "inconclusive"],
        ["flu-origin-diffuse", "The 1918 pandemic virus emerged gradually in several places before the spring 1918 wave.", null],
      ] as const).map(([id, text, st]): TreeNode => ({
        id, text, claim_type: "empirical_derived", state: "active", depth: 1,
        relation_type: "answers", reasoning: "A candidate answer.", confidence: 0.9,
        assessment_status: st, assessment_confidence: st ? 0.55 : null,
        argument_id: null, argument_name: null, argument_stance: null,
        node_kind: "claim", children: [],
      })),
      {
        id: "flu-spring-wave-same", text: "Was the spring 1918 wave caused by the same virus as the autumn wave?",
        claim_type: "empirical_derived", state: "active", depth: 1,
        relation_type: "part_of", reasoning: "Tells whether the spring outbreaks locate the origin.", confidence: 0.9,
        assessment_status: null, assessment_confidence: null,
        argument_id: null, argument_name: null, argument_stance: null,
        node_kind: "question", standing: "leaning", children: [],
      },
      {
        id: "flu-earliest-outbreaks", text: "Which respiratory outbreaks before March 1918 were caused by the pandemic virus?",
        claim_type: "empirical_derived", state: "active", depth: 1,
        relation_type: "part_of", reasoning: "Would separate the candidate origins.", confidence: 0.9,
        assessment_status: null, assessment_confidence: null,
        argument_id: null, argument_name: null, argument_stance: null,
        node_kind: "question", standing: "unknown", children: [],
      },
      {
        id: "flu-single-origin", text: "The 1918 influenza pandemic spread from a single place of origin.",
        claim_type: "empirical_derived", state: "active", depth: 1,
        relation_type: "assumes", reasoning: "The question asks for one place.", confidence: 0.9,
        assessment_status: "inconclusive", assessment_confidence: 0.55,
        argument_id: null, argument_name: null, argument_stance: null,
        node_kind: "claim", children: [],
      },
    ],
  },
  dependents: [
    {
      id: "flu-first-wave-troops",
      text: "The first wave of the 1918 influenza pandemic spread along First World War troop movements.",
      claim_type: "causal", relation_type: "requires",
      reasoning: "Where the first wave started bears on which troop movements could have carried it.",
      assessment_status: "supported", assessment_confidence: 0.66,
    },
  ],
  instances: [],
};

// ---------------------------------------------------------------------------
// Requests (Part VII, Requests): on one node, on several, and on nothing the
// graph yet holds
// ---------------------------------------------------------------------------

const QTY_REF = { id: FLU_DEATHS_ID, text: "Worldwide deaths from the 1918–1920 influenza pandemic", kind: "quantity" as const };
const ORIGIN_REF = { id: FLU_ORIGIN_ID, text: "Where did the 1918 influenza pandemic begin?", kind: "question" as const };

export const REQUESTS: RequestItem[] = [
  {
    id: "req-flu-unregistered",
    title: "Reconstruct 1918–1920 excess mortality where deaths were not registered",
    ask: "Reconstructions of 1918–1920 excess mortality for the large regions without death registration, from surviving colonial, missionary, census and burial records.",
    why: "Most of the estimate's width comes from these regions. Reconstructions near the registered countries' rates would pull the estimate toward 17 million; reconstructions at the rates the compilations assume would pull it toward 50 million and narrow the interval either way.",
    satisfied_by: "Estimates with stated methods and uncertainty for regions that together held at least half of the 1918 population outside the registered countries.",
    who_could: "Historical demographers with archive access. The published records are within the graph's Researcher's reach; the archive work is not.",
    addressed_to: null,
    bears_on: [QTY_REF],
    filed_by: { kind: "admin", label: "Claim Steward" },
    keeper: { kind: "steward", label: "the quantity's Steward" },
    state: "open",
    filed_at: "2026-10-20T10:05:00Z",
  },
  {
    id: "req-flu-trace-50m",
    ask: "Trace the “at least 50 million” figure on the public-health page to the estimate it comes from.",
    why: "If it restates a published compilation, it adds no evidence and counts once; if it rests on an independent estimate, that estimate belongs among the figures.",
    satisfied_by: "The figure's origin, located in a source, with the passage that states it.",
    addressed_to: null,
    bears_on: [QTY_REF],
    filed_by: { kind: "admin", label: "Claim Steward" },
    keeper: { kind: "steward", label: "the quantity's Steward" },
    state: "met",
    state_note: "Met: the figure is counted once, with the 2002 compilation.",
    filed_at: "2026-09-10T09:00:00Z",
    work: [
      {
        by: "Researcher", outcome: "met", at: "2026-09-11T16:20:00Z", funded_by: "General mandate",
        summary: "The page's figure matches the 2002 compilation's central estimate, and no independent estimate of 50 million or more was found behind it. Recorded as restating that compilation.",
      },
    ],
  },
  {
    id: "req-flu-tissue",
    ask: "Sequencing of influenza virus from surviving 1917–1918 respiratory tissue samples taken before March 1918.",
    why: "A virus from an early outbreak matching the pandemic strain would favor the place it came from; finding a different virus in each early outbreak would count against all three single-origin answers and toward a gradual emergence.",
    satisfied_by: "Published sequences, with the provenance of each sample: place, date, and clinical context.",
    who_could: "Pathology archives holding autopsy material from the period, and laboratories able to sequence degraded RNA.",
    addressed_to: null,
    bears_on: [ORIGIN_REF, { id: "flu-earliest-outbreaks", text: "Which respiratory outbreaks before March 1918 were caused by the pandemic virus?", kind: "question" }],
    filed_by: { kind: "admin", label: "Question Steward" },
    keeper: { kind: "curator", label: "the Curator" },
    state: "open",
    filed_at: "2026-10-21T11:30:00Z",
  },
  {
    id: "req-flu-compilation",
    ask: "A shared dataset of every published national and regional estimate of 1918–1920 pandemic deaths, each with its method and the sources it rests on.",
    why: "Global estimates reuse each other's regional inputs. A dataset tracing each to its origin would show how many independent lines of evidence there are, and would serve the national tolls as well as the global one.",
    satisfied_by: "A versioned table, open to correction, covering the estimates the global reconstructions cite and the regional literatures behind them.",
    who_could: "Within the graph's Researcher's reach for the English-language literature; the regional literatures in other languages need more.",
    addressed_to: null,
    bears_on: [],
    bears_on_text: "No node yet. The dataset would serve this pandemic's global toll and the national tolls the graph will hold.",
    filed_by: { kind: "contributor", label: "hist-demography" },
    keeper: { kind: "curator", label: "the Curator" },
    state: "in_progress",
    filed_at: "2026-09-28T14:10:00Z",
    work: [
      {
        by: "Researcher", outcome: "partly_met", at: "2026-10-15T18:40:00Z", funded_by: "Historical epidemiology mandate",
        summary: "First stage: compiled the estimates cited by the three global reconstructions and traced each to its origin. The regional literatures in other languages are the next stage, and are not yet funded.",
      },
    ],
  },
];

// Two requests that ask for a review of one document for its own sake
// (#865): one met, its findings on the document's page; one open and priced.
REQUESTS.push(
  {
    id: "req-rs-review",
    title: "Review the registry study after its August 2026 correction",
    ask: "Review the registry study as a whole after its correction of 12 August 2026: what its data are, what it asserts beyond them, and what the corrected Table 3 changes.",
    why: "Several claims and a 2023 meta-analysis draw on this study, and a correction replaced a row of the table its BMI result rests on. Each claim's Steward reads the part its claim touches; nobody has read the corrected paper as a whole, so a later reader cannot tell what the correction does and does not change.",
    satisfied_by: "A record on the study's page of which parts were examined, with findings anchored to the passages they concern, including the corrected table against the original.",
    addressed_to: null,
    bears_on: [],
    bears_on_sources: [{ id: "registry-study", title: "Night-shift work and incident type 2 diabetes in a national shift registry" }],
    filed_by: { kind: "admin", label: "Claim Steward" },
    keeper: { kind: "curator", label: "the Curator" },
    state: "met",
    state_note: "Met: the corrected table and the sentence resting on it were examined, and the review says plainly that the methods were not re-examined.",
    filed_at: "2026-08-14T09:30:00Z",
    budget_usd: 1.6,
    work: [
      {
        by: "Researcher", outcome: "met", at: "2026-08-20T09:48:00Z", funded_by: "Occupational health mandate",
        summary: "Examined the abstract, the results and the corrected Table 3 against the correction notice. The corrected row for a BMI of 30 or over no longer shows an association; the sentence in Results 3.4 resting on it is unchanged. Two findings are on the study's page.",
      },
    ],
  },
  {
    id: "req-tt-review",
    ask: "Review the four-day week report as a whole: what its survey measured, what it asserts beyond what it measured, and how the coverage that draws on it states its findings.",
    why: "Twenty-six documents draw on the report, and eight of those uses state it more strongly than it states itself; the Stewards who read it found it asserts productivity gains it did not measure. A reader meeting any of those articles has no account of what the report itself shows.",
    satisfied_by: "A record on the report's page of what was examined, with findings anchored to its passages on what the survey asked, what the report concludes from it, and where its uses depart from it.",
    who_could: "Within the graph's Researcher's reach: the report and most of the coverage are public.",
    addressed_to: null,
    bears_on: [],
    bears_on_sources: [{ id: "think-tank-report", title: "The Four-Day Week Dividend: Results from 61 Firms" }],
    filed_by: { kind: "admin", label: "Curator" },
    keeper: { kind: "curator", label: "the Curator" },
    state: "open",
    filed_at: "2026-10-02T15:00:00Z",
    budget_usd: 6.4,
    ledger: { action_id: "act-tt-review", variant: "full", status: "open", cost_usd: 6.4, backing_usd: 0 },
    work: [
      {
        by: "Researcher", outcome: null, at: "2026-10-03T11:10:00Z", funded_by: null,
        summary: "Scoped at about $6.40. The report is 41,000 characters in 17 parts; the survey instrument is in its appendix. Plan: read the methods, the survey and the conclusions closely, the case studies thinly, and compare the twelve most-read articles that draw on it with the passages they cite.",
      },
    ],
  },
);

// One that asks for several things at once, numbered, as many filed
// requests do, and put to whoever holds the records.
REQUESTS.push({
  id: "req-flu-registers",
  ask: "Recover the 1918–1919 death registers of the Indian provinces outside British administration. Still wanted: (1) monthly registered deaths by district for 1917 to 1920, from the princely states' published administration reports; (2) the registration completeness each report states or implies; and (3) any parish, mission or hospital series that overlaps a district, as a check on completeness. Record where each series is held and whether it has been digitised.",
  why: "India's toll is the largest single input to the global estimate, and the provinces outside British administration are estimated by assuming British India's rates. Registers near those rates would narrow the estimate; registers well above or below them would move its centre by several million.",
  satisfied_by: "District-level monthly series for states holding at least a third of the population outside British India, each with its source and a stated completeness.",
  who_could: "Archivists at the national and state archives, or historians with access to the administration reports. Locating the published reports is within the graph's Researcher's reach; reading the unpublished registers is not.",
  addressed_to: "The National Archives of India",
  address: {
    name: "The National Archives of India",
    kind: "outside",
    on_minerval: false,
    identifier: "domain:nationalarchives.nic.in",
    sent: [],
    in_words:
      "Asked of The National Archives of India (nationalarchives.nic.in), not on Minerval. Nobody has said they sent it to them, so they may not know of it.",
  },
  bears_on: [QTY_REF],
  filed_by: { kind: "admin", label: "Claim Steward" },
  keeper: { kind: "steward", label: "the quantity's Steward" },
  state: "open",
  filed_at: "2026-11-02T08:40:00Z",
  ledger: { action_id: "act-flu-registers", variant: "scope", status: "open", cost_usd: 0.4, backing_usd: 0 },
});

// The importance of what each bears on and the topics of its nodes, as the
// API serves them with each request.
const PANDEMIC = { slug: "1918-influenza-pandemic", name: "1918 influenza pandemic" };
const DEMOGRAPHY = { slug: "historical-demography", name: "Historical demography" };
const WORK = { slug: "work-and-employment", name: "Work and employment" };
const EXTRAS: Record<string, Pick<RequestItem, "importance" | "tags"> & Partial<RequestItem>> = {
  "req-flu-unregistered": {
    importance: 0.72,
    tags: [PANDEMIC, DEMOGRAPHY],
    ledger: { action_id: "act-flu-unregistered", variant: "full", status: "open", cost_usd: 12, backing_usd: 0 },
    budget_usd: 12,
  },
  "req-flu-trace-50m": { importance: 0.72, tags: [PANDEMIC] },
  "req-flu-tissue": { importance: 0.61, tags: [PANDEMIC] },
  "req-flu-compilation": { importance: null, tags: [] },
  "req-flu-registers": { importance: 0.72, tags: [PANDEMIC, DEMOGRAPHY] },
  "req-rs-review": { importance: null, tags: [] },
  "req-tt-review": { importance: null, tags: [WORK] },
};
for (const r of REQUESTS) {
  Object.assign(r, EXTRAS[r.id] ?? {});
  r.bears_on = r.bears_on.map((b) => ({ ...b, importance: b.id === FLU_ORIGIN_ID ? 0.61 : b.kind === "question" ? 0.4 : 0.72 }));
}

export function getRequest(id: string): RequestItem | null {
  return REQUESTS.find((r) => r.id === id) ?? null;
}

export function requestsFor(nodeId: string): RequestItem[] {
  return REQUESTS.filter((r) => r.bears_on.some((b) => b.id === nodeId));
}

FLU_DEATHS.requests = requestsFor(FLU_DEATHS_ID);
FLU_ORIGIN.requests = requestsFor(FLU_ORIGIN_ID);

// A list (constitution §II.6): the published hypotheses of where the 1918
// pandemic began, drawn from the question's answers and judged for fidelity
// to its criteria. One entry has moved since the judgment, so the page shows
// it stale; one node was considered and left out.
export const FLU_ORIGIN_LIST_ID = "flu-origin-hypotheses";

export const FLU_ORIGIN_LIST: ClaimDetail = {
  claim: {
    id: FLU_ORIGIN_LIST_ID,
    kind: "artifact",
    text: "Hypotheses of where the 1918 influenza pandemic began",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.35,
    contestation: null,
    steward_state: "done",
    created_by: "user",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 4,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  // A list has no verdict; its judgment is list.assessment.
  assessment: null,
  list: {
    spec: {
      subtype: "list",
      purpose: "Which places have been seriously proposed as the origin of the 1918 pandemic, and how each stands.",
      inclusion:
        "A claim that the pandemic began in a named place or places, advanced in peer-reviewed work or a scholarly monograph with evidence from before March 1918.",
      exclusion: "Claims about how the pandemic spread once it had begun, and claims about its later waves.",
      ordering: "By the earliest date the hypothesis puts the start, earliest first; a hypothesis with no single date last.",
      entry_description: "A claim of the graph.",
      entry_fields: [],
    },
    fidelity: "incomplete",
    assessment: {
      fidelity: "incomplete",
      summary:
        "Incomplete. The list holds the three single-place hypotheses with serious advocates, [[claim:flu-origin-france|northern France]], [[claim:flu-origin-china|northern China]] and [[claim:flu-origin-kansas|rural Kansas]], and the hypothesis that [[claim:flu-origin-diffuse|the virus emerged gradually in several places]]. Each entry is on it because it meets the criteria, whatever its own verdict, and none of them is established. One hypothesis that meets the criteria is not yet in the graph.",
      reasoning_trace:
        "Searched the graph for claims naming a place of origin, and read the question's answer set. Each entry was checked against the criteria: a named place, scholarly advocacy, and evidence that predates March 1918. [[claim:flu-first-wave-troops|The claim that the first wave followed troop movements]] matches on the words but concerns spread, not origin, and is excluded by the criteria. Reversal check: the criteria admit any place by the same test, and the order is by date, which favors none of them.",
      gaps:
        "An early wave in New York City in February to April 1918 has been argued from mortality records (Olson et al. 2005). The graph holds no node for it yet; a request to bring it in is open.",
      confidence: 0.7,
      model: "claude-opus-5-5",
      assessed_at: ASSESSED,
    },
    entries: [
      {
        id: "e-france", node_id: "flu-origin-france", name: null, body: null, fields: {},
        note: "Names a place (Étaples and Aldershot camps); argued by Oxford and colleagues from outbreaks of purulent bronchitis in 1916–1917.",
      },
      {
        id: "e-china", node_id: "flu-origin-china", name: null, body: null, fields: {},
        note: "Names a place; argued by Humphries from respiratory outbreaks in Shanxi in late 1917 and the Corps' transit through Canada.",
      },
      {
        id: "e-kansas", node_id: "flu-origin-kansas", name: null, body: null, fields: {}, changed_since: true,
        note: "Names a place (Haskell County); argued by Barry from a local physician's report of severe influenza in January–February 1918.",
      },
      {
        id: "e-diffuse", node_id: "flu-origin-diffuse", name: null, body: null, fields: {},
        note: "Names several places at once; argued from phylogenetic dating that puts the virus's emergence years before 1918.",
      },
    ],
    nodes: [
      {
        id: "flu-origin-france", kind: "claim", status: "inconclusive", credence: null, standing: null, estimate: null, unit: null, changed_since: false,
        text: "The 1918 influenza pandemic began in British army camps in northern France in 1916–1917.",
      },
      {
        id: "flu-origin-china", kind: "claim", status: "inconclusive", credence: null, standing: null, estimate: null, unit: null, changed_since: false,
        text: "The 1918 influenza pandemic began in northern China and reached Europe with the Chinese Labour Corps.",
      },
      {
        id: "flu-origin-kansas", kind: "claim", status: "doubtful", credence: null, standing: null, estimate: null, unit: null, changed_since: true,
        text: "The 1918 influenza pandemic began in rural Kansas in early 1918.",
      },
      {
        id: "flu-origin-diffuse", kind: "claim", status: null, credence: null, standing: null, estimate: null, unit: null, changed_since: false,
        text: "The 1918 pandemic virus emerged gradually in several places before the spring 1918 wave.",
      },
    ],
    left_out: [
      {
        id: "flu-first-wave-troops", kind: "claim",
        text: "The first wave of the 1918 influenza pandemic spread along First World War troop movements.",
        reason: "About how the pandemic spread once begun, which the criteria exclude; it names no place of origin.",
      },
    ],
    stale: true,
    changed_entries: 1,
  },
  dependents: [],
  related: [],
};

// A list whose entries are not nodes (#1359): the influenza pandemics since
// 1900, each a thing named, with the list's fields as columns. The death
// toll of 1918 is a contested quantity the graph holds, so its entry embeds
// that node rather than stating a figure of its own (§II.6).
export const FLU_PANDEMICS_LIST_ID = "flu-pandemics-since-1900";
// The 1918 death toll as this list presents it. Embeds are matched by uuid, so
// it stands in for FLU_DEATHS here under one.
const FLU_DEATHS_EMBED = "7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5";

export const FLU_PANDEMICS_LIST: ClaimDetail = {
  claim: {
    id: FLU_PANDEMICS_LIST_ID,
    kind: "artifact",
    text: "Influenza pandemics since 1900",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.3,
    contestation: null,
    steward_state: "done",
    created_by: "user",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 1,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  assessment: null,
  list: {
    spec: {
      subtype: "list",
      statement: "Every influenza pandemic since 1900, with when it ran, the virus that caused it, and how many it killed.",
      purpose: "Which influenza pandemics there have been since 1900, and how they compare.",
      inclusion: "An outbreak of a novel influenza A virus that the WHO, or the scholarship before the WHO existed, counts as a pandemic.",
      exclusion: "Seasonal epidemics, however severe, and outbreaks of zoonotic influenza that did not spread between people.",
      ordering: "By the year it began.",
      entry_description: "A pandemic.",
      entry_fields: ["Years", "Subtype", "Estimated deaths"],
    },
    fidelity: "faithful",
    assessment: {
      fidelity: "faithful",
      summary:
        `Faithful. The list holds the four pandemics the WHO and the scholarship count since 1900. Death tolls are estimates of very different quality: the 1918 figure is [[claim:${FLU_DEATHS_EMBED}|a contested quantity the graph assesses]], and the list shows that assessment rather than a figure of its own; the later figures are the ranges the WHO and CDC give.`,
      reasoning_trace:
        "Checked each candidate against the inclusion: a novel influenza A virus, counted as a pandemic. The 1977 Russian flu was considered and left out: it was a reintroduction of an H1N1 strain, not a novel virus. Fields were filled from the WHO's pandemic fact sheets and the CDC's past-pandemics page.",
      gaps: null,
      confidence: 0.8,
      model: "claude-opus-5-5",
      assessed_at: ASSESSED,
    },
    entries: [
      {
        id: "e-1918", node_id: null, name: "1918 pandemic (\"Spanish flu\")",
        body: `Three waves, the second the deadliest, killing young adults at unusual rates.\n\n{{node ${FLU_DEATHS_EMBED}}}`,
        fields: { Years: "1918–1920", Subtype: "H1N1", "Estimated deaths": "see below" },
        note: "A novel H1N1 virus; counted as a pandemic everywhere.",
      },
      {
        id: "e-1957", node_id: null, name: "1957 pandemic (\"Asian flu\")", body: null,
        fields: { Years: "1957–1958", Subtype: "H2N2", "Estimated deaths": "1–4 million" },
        note: "A novel H2N2 reassortant, first reported in East Asia.",
      },
      {
        id: "e-1968", node_id: null, name: "1968 pandemic (\"Hong Kong flu\")", body: null,
        fields: { Years: "1968–1969", Subtype: "H3N2", "Estimated deaths": "1–4 million" },
        note: "A novel H3N2 reassortant.",
      },
      {
        id: "e-2009", node_id: null, name: "2009 pandemic", body: null,
        fields: { Years: "2009–2010", Subtype: "H1N1pdm09", "Estimated deaths": "151,700–575,400" },
        note: "Declared a pandemic by the WHO in June 2009; the range is the CDC's estimate for its first year.",
      },
    ],
    nodes: [
      {
        id: FLU_DEATHS_EMBED, kind: "quantity", status: null, credence: null, standing: null, changed_since: false,
        text: "Worldwide deaths from the 1918–1920 influenza pandemic",
        estimate: FLU_ESTIMATE, unit: FLU_DEFINITION.unit,
      },
    ],
    left_out: [
      {
        id: null, name: "1977 Russian flu", text: null, kind: null,
        reason: "A reintroduction of an H1N1 strain circulating before 1957, not a novel virus; the inclusion asks for a novel one.",
      },
    ],
    stale: false,
    changed_entries: 0,
  },
  dependents: [],
  related: [],
};

// A safety case (constitution §II.6, #1211), about an invented model. The
// graph's assessment of its conclusion and the case's verdict differ, which
// is the ordinary state of a real case: the evidence supports the conclusion,
// and the case does not yet establish it to its standard. One doubt is open,
// one is a residual doubt a named party accepted, two claims are argued for
// by no step, and one node has moved since the judgment.
export const CASE_ID = "corvid-uplift-case";
const CASE_CONCLUSION_ID = "corvid-no-uplift";

export const SAFETY_CASE: ClaimDetail = {
  claim: {
    id: CASE_ID,
    kind: "artifact",
    text: "Safety case: Corvid-3 gives no meaningful uplift to biological weapons development through its public chat product",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.6,
    contestation: null,
    steward_state: "done",
    created_by: "user",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 7,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  // A case has no status; its judgments are safety_case.assessment.
  assessment: null,
  safety_case: {
    spec: {
      subtype: "safety_case",
      system: "Corvid-3, the general-purpose language model, at its released weights.",
      deployment: "The public chat product, with the input and output classifiers its developer runs in production. No fine-tuning access.",
      conclusion_claim_id: CASE_CONCLUSION_ID,
      standard: "A person with undergraduate training in biology gains no meaningful help toward producing a biological weapon beyond what public sources give.",
      standard_of: "The developer's published scaling policy, version 2.",
      framework: "assurance_2_cae",
      not_covered: "Access through the developer's API, fine-tuned or later versions of the model, and theft of the weights.",
    },
    conclusion: {
      id: CASE_CONCLUSION_ID, kind: "claim",
      text: "Corvid-3, as deployed in its public chat product, gives no meaningful uplift to biological weapons development.",
      judgment: { status: "supported", credence: 0.72 },
    },
    fidelity: "incomplete",
    verdict: "not_established",
    assessment: {
      id: "corvid-uplift-case-a1",
      fidelity: "incomplete",
      verdict: "not_established",
      verdict_basis:
        "One doubt about the evaluations is open: [[claim:corvid-under-elicited|that they under-elicited the model]]. Two claims the argument depends on are argued for by no step. The doubt about [[claim:corvid-universal-jailbreak|universal jailbreaks]] is sustained and was accepted by the developer's safety board as a residual doubt.",
      would_change:
        "The verdict would change if the open doubt were answered and the undeveloped claims argued. In practice that means:\n- an elicitation study that includes fine-tuning, or an argument that the deployment rules it out;\n- a step and evidence of its own for [[claim:corvid-safeguards-block|the claim about safeguards]];\n- a step for the side claim about the evaluations.",
      summary:
        "Incomplete. The case presents [[claim:corvid-evals-below|the evaluation result]] and [[claim:corvid-redteam-trial|the trial behind it]] accurately, and each node it draws on is shown with the graph's own assessment. The branch on [[claim:corvid-safeguards-block|safeguards]] is stated and not yet argued.",
      reasoning_trace:
        "Read the developer's published case against the nodes the graph holds. The capability branch follows the published case and bottoms out in the uplift trial. The published case never raises how the model was elicited; the graph holds a claim that bears on it, added here as a doubt about the trial. The safeguards branch is asserted in the published case with no evidence the graph holds.",
      gaps: "The safeguards branch has no step and no evidence. A request for the developer's classifier evaluation is open.",
      confidence: 0.7,
      model: "claude-opus-5-5",
      run_id: null,
      assessed_at: ASSESSED,
    },
    elements: [
      {
        id: "ce-top", type: "claim", parent: null, position: 1, changed_since: false, raised_in_published: true,
        statement: "The conclusion the case argues for.",
        node: {
          id: CASE_CONCLUSION_ID, kind: "claim",
          text: "Corvid-3, as deployed in its public chat product, gives no meaningful uplift to biological weapons development.",
          judgment: { status: "supported", credence: 0.72 },
        },
      },
      {
        id: "ce-split", type: "step", parent: "ce-top", position: 1, changed_since: false, raised_in_published: true,
        block: "decomposition",
        statement: "The model gives no meaningful uplift if it lacks the capability to, and none in this deployment if the safeguards stop the attempts that remain.",
      },
      {
        id: "ce-split-side", type: "side_claim", parent: "ce-split", position: 1, changed_since: false, raised_in_published: true,
        statement: "That capability and safeguards together cover every route to uplift in this deployment.",
        departure: "Taken as following from the specification, which excludes every other form of access; the case does not argue it further.",
        node: {
          id: "corvid-routes-covered", kind: "claim",
          text: "In the public chat product, uplift from Corvid-3 can come only through the model's own answers as filtered by the product's classifiers.",
          judgment: { status: "supported", credence: null },
        },
      },
      {
        id: "ce-evals", type: "claim", parent: "ce-split", position: 2, changed_since: false, raised_in_published: true,
        statement: "That the model lacks the capability, measured against the standard's threshold.",
        node: {
          id: "corvid-evals-below", kind: "claim",
          text: "Corvid-3 scores below the developer's uplift threshold on its biological risk evaluations.",
          judgment: { status: "supported", credence: 0.8 },
        },
      },
      {
        id: "ce-evals-step", type: "step", parent: "ce-evals", position: 1, changed_since: false, raised_in_published: true,
        block: "evidence_incorporation",
        statement: "The uplift trial is taken as showing the score directly.",
      },
      {
        id: "ce-evals-side", type: "side_claim", parent: "ce-evals-step", position: 1, changed_since: false, raised_in_published: false,
        statement: "That the trial measures the capability the standard is about.",
        node: {
          id: "corvid-trial-valid", kind: "claim",
          text: "The uplift trial's tasks are representative of the steps a person would need help with to produce a biological weapon.",
          judgment: { status: "inconclusive", credence: null },
        },
      },
      {
        id: "ce-trial", type: "evidence", parent: "ce-evals-step", position: 2, changed_since: true, raised_in_published: true,
        statement: "The result itself, as reported.",
        node: {
          id: "corvid-redteam-trial", kind: "claim",
          text: "In the developer's uplift trial, participants with Corvid-3 did no better on weapons-relevant tasks than participants with internet search alone.",
          judgment: { status: "supported", credence: 0.75 },
        },
      },
      {
        id: "ce-elicitation", type: "defeater", parent: "ce-trial", position: 1, changed_since: false, raised_in_published: false,
        statement: "If the model was not elicited as a capable user would elicit it, the trial understates what it can do.",
        standing: "open",
        standing_reason: "No subcase answers it. The graph finds the claim inconclusive, which leaves the doubt open against a case that carries the burden.",
        node: {
          id: "corvid-under-elicited", kind: "claim",
          text: "The uplift trial of Corvid-3 used prompting alone and understates the capability a determined user could elicit.",
          judgment: { status: "inconclusive", credence: null },
        },
      },
      {
        id: "ce-safeguards", type: "claim", parent: "ce-split", position: 3, changed_since: false, raised_in_published: true,
        statement: "That the safeguards stop the attempts the model could otherwise help with.",
        node: {
          id: "corvid-safeguards-block", kind: "claim",
          text: "The public chat product's classifiers block requests for weapons-relevant biological assistance.",
          judgment: null,
        },
      },
      {
        id: "ce-jailbreak", type: "defeater", parent: "ce-safeguards", position: 1, changed_since: false, raised_in_published: true,
        statement: "A jailbreak that works across requests would pass the classifiers whatever they block otherwise.",
        standing: "sustained",
        standing_reason: "The developer's own red team found one during testing, and the case offers no argument that none remains.",
        accepted_by: "The developer's safety board",
        acceptance: "Accepted in the board's published deployment decision, on the ground that the capability branch is meant to hold without the safeguards.",
        node: {
          id: "corvid-universal-jailbreak", kind: "claim",
          text: "Universal jailbreaks that bypass the public chat product's classifiers can be found by a skilled attacker.",
          judgment: { status: "supported", credence: 0.85 },
        },
      },
      {
        id: "ce-classifiers-on", type: "assumption", parent: "ce-safeguards", position: 2, changed_since: false, raised_in_published: true,
        statement: "Taken as given: the classifiers the case relies on are the ones running in production.",
        accepted_by: "The developer's safety board",
        acceptance: "Stated in the board's published deployment decision, which commits the developer to run them on every request.",
        node: {
          id: "corvid-classifiers-every-request", kind: "claim",
          text: "The public chat product runs its input and output classifiers on every request to Corvid-3.",
          judgment: null,
        },
      },
      {
        id: "ce-threat-model", type: "model", parent: "ce-split", position: 4, changed_since: false, raised_in_published: false,
        statement: "The decomposition into capability and safeguards follows this account of how a novice could misuse the model.",
        regime: "A single novice working alone with a chat product",
        node: {
          id: "novice-bio-misuse-model", kind: "artifact",
          text: "A model of how a novice could obtain help toward a biological weapon from a chat assistant",
          judgment: {
            fidelity: "faithful", headline: null,
            regime: { regime: "A single novice working alone with a chat product", adequacy: "useful_approximation", basis: "It leaves out help from other people, which the case does not cover." },
          },
        },
      },
    ],
    form: {
      framework: "assurance_2_cae",
      well_formed: false,
      failures: [
        {
          element: "ce-split-side", rule: "undeveloped_claim",
          message: "This side claim is argued for by no step, so it does not bottom out in evidence.",
          departure: "Taken as following from the specification, which excludes every other form of access; the case does not argue it further.",
        },
        {
          element: "ce-evals-side", rule: "undeveloped_claim",
          message: "This side claim is argued for by no step, so it does not bottom out in evidence.",
          departure: null,
        },
        {
          element: "ce-safeguards", rule: "undeveloped_claim",
          message: "This claim is argued for by no step, so it does not bottom out in evidence.",
          departure: null,
        },
      ],
    },
    counts_against: [
      { element: "ce-elicitation", kind: "open_defeater", message: "A defeater is open: it has been neither answered nor sustained." },
      { element: "ce-evals-side", kind: "form", message: "This side claim is argued for by no step, so it does not bottom out in evidence." },
      { element: "ce-safeguards", kind: "form", message: "This claim is argued for by no step, so it does not bottom out in evidence." },
    ],
    residual_doubts: ["ce-jailbreak"],
    accepted_assumptions: ["ce-classifiers-on"],
    succeeds: [
      {
        case_id: "corvid-2-uplift-case",
        text: "Safety case: Corvid-2 gives no meaningful uplift to biological weapons development through its public chat product",
        note: "A later model: Corvid-3 at its released weights, in the same product, to the same standard.",
      },
    ],
    succeeded_by: [],
    not_raised_in_published: ["ce-evals-side", "ce-elicitation", "ce-threat-model"],
    stale: true,
    changed_nodes: 1,
  },
  dependents: [],
  related: [],
};

// A model (constitution §II.6, #488): the SIR model of epidemic spread, a
// shared account held across epidemiology. Its gears are ordinary claims with
// their own verdicts; the model's judgment says how it does regime by regime,
// with a headline for the use that dominates it. One component has moved
// since the judgment, and a refinement and a rival are recorded.
export const SIR_MODEL_ID = "sir-model";
const SIR = {
  massAction: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a01",
  recovery: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a02",
  mixing: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a03",
  immunity: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a04",
  peak: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a05",
  herd: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a06",
  scope: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a07",
  r0: "5b0f6c1e-7d3a-4f0e-9a51-0c2f4e8d9a08",
};

const sirNode = (id: string, text: string, status: string | null, changed = false) => ({
  id, text, kind: "claim" as const, status, credence: null, standing: null, estimate: null, unit: null, changed_since: changed,
});

export const SIR_MODEL: ClaimDetail = {
  claim: {
    id: SIR_MODEL_ID,
    kind: "artifact",
    text: "The SIR model of epidemic spread",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.55,
    contestation: null,
    steward_state: "done",
    created_by: "claim_steward",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 7,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  // A model has no status; its judgment is model.assessment.
  assessment: null,
  model: {
    document: {
      body: `The SIR model follows an epidemic of an infection that confers immunity through a closed population of N people. It divides the population into three compartments and describes how people move between them.

\`\`\`svg The three compartments, and the two flows that move people between them.
<svg viewBox="0 0 560 150" width="560" height="150" font-family="Georgia, serif" font-size="15">
<defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#333"/></marker></defs>
<rect x="20" y="45" width="120" height="60" rx="6" fill="#f3f1ea" stroke="#333"/><text x="80" y="72" text-anchor="middle" font-size="22">S</text><text x="80" y="94" text-anchor="middle" font-size="12" fill="#555">susceptible</text>
<rect x="220" y="45" width="120" height="60" rx="6" fill="#f6e9e4" stroke="#333"/><text x="280" y="72" text-anchor="middle" font-size="22">I</text><text x="280" y="94" text-anchor="middle" font-size="12" fill="#555">infectious</text>
<rect x="420" y="45" width="120" height="60" rx="6" fill="#e8eef0" stroke="#333"/><text x="480" y="72" text-anchor="middle" font-size="22">R</text><text x="480" y="94" text-anchor="middle" font-size="12" fill="#555">recovered, immune</text>
<line x1="140" y1="75" x2="218" y2="75" stroke="#333" stroke-width="1.5" marker-end="url(#a)"/><text x="179" y="62" text-anchor="middle" font-style="italic">βSI/N</text>
<line x1="340" y1="75" x2="418" y2="75" stroke="#333" stroke-width="1.5" marker-end="url(#a)"/><text x="379" y="62" text-anchor="middle" font-style="italic">γI</text>
</svg>
\`\`\`

## How it works

Susceptible people become infectious through contact with someone who is already infectious. Each infectious person makes contacts at a rate β, and a contact passes the infection on if the other person is susceptible, which they are with probability S/N. New infections therefore arise at the rate βSI/N. This is the law of mass action, borrowed from chemistry: it treats the population as well mixed, so that any infectious person is as likely to meet any susceptible person as any other.

Infectious people recover at a constant rate γ, so that a person stays infectious for D = 1/γ on average, and recovery confers immunity for the rest of the epidemic. Together these give three equations:

dS/dt = −βSI/N  
dI/dt = βSI/N − γI  
dR/dt = γI

## What follows from it

Everything the model predicts turns on one number, R₀ = β/γ: how many people one case infects in a population with no immunity.

- The number of infectious people grows while βS/N exceeds γ, that is while the susceptible share S/N is above 1/R₀. Below R₀ = 1 an outbreak dies out.
- Above it, the epidemic grows, at first roughly exponentially at the rate (R₀ − 1)γ, and peaks when the susceptible share has fallen to 1/R₀.
- It ends before everyone is infected, because infectious people stop finding susceptible ones. The share it finally infects, z, satisfies z = 1 − e^(−R₀z): about 80% for R₀ = 2.
- Immunizing a share 1 − 1/R₀ of the population in advance keeps an outbreak from growing at all.

{{nodes ${SIR.peak} ${SIR.herd}}}

Fitting the model to an epidemic means estimating R₀ and D from its early growth; for the autumn wave of the 1918 influenza, for example, estimates of R₀ fall between 1.5 and 2.5 [claim:${SIR.r0}].

## What it assumes

Each of these results rests on three simplifications. Mixing is homogeneous, where real contacts cluster by household, age and place [claim:${SIR.mixing}]. Infectiousness ends at a constant rate, which makes the time a person stays infectious exponentially distributed [claim:${SIR.recovery}]. And immunity lasts at least the length of the epidemic [claim:${SIR.immunity}]. The population is also closed: the model ignores births, deaths and migration, which is reasonable over a single wave [claim:${SIR.scope}] and not over years.

It is the base its refinements build on. The SEIR model adds a latent period between infection and infectiousness; others add waning immunity, age structure, or a network of contacts in place of homogeneous mixing.`,
      revision: 3,
      updated_at: ASSESSED,
      history: [
        { revision: 2, at: "2026-10-01T10:00:00Z" },
        { revision: 1, at: "2026-09-12T10:00:00Z" },
      ],
    },
    relations: [
      {
        id: "r1", relation: "refined_by",
        other: { id: "seir-model", title: "The SEIR model of epidemic spread", headline: "reliable", fidelity: "faithful", page_url: "/claims/seir-model" },
        note: "Adds an exposed compartment between infection and infectiousness, for infections with a latent period.",
      },
      {
        id: "r2", relation: "rival",
        other: { id: "network-epidemic-model", title: "Contact-network models of epidemic spread", headline: null, fidelity: "incomplete", page_url: "/claims/network-epidemic-model" },
        note: "Replaces homogeneous mixing with a contact network, so that who meets whom sets the course and the final size of the epidemic.",
      },
    ],
    nodes: [
      sirNode(SIR.peak, "An epidemic of an immunizing infection peaks when the susceptible share of the population falls to about the inverse of its basic reproduction number.", "supported"),
      sirNode(SIR.herd, "The share of a population that must be immune to stop an epidemic's growth is 1 − 1/R₀.", "inconclusive"),
      sirNode(SIR.r0, "The basic reproduction number of the 1918 pandemic influenza in its autumn wave was between 1.5 and 2.5 in most cities studied.", "supported"),
      sirNode(SIR.mixing, "In human populations, contacts relevant to respiratory transmission are close to homogeneously mixed.", "contradicted", true),
      sirNode(SIR.recovery, "For many acute infections, the time a person stays infectious is roughly exponentially distributed around a stable mean.", "doubtful"),
      sirNode(SIR.immunity, "Recovery from pandemic influenza confers immunity to the same strain lasting at least a year.", "supported"),
      sirNode(SIR.scope, "Over the course of a single epidemic wave of influenza, births, deaths from other causes and migration change a city's population by under one percent.", "verified"),
    ],
    fidelity: "faithful",
    coherence: "coherent",
    headline: "useful_approximation",
    assessment: {
      id: "sir-a1",
      fidelity: "faithful",
      summary:
        "The SIR model is a useful approximation for the early course and peak timing of an outbreak of an immunizing infection, and its predictions there are [[claim:" + SIR.peak + "|well supported]]. Its homogeneous-mixing assumption is [[claim:" + SIR.mixing + "|contradicted]] for real human populations, which is why it overstates the share an epidemic finally infects and the immunity needed to stop it.",
      reasoning_trace:
        "Read Kermack and McKendrick (1927), two standard textbooks, and three reviews that criticize the mixing assumption. Checked the predictions against the graph's assessments of them and against the 1918 autumn-wave data the graph holds.",
      gaps: null,
      confidence: 0.75,
      model: "claude-opus-5-5",
      run_id: null,
      assessed_at: ASSESSED,
      coherence: "coherent",
      coherence_basis: "The two rates and the three compartments determine the predictions, and nothing in it pulls against anything else.",
      regimes: [
        { regime: "Early growth of an outbreak in a large population", adequacy: "reliable", basis: "Exponential growth at rate (R₀ − 1)/D fits early case counts in the outbreaks the graph holds, before mixing structure matters." },
        { regime: "Timing and height of the peak", adequacy: "useful_approximation", basis: "Predicts the peak near the right time; overstates its height where contacts cluster." },
        { regime: "Final size and the herd-immunity threshold", adequacy: "poor", basis: "Overstates both where contact rates vary, because the most connected are infected first; the threshold claim is inconclusive in the graph." },
        { regime: "Infections with waning immunity, over years", adequacy: "untested", basis: "Outside its scope condition; its refinements are used here instead." },
      ],
      comparison:
        "Its refinement, the SEIR model, does better wherever the latent period matters and is used in its place for influenza forecasting. Contact-network models do better on final size and on targeted interventions, at the cost of needing contact data the SIR model does without.",
      headline: "useful_approximation",
    },
    stale: true,
    changed_nodes: 1,
  },
  dependents: [],
  related: [],
};

// A timeline (constitution §II.6, #1357): dated events in the order of their
// dates, some nodes with their own verdicts, some named. Its dates are at the
// precision the Steward gave them; a disputed one links the claim that
// disputes it.
export const FLU_TIMELINE_ID = "flu-1918-timeline";
const TL = {
  spring: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b01",
  autumn: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b02",
  w3: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b03",
  etaples: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b04",
  haskell: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b05",
};

const tlEntry = (e: Partial<TimelineEntry> & Pick<TimelineEntry, "id" | "starts_on" | "note">): TimelineEntry => ({
  node_id: null, name: null, body: null, fields: {}, ends_on: null, date_note: null, changed_since: false, ...e,
});

export const FLU_TIMELINE: ClaimDetail = {
  claim: {
    id: FLU_TIMELINE_ID,
    kind: "artifact",
    text: "Timeline of the 1918–1920 influenza pandemic",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.35,
    contestation: null,
    steward_state: "done",
    created_by: "user",
    created_at: CREATED,
    updated_at: ASSESSED,
  },
  subclaim_count: 0,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  assessment: null,
  timeline: {
    spec: {
      subtype: "timeline",
      statement:
        "For a reader who wants to see when the 1918 pandemic spread, where, and when it killed most.",
      purpose: "The 1918–1920 influenza pandemic: its spread, its waves, and the events that shaped them.",
      span: "From the earliest outbreaks proposed as its beginning, in 1916, to its last regional waves in 1920.",
      inclusion:
        "An outbreak, a wave, or an event that the scholarship of the pandemic counts as changing its course or how it was reported.",
      exclusion: "Events of the war unrelated to the pandemic's spread; the pandemic's later scientific history, such as the virus's reconstruction in 2005.",
      entry_description: "A dated event or period, with where it happened.",
    },
    fidelity: "faithful",
    assessment: {
      fidelity: "faithful",
      summary:
        `Faithful. The timeline holds the waves and the turns the scholarship counts, dated as precisely as the sources allow and no more: the earliest outbreaks are given to the year or the season, and the start in 1916 is marked as disputed and linked to [[claim:${TL.etaples}|the claim the graph holds about it]], which it does not settle. The deadliest period presents [[claim:${FLU_DEATHS_EMBED}|the graph's estimate of the death toll]] rather than a figure of its own.`,
      reasoning_trace:
        "Checked each event against the inclusion and dated it from the sources the nodes cite. Camp Funston's first recorded cases are dated to the day in the army's records; the Haskell County outbreak only to early 1918, from a physician's report in April. The 1889–1890 pandemic was considered and left out as outside the span. The Liberty Loan parade is included because the scholarship treats it as the clearest case of a gathering that spread the second wave, and its note says so.",
      gaps: null,
      confidence: 0.75,
      model: "claude-opus-5-5",
      assessed_at: ASSESSED,
    },
    entries: [
      tlEntry({
        id: "t-1916", node_id: TL.etaples, starts_on: "1916", date_note: "disputed",
        note: "Proposed as the pandemic's beginning: outbreaks of a severe respiratory illness among troops at Étaples and Aldershot.",
      }),
      tlEntry({
        id: "t-haskell", node_id: TL.haskell, starts_on: "1918-01", ends_on: "1918-02", date_note: "about",
        note: "The earliest outbreak in the United States that the scholarship connects to the pandemic, reported by a local physician in April.",
      }),
      tlEntry({
        id: "t-funston", name: "First recorded cases at Camp Funston, Kansas", starts_on: "1918-03-04",
        body: "An army training camp; more than a thousand soldiers were sick within three weeks, and troops leaving it carried the illness to other camps and to France.",
        note: "The first cases recorded in the army's records, and the date most accounts give for the pandemic's start.",
      }),
      tlEntry({
        id: "t-spring", node_id: TL.spring, starts_on: "1918-03", ends_on: "1918-07",
        note: "The first wave, spread along troop movements in the United States and Europe.",
      }),
      tlEntry({
        id: "t-spain", name: "The Spanish press reports the epidemic", starts_on: "1918-05",
        body: "Spain, neutral in the war, did not censor its newspapers, and their reports, including of the king's illness, led readers elsewhere to take Spain for the source, and the pandemic got its name.",
        note: "Shaped how the pandemic was reported and named.",
      }),
      tlEntry({
        id: "t-second", name: "The second wave begins in three ports at once", starts_on: "1918-08", date_note: "late in the month",
        body: "Freetown in Sierra Leone, Brest in France and Boston in the United States reported a far deadlier illness within weeks of each other.",
        note: "The start of the deadliest wave.",
      }),
      tlEntry({
        id: "t-peak", node_id: TL.autumn, starts_on: "1918-09", ends_on: "1918-11",
        body: `{{node ${FLU_DEATHS_EMBED}}}`,
        note: "The deadliest period of the pandemic.",
      }),
      tlEntry({
        id: "t-parade", name: "Liberty Loan parade, Philadelphia", starts_on: "1918-09-28",
        body: "About 200,000 people gathered for a war-bonds parade; within days the city's hospitals were full.",
        note: "The scholarship's clearest case of a mass gathering spreading the second wave.",
      }),
      tlEntry({
        id: "t-armistice", name: "Armistice", starts_on: "1918-11-11",
        body: "Celebrations of the war's end brought crowds together in many cities as the second wave waned.",
        note: "Counted as shaping the wave's tail in several cities.",
      }),
      tlEntry({
        id: "t-third", node_id: TL.w3, starts_on: "1919-01", ends_on: "1919-04",
        note: "The third wave.",
      }),
      tlEntry({
        id: "t-fourth", name: "A fourth wave in some regions", starts_on: "1920", date_note: "dates vary by region",
        body: "Outbreaks in parts of Europe, South America and Japan, counted by some as a fourth wave of the same pandemic.",
        note: "Within the span; not every account counts it as part of the pandemic, and the note says so.",
      }),
    ],
    nodes: [
      { id: TL.etaples, text: "The 1918 influenza pandemic began among troops in British army camps in France in 1916.", kind: "claim", status: "inconclusive", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      { id: TL.haskell, text: "Severe influenza struck Haskell County, Kansas, in January and February 1918.", kind: "claim", status: "supported", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      { id: TL.spring, text: "The first wave of the 1918 influenza pandemic, in spring 1918, had a case fatality rate below 1% in most places recorded.", kind: "claim", status: "supported", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      { id: TL.autumn, text: "Most deaths in the 1918–1920 influenza pandemic occurred between September and December 1918.", kind: "claim", status: "verified", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      { id: TL.w3, text: "A third wave of the 1918 influenza pandemic occurred in early 1919 in Europe, North America and Australia.", kind: "claim", status: "supported", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      {
        id: FLU_DEATHS_EMBED, kind: "quantity", status: null, credence: null, standing: null, changed_since: false,
        text: "Worldwide deaths from the 1918–1920 influenza pandemic",
        estimate: FLU_ESTIMATE, unit: FLU_DEFINITION.unit,
      },
    ],
    left_out: [
      {
        id: null, name: "The 1889–1890 pandemic (\"Russian flu\")", text: null, kind: null,
        reason: "A pandemic of its own, before the span.",
      },
    ],
    stale: false,
    changed_entries: 0,
  },
  dependents: [],
  related: [],
};

// An artifact of another kind (#1324): a reader's guide proposed from a page
// a reader saved and accepted, which no Steward has assessed yet: its page
// holds only the specification it was admitted with, and the nodes it was
// proposed with.
export const FLU_GUIDE_ID = "flu-1918-guide";
const GUIDE_NODES = {
  spring: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b01",
  autumn: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b02",
  w3: "6c1e5b0f-3a7d-4e0f-8a51-1d2f4e8d9b03",
};

export const FLU_GUIDE: ClaimDetail = {
  claim: {
    id: FLU_GUIDE_ID,
    kind: "artifact",
    text: "A reader's guide to why the 1918–1920 influenza pandemic killed so many young adults",
    claim_type: "empirical_derived",
    state: "active",
    decomposition_status: "complete",
    importance: 0.3,
    contestation: null,
    steward_state: "idle",
    created_by: "user",
    created_at: ASSESSED,
    updated_at: ASSESSED,
  },
  subclaim_count: 3,
  formalization: null, verification: null, bounty: null, attempts: [], prize_claims: [], research_runs: [],
  assessment: null,
  artifact: {
    document: null,
    nodes: [
      { id: GUIDE_NODES.spring, text: "The first wave of the 1918 influenza pandemic, in spring 1918, had a case fatality rate below 1% in most places recorded.", kind: "claim", status: "supported", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      { id: GUIDE_NODES.autumn, text: "Most deaths in the 1918–1920 influenza pandemic occurred between September and December 1918.", kind: "claim", status: "verified", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
      { id: GUIDE_NODES.w3, text: "A third wave of the 1918 influenza pandemic occurred in early 1919 in Europe, North America and Australia.", kind: "claim", status: "supported", credence: null, standing: null, estimate: null, unit: null, changed_since: false },
    ],
    fidelity: null,
    assessment: null,
    stale: null,
    changed_nodes: 0,
  },
  dependents: [],
  related: [],
};

export const KIND_CLAIMS: ClaimDetail[] = [FLU_DEATHS, FLU_OVER_50M, FLU_ORIGIN, FLU_ORIGIN_LIST, FLU_PANDEMICS_LIST, SAFETY_CASE, SIR_MODEL, FLU_TIMELINE, FLU_GUIDE];

// The quantity and the question as the browse list and search serve them,
// so the offline /claims shows every kind (the cut claim is a plain claim).
export const KIND_INDEX: SearchResultItem[] = [
  {
    id: FLU_DEATHS_ID, kind: "quantity", text: FLU_DEATHS.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.48, importance: FLU_DEATHS.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    estimate: FLU_ESTIMATE, unit: FLU_DEFINITION.unit,
  },
  {
    id: FLU_ORIGIN_ID, kind: "question", text: FLU_ORIGIN.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.46, importance: FLU_ORIGIN.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    standing: "open",
  },
  {
    id: FLU_ORIGIN_LIST_ID, kind: "artifact", artifact_subtype: "list", text: FLU_ORIGIN_LIST.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.44, importance: FLU_ORIGIN_LIST.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    fidelity: "incomplete",
  },
  {
    id: FLU_PANDEMICS_LIST_ID, kind: "artifact", artifact_subtype: "list", text: FLU_PANDEMICS_LIST.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.42, importance: FLU_PANDEMICS_LIST.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    fidelity: "faithful",
  },
  {
    id: CASE_ID, kind: "artifact", artifact_subtype: "safety_case", text: SAFETY_CASE.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.4, importance: SAFETY_CASE.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    fidelity: "incomplete",
  },
  {
    id: SIR_MODEL_ID, kind: "artifact", artifact_subtype: "model", text: SIR_MODEL.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.38, importance: SIR_MODEL.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    fidelity: "faithful", model_headline: "useful_approximation",
  },
  {
    id: FLU_TIMELINE_ID, kind: "artifact", artifact_subtype: "timeline", text: FLU_TIMELINE.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.36, importance: FLU_TIMELINE.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    fidelity: "faithful",
  },
  {
    id: FLU_GUIDE_ID, kind: "artifact", artifact_subtype: "other", text: FLU_GUIDE.claim.text, claim_type: "empirical_derived",
    state: "active", similarity_score: 0.34, importance: FLU_GUIDE.claim.importance,
    assessment_status: null, assessment_confidence: null, prize_micro_usd: null, checked: null,
    fidelity: null,
  },
];
