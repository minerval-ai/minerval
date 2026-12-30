import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "../../../auth";
import {
  accountApiConfigured,
  fetchOAuthRequest,
  type OAuthRequestView,
} from "../../../lib/account-api";
import { approveConsentAction, denyConsentAction } from "./actions";
import { PageHead } from "../../../components/PageHead";
import { listMyOrganizations } from "../../../lib/organizations-api";
import { membersOnly } from "../../../lib/members";
import { fetchMyLabels, type MyLabels } from "../../../lib/admin-api";
import { LabelChoice } from "../../../components/admin/LabelChoice";
import { GraphLabelChoice, graphLabelOptions } from "../../../components/account/GraphLabelChoice";
import { listMyGraphs } from "../../../lib/your-graph";

export const metadata: Metadata = { title: "Authorize access · Minerval" };
export const dynamic = "force-dynamic";

// The consent half of the OAuth flow for remote MCP connectors (Claude.ai,
// Cowork, ...). The API validates the client and parks the authorization
// request; this page binds the approval to the signed-in account and sends
// the browser back to the client with the code.
export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ request_id?: string; error?: string }>;
}) {
  const { request_id: requestId, error } = await searchParams;
  if (!requestId) redirect("/");
  if (!accountApiConfigured()) redirect("/");

  const session = await auth();
  if (!session?.externalId) {
    redirect(
      `/signin?callbackUrl=${encodeURIComponent(`/oauth/consent?request_id=${requestId}`)}`
    );
  }

  let request: OAuthRequestView;
  try {
    request = await fetchOAuthRequest(requestId);
  } catch {
    return (
      <Shell>
        <p>
          This authorization request doesn&apos;t exist. Start the connection
          again from your MCP client.
        </p>
      </Shell>
    );
  }

  // On a members-only deployment that holds more than one label, the person
  // approving names the label the client's tokens are made at: how far the
  // client reaches is the person's choice, so the API refuses an approval
  // without it (routes/oauth.ts).
  const labels: MyLabels | null = membersOnly()
    ? await fetchMyLabels(session!.externalId!).catch(() => null)
    : null;

  // On the public site, a person who belongs to a private graph may connect
  // the application inside it instead (docs/private-graphs.md, "A key or a
  // connection at a label"). Nothing is asked of anyone else.
  const graphLabels = membersOnly()
    ? []
    : await listMyGraphs(session!.externalId!).then(graphLabelOptions).catch(() => []);

  const actable = membersOnly()
    ? []
    : (await listMyOrganizations(session!.externalId!).catch(() => [])).filter(
        (o) => o.role === "admin" || (o.permissions ?? []).length > 0
      );

  if (request.status !== "pending" || request.expired) {
    return (
      <Shell>
        <p>
          This authorization request has expired or was already handled. Start
          the connection again from your MCP client.
        </p>
      </Shell>
    );
  }

  return (
    <Shell>
      <p>
        <strong>{request.client.name}</strong>
        {request.client.uri ? (
          <>
            {" "}
            (<a href={request.client.uri}>{request.client.uri}</a>)
          </>
        ) : null}{" "}
        is asking to connect to the Minerval claim graph as{" "}
        <strong>{session!.user?.name ?? session!.externalId}</strong>.
      </p>
      <p>
        It will be able to do what your account can do through the API: search
        and read the claim graph; propose claims, submit sources, contributions
        and appeals in your name; and spend owls from your balance on analyses,
        assessments, and grants. It cannot buy owls or manage your API keys.
        Its access lasts until you disconnect it in that application. After
        you approve, you&apos;ll be sent back to{" "}
        <code>{request.client.redirect_host}</code>.
      </p>
      {error === "gone" && (
        <p className="signin-note">
          That request had already expired; ask the client to reconnect.
        </p>
      )}
      {error === "label" && (
        <p className="signin-note">
          Choose the label the application&apos;s access reaches.
        </p>
      )}
      {error === "forbidden" && (
        <p className="signin-note">
          You may not connect an application that way. Approve it to act as
          you, or ask an administrator.
        </p>
      )}
      {error === "failed" && (
        <p className="signin-note">Approval failed; try again.</p>
      )}
      {labels?.must_choose && labels.labels.length === 0 && (
        <p className="signin-note">
          You read no label that work is done at, so there is nothing to
          connect an application to. Ask an administrator for a grant.
        </p>
      )}
      <div className="signin-options">
        <form action={approveConsentAction}>
          <input type="hidden" name="request_id" value={requestId} />
          {labels && (
            <LabelChoice
              mine={labels}
              what="The application reads what this label reads, and within that acts for you as you do: something it adds to (a conversation, a contribution) keeps its own label, and what it starts new is filed at a label it names among these, or at this one when it names none. It cannot reach past this label."
            />
          )}
          <GraphLabelChoice
            options={graphLabels}
            legend="Connect it to"
            publicNote={
              actable.length > 0
                ? "it reads and writes the public graph for you, and reads no private graph but those of the organizations you tick below"
                : "it reads and writes the public graph for you, and nothing of a private graph"
            }
            privateNote="it reads this and the public graph, files what it adds here, and writes nothing to the public graph"
          />
          {actable.length > 0 && (
            // The organizations the person may act for (docs/organizations.md,
            // "Naming an organization on a call" and "Other credentials"): the
            // client acts as the person and, on the calls that name one, as
            // it; or it is made for one of them and acts as nothing else.
            <fieldset className="consent-acting">
              <legend>Connect it to act as</legend>
              <label>
                <input type="radio" name="acting_for" value="" defaultChecked />
                <span>
                  you, and also, when you ask it to, as{" "}
                  <small className="acct-detail">
                    where ticked, it can read that organization&rsquo;s private graph, act publicly in its name and spend its owls, each as
                    far as you may there; an admin of it can see this connection and end that. It applies where the application is
                    connected to the public graph.
                  </small>
                </span>
              </label>
              <div className="consent-also">
                {actable.map((o) => (
                  <label key={o.id}>
                    <input type="checkbox" name="may_act_for" value={o.id} defaultChecked /> {o.name}
                  </label>
                ))}
              </div>
              {actable.map((o) => (
                <label key={o.id}>
                  <input type="radio" name="acting_for" value={o.id} /> {o.name} alone, with what you may do as it
                </label>
              ))}
            </fieldset>
          )}
          <button className="signin-button" type="submit">
            Approve
          </button>
        </form>
        <form action={denyConsentAction}>
          <input type="hidden" name="request_id" value={requestId} />
          <button className="signin-button" type="submit">
            Deny
          </button>
        </form>
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="col">
      <PageHead title="Connect an application" />
      {children}
    </div>
  );
}
