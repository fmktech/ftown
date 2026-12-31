import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FORGET_MS, HeldInput, HOLD_MS, MAX_HELD_CHARS, QUIET_MS } from "./held-input";
import type { HeldInputView } from "../direct-transport/contract";

let screen: string | null, sent: string[], views: (HeldInputView | null)[], forgotten: number, dropped: number, held: HeldInput;
beforeEach(() => {
  vi.useFakeTimers();
  screen = "question 1"; sent = []; views = []; forgotten = dropped = 0;
  held = new HeldInput({ screen: () => screen, send: data => sent.push(data), changed: view => views.push(view), forgotten: characters => { forgotten++; dropped = characters; } });
});
afterEach(() => { vi.useRealTimers(); });
const type = (...keys: string[]) => keys.map(key => held.add(key));

it("sends everything once and in order when the screen is the same", () => {
  expect(type("l", "s", "\r")).toEqual([true, true, true]);
  expect(held.view).toEqual({ state: "holding", characters: 3 });
  held.connected(); held.connected(); held.sendNow();
  expect(sent).toEqual(["l", "s", "\r"]);
  expect(held.view).toBeNull();
});

it.each(["\r", "y", "1"])("does not send %j to another screen", key => {
  type(key); screen = "question 2"; held.connected();
  expect(sent).toEqual([]);
  expect(held.view).toEqual({ state: "waiting", characters: 1 });
});

it("compares with the screen of the first key, and a change in between counts although it went away", () => {
  type("a"); screen = "question 2"; type("b"); held.screenChanged(); screen = "question 1"; held.connected();
  expect(sent).toEqual([]);
  expect(held.text()).toBe("ab");
});

it("waits for the person after 10 s, counted from the first key", () => {
  type("a"); vi.advanceTimersByTime(HOLD_MS - 1); type("b");
  expect(held.view?.state).toBe("holding");
  vi.advanceTimersByTime(1); held.connected();
  expect(sent).toEqual([]);
  expect(held.view).toEqual({ state: "waiting", characters: 2 });
});

it("lets the person send what waited, once", () => {
  type("a", "b"); screen = "question 2"; held.connected(); held.sendNow(); held.sendNow();
  expect(sent).toEqual(["a", "b"]);
});

it("adds what is typed while older input waits, and sends none of it by itself", () => {
  type("a"); screen = "question 2"; held.screenChanged();
  expect(type("b", "c")).toEqual([true, true]);
  held.connected(); held.connected(); held.connected();
  expect(sent).toEqual([]); expect(held.view).toEqual({ state: "waiting", characters: 3 });
  held.sendNow(); expect(sent).toEqual(["a", "b", "c"]); expect(held.view).toBeNull();
});

it("counts the five minutes from the last key", () => {
  type("a"); held.refuse(); vi.advanceTimersByTime(FORGET_MS - 1); type("b"); vi.advanceTimersByTime(FORGET_MS - 1);
  expect(held.view).toEqual({ state: "waiting", characters: 1, later: 1 });
  vi.advanceTimersByTime(1); expect([held.view, forgotten]).toEqual([null, 1]);
});

it.each([["something typed went to the terminal", () => held.gap()], ["something was lost", () => held.refuse()]])("keeps apart what was typed before and after %s", (_name, gap) => {
  type("rm -rf build"); screen = "question 2"; held.connected(); gap(); type("-old", "\r");
  expect(held.text()).toBe("rm -rf build"); expect(held.view).toEqual({ state: "waiting", characters: 12, later: 5 });
  held.sendNow(); expect(sent).toEqual(["rm -rf build"]);
  expect(held.text()).toBe("-old\r"); expect(held.view).toEqual({ state: "waiting", characters: 5 });
  held.discard(); expect([held.view, sent, vi.getTimerCount()]).toEqual([null, ["rm -rf build"], 0]);
});

it("takes no more after the limit, and does not send the beginning alone", () => {
  type("a"); expect(type("x".repeat(MAX_HELD_CHARS))).toEqual([false]);
  expect(type("b")).toEqual([false]); held.connected();
  expect(sent).toEqual([]); expect(held.view).toEqual({ state: "waiting", characters: 1, full: true });
  held.sendNow(); expect(sent).toEqual(["a"]); held.refuse(); expect(type("c")).toEqual([true]);
});

it("takes more again once one of several pieces is sent, and not as part of what came before the gap", () => {
  held.refuse(); type("a"); held.gap(); type("x".repeat(MAX_HELD_CHARS - 1)); expect(type("yy")).toEqual([false]);
  held.sendNow(); expect(held.view).toEqual({ state: "waiting", characters: MAX_HELD_CHARS - 1 });
  expect(type("z")).toEqual([true]); expect(held.view).toEqual({ state: "waiting", characters: MAX_HELD_CHARS - 1, later: 1 });
});

it("counts the limit over everything that waits", () => {
  held.refuse(); type("x".repeat(MAX_HELD_CHARS - 1)); held.gap(); expect(type("yy")).toEqual([false]);
  expect(held.view).toEqual({ state: "waiting", characters: MAX_HELD_CHARS - 1, full: true });
});

it.each([["ls\r", undefined], ["ls\rpwd", 2], ["a\r\nb\nc\r", 3], ["\r\r", 2], ["abc", undefined]])("counts the lines of %j", (text, lines) => {
  for (const key of text) type(key); expect(held.view?.lines).toBe(lines);
  held.clear(); type(text); expect(held.view?.lines).toBe(lines);
});

it("adds what a planned change could not send as a piece of its own", () => {
  type("a"); screen = "question 2"; held.screenChanged(); expect(held.takeOver(["b", "c"], "question 1", Date.now())).toBe(true);
  expect(held.view).toEqual({ state: "waiting", characters: 1, later: 2 }); held.connected(); expect(sent).toEqual([]);
});

it("holds nothing after a lock or Discard, until the terminal is back", () => {
  type("a"); held.clear(); held.close(); held.refuse();
  expect(type("b")).toEqual([false]);
  held.connected(); expect(type("c")).toEqual([true]);
});

it("lets what is typed after a loss wait for the person, until the terminal is back", () => {
  held.refuse(); expect(type("a")).toEqual([true]);
  expect(held.view).toEqual({ state: "waiting", characters: 1 });
  held.connected(); expect(sent).toEqual([]); held.discard();
  expect(type("b")).toEqual([true]); expect(held.view).toEqual({ state: "holding", characters: 1 });
});

it("never sends by itself what was held when earlier input turns out to be lost", () => {
  type("a"); held.refuse(); held.connected();
  expect(sent).toEqual([]);
  expect(held.view?.state).toBe("waiting");
});

it("holds nothing without a terminal on the page", () => {
  screen = null;
  expect(type("a")).toEqual([false]);
});

it.each(["holding", "waiting"])("forgets everything when it is cleared while %s", state => {
  type("secret"); if (state === "waiting") held.refuse();
  held.clear(); held.connected(); held.sendNow();
  expect([sent, held.text(), held.view, vi.getTimerCount()]).toEqual([[], "", null, 0]);
});

it("forgets what the person left waiting", () => {
  type("secret"); vi.advanceTimersByTime(HOLD_MS + FORGET_MS - 1);
  expect(held.text()).toBe("secret");
  vi.advanceTimersByTime(1);
  expect([held.text(), held.view, forgotten]).toEqual(["", null, 1]);
});

it("never puts the input into what it reports", () => {
  type("secret"); held.refuse(); held.clear();
  expect(JSON.stringify(views)).not.toContain("secret");
});

it("goes by the clock when timers stood still, as in sleep", () => {
  type("y", "\r"); vi.setSystemTime(Date.now() + HOLD_MS); held.connected();
  expect(sent).toEqual([]); expect(held.view?.state).toBe("waiting");
  vi.setSystemTime(Date.now() + FORGET_MS);
  held.sendNow(); expect(sent).toEqual([]);
  expect([held.text(), forgotten]).toEqual(["", 1]);
});

it("forgets soon after waking, without anyone asking", () => {
  type("secret"); vi.setSystemTime(Date.now() + 3_600_000); vi.advanceTimersByTime(5_000);
  expect([held.view, forgotten]).toEqual([null, 1]);
  type("rest"); held.connected(); // the note about the loss stands: the rest never goes alone
  expect(sent).toEqual([]); expect(held.view).toEqual({ state: "waiting", characters: 4 });
});

it.each([["\x03", "Ctrl-C"], ["\x04", "Ctrl-D"], ["\x1a", "Ctrl-Z"], ["\x1c", "Ctrl-\\"], ["\x1b", "Esc"]])("sends nothing by itself, also not what came before, when %j was pressed", (key, name) => {
  type("r", "m", "\r", key, "l", "s"); held.connected(); held.connected();
  expect(sent).toEqual([]); expect(held.view).toEqual({ state: "waiting", characters: 6, lines: 2, key: name });
  held.sendNow(); expect(sent).toEqual(["r", "m", "\r", key, "l", "s"]); expect(held.view).toBeNull();
  type("a"); held.connected(); expect(sent.at(-1)).toBe("a");
});

it("names the first of several such keys, and drops all at Discard", () => {
  type("\x1b", "\x1b", "\x03", "a"); expect(held.view).toEqual({ state: "waiting", characters: 4, key: "Esc" });
  held.discard(); held.connected(); expect([held.view, sent]).toEqual([null, []]);
});

it.each(["\x1b[A", "\x1bOP", "\x1bb", "a\x03b"])("still sends %j by itself: an arrow or function key, Alt, or a paste", key => {
  type(key); held.connected(); expect(sent).toEqual([key]);
});

it("knows two such keys that came as one input", () => {
  type("make\r", "\x03\x03"); held.connected(); expect(sent).toEqual([]);
  expect(held.view).toMatchObject({ state: "waiting", characters: 7, key: "Ctrl-C" });
});

it("also waits with such a key taken over from a planned change", () => {
  expect(held.takeOver(["\r", "\x03"], "question 1", Date.now())).toBe(true); held.connected();
  expect(sent).toEqual([]); expect(held.view?.key).toBe("Ctrl-C");
});

it("keeps the order when sending stops half way through a block", () => {
  held.refuse(); type("A", "a"); held.gap(); type("C"); let left = 1; const place: number[] = [];
  const two = new HeldInput({ screen: () => "s", changed() {}, forgotten() {}, send: data => { if (left-- > 0) { sent.push(data); place.push(two.place); } else two.add(data); } });
  two.refuse(); two.add("A"); two.add("a"); two.add("b"); two.gap(); two.add("C"); two.sendNow(); expect(sent).toEqual(["A"]); expect(two.text()).toBe("ab");
  expect(two.takeBack(["A"], "s", Date.now(), false, false, { from: place[0], to: place[0] })).toBe(true); expect(two.text()).toBe("Aab"); expect(two.view?.later).toBe(1);
  left = 9; two.sendNow(); two.sendNow(); expect(sent.join("")).toBe("AAabC"); two.clear();
});

it("does not join what was typed around a discarded text, and then waits for the person", () => {
  const { place } = held; type("d"); held.refuse(); held.discard(); held.connected(); type("e"); expect(held.view?.state).toBe("holding"); // c went before d, d was discarded
  expect(held.takeBack(["c"], "question 1", Date.now(), false, false, { from: place, to: place })).toBe(true); expect(held.view).toMatchObject({ state: "waiting", characters: 1, later: 1 }); expect(held.text()).toBe("c");
});

it("finds its place behind the texts that wait, also after one of them was dropped", () => {
  held.refuse(); type("A"); held.gap(); type("C"); held.gap(); const { place } = held; held.discard(); held.add("z"); // x went directly before z
  expect(held.takeBack(["x"], "question 1", Date.now(), false, false, { from: place, to: place })).toBe(true);
  held.sendNow(); expect(sent).toEqual(["C"]); held.sendNow(); expect(sent).toEqual(["C", "x", "z"]);
});

it("tells how much was forgotten, also what was typed later", () => {
  type("abc"); held.refuse(); type("é\r"); vi.advanceTimersByTime(FORGET_MS);
  expect([held.view, forgotten, dropped]).toEqual([null, 1, 5]);
});

it("waits when the screen is another one by the time it is quiet, although nobody said so", () => {
  held = new HeldInput({ screen: () => screen, own: (_seen, now) => now === "question 1a" ? "whole" : "other", send: data => sent.push(data), changed: view => views.push(view), forgotten() {} });
  type("b"); screen = "question 1a"; held.connected(); expect(held.view?.state).toBe("holding"); screen = "question 2"; vi.advanceTimersByTime(QUIET_MS);
  expect(sent).toEqual([]); expect(held.view?.state).toBe("waiting");
});
