// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { demoGlance } from "./demo";
import { TURN_MS, useDigests } from "./useDigests";

const lantern = demoGlance().digests.get("Lantern")!, tidepool = demoGlance().digests.get("Tidepool")!;
let tell: (name: string, inView: boolean) => void, asked: string[][], page: ReturnType<typeof useDigests>, postsRead: ReadonlyMap<string, string>, quiet = vi.fn(async () => "quiet"), answer: typeof tidepool;
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); asked = []; postsRead = new Map(); answer = tidepool; quiet = vi.fn(async () => "quiet");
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
function Page({ seen, connection = 1 }: { seen: boolean; connection?: number }) {
  const at = useRef<HTMLDivElement>(null);
  page = useDigests({ boards: { projects }, updateIds: ["birch"], connections: new Map([["birch", connection]]), rpc: { sendCommand }, transport: { quiet }, postsRead } as never, "store", seen, at);
  return <div ref={at}><section data-area="Lantern" /><section data-area="Tidepool" /><textarea aria-label="answer" /></div>;
}
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("asks for the projects in view, soon and then every minute, and stops behind a terminal", async () => {
  const view = render(<Page seen />); act(() => tell("Lantern", true)); await wait(1_400); expect(asked).toEqual([]);
  await wait(200); expect(asked).toEqual([["1"]]); expect(page.glance.digests.get("Lantern")).toEqual({ ...lantern, projectId: "1" });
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
  render(<Page seen={false} />); expect(page.glance.digests.get("Lantern")).toEqual({ ...lantern, projectId: "1" }); expect(asked).toEqual([]);
});
it("takes an answer as read when a board has shown it, and a later one in the same thread as new", async () => {
  const at = tidepool.answered!.createdAt, later = new Date(Date.parse(at) + 60_000).toISOString(), view = render(<Page seen />); act(() => tell("Tidepool", true)); await wait(1_600);
  postsRead = new Map([["th-1", later], ["th-2", new Date(Date.parse(at) - 1).toISOString()]]); view.rerender(<Page seen />); expect(page.glance.read.size).toBe(0);
  postsRead = new Map([["th-2", at]]); view.rerender(<Page seen={false} />); expect([...page.glance.read]).toEqual(["p-4"]);
  // The board is long closed, a terminal covered the map, and somebody answers there again.
  answer = { ...tidepool, answered: { threadId: "th-2", postId: "p-5", createdAt: later } }; view.rerender(<Page seen />); act(() => tell("Tidepool", true)); await wait(1_600);
  expect(page.glance.digests.get("Tidepool")!.answered!.postId).toBe("p-5"); expect(page.glance.read.size).toBe(0);
  // Read while it was open, and the map hears of it only afterwards.
  answer = { ...tidepool, answered: { threadId: "th-2", postId: "p-6", createdAt: later } }; postsRead = new Map([["th-2", later]]); view.rerender(<Page seen />); await wait(TURN_MS); expect([...page.glance.read]).toEqual(["p-6"]);
});
it("shows of two projects with one name the one with an unread answer, else the one with the latest news", async () => {
  projects.push({ id: "3", name: "Lantern", bridgeId: "birch" }); onTestFinished(() => { projects.pop(); });
  const view = render(<Page seen />); act(() => tell("Lantern", true)); await wait(1_600); expect(asked).toEqual([["1", "3"]]);
  expect(page.glance.digests.get("Lantern")).toMatchObject({ projectId: "3", answered: { postId: "p-4" } });
  postsRead = new Map([["th-2", tidepool.answered!.createdAt]]); view.rerender(<Page seen />); expect(page.glance.digests.get("Lantern")!.projectId).toBe("1");
});
it("keeps nothing of a project that is gone", async () => {
  render(<Page seen />); act(() => { tell("Lantern", true); tell("Tidepool", true); }); await wait(1_600); const stored = () => Object.keys(JSON.parse(localStorage.getItem("store:digests")!));
  expect(stored()).toEqual(["1", "2"]); cleanup(); const gone = projects.pop()!; onTestFinished(() => { projects.push(gone); }); render(<Page seen />); expect(stored()).toEqual(["1"]);
});
