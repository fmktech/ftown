import { describe, expect, it } from "vitest";
import { CLOSED_IDS_PER_SESSION, ClosedAttention } from "./closed-attention";

describe("ClosedAttention", () => {
  it("refuses a closed item, but not an older one the bridge still reports as open", () => {
    const closed = new ClosedAttention();
    closed.close("s", { id: "note", sequence: 5 });
    expect(closed.refusesSnapshot("s", "note")).toBe(true);
    expect(closed.refusesSnapshot("s", "question")).toBe(false);
    expect(closed.refusesEvent("s", { id: "note", sequence: 5 }, "note")).toBe(true);
    expect(closed.refusesEvent("s", { id: "question", sequence: 3 }, "question")).toBe(false);
    expect(closed.refusesEvent("s", { id: "superseded", sequence: 2 }, "question")).toBe(true);
    expect(closed.refusesEvent("s", { id: "new", sequence: 6 }, null)).toBe(false);
    expect(closed.refusesSnapshot("other", "note")).toBe(false);
  });

  it("keeps a limited number of ids and still refuses the replay of an older one", () => {
    const closed = new ClosedAttention();
    const total = CLOSED_IDS_PER_SESSION * 3;
    for (let sequence = 1; sequence <= total; sequence++) closed.close("s", { id: `i${sequence}`, sequence });
    expect(closed.size("s")).toBe(CLOSED_IDS_PER_SESSION);
    expect(closed.refusesSnapshot("s", `i${total}`)).toBe(true);
    expect(closed.refusesEvent("s", { id: "i1", sequence: 1 }, null)).toBe(true);
  });
});
