import { Empty, Table, shortWhen } from "@/components/work/ui";

// What support has done to one account, each act with its reason: on a
// supporter's view of the account, and on the person's own help page
// (docs/support.md).

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, ""));

export function ActsTable({ acts }: { acts: Array<{ id: string; what: string; reason: string; owls: number; by: string; by_label?: string; created_at: string }> }) {
  if (acts.length === 0) return <Empty>Nothing yet.</Empty>;
  return (
    <Table label="Support acts">
      <thead>
        <tr>
          <th>When</th>
          <th>What</th>
          <th className="w-num">Owls</th>
          <th>Reason</th>
          <th>By</th>
        </tr>
      </thead>
      <tbody>
        {acts.map((a) => (
          <tr key={a.id}>
            <td className="w-muted">{shortWhen(a.created_at)}</td>
            <td>{a.what}</td>
            <td className="w-num">{a.owls > 0 ? fmt(a.owls) : ""}</td>
            <td>{a.reason}</td>
            <td className="w-muted">{a.by_label ?? a.by}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
