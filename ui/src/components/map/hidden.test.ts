import { describe, expect, it } from "vitest";
import { hiddenWaiting, hiddenWords } from "./hidden";

const waiting = { question: ["shown", "a1", "b1"], review: ["b2"], stuck: ["a1", "shown2"] };
const hidden = [{ name: "Anna", sessions: ["a1", "a2"] }, { name: "", sessions: ["b1", "b2"] }, { name: "Calm", sessions: ["c1"] }];

describe("who waits in a hidden project", () => {
  it("names each agent once, and only projects in which one waits", () => {
    expect(hiddenWaiting(waiting, hidden)).toEqual({ projects: ["Anna", ""], sessions: ["a1", "b1", "b2"] });
  });
  it("can look for one kind only", () => {
    expect(hiddenWaiting(waiting, hidden, "review")).toEqual({ projects: [""], sessions: ["b2"] });
    expect(hiddenWaiting(waiting, hidden, "stuck")).toEqual({ projects: ["Anna"], sessions: ["a1"] });
  });
  it("finds nobody when nothing is hidden, or nobody there waits", () => {
    expect(hiddenWaiting(waiting, [])).toEqual({ projects: [], sessions: [] });
    expect(hiddenWaiting(waiting, [hidden[2]])).toEqual({ projects: [], sessions: [] });
  });
  it("says it for one and for many", () => {
    expect(hiddenWords({ projects: ["Anna"], sessions: ["a1"] })).toBe("1 waiting agent is in a hidden project");
    expect(hiddenWords({ projects: ["Anna"], sessions: ["a1", "a2"] })).toBe("2 waiting agents are in a hidden project");
    expect(hiddenWords({ projects: ["Anna", ""], sessions: ["a1", "b1"] })).toBe("2 waiting agents are in hidden projects");
  });
});
