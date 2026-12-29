import { expect, it, vi } from "vitest";
import { createDigests, isDigest, readKept, type Home, type Kept } from "./digests";
import { demoGlance } from "./demo";

const digest = (ticketCount: number) => ({ board: { ticketCount, columns: [], tickets: [] } });
type Asked = [string, Array<{ projectId: string; mark?: string }>];
function page(first: Home[], answer: (bridgeId: string, ids: string[], turn: number) => unknown = (_, ids) => ({ projects: ids.map(projectId => ({ projectId, mark: `m-${projectId}`, digest: digest(1) })), left: [] }), start?: Map<string, Kept>) {
  const now = { homes: first, quiet: "quiet" }, asked: Asked[] = [], changed = vi.fn(), left = new AbortController();
  const ask = vi.fn(async (bridgeId: string, projects: Asked[1]) => { asked.push([bridgeId, projects]); const data = await answer(bridgeId, projects.map(project => project.projectId), asked.length); return data instanceof Error ? Promise.reject(data) : data === null ? { success: false } : { success: true, data }; });
  const digests = createDigests({ ask, quiet: async () => now.quiet, homes: () => now.homes, changed }, start);
  return { now, asked, changed, left, turn: () => digests.turn(left.signal), ids: () => asked.map(([, projects]) => projects.map(project => project.projectId)) };
}
const home = (projects: string[], connection = 1, bridgeId = "birch"): Home => ({ bridgeId, connection, projects });

it("asks each computer once with the marks it has, and an unchanged project draws nothing", async () => {
  const at = page([home(["a", "b"]), home(["c"], 1, "wren")]);
  expect(await at.turn()).toBe(true);
  expect(at.asked).toEqual([["birch", [{ projectId: "a" }, { projectId: "b" }]], ["wren", [{ projectId: "c" }]]]);
  const before = at.changed.mock.calls.length;
  const again = page([home(["a"])], (_, ids) => ({ projects: ids.map(projectId => ({ projectId, mark: "m-a", unchanged: true })), left: [] }), at.changed.mock.lastCall![0]);
  await again.turn(); expect(again.asked[0][1]).toEqual([{ projectId: "a", mark: "m-a" }]); expect(again.changed).not.toHaveBeenCalled(); expect(before).toBe(2);
});
it("asks for what was left over next, also when it was interrupted in between, and never the whole list again", async () => {
  // A slow computer: one project for each question.
  const at = page([home(["a", "b", "c"])], (_, ids, turn) => { if (turn === 2) at.now.quiet = "busy"; return { projects: [{ projectId: ids[0], mark: "m", digest: digest(1) }], left: ids.slice(1) }; });
  await at.turn(); expect(at.ids()).toEqual([["a", "b", "c"], ["b", "c"]]);
  at.now.quiet = "quiet"; await at.turn(); expect(at.ids().slice(2)).toEqual([["c", "a", "b"], ["a", "b"], ["b"]]);
});
it("ends when a computer leaves everything over, and takes 50 at a time", async () => {
  const stuck = page([home(["a", "b"])], (_, ids) => ({ projects: [], left: ids })); await stuck.turn(); expect(stuck.asked).toHaveLength(1);
  const many = page([home(Array.from({ length: 120 }, (_, index) => `p${index}`))]); await many.turn(); expect(many.ids().map(ids => ids.length)).toEqual([50, 50, 20]);
});
it.each(["busy", "ended"])("asks nothing when the line is %s", async quiet => { const at = page([home(["a"])]); at.now.quiet = quiet; expect(await at.turn()).toBe(false); expect(at.asked).toEqual([]); });
it("looks again after the wait: a map that is covered by now asks nothing", async () => {
  const at = page([home(["a"])]), going = at.turn(); at.now.homes = []; await going; expect(at.asked).toEqual([]);
});
it("asks nothing more once it was left", async () => { const at = page([home(["a", "b"])], (_, ids) => { at.left.abort(); return { projects: [], left: ids.slice(1) }; }); await at.turn(); expect(at.asked).toHaveLength(1); });
it("has one question at a time for a computer, and a slow one holds up no other", async () => {
  let done = (_: unknown) => {}; const at = page([home(["a"]), home(["b"], 1, "wren")], bridgeId => bridgeId === "birch" ? new Promise(resolve => { done = resolve; }) : { projects: [], left: [] });
  const first = at.turn(); await vi.waitFor(() => expect(at.asked).toHaveLength(2)); void at.turn(); await vi.waitFor(() => expect(at.asked.map(([bridgeId]) => bridgeId)).toEqual(["birch", "wren", "wren"]));
  done({ projects: [], left: [] }); await first;
});
it.each([["says no", null], ["refuses", Object.assign(new Error("no"), { code: "permission_denied" })]])("asks an older computer that %s again only with a new connection", async (_, reply) => {
  const at = page([home(["a"])], () => reply); await at.turn(); await at.turn(); expect(at.asked).toHaveLength(1);
  at.now.homes = [home(["a"], 2)]; await at.turn(); expect(at.asked).toHaveLength(2);
});
it("tries again after a line that broke", async () => { const at = page([home(["a"])], () => new Error("timeout")); await at.turn(); await at.turn(); expect(at.asked).toHaveLength(2); });
it("forgets a project the computer cannot read, and takes nothing that was not asked for or is no digest", async () => {
  const at = page([home(["a", "b"])], () => ({ projects: [{ projectId: "a", error: "moved" }, { projectId: "b", mark: "2", digest: { board: { ticketCount: "many" } } }, { projectId: "x", mark: "1", digest: digest(9) }], left: ["x"] }), new Map([["a", { mark: "1", digest: digest(1) }], ["b", { mark: "1", digest: digest(2) }]]));
  await at.turn(); expect([...at.changed.mock.lastCall![0]]).toEqual([["b", { mark: "1", digest: digest(2) }]]); expect(at.asked).toHaveLength(1);
});
it("knows a digest, and starts with nothing when what is kept is broken", () => {
  for (const item of demoGlance().digests.values()) expect(isDigest(item)).toBe(true);
  for (const wrong of [null, [], { board: {} }, { thread: { id: "t", channelId: "c", title: "x", posts: [{ id: "p", text: 1, createdAt: "", author: { name: "a" } }] } }, { answered: { threadId: "t" } }]) expect(isDigest(wrong)).toBe(false);
  expect(readKept("{").size + readKept('{"a":{"mark":"1","digest":{"board":7}}}').size + readKept("[]").size + readKept(null).size).toBe(0);
  expect(readKept(JSON.stringify({ a: { mark: "1", digest: digest(1) } })).get("a")!.mark).toBe("1");
});
