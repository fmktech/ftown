import { describe, expect, it } from "vitest";
import { activeStep } from "./active-step";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, NOW = Date.UTC(2026, 11, 28, 12);
const after = (age: number, offset = 0) => activeStep({ at: NOW + offset - age, offset }, NOW);

describe("how long an agent did nothing", () => {
  it.each([
    [0, undefined], [5 * MIN - 1, undefined], [5 * MIN, "5 min ago"], [15 * MIN - 1, "5 min ago"], [15 * MIN, "15 min ago"], [30 * MIN - 1, "15 min ago"], [30 * MIN, "30 min ago"],
    [HOUR - 1, "30 min ago"], [HOUR, "1 h ago"], [2 * HOUR - 1, "1 h ago"], [DAY - 1, "23 h ago"], [DAY, "1 day ago"], [2 * DAY - 1, "1 day ago"], [2 * DAY, "2 days ago"], [40 * DAY, "40 days ago"],
  ])("%i ms: %s", (age, text) => expect(after(age)).toBe(text));

  it("goes by the clock of its own computer", () => {
    expect(after(20 * MIN, 3 * HOUR)).toBe("15 min ago");
    expect(after(20 * MIN, -3 * HOUR)).toBe("15 min ago");
  });

  it("says nothing when it is not known", () => {
    expect(activeStep(undefined, NOW)).toBeUndefined();
    expect(activeStep({ at: NOW - DAY }, NOW)).toBeUndefined();
    expect(activeStep({ at: Number.NaN, offset: 0 }, NOW)).toBeUndefined();
    expect(after(-DAY)).toBeUndefined();
  });

  it("changes seldom: six times in the first three hours", () => {
    const texts = Array.from({ length: 181 }, (_, minute) => after(minute * MIN));
    expect(texts.filter((text, index) => index > 0 && text !== texts[index - 1])).toEqual(["5 min ago", "15 min ago", "30 min ago", "1 h ago", "2 h ago", "3 h ago"]);
  });
});
