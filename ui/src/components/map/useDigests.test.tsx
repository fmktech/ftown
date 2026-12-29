// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { demoGlance } from "./demo";
import { TURN_MS, useDigests } from "./useDigests";

const lantern = demoGlance().digests.get("Lantern")!, tidepool = demoGlance().digests.get("Tidepool")!;
let tell: (name: string, inView: boolean) => void, asked: string[][], page: ReturnType<typeof useDigests>, threadRead: string | undefined, quiet = vi.fn(async () => "quiet"), answer: typeof tidepool;
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); asked = []; threadRead = undefined; answer = tidepool; quiet = vi.fn(async () => "quiet");
  vi.stubGlobal("IntersectionObserver", class {
    met: Element[] = []; constructor(call: (rows: object[]) => void) { tell = (name, isIntersecting) => call(this.met.filter(item => (item as HTMLElement).dataset.area === name).map(target => ({ target, isIntersecting }))); }
    observe(item: Element) { this.met.push(item); } disconnect() { this.met = []; }
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const projects = [{ id: "1", name: "Lantern", bridgeId: "birch" }, { id: "2", name: "Tidepool", bridgeId: "birch" }];
const sendCommand = async ({ payload }: { payload: { projects: Array<{ projectId: string }> } }) => {
  asked.push(payload.projects.map(project => project.projectId));
  return { success: true, data: { projects: payload.projects.map(({ projectId }) => { const digest = projectId === "1" ? lantern : answer; return { projectId, mark: JSON.stringify(digest).length + (digest.answered?.postId ?? ""), digest }; }), left: [] } };
};
const setThreadRead = (next: string | undefined) => { threadRead = next; };
function Page({ seen, connection = 1 }: { seen: boolean; connection?: number }) {
  const at = useRef<HTMLDivElement>(null);
  page = useDigests({ boards: { projects }, updateIds: ["birch"], connections: new Map([["birch", connection]]), rpc: { sendCommand }, transport: { quiet }, threadRead, setThreadRead } as never, "store", seen, at);
  return <div ref={at}><section data-area="Lantern" /><section data-area="Tidepool" /><textarea aria-label="answer" /></div>;
}
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("asks for the projects in view, soon and then every minute, and stops behind a terminal", async () => {
  const view = render(<Page seen />); act(() => tell("Lantern", true)); await wait(1_400); expect(asked).toEqual([]);
  await wait(200); expect(asked).toEqual([["1"]]); expect(page.glance.digests.get("Lantern")).toEqual(lantern);
  act(() => tell("Tidepool", true)); await wait(TURN_MS); expect(asked).toEqual([["1"], ["1", "2"]]);
  view.rerender(<Page seen={false} />); await wait(5 * TURN_MS); expect(asked).toHaveLength(2);
  view.rerender(<Page seen />); act(() => tell("Tidepool", true)); await wait(1_600); expect(asked.at(-1)).toEqual(["2"]);
});
it("asks nothing about what only flew by", async () => {
  render(<Page seen />); act(() => tell("Tidepool", true)); await wait(1_000); act(() => { tell("Tidepool", false); tell("Tidepool", true); }); await wait(600); expect(asked).toEqual([]);
});
it("asks nothing while somebody types on the map, while a terminal opens, in the background, or with both switches off", async () => {
  const view = render(<Page seen />); act(() => tell("Lantern", true)); const field = view.container.querySelector("textarea")!;
  field.focus(); await wait(2 * TURN_MS); expect(asked).toEqual([]); field.blur();
  quiet.mockResolvedValue("busy"); await wait(2 * TURN_MS); expect(asked).toEqual([]); quiet.mockResolvedValue("quiet");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true); await wait(2 * TURN_MS); expect(asked).toEqual([]); hidden.mockRestore();
  act(() => page.setOn({ boards: false, talks: false })); await wait(2 * TURN_MS); expect(asked).toEqual([]);
  act(() => page.setOn({ boards: true, talks: false })); await wait(1_600); expect(asked).toHaveLength(1);
});
it("does not ask when somebody began to type during the wait for a quiet line", async () => {
  let go = (_: string) => {}; quiet.mockImplementation(() => new Promise(done => { go = done; }));
  const view = render(<Page seen />); act(() => tell("Lantern", true)); await wait(1_600); view.container.querySelector("textarea")!.focus(); await act(async () => go("quiet")); expect(asked).toEqual([]);
});
it("shows at the next start what it knew last, before anything is asked", async () => {
  render(<Page seen />); act(() => tell("Lantern", true)); await wait(1_600); cleanup(); asked = [];
  render(<Page seen={false} />); expect(page.glance.digests.get("Lantern")).toEqual(lantern); expect(asked).toEqual([]);
});
it("takes an answer as read once its thread was open, also one the map hears of only afterwards, but not a later one", async () => {
  const view = render(<Page seen />); act(() => tell("Tidepool", true)); await wait(1_600); expect(page.glance.read.has("p-4")).toBe(false);
  // Opened; while it was open somebody answered again.
  threadRead = "th-2"; view.rerender(<Page seen={false} />); expect(page.glance.read.has("p-4")).toBe(true);
  answer = { ...tidepool, answered: { threadId: "th-2", postId: "p-5", createdAt: "" } }; view.rerender(<Page seen />); act(() => tell("Tidepool", true)); await wait(1_600);
  expect([...page.glance.read]).toEqual(["p-5"]); expect(threadRead).toBeUndefined();
  answer = { ...tidepool, answered: { threadId: "th-2", postId: "p-6", createdAt: "" } }; view.rerender(<Page seen />); await wait(TURN_MS); expect(page.glance.read.has("p-6")).toBe(false);
});
