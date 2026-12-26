import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FORGET_MS, HeldInput, HOLD_MS } from "./held-input";
import type { HeldInputView } from "../direct-transport/contract";

let screen: string | null, sent: string[], views: (HeldInputView | null)[], held: HeldInput;
beforeEach(() => {
  vi.useFakeTimers();
  screen = "question 1"; sent = []; views = [];
  held = new HeldInput({ screen: () => screen, send: data => sent.push(data), changed: view => views.push(view) });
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

it("takes nothing more while older input waits", () => {
  type("a"); screen = "question 2"; held.screenChanged();
  expect(type("b")).toEqual([false]);
  expect(held.text()).toBe("a");
});

it("holds nothing after input was lost on its way, until the terminal is back", () => {
  held.refuse();
  expect(type("a")).toEqual([false]);
  held.connected();
  expect(type("b")).toEqual([true]);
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
  expect([held.text(), held.view]).toEqual(["", null]);
});

it("never puts the input into what it reports", () => {
  type("secret"); held.refuse(); held.clear();
  expect(JSON.stringify(views)).not.toContain("secret");
});
