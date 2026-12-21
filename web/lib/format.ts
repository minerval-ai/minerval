// Shared formatting for money and dates. Every prize and bounty amount on
// the site renders through formatOwls (docs/mathematics.md §8.1, §11.1): a
// bounty is denominated in owls, held against the posting mandate's escrow,
// and never shown as dollars. formatUsd remains for metered compute costs
// on surfaces that are not prize surfaces.

// micro-USD at cost → "2,500 owls", "250 owls", "12.5 owls" (a fraction only
// when the amount has one), "1 owl". One owl is one dollar of metered work.
export function formatOwls(micro: number): string {
  const owls = Math.round((micro / 1_000_000) * 100) / 100;
  const body = Math.abs(owls).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const sign = owls < 0 ? "−" : "";
  return `${sign}${body} ${Math.abs(owls) === 1 ? "owl" : "owls"}`;
}

// micro-USD → "$2,500", "$84", "$0.42". Whole dollars carry no cents; anything
// else shows two places. Negative amounts take a real minus sign.
export function formatUsd(micro: number): string {
  const sign = micro < 0 ? "−" : "";
  const dollars = Math.abs(micro) / 1_000_000;
  const whole = Number.isInteger(dollars);
  const body = dollars.toLocaleString("en-US", {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${sign}$${body}`;
}

// The short date the site's meta lines use ("Mar 12, 2026").
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  return isNaN(d.getTime())
    ? "–"
    : d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

// The long date running prose uses ("12 March 2026").
export function fmtDateLong(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "–";
  const month = d.toLocaleDateString("en-US", { month: "long" });
  return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}`;
}

// A date with its time of day, for something that happens at a set hour ("12 March 2026, 14:05 UTC").
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "–";
  const two = (n: number) => String(n).padStart(2, "0");
  return `${fmtDateLong(iso)}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

// Days from now to an ISO instant, floored at zero; null when unparseable.
export function daysUntil(iso: string | null | undefined, now = Date.now()): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (isNaN(t)) return null;
  return Math.max(0, Math.ceil((t - now) / 86_400_000));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A date at the precision it was recorded: "2022", "Mar 2022", "Mar 12, 2022". */
export function partialDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const m = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(iso);
  if (!m) return iso;
  const [, y, mo, d] = m;
  if (!mo) return y!;
  const month = MONTHS[Number(mo) - 1] ?? mo;
  if (!d) return `${month} ${y}`;
  return `${month} ${Number(d)}, ${y}`;
}
