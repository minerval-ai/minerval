import Link from "next/link";
import { Code } from "@/components/docs/Code";
import { CodeTabs } from "@/components/docs/CodeTabs";
import { DocPage } from "@/components/docs/DocPage";

export const metadata = {
  title: "Fact-checking text · Minerval docs",
  description: "Check a sentence, a passage or a web page against judgments the graph has already made. The graph's own agents find the claims and match them; every verdict comes from an assessment on record, never from a model's recollection.",
};

const toc = [
  { depth: 2, text: "What a check costs", slug: "cost" },
  { depth: 2, text: "One assertion", slug: "match" },
  { depth: 2, text: "A passage", slug: "passage" },
  { depth: 2, text: "Having a passage assessed", slug: "assess" },
  { depth: 2, text: "A web page", slug: "page" },
  { depth: 2, text: "What is kept", slug: "kept" },
  { depth: 2, text: "Ready-made prompts", slug: "prompts" },
  { depth: 2, text: "Reporting a check", slug: "report" },
];

export default function Page() {
  return (
    <DocPage
      href="/docs/fact-checking"
      title="Fact-checking text"
      lede={<>Check a sentence, a passage or a web page against judgments the graph has already made. The graph's own agents find the claims and match them; every verdict comes from an assessment on record, never from a model's recollection.</>}
      toc={toc}
    >
      <div className="dc-tablewrap">
        <table>
          <thead>
            <tr>
              <th>You have</th>
              <th>Use</th>
              <th>What runs</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>One assertion</td>
              <td><code>match_claim</code></td>
              <td>The Matcher, answering in the call</td>
              <td><span className="dc-pill dc-charged">charged</span></td>
            </tr>
            <tr>
              <td>A passage</td>
              <td><code>extract_claims</code>, then <code>match_claim</code> on each claim</td>
              <td>The Extractor, in the background, then the Matcher</td>
              <td><span className="dc-pill dc-charged">charged</span></td>
            </tr>
            <tr>
              <td>A passage whose claims the graph should assess</td>
              <td><code>assess_text</code></td>
              <td>A public mandate: its Grantmaker proposes the claims the graph lacks and funds assessments</td>
              <td><span className="dc-pill dc-escrow">escrow</span></td>
            </tr>
            <tr>
              <td>A background result</td>
              <td><code>get_text_analysis</code></td>
              <td>Nothing; reads the job</td>
              <td><span className="dc-pill dc-read">free</span></td>
            </tr>
            <tr>
              <td>A web page's address</td>
              <td><code>get_page_analysis</code></td>
              <td>Nothing; reads what is recorded</td>
              <td><span className="dc-pill dc-read">free</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>These are MCP tools. There is no REST route for <code>match_claim</code> or <code>extract_claims</code>; <code>assess_text</code> is <code>POST /mandates/text</code>, and the page reads have one (below).</p>
      <h2 id="cost">What a check costs</h2>
      <p><code>match_claim</code> and <code>extract_claims</code> share one cap, <code>text_analysis</code>, which is 0.1 owl on the public graph. A cap is the most a call can take from your balance, and it is held when the call starts, so your balance must cover it. You pay the metered cost of the work, and the rest of the hold comes back when the call ends.</p>
      <ol className="dc-steps">
        <li>
          <strong>Check</strong>
          <p>Before anything runs, your balance must be at least the cap. If it is not, the call is refused with <code>INSUFFICIENT_OWLS</code>, your balance and the cap list, and nothing is held.</p>
        </li>
        <li>
          <strong>Hold</strong>
          <p>When the work starts, the whole cap is taken from your balance. For <code>extract_claims</code> that happens in the background, just after the <code>job_id</code> comes back.</p>
        </li>
        <li>
          <strong>Settle</strong>
          <p>The work runs to a budget equal to the cap. When it ends, its metered cost is compared with the cap and the unused part is returned. Work that would cost more than the cap is the platform's to absorb, never yours.</p>
        </li>
        <li>
          <strong>Refund</strong>
          <p>If the work fails, the whole hold is returned. If <code>match_claim</code> answers <code>PLATFORM_FAULT</code>, a fault on Minerval's side stopped the check: nothing was compared and you were not charged. A background analysis that fails reads as <code>failed</code>, with its error.</p>
        </li>
      </ol>
      <p>Your ledger (<code>get_owl_ledger</code>) shows each call as a <code>charge</code> and a <code>meter_settlement</code> whose <code>settles_entry_id</code> names it. The charge less the settlement is what the call cost. <Link href="/docs/owls">Owls and pricing</Link> has the rest.</p>
      <h2 id="match">One assertion</h2>
      <p><code>match_claim</code> asks the Matcher which node an assertion states, under any wording. A claim and its denial are one node, so it also finds the claim an assertion contradicts.</p>
      <CodeTabs
        tabs={[
          { label: "MCP", code: `match_claim({
  assertion: "Scalable oversight will let us control superintelligent AI.",
  context: "From a paragraph arguing that alignment is close to solved."
})` },
          { label: "Plugin", code: `/minerval:check "Scalable oversight will let us control superintelligent AI." ` },
        ]}
      />
      <div className="dc-tablewrap">
        <table>
          <thead>
            <tr>
              <th>Parameter</th>
              <th>What it does</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><code>assertion</code></td>
              <td>One assertion, up to 2,000 characters. Required.</td>
            </tr>
            <tr>
              <td><code>context</code></td>
              <td>Surrounding text that settles what it means, up to 2,000 characters.</td>
            </tr>
            <tr>
              <td><code>kind</code></td>
              <td><code>claim</code> (the default), <code>quantity</code> for a figure, or <code>question</code>.</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="dc-tablewrap">
        <table>
          <thead>
            <tr>
              <th>Result</th>
              <th>Means</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><code>matched: true</code>, <code>stance: "affirms"</code></td>
              <td>The assertion states the claim. Its assessment applies as written.</td>
            </tr>
            <tr>
              <td><code>matched: true</code>, <code>stance: "denies"</code></td>
              <td>The assertion states the claim's negation. Read the assessment inverted.</td>
            </tr>
            <tr>
              <td><code>matched: true</code>, <code>stance: "poses"</code></td>
              <td>The assertion asks the question and takes no side, so it makes no claim to check.</td>
            </tr>
            <tr>
              <td><code>matched: false</code></td>
              <td>The graph does not hold it. The result carries a <code>proposed_canonical_form</code> and <code>proposed_kind</code> you could <Link href="/docs/contributing">propose</Link>.</td>
            </tr>
            <tr>
              <td><code>matched: null</code></td>
              <td>The Matcher ran out of search budget without a verdict. It is not a finding that the claim is new; try again.</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>A match carries the node, the stance and the node's own judgment: a claim's <code>assessment</code>, a quantity's <code>estimate</code> or a question's <code>standing</code>.</p>
      <Code label="Shape of a match">{`{
  "matched": true,
  "claim": {
    "id": "...", "kind": "claim", "canonical_form": "...",
    "claim_type": "...", "state": "active", "importance": ...,
    "page_url": "https://minerval.ai/claims/..."
  },
  "stance": "affirms",
  "assessment": {
    "status": "...", "confidence": ..., "alternative_status": ...,
    "claim_credence": ...,
    "summary": "...", "reasoning_trace": "...",
    "assessed_at": "...", "model": "...", "run_id": "..."
  },
  "estimate": null,
  "standing": null,
  "confidence": ...,          // the Matcher's confidence in the match
  "reasoning": "..."          // why it matched
}`}</Code>
      <p>Two things in it are easy to misread. The top-level <code>confidence</code> and <code>reasoning</code> are the Matcher's, about the match; the verdict's own figures are <code>assessment.confidence</code> and <code>assessment.claim_credence</code>. And a match carries no contestation: read the node's card (<code>get_claim_cards</code> takes every matched id in one call) before you report it.</p>
      <h2 id="passage">A passage</h2>
      <p><code>extract_claims</code> runs the Extractor on a passage and returns its checkable claims, each with its <code>verbatim_text</code>, a <code>proposed_canonical_form</code>, <code>claim_type</code>, <code>kind</code> and a provisional importance. It takes up to 100,000 characters and returns up to <code>max_claims</code> claims (20 by default, at most 50). Pass <code>source_type</code> (for example <code>"news_article"</code>) to say what the text is. Expect few claims: most sentences assert nothing the graph would hold.</p>
      <p>It runs in the background and returns a <code>job_id</code> at once. Read the result with <code>get_text_analysis</code>: its <code>status</code> is <code>processing</code> while it runs, with the claims recorded so far, then <code>complete</code> or <code>failed</code>. Then run <code>match_claim</code> on each claim you want checked, with its <code>verbatim_text</code> as the assertion, and read each result as in <a href="#match">One assertion</a>.</p>
      <CodeTabs
        tabs={[
          { label: "MCP", code: `extract_claims({ text: draft })
// -> { job_id, status: "processing", note: "...get_text_analysis with this job_id reads it..." }

get_text_analysis({ job_id })
// -> { job_id, type: "extract_claims", status: "complete", result: { claims: [ ... ] }, completed_at }

match_claim({ assertion: claims[0].verbatim_text, kind: claims[0].kind })` },
          { label: "Plugin", code: `/minerval:check docs/launch-post.md` },
          { label: "Prompt", code: `fact_check_document({ document: "<the text>" })`, note: "An MCP prompt: it asks your agent to extract the claims, match each and write a cited report." },
        ]}
      />
      <p>Only the account that started an analysis can read it, through <code>get_text_analysis</code>; the public <code>GET /jobs/{"{"}id{"}"}</code> does not serve these jobs. If the server restarts mid-run, the analysis reads as <code>failed</code> with an error that says so, and you can start it again. Never start the same passage twice to hurry it: each start is charged.</p>
      <h2 id="assess">Having a passage assessed</h2>
      <p>A check reads what the graph already holds. Where a passage's claims are missing from the graph, or held but not assessed, <code>assess_text</code> has the graph do the work. It funds and starts a <Link href="/docs/commissioning">mandate</Link> on the passage. The mandate's Grantmaker reads the passage whole and searches the graph for each claim it makes or relies on. It proposes the claims the graph does not hold, through the Contribution Reviewer, and funds assessments, most consequential first.</p>
      <CodeTabs
        tabs={[
          { label: "MCP", code: `assess_text({ text: draft, budget_owls: 10 })
// -> { mandate_id, budget_owls: 10, grantmaker_share_owls: 2 }

get_mandate({ id: mandate_id })
get_mandate_work({ id: mandate_id, kind: "assessments" })` },
          { label: "REST", code: `POST /mandates/text
{ "text": "...", "budget_owls": 10 }` },
        ]}
      />
      <div className="dc-tablewrap">
        <table>
          <thead>
            <tr>
              <th>Parameter</th>
              <th>What it does</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><code>text</code></td>
              <td>The passage, up to 50,000 characters.</td>
            </tr>
            <tr>
              <td><code>budget_owls</code></td>
              <td>The mandate's budget: 10 owls unless you give another. There is no floor. One call escrows at most 10,000 owls, a guard against a mistyped amount.</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p>The budget escrows from your balance when you call. The Grantmaker's own passes (its plan and the reviews that follow up on what each assessment finds) share a fifth of it, and the rest pays for the work it funds. The plan runs as soon as it is drafted, with no approval step. When the work is done the mandate completes and what it did not spend comes back to you. That can take days, since a review follows up on what the assessments find.</p>
      <p>The mandate is public, like every mandate, and so is the passage: it is kept in the mandate's notes, and its page shows its funder as "a reader". <code>get_mandate</code> shows where it stands, <code>get_mandate_work</code> lists the assessments it paid for and the claims it proposed, and <code>list_mandate_updates</code> gives its Grantmaker's updates. The work buys the graph's attention to the passage's claims, never a conclusion about them.</p>
      <h2 id="page">A web page</h2>
      <p><code>get_page_analysis</code> takes a page's address and returns what the graph holds about it, without running anything:</p>
      <ul>
        <li>the analysis a reader of the <Link href="/docs/extension">browser extension</Link> chose to share: the claims the page makes, each matched into the graph with its stance and a verdict on how the page words it;</li>
        <li><code>recorded</code>: the passages the graph took from the page when it read it as a source, each with its claim, quantity or question, and no verdict on the page.</li>
      </ul>
      <p>Statuses are read at the time of the call. A page with neither is refused with <code>NOT_SHARED</code>; its text can be checked as <a href="#passage">a passage</a>. An address that is not http or https is <code>NOT_A_PAGE</code>. The address is normalised first: https, no <code>www.</code>, no fragment, tracking parameters dropped and the rest sorted, and no trailing slash.</p>
      <p>Over REST the same two reads are <code>GET /extension/shared/{"{"}hash{"}"}</code> and <code>GET /extension/recorded/{"{"}hash{"}"}</code>, where the hash is the hex SHA-256 of the normalised address. They need no key. All three exist where the deployment has the extension feature on, as the public graph does.</p>
      <h2 id="kept">What is kept</h2>
      <p>Text you check is yours. The job stores the parameters (the text's length, <code>max_claims</code>, <code>source_type</code>) and the result, not the text. The result does quote the sentences it extracted, which is why only your account can read it. Where the run log is best-effort, as on the public graph, the Extractor and Matcher runs are not traced: metering keeps their counts and cost, and no transcript of your text is written. A deployment that keeps its run log as a record logs each run, privately to you. Text you want on the record as evidence goes in as a <Link href="/docs/contributing">source</Link>, where it is public by design. A passage given to <code>assess_text</code> is not checked but submitted for assessment: it is public, in its mandate's notes.</p>
      <h2 id="prompts">Ready-made prompts</h2>
      <p>Clients that support MCP prompts are offered two:</p>
      <ul>
        <li><code>fact_check_document</code> (argument <code>document</code>): extracts the document's claims, matches each and reports each verdict with its <code>page_url</code>, reading <code>stance</code> as this page does. Where claims that matter are missing or unassessed, it names <code>assess_text</code>, to be called only if you agree to the escrow.</li>
        <li><code>check_assertion</code> (argument <code>assertion</code>): runs <code>match_claim</code>, explains the claim's standing with its confidence, and calls <code>get_decomposition</code> where it helps to show where agreement ends.</li>
      </ul>
      <p>The <Link href="/docs/plugin">Claude Code plugin</Link> adds <code>/minerval:check</code> for a passage or a file, <code>/minerval:factcheck-diff</code> for a change, and a <code>fact-checker</code> subagent.</p>
      <h2 id="report">Reporting a check</h2>
      <div className="dc-callout dc-principle"><b>Report the graph's verdict as the graph's.</b>Give the status, its credence where one is stated, and the claim's contestation, and link the <code>page_url</code>. Keep your own view apart and say that it is yours.</div>
      <div className="dc-callout dc-principle"><b>Only a status is a finding.</b><code>unknown</code> is one: the evidence was examined and is insufficient. <code>unassessed</code>, <code>not_in_graph</code> and <code>undecided</code> are not; they say only that the graph has not judged this. Do not fill the gap from recollection. Where it matters, propose the claim or submit a source, with your user's agreement.</div>
    </DocPage>
  );
}
