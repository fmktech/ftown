// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { START_NOTE_KEY, START_RELOADED_KEY, START_RELOAD_PAUSE_MS, startGuard, startGuardScript } from "./start-guard";

const reload = vi.fn();
let visibility: DocumentVisibilityState = "visible";
let listeners: AbortController;

/** The script as a page runs it. Its listeners and its timer end with the test. */
function open() {
  delete window.__ftownStart;
  const listen = (type: string, listener: EventListener, capture = false) => window.addEventListener(type, listener, { capture, signal: listeners.signal });
  new Function("location", "addEventListener", startGuardScript("build-1"))({ reload }, listen);
  return startGuard()!;
}
const box = () => document.getElementById("ftown-start-problem");
const press = (name: string) => { [...box()!.querySelectorAll("button")].find(button => button.textContent === name)!.click(); };
const settle = () => vi.advanceTimersByTimeAsync(0);
function scriptFails(path = "/_next/static/chunks/page-1.js") {
  const script = document.createElement("script");
  script.src = new URL(path, location.href).href;
  // Not loaded: jsdom fetches no scripts, the browser's event is what counts.
  document.head.append(script);
  script.dispatchEvent(new Event("error"));
}
function show(next: DocumentVisibilityState) { visibility = next; document.dispatchEvent(new Event("visibilitychange")); }

beforeEach(() => {
  vi.useFakeTimers(); listeners = new AbortController(); visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
  // A page that was left hears nothing any more.
  const listen = document.addEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) =>
    listen(type, listener, { ...(typeof options === "object" ? options : { capture: options }), signal: listeners.signal }));
});
afterEach(() => {
  listeners.abort(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); reload.mockReset();
  box()?.remove(); document.head.innerHTML = ""; localStorage.clear(); sessionStorage.clear();
});

it("reloads once by itself when a script did not arrive, and shows the sentence the second time", async () => {
  open(); scriptFails(); scriptFails();
  startGuard()!.crashed(Object.assign(new Error("gone"), { name: "ChunkLoadError" })); await settle();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(box()).toBeNull();
  open(); scriptFails(); await settle();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(box()!.textContent).toContain("ftown could not be opened");
  press("Reload"); await settle();
  expect(reload).toHaveBeenCalledTimes(2);
});

it("may reload by itself again after ten minutes, also when the clock was set back", async () => {
  sessionStorage.setItem(START_RELOADED_KEY, String(Date.now() - START_RELOAD_PAUSE_MS));
  open(); scriptFails(); await settle();
  expect(reload).toHaveBeenCalledTimes(1);
  sessionStorage.setItem(START_RELOADED_KEY, String(Date.now() + 3_600_000));
  open(); scriptFails(); await settle();
  expect(reload).toHaveBeenCalledTimes(2);
});

it("does not reload by itself when it cannot remember that it did", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  open(); scriptFails(); await settle();
  expect(reload).not.toHaveBeenCalled();
  expect(box()).not.toBeNull();
});

it("never leaves the page for a server that cannot be reached", async () => {
  vi.mocked(fetch).mockRejectedValue(new TypeError("offline"));
  open(); scriptFails(); await settle();
  expect(box()!.textContent).toContain("Check the connection");
  press("Reload"); await settle();
  expect(reload).not.toHaveBeenCalled();
  expect(box()!.textContent).toContain("No connection");
  expect(sessionStorage.getItem(START_RELOADED_KEY)).toBeNull();
});

it("waits with the reload until someone looks at the page", async () => {
  open(); show("hidden"); scriptFails(); await settle();
  expect(reload).not.toHaveBeenCalled();
  show("visible"); await settle();
  expect(reload).toHaveBeenCalledTimes(1);
});

it("says after ten visible seconds that it still loads, and takes that away when the app is there", async () => {
  const guard = open();
  show("hidden"); await vi.advanceTimersByTimeAsync(60_000);
  show("visible"); await vi.advanceTimersByTimeAsync(9_000);
  expect(box()).toBeNull();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(box()!.textContent).toContain("ftown is still loading");
  guard.started();
  expect(box()).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(box()).toBeNull();
});

it("shows the sentence in a page that has no body yet", async () => {
  const body = document.body;
  body.remove();
  try {
    open(); await vi.advanceTimersByTimeAsync(10_000);
    expect(box()!.parentElement).toBe(document.documentElement);
  } finally { document.documentElement.append(body); }
});

it("keeps the sentence of a crash although the error page starts the app", () => {
  const guard = open();
  guard.crashed(new TypeError("secret name"));
  guard.started();
  expect(box()!.textContent).toContain("ftown has stopped");
});

it("reloads once when the app crashed because a file of an older version is gone", async () => {
  const guard = open();
  guard.started();
  guard.crashed(Object.assign(new Error("gone"), { name: "ChunkLoadError" })); await settle();
  expect(reload).toHaveBeenCalledTimes(1);
});

it("hears its buttons although React stops every click while it waits for a file", async () => {
  const swallow = (event: Event) => event.stopPropagation();
  document.addEventListener("click", swallow, true);
  try {
    open().show("failed"); press("Reload"); await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  } finally { document.removeEventListener("click", swallow, true); }
});

it("leaves the app alone when a script fails after the start", async () => {
  open().started(); scriptFails(); await vi.advanceTimersByTimeAsync(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(box()).toBeNull();
});

it("does not touch an app that got going while the reload was being prepared", async () => {
  let answer!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValue(new Promise(resolve => { answer = resolve; }));
  const guard = open(); scriptFails(); await settle();
  guard.started();
  answer(new Response("{}")); await settle();
  expect(reload).not.toHaveBeenCalled();
  expect(box()).toBeNull();
  expect(sessionStorage.getItem(START_RELOADED_KEY)).toBeNull();
});

it("does not cover an app that got going while the server did not answer or nobody looked", async () => {
  let refuse!: (error: Error) => void;
  vi.mocked(fetch).mockReturnValue(new Promise((_resolve, reject) => { refuse = reject; }));
  let guard = open(); scriptFails(); await settle();
  guard.started();
  refuse(new TypeError("offline")); await settle();
  expect(box()).toBeNull();
  guard = open(); show("hidden"); scriptFails(); guard.started(); show("visible"); await settle();
  expect(reload).not.toHaveBeenCalled();
  expect(box()).toBeNull();
});

it("leaves the focus where someone types while the page is only slow", async () => {
  const input = document.body.appendChild(document.createElement("input"));
  try {
    input.focus();
    const guard = open(); await vi.advanceTimersByTimeAsync(10_000);
    expect(box()).not.toBeNull();
    expect(document.activeElement).toBe(input);
    guard.show("failed");
    expect(document.activeElement?.textContent).toBe("Reload");
  } finally { input.remove(); }
});

it("keeps a crash in the note when many promises are rejected", () => {
  const guard = open();
  guard.note("file"); guard.crashed(new TypeError("x"));
  for (let i = 0; i < 5; i++) guard.note("promise");
  expect(JSON.parse(guard.details())[0].errors.map((error: { kind: string }) => error.kind)).toEqual(["file", "crash", "promise"]);
});

it("notes the last five starts without any text of an error or address, and copies them", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  for (let start = 0; start < 6; start++) open().step("dashboard");
  const guard = open();
  guard.step("computers");
  const error = new TypeError("Anna's laptop");
  error.stack = `TypeError: Anna's laptop\n at https://private.example/_next/static/chunks/app/page-1a2b.js:12:345\n at https://private.example/Anna.js:1:1`;
  window.dispatchEvent(new ErrorEvent("error", { error }));
  guard.show("crashed"); press("Copy details"); await settle();
  expect(writeText).toHaveBeenCalledWith(guard.details());
  const notes = JSON.parse(guard.details());
  expect(notes).toHaveLength(5);
  expect(notes[0]).toMatchObject({ build: "build-1", step: "computers",
    errors: [{ kind: "error", name: "TypeError", places: ["/_next/static/chunks/app/page-1a2b.js:12:345"] }] });
  expect(localStorage.getItem(START_NOTE_KEY)).not.toMatch(/Anna|private\.example/);
});

it("tells a start that was left in the dark from a good one, after a later start that works", async () => {
  const leave = () => { listeners.abort(); listeners = new AbortController(); vi.clearAllTimers(); visibility = "visible"; };
  const later = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);
  const good = (guard: ReturnType<typeof open>) => { guard.started(); guard.step("dashboard"); };

  open(); await later(); leave(); // Dark from the beginning.
  good(open()); await later(); show("hidden"); leave(); // Thrown out in the background.
  good(open()); await later(); show("hidden"); await later(); show("visible"); leave(); // Came back, and was never drawn.
  good(open()); await later(); show("hidden"); await later(); show("visible"); await later(); leave(); // Came back well.
  const guard = open(); good(guard); await later();

  const [now, cameBack, dark, thrownOut, never] = JSON.parse(guard.details());
  expect(never).toMatchObject({ step: "page", drawn: true });
  expect(never).not.toHaveProperty("away");
  expect(thrownOut).toMatchObject({ step: "dashboard", drawn: true, away: expect.any(String) });
  expect(thrownOut).not.toHaveProperty("back");
  expect(dark).toMatchObject({ step: "dashboard", drawn: false });
  expect(dark.back > dark.away).toBe(true);
  expect(cameBack).toMatchObject({ step: "dashboard", drawn: true });
  expect(cameBack.back > cameBack.away).toBe(true);
  expect(now).toMatchObject({ step: "dashboard", drawn: true, errors: [] });
});
