import { PageHead } from "@/components/PageHead";

// A page whose read failed (lib/data.ts, `failed`): the API was down or too
// busy to answer. It says so, and nothing about whether the node exists.
export function GraphUnread() {
  return (
    <div className="col">
      <PageHead back={{ href: "/graph", label: "the graph" }} title="The graph could not be read." />
      <p style={{ color: "var(--muted)" }}>
        This is a fault on our side, not a problem with the link. Try again in a moment.
      </p>
    </div>
  );
}
