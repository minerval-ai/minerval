/**
 * Which presses the Assistant is told of before a reply
 * (services/assistant-service.ts, decidedSinceLastContext). Its context
 * message is built when a turn starts, so a press is news to it if it came
 * after the previous turn started, including one made while that turn's
 * reply was still being written.
 */
import { describe, it, expect } from "vitest";
import { decidedSinceLastContext } from "../../../src/services/assistant-service.js";

const t = (minute: number) => new Date(Date.UTC(2026, 11, 7, 15, minute));
const at = (minute: number) => t(minute).toISOString();

describe("decidedSinceLastContext", () => {
  // Turn one starts at :00 and ends at :02; turn two starts at :05 and ends
  // at :08; the turn now starting began at :10.
  const messages = [
    { role: "user" as const, at: at(0) },
    { role: "assistant" as const, at: at(2) },
    { role: "user" as const, at: at(5) },
    { role: "assistant" as const, at: at(8) },
    { role: "user" as const, at: at(10) },
  ];

  it("reports a card pressed while the previous reply was still being written", () => {
    const pressed = { auto: false, decidedAt: t(6) };
    expect(decidedSinceLastContext([pressed], messages)).toEqual([pressed]);
  });

  it("reports a card pressed between replies", () => {
    const pressed = { auto: false, decidedAt: t(9) };
    expect(decidedSinceLastContext([pressed], messages)).toEqual([pressed]);
  });

  it("does not report again a press the previous turn's context already held", () => {
    expect(decidedSinceLastContext([{ auto: false, decidedAt: t(3) }], messages)).toEqual([]);
  });

  it("leaves out actions that ran without a card, and cards still waiting", () => {
    expect(
      decidedSinceLastContext(
        [
          { auto: true, decidedAt: t(9) },
          { auto: false, decidedAt: null },
        ],
        messages
      )
    ).toEqual([]);
  });

  it("reports every decision on the first turn", () => {
    const pressed = { auto: false, decidedAt: t(1) };
    expect(decidedSinceLastContext([pressed], [{ role: "user", at: at(0) }])).toEqual([pressed]);
  });
});
