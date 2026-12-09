// A timeline's dates in words (#1357), at the precision they are given.
import { describe, it, expect } from "vitest";
import { dateWords, parseDate, whenWords, yearOf } from "../../../web/lib/timeline-dates";

describe("timeline dates", () => {
  it("reads a date at its precision", () => {
    expect(dateWords("1918")).toBe("1918");
    expect(dateWords("1918-03")).toBe("March 1918");
    expect(dateWords("1918-03-04")).toBe("4 March 1918");
    expect(dateWords("-0490")).toBe("490 BCE");
    expect(parseDate("March 1918")).toBeNull();
    expect(yearOf("-0490")).toBe(-490);
  });

  it("says once what a period's two ends share", () => {
    expect(whenWords("1918", "1920")).toBe("1918–1920");
    expect(whenWords("1918-03", "1918-07")).toBe("March–July 1918");
    expect(whenWords("1918-09-28", "1918-11-11")).toBe("28 September – 11 November 1918");
    expect(whenWords("1918-09-01", "1918-09-28")).toBe("1–28 September 1918");
    expect(whenWords("1918-12", "1919-04")).toBe("December 1918 – April 1919");
    expect(whenWords("1918-03-04", null)).toBe("4 March 1918");
  });
});
