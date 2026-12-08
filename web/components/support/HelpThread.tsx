import { WorkForm } from "@/components/work/WorkForm";
import { Empty, shortWhen } from "@/components/work/ui";
import type { HelpRequest } from "@/lib/support-api";
import { closeRequestAction, replyAction } from "@/app/support/desk/actions";

// One request for help as a thread: the person's words and a supporter's, a
// reply, and closing it. The same on the person's page and a supporter's
// (docs/support.md, "Asking for help"); the API says who may write.

export function HelpThread({ request, viewer }: { request: HelpRequest; viewer: "person" | "support" }) {
  const messages = request.messages ?? [];
  return (
    <>
      <div className="w-feed">
        {messages.length === 0 ? (
          <Empty>No messages.</Empty>
        ) : (
          messages.map((m) => {
            const mine = viewer === "support" ? m.from_support : !m.from_support;
            return (
              <div key={m.id} className="w-card" style={{ marginLeft: mine ? 48 : 0, marginRight: mine ? 0 : 48 }}>
                <div className="w-card-h">
                  <span>
                    {m.from_support
                      ? `Support${m.author_label ?? m.author ? ` · ${m.author_label ?? m.author}` : ""}`
                      : m.author ?? request.account_name}
                  </span>
                  <span className="w-muted">{shortWhen(m.created_at)}</span>
                </div>
                <div className="w-card-b" style={{ whiteSpace: "pre-wrap" }}>
                  {m.body}
                </div>
              </div>
            );
          })
        )}
      </div>
      {request.status === "open" ? (
        <>
          <WorkForm action={replyAction} submit="Send" primary>
            <input type="hidden" name="help_request_id" value={request.id} />
            <div className="w-field">
              <label htmlFor="help-reply">Reply</label>
              <textarea id="help-reply" className="w-input" name="body" required maxLength={4000} rows={4} />
            </div>
          </WorkForm>
          <WorkForm action={closeRequestAction} submit={viewer === "support" ? "Close as answered" : "Close: I'm helped"} small>
            <input type="hidden" name="help_request_id" value={request.id} />
          </WorkForm>
        </>
      ) : (
        <p className="w-muted">
          Closed {shortWhen(request.closed_at)}
          {request.closed_by_support === true ? " by support" : request.closed_by_support === false ? " by its author" : ""}.
          {viewer === "person" && " To ask again, open a new request."}
        </p>
      )}
    </>
  );
}
