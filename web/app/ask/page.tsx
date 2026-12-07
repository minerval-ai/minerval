import type { Metadata } from "next";
import Link from "next/link";
import { auth } from "../../auth";
import {
  accountApiConfigured,
  type AssistantHome,
} from "../../lib/account-api";
import { loadAssistantHome } from "../../lib/assistant-home";
import { PageHead } from "@/components/PageHead";
import { AssistantConversation } from "./AssistantConversation";
import { fetchMyLabels, type MyLabels } from "../../lib/admin-api";
import { loadStanding } from "../../lib/standing";
import { loadOwlSource } from "../../lib/load-owl-source";
import type { OwlSource } from "../../lib/owl-source";
import { fetchGuestTerms, getAssistantHome } from "../../lib/account-api";
import { fetchConnection, fetchPublicAssistantOffered } from "../../lib/outside-api";
import { currentGuest } from "../../lib/guest";

// Owls as the API counts them (micro-USD at face value, 1 owl = 1e6).
const owlsToMicro = (owls: number) => Math.round(owls * 1_000_000);

export const metadata: Metadata = {
  title: "Ask · Minerval",
  description:
    "The Minerval Assistant: an agent that works for you with your account's tools, reading the graph, and proposing, contributing and commissioning work when you say so.",
};
export const dynamic = "force-dynamic";

const LEDE = (
  <>
    The Assistant works for you. It reads the graph, says what the graph holds and where its own
    view differs, and can propose, contribute and commission work with your account when you say
    so. It has every tool your own agent would have <Link href="/docs">over MCP</Link>, and
    nothing more. Its work is charged in owls at what it costs, as it runs; anything that spends
    owls on the graph or publishes under your name waits for you.
  </>
);

// A new conversation with the Assistant (#646). ?node= opens it from a node's
// page, which the Assistant is told; ?q= carries a question written on
// another page's ask box, not yet sent; with ?send=1 (the home page's box) it
// is sent as the page opens, where nothing is left for the person to choose.
export default async function AskPage({
  searchParams,
}: {
  searchParams: Promise<{ node?: string; q?: string; send?: string }>;
}) {
  const { node, q, send } = await searchParams;
  const sendOnOpen = send === "1" && !!q?.trim();
  const session = await auth();

  let home: AssistantHome | null = null;
  let labels: MyLabels | null = null;
  let owlSource: OwlSource = { kind: "none" };
  // Where the person may ask the public graph's own Assistant as the
  // organisation (docs/outward-acts.md, "Asking the public Assistant"): a
  // members-only deployment connected to minerval.ai, to a person who may act
  // there. Nothing is read from the public graph to know it.
  let publicGraph: { organisation: string | null } | null = null;
  if (session?.externalId && accountApiConfigured()) {
    const externalId = session.externalId;
    // Read side by side. The home is shared with the sidebar's read. A
    // members-only deployment with more than one label asks which one the
    // conversation works at. Where owls come from here is what the notice
    // says when the balance is 0.
    [home, labels, owlSource, publicGraph] = await Promise.all([
      loadAssistantHome(externalId).catch(() => null),
      loadStanding().then((standing) =>
        standing.state === "signed_in" ? fetchMyLabels(externalId).catch(() => null) : null
      ),
      loadOwlSource(externalId),
      loadStanding().then(async (standing) => {
        if (standing.state !== "signed_in") return null;
        const offered = await fetchPublicAssistantOffered(externalId).catch(() => false);
        if (!offered) return null;
        const connection = await fetchConnection(externalId).catch(() => null);
        return { organisation: connection?.organization?.name ?? null };
      }),
    ]);
  }
  // Where signing in returns to: the question written on another page.
  const here = `/ask${
    node || q
      ? `?${new URLSearchParams({
          ...(q ? { q } : {}),
          ...(node ? { node } : {}),
          ...(sendOnOpen ? { send: "1" } : {}),
        })}`
      : ""
  }`;

  // A visitor with no account may try the Assistant as a guest
  // (docs/accounts.md, "Guests"), on terms the page states first. A browser
  // that is already a guest picks up where it is.
  if (!session?.externalId && accountApiConfigured()) {
    const guestId = await currentGuest();
    const [offer, guestHome] = await Promise.all([
      fetchGuestTerms().catch(() => null),
      guestId ? getAssistantHome(guestId, "self").catch(() => null) : Promise.resolve(null),
    ]);
    if (guestHome?.guest || offer?.offered) {
      const terms = guestHome?.guest ?? offer!.terms;
      return (
        <AssistantConversation
          key={here}
          initial={null}
          models={guestHome?.models ?? offer?.models ?? []}
          balanceMicroUsd={guestHome ? guestHome.balance_micro_usd : owlsToMicro(terms.owls)}
          allowedAlways={[]}
          kindLabels={guestHome?.allowed_kinds.labels ?? {}}
          owlSource={{ kind: "none" }}
          guest={terms}
          {...(node && /^[0-9a-f-]{36}$/i.test(node) ? { nodeId: node } : {})}
          {...(q ? { question: q.slice(0, 2000) } : {})}
          sendOnOpen={sendOnOpen}
        >
          <div className="ask-welcome">
            <h2>What do you want to know or do?</h2>
            <p>{LEDE}</p>
            {guestHome && guestHome.conversations.length > 0 && (
              <p className="order-caption">
                Your conversations as a guest:{" "}
                {guestHome.conversations.slice(0, 5).map((c, i) => (
                  <span key={c.id}>
                    {i > 0 ? " · " : ""}
                    <Link href={`/ask/c/${c.id}`}>{c.title || "Untitled"}</Link>
                  </span>
                ))}
              </p>
            )}
          </div>
        </AssistantConversation>
      );
    }
  }

  if (!session?.externalId || !home) {
    return (
      <div className="col account">
        <PageHead title="Ask" lede={LEDE} />
        {!session?.externalId ? (
          <p className="order-line">
            <Link href={`/signin?callbackUrl=${encodeURIComponent(here)}`}>Sign in</Link> to talk
            to the Assistant. Searching and reading the graph need no account.
          </p>
        ) : (
          <p className="order-line">The Assistant is not available right now.</p>
        )}
      </div>
    );
  }

  return (
    <AssistantConversation
      // A different question or node is a different new conversation.
      key={here}
      initial={null}
      models={home.models}
      balanceMicroUsd={home.balance_micro_usd}
      allowedAlways={home.allowed_kinds.always}
      kindLabels={home.allowed_kinds.labels}
      startLabels={labels}
      publicGraph={publicGraph}
      owlSource={owlSource}
      {...(node && /^[0-9a-f-]{36}$/i.test(node) ? { nodeId: node } : {})}
      {...(q ? { question: q.slice(0, 2000) } : {})}
          sendOnOpen={sendOnOpen}
    >
      <div className="ask-welcome">
        <h2>What do you want to know or do?</h2>
        <p>{LEDE}</p>
      </div>
    </AssistantConversation>
  );
}
