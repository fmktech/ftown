import { describe, expect, it } from "vitest";
import { formatAge, lastActivityAge, mergeActivityTime, readActivityReport } from "./last-activity";

const now = Date.parse("2026-12-24T12:00:00Z");
const minutes = (count: number) => count * 60_000;

describe("last activity", () => {
  it("measures age on the computer's clock, so a wrong clock on either side changes nothing", () => {
    // The computer runs two hours ahead: its 13:50 is ten minutes ago.
    expect(lastActivityAge(now + minutes(110), now + minutes(120) - now, now)).toBe(minutes(10));
    expect(lastActivityAge(now - minutes(190), -minutes(180), now)).toBe(minutes(10));
  });

  it("knows nothing without a time or without the computer's clock", () => {
    expect(lastActivityAge(undefined, 0, now)).toBeNull();
    expect(lastActivityAge(now, undefined, now)).toBeNull();
    expect(lastActivityAge(Number.NaN, 0, now)).toBeNull();
  });

  it("never shows a future time: network delay rounds to now, anything more is unknown", () => {
    expect(lastActivityAge(now + 5_000, 0, now)).toBe(0);
    expect(lastActivityAge(now + minutes(5), 0, now)).toBeNull();
  });

  it("only moves forward, except past a time that lies in the computer's own future", () => {
    expect(mergeActivityTime(now - minutes(5), now - minutes(180))).toBe(now - minutes(5));
    expect(mergeActivityTime(now - minutes(180), now - minutes(5))).toBe(now - minutes(5));
    expect(mergeActivityTime(undefined, now)).toBe(now);
    expect(mergeActivityTime(now + minutes(90), now - minutes(1), now)).toBe(now - minutes(1));
  });

  it("reads a report and drops what it did not ask for or cannot read", () => {
    const report = readActivityReport({ now: "2026-12-24T14:00:00Z", lastActivity: { a: "2026-12-24T13:00:00Z", other: "2026-12-24T13:00:00Z", b: 7, c: "soon" } }, new Set(["a", "b", "c"]), now);
    expect(report).toEqual({ now: now + minutes(120), offset: minutes(120), times: new Map([["a", now + minutes(60)]]) });
    for (const data of [undefined, {}, { summary: {} }, { now: "later", lastActivity: {} }, { now: "2026-12-24T14:00:00Z", lastActivity: [] }]) expect(readActivityReport(data, new Set(["a"]), now)).toBeNull();
  });

  it("formats compact ages", () => {
    expect([0, 59_000, minutes(1), minutes(59), minutes(60), minutes(60 * 23), minutes(60 * 49)].map(formatAge)).toEqual(["now", "now", "1m", "59m", "1h", "23h", "2d"]);
  });
});
