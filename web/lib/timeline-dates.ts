// A timeline's dates (constitution §II.6, #1357). A date is written to the
// precision known: "1918", "1918-03" or "1918-03-04", with a year before the
// common era negative ("-0490"). These read one in words, and say how two
// compare.

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export interface PartialDate {
  year: number;
  month: number | null;
  day: number | null;
}

const DATE = /^(-?\d{1,6})(?:-(\d{2})(?:-(\d{2}))?)?$/;

export function parseDate(s: string | null | undefined): PartialDate | null {
  const m = s ? DATE.exec(s.trim()) : null;
  if (!m) return null;
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : null;
  const day = m[3] ? Number(m[3]) : null;
  if (month !== null && (month < 1 || month > 12)) return null;
  if (day !== null && (day < 1 || day > 31)) return null;
  return { year, month, day };
}

function yearWords(y: number): string {
  return y < 0 ? `${-y} BCE` : y === 0 ? "1 BCE" : String(y);
}

/** "4 March 1918", "March 1918", "1918", "490 BCE". */
export function dateWords(s: string): string {
  const d = parseDate(s);
  if (!d) return s;
  const parts = [d.day !== null ? String(d.day) : null, d.month !== null ? MONTHS[d.month - 1] : null, yearWords(d.year)];
  return parts.filter(Boolean).join(" ");
}

/**
 * A date or a period in words: "4 March 1918", "March–July 1918",
 * "28 September – 11 November 1918", "1918–1920". What the two ends share is
 * said once.
 */
export function whenWords(start: string, end: string | null | undefined): string {
  const a = parseDate(start);
  const b = end ? parseDate(end) : null;
  if (!a) return end ? `${start} – ${end}` : start;
  if (!b) return dateWords(start);
  if (a.year !== b.year) {
    if (a.month === null && b.month === null) return `${yearWords(a.year)}–${yearWords(b.year)}`;
    return `${dateWords(start)} – ${dateWords(end!)}`;
  }
  const y = yearWords(a.year);
  if (a.month === null || b.month === null) return a.month === null && b.month === null ? y : `${dateWords(start)} – ${dateWords(end!)}`;
  if (a.day === null || b.day === null) {
    if (a.day === null && b.day === null) return a.month === b.month ? `${MONTHS[a.month - 1]} ${y}` : `${MONTHS[a.month - 1]}–${MONTHS[b.month - 1]} ${y}`;
    return `${dateWords(start)} – ${dateWords(end!)}`;
  }
  if (a.month === b.month) return a.day === b.day ? dateWords(start) : `${a.day}–${b.day} ${MONTHS[a.month - 1]} ${y}`;
  return `${a.day} ${MONTHS[a.month - 1]} – ${b.day} ${MONTHS[b.month - 1]} ${y}`;
}

/** The year a date falls in, for the timeline's year marks. */
export function yearOf(s: string): number | null {
  return parseDate(s)?.year ?? null;
}

export function yearLabel(y: number): string {
  return yearWords(y);
}
