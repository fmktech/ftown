// @vitest-environment jsdom
/** The connection falls silent or ends while letters are on their way: they stand on the next screen, and what is typed after them goes on. */
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HeldInputView } from "../direct-transport/contract";
import { HOLD_MS, QUIET_MS } from "./held-input";
import { B, Computer, Line, S } from "./input-lines.testing";
import { screenState } from "./screen-state";
import { WorkspaceTerminalTransport } from "./workspace-terminal-transport";

/** Its program answers what it gets, and the screen is all it ever wrote. */
class Shell extends Computer {
  screen = null; confirms = true;
  out = "$ ";
  answers = (data: string) => data;
  echo(data: string) { const text = this.answers(data); this.out += text; return text; }
  get shows() { return this.out; }
  /** Written without anybody typing. */
  says(line: Line, text: string) { this.out += text; line.toPage.push(line.output(text)); }
}

let size: { cols: number; rows: number } | undefined, shell: Shell, router: WorkspaceTerminalTransport, view: HeldInputView | null, term: Terminal;
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const connect = () => { const line = new Line(shell); router.add(B, line.api); return line; };
const both = async (line: Line) => { for (let i = 0; i < 6; i++) { line.up(); line.down(); await pass(); } };
const type = (...keys: string[]) => { for (const key of keys) router.sendInput(S, key, true); };
beforeEach(() => {
  vi.useFakeTimers(); size = undefined; shell = new Shell(); router = new WorkspaceTerminalTransport(); view = null;
  term = new Terminal({ cols: 40, rows: 12, allowProposedApi: true });
  router.showTerminal(S, B, { screen: () => `1\n${screenState(term)}`, drawn: done => { term.write("", done); }, heldInput: next => { view = next; }, unsent() {}, opening: () => size });
  router.subscribeTerminal(S, B, { onScreen: data => { term.write("\x1bc" + data); }, onOutput: data => { term.write(data); }, onInputEvent() {} });
});
afterEach(() => { router.dispose(); vi.useRealTimers(); });
const typed = () => shell.typed.join("");

/** "a" is typed and seen. "b" is written, but the page does not hear of it. */
async function lost(second = "b") {
  const one = connect(); await both(one); type("a"); await both(one);
  type(second); one.up(); one.toPage = [];
  return one;
}

it("goes on by itself over a new connection when the letter before it shows there", async () => {
  await lost(); router.remove(B); type("c", "d");
  const two = connect(); await both(two); expect(typed()).toBe("ab"); expect(view).toMatchObject({ state: "holding", characters: 2 });
  await pass(QUIET_MS - 1); await both(two); expect(typed()).toBe("ab");
  await pass(1); await both(two); expect(typed()).toBe("abcd"); expect(view).toBeNull();
});

it("goes on by itself over the same connection when what was on its way comes late", async () => {
  const one = connect(); await both(one); type("a"); await both(one); type("b"); one.up(); router.setSilent(B, true); type("c", "d");
  one.down(1); await pass(); expect(view).toMatchObject({ state: "holding", characters: 2 });
  router.setSilent(B, false); await both(one); await pass(QUIET_MS); await both(one);
  expect(typed()).toBe("abcd"); expect(view).toBeNull();
});

it("goes on when letters that did not arrive are sent again behind the one that did", async () => {
  const one = await lost(); type("c"); router.remove(B); type("d"); one.up();
  const two = connect(); await both(two); await pass(QUIET_MS); await both(two);
  expect(typed()).toBe("abcd"); expect(view).toBeNull();
});

it("waits for the rest of the letters, and until the screen is quiet", async () => {
  shell.answers = data => data === "bc" ? "b" : data;
  await lost("bc"); router.remove(B); type("d"); const two = connect(); await both(two); await pass(QUIET_MS * 2.5); await both(two);
  expect(typed()).toBe("abc"); expect(view).toMatchObject({ state: "holding" });
  shell.says(two, "c"); await both(two); await pass(QUIET_MS - 1); await both(two); expect(typed()).toBe("abc");
  await pass(1); await both(two); expect(typed()).toBe("abcd");
});

it("leaves it to the person when the rest never comes", async () => {
  shell.answers = data => data === "bc" ? "b" : data;
  await lost("bc"); router.remove(B); type("d"); const two = connect(); await both(two); await pass(HOLD_MS); await both(two);
  expect(typed()).toBe("abc"); expect(view).toMatchObject({ state: "waiting", canSend: true });
});

// The same key twice, because nothing seemed to happen: the second must not answer the next question.
it("does not answer the next question with a key pressed again", async () => {
  shell.out = "Delete a? "; shell.answers = data => data === "y" && !shell.out.includes("b?") ? "y" : data;
  const one = connect(); await both(one); type("y"); one.up(); one.toPage = []; router.remove(B); type("y");
  const two = connect(); await both(two); expect(view).toMatchObject({ state: "waiting", canSend: true });
  shell.says(two, "\r\nDelete b? "); await both(two); await pass(HOLD_MS); await both(two); expect(typed()).toBe("y");
});

it("waits for the person when the program does something with the letters a moment later", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two); expect(view?.state).toBe("holding");
  await pass(100); shell.says(two, "\r\nNo such name. "); await both(two); await pass(QUIET_MS); await both(two);
  expect(typed()).toBe("ab"); expect(view).toMatchObject({ state: "waiting", canSend: true });
});

it("counts a change that is gone again", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two);
  shell.says(two, "x"); await both(two); shell.says(two, "\b \b"); await both(two); await pass(QUIET_MS); await both(two);
  expect(typed()).toBe("ab"); expect(view).toMatchObject({ state: "waiting" });
});

it("does not take the same letter from another device for its own", async () => {
  const one = connect(); await both(one); type("a"); await both(one); type("b"); one.toComputer = [];
  shell.out += "b"; router.remove(B); type("c"); const two = connect(); await both(two); await pass(QUIET_MS); await both(two);
  expect(typed()).toBe("a"); expect(view).toMatchObject({ state: "waiting", canSend: true });
});

it.each([["Enter", "\r"], ["Tab", "\t"], ["an arrow", "\x1b[A"], ["a paste", "\x1b[200~c\x1b[201~"]])("leaves %s behind such letters to the person", async (_name, key) => {
  await lost(); router.remove(B); type("c", key); const two = connect(); await both(two); await pass(QUIET_MS); await both(two);
  expect(typed()).toBe("ab"); expect(view).toMatchObject({ state: "waiting", canSend: true });
  router.sendHeld(S); await both(two); expect(typed()).toBe("abc" + key);
});

it("keeps what is typed in the meantime behind it", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two); type("d"); await both(two); expect(typed()).toBe("ab");
  await pass(QUIET_MS); type("e"); await both(two); expect(typed()).toBe("abcde"); expect(view).toBeNull();
});

it("lets a key that stops something through at once, and then sends nothing by itself", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two); type("\x03"); await both(two); expect(typed()).toBe("ab\x03");
  await pass(HOLD_MS); await both(two); expect(typed()).toBe("ab\x03"); expect(view).toMatchObject({ state: "waiting", characters: 1 });
});

it("holds on when the connection ends once more in the meantime", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two); router.remove(B); await pass(QUIET_MS); expect(typed()).toBe("ab");
  expect(view).toMatchObject({ state: "holding" });
  const three = connect(); await both(three); await pass(QUIET_MS); await both(three); expect(typed()).toBe("abc");
});

it("counts the ten seconds from the first key, also when the connection ends once more", async () => {
  await lost(); router.remove(B); type("c"); await pass(1_000); const two = connect(); await both(two); router.remove(B);
  await pass(HOLD_MS - 1_000); expect(view).toMatchObject({ state: "waiting", characters: 1 });
});

it("takes new letters at once when the person discards what is held", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two); router.discardHeld(S); expect(view).toBeNull();
  type("d"); await both(two); expect(typed()).toBe("abd");
});

it("does not keep back what the terminal says by itself", async () => {
  await lost(); router.remove(B); type("c"); const two = connect(); await both(two); router.sendInput(S, "\x1b[I", false); await both(two);
  expect(typed()).toBe("ab\x1b[I");
});

// A computer whose output does not say what it has written tells it when the terminal is attached again.
it.each([["a new connection", true], ["the same one", false]])("knows from the answer to an attach on %s what was written", async (_name, ends) => {
  shell.confirms = false; const one = connect(); await both(one); type("a"); await both(one); type("b"); one.up();
  one.toPage = one.toPage.filter(message => message.kind !== "output"); one.down(); await pass(); router.setSilent(B, true); type("c");
  if (ends) router.remove(B); const next = ends ? connect() : one; if (!ends) { one.wake(); router.setSilent(B, false); }
  await both(next); await pass(QUIET_MS); await both(next); expect(typed()).toBe("abc"); expect(view).toBeNull();
});

/** The line stays open and brings what it was given only after the change. `size`s are what the computer gets, in its order. */
async function aside() {
  const sizes: string[] = [], over = (line: Line, name: string) => { line.api.sendResize = (_id, cols, rows) => { line.put({ kind: "resize", sessionId: S, cols, rows } as never); }; return Object.assign(line, { name }); };
  const arrive = (line: Line) => { for (const message of line.toComputer as unknown as Array<{ kind: string; cols: number; rows: number }>) if (message.kind === "resize") sizes.push(`${message.cols}x${message.rows}`); line.up(); };
  const one = over(new Line(shell), "direct"); one.close = () => {}; router.add(B, one.api); await both(one); type("a"); await both(one);
  return { one, sizes, arrive, change: () => { const line = over(new Line(shell), "relay"); router.add(B, line.api); return line; } };
}

it("letters and a paste that the old connection brings after the change are written once and in order", async () => {
  const { one, arrive, change } = await aside(), paste = `\x1b[200~${"x".repeat(200_000)}\x1b[201~`;
  type("b", paste, "c"); one.inputs.end(); const two = change(); await both(two); arrive(one); await both(two); type("d"); arrive(one); await both(two);
  expect(typed()).toBe(`ab${paste}cd`); expect(view).toBeNull();
});

it("an old size that arrives after the change does not stay", async () => {
  const { one, sizes, arrive, change } = await aside();
  router.sendResize(S, 45, 20); const two = change(); router.sendResize(S, 45, 32); arrive(two); arrive(one); expect(sizes).toEqual(["45x32", "45x20"]);
  router.sizesAgain(B); router.sizesAgain(B); arrive(two); expect(sizes).toEqual(["45x32", "45x20", "45x32"]);
});

it("knows also the size that the new connection was opened with", async () => {
  const { sizes, arrive, change } = await aside(); router.sendResize(S, 45, 20); size = { cols: 45, rows: 32 }; const two = change(); router.sizesAgain(B); arrive(two); expect(sizes).toEqual(["45x32"]);
});

it("an old width does not stay either", async () => {
  const { one, sizes, arrive, change } = await aside(); router.sendResize(S, 90, 32); const two = change(); router.sendResize(S, 45, 32); arrive(two); arrive(one); router.sizesAgain(B); arrive(two); expect(sizes.at(-1)).toBe("45x32");
});

it("an old size does not stay either when the new connection was opened with the same one", async () => {
  const { one, sizes, arrive, change } = await aside();
  router.sendResize(S, 45, 20); size = { cols: 45, rows: 20 }; const two = change(); router.sendResize(S, 45, 20); router.sendResize(S, 45, 32); arrive(two); arrive(one); expect(sizes.at(-1)).toBe("45x20");
  router.sizesAgain(B); arrive(two); expect(sizes.at(-1)).toBe("45x32");
});

it("an old size does not stay when the relay was replaced in between", async () => {
  const { one, sizes, arrive, change } = await aside(); router.sendResize(S, 45, 20); size = { cols: 45, rows: 32 };
  arrive(change()); const three = change(); router.sendResize(S, 45, 32); arrive(three); arrive(one); expect(sizes.at(-1)).toBe("45x20"); router.sizesAgain(B); arrive(three); expect(sizes.at(-1)).toBe("45x32");
});

it("says no size again that was the same on both connections, since another device may have changed it", async () => {
  const { one, sizes, arrive, change } = await aside();
  router.sendResize(S, 45, 32); arrive(one); const two = change(); router.sendResize(S, 45, 32); arrive(two); router.sizesAgain(B); arrive(two); expect(sizes).toEqual(["45x32", "45x32"]);
});

it("says no size again of another computer, without a connection, or after two sizes on the same one", async () => {
  const { sizes, arrive, change } = await aside(); router.sendResize(S, 45, 20); const two = change(); router.sendResize(S, 45, 32); arrive(two);
  router.sizesAgain("other"); arrive(two); expect(sizes).toEqual(["45x32"]); router.remove(B); router.sizesAgain(B); const three = change(); arrive(three); sizes.splice(0);
  router.sendResize(S, 45, 32); router.sizesAgain(B); router.sendResize(S, 45, 33); router.sizesAgain(B); arrive(three); expect(sizes).toEqual(["45x32", "45x33"]);
});

it("knows nothing of letters that do not show, like those of a password", async () => {
  shell.answers = () => ""; await lost(); router.remove(B); type("c"); const two = connect(); await both(two);
  expect(typed()).toBe("abc"); // nothing has changed at all
});
