// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillCleanAnswer } from "../../../bridge/src/skills-protocol";
import type { SkillsComputer } from "@/hooks/useSkills";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const MB = 1024 ** 2, none = { count: 0, bytes: 0 }, AT = Date.UTC(2026, 11, 26, 12);
const skill = (name: string): Skill => ({ name, description: "About", source: "user", state: "ok", hash: "1".repeat(64), files: 1, bytes: 10, modifiedAt: null, places: [{ path: `~/.claude/skills/${name}`, readers: [{ harness: "claude" }] }] });
const plan = (id: string, request: Record<string, unknown>, more: Partial<SkillCleanAnswer> = {}): SkillCleanAnswer => ({ bridgeId: id, action: "clean", what: request.what as "all", ...(request.what === "older" && { before: 77 }), digest: "a".repeat(64), done: !!request.expect,
  total: 0, goes: none, choices: { older: none, previous: none, all: none }, skills: [], more: none, last: [], lastTotal: none, lastKept: none, kept: [], rest: none, other: 0, ...more });
type Reply = (id: string, request: Record<string, unknown>) => SkillCleanAnswer | string | Promise<SkillCleanAnswer>;

/** The Skills page; Desk has the skill "still", and `bytes` of earlier versions are on each computer. */
function open(reply: Reply, computers: Array<Partial<SkillsComputer> & { id: string; name: string }> = [{ id: "a", name: "Laptop" }, { id: "b", name: "Desk" }], bytes: Record<string, number> = { a: 300 * MB, b: 2 * MB }) {
  const requests: Array<Record<string, unknown>> = [];
  const send = vi.fn(async (command: Command): Promise<CommandResponse> => {
    const request = command.payload as unknown as Record<string, unknown>, id = request.bridgeId as string, ok = (data: unknown) => ({ requestId: "r", success: true, data }) as CommandResponse;
    if ((command.type as string) === "list_skills") { const skills = [skill(id === "b" ? "still" : "pdf")]; return ok({ bridgeId: id, takenAt: 1, incomplete: false, issues: [], total: 1, nextCursor: null, skills, harnesses: [{ id: "claude", known: true, installed: true }] }); }
    if (request.action === "backups") return ok({ bridgeId: id, name: request.name, skills: [{ name: "gone", count: 1, at: 1, here: false }], bytes: request.name ? 0 : bytes[id] ?? 0, versions: [], more: 0, ...(request.name === "gone" && { folders: [{ path: "~/.ftown/skill-backups/gone/x/0-gone", at: AT, bytes: 60 * MB }] }) });
    requests.push(request);
    const answer = await reply(id, request);
    return typeof answer === "string" ? { requestId: "r", success: false, error: answer } as CommandResponse : ok(answer);
  });
  render(<SkillsPage computers={computers.map(computer => ({ ready: true, control: true, version: "9.0.0", ...computer }))} send={send} close={vi.fn()} />);
  return { requests, send };
}
const start = async () => { fireEvent.click(await screen.findByRole("button", { name: "Clean up…" })); return within(screen.getByRole("dialog", { name: "Clean up earlier versions" })); };
const box = (dialog: ReturnType<typeof within>, name: RegExp | string) => dialog.getByRole("checkbox", { name }) as HTMLInputElement;

it("asks only the ticked computers, and carries out exactly the plan that is on screen", async () => {
  const { requests } = open((id, request) => plan(id, request, { goes: { count: 3, bytes: 5 * MB }, skills: [{ name: "big", count: 2, bytes: 4 * MB }, { name: "small", count: 1, bytes: MB }] }));
  const dialog = await start();
  expect(dialog.getByText("This cannot be undone.")).toBeTruthy();
  expect(box(dialog, /^Laptop\s*· 300 MB$/).checked).toBe(false);
  expect(requests).toEqual([]);
  fireEvent.click(box(dialog, /^Laptop/));
  await dialog.findByText("Goes: 3 earlier versions, 5 MB.");
  expect(requests).toEqual([{ bridgeId: "a", action: "clean", name: "", what: "older" }]);
  expect(dialog.getAllByRole("listitem").map(item => item.textContent)).toEqual(["big2 earlier versions, 4 MB", "small1 MB"]);
  fireEvent.click(dialog.getByRole("button", { name: "Delete 3 earlier versions, 5 MB" }));
  await screen.findByRole("heading", { name: "Cleaned up" });
  expect(requests[1]).toEqual({ bridgeId: "a", action: "clean", name: "", what: "older", before: 77, expect: "a".repeat(64) });
  expect(dialog.getByText("Deleted: 3 earlier versions, 5 MB.")).toBeTruthy();
  expect(requests).toHaveLength(2);
});

it("says at once when a choice frees nothing, and offers the last copies of deleted skills, by size and not ticked", async () => {
  const last = ["site-workspace", "still", "c", "pdf", "e", "f"].map((name, index) => ({ name, count: 1, bytes: (60 - index) * MB, at: AT, skill: index > 0, chosen: false, ...(name === "c" && { undone: true }) }));
  const { requests } = open((id, request) => { const ticked = request.last === "all" ? last : last.filter(item => (request.last as string[] | undefined)?.includes(item.name)), goes = { count: ticked.length, bytes: ticked.reduce((sum, item) => sum + item.bytes, 0) };
    return plan(id, request, { goes, last, lastTotal: { count: 6, bytes: 345 * MB } }); });
  const dialog = await start();
  fireEvent.click(box(dialog, /^Laptop/));
  await dialog.findByText("Nothing that may go is older than 30 days.");
  expect(dialog.getByText("Last copies of deleted skills (6, 345 MB)")).toBeTruthy();
  const group = within(dialog.getByRole("group", { name: /^Last copies/ })), names = () => group.getAllByRole("checkbox").map(item => item.closest("label")!.textContent!.trim());
  expect(names()[0]).toBe("All of them");
  expect(names()[1]).toMatch(/^site-workspace 60 MB · from .* · no readable SKILL\.md, so ftown cannot bring it back$/);
  expect(names()[2]).toMatch(/^still 59 MB · from .* · still on Desk$/);
  expect(names()[3]).toMatch(/kept when a change was undone$/);
  // The list on the page is older than the plan: it still has pdf on this computer.
  expect(names()[4]).toMatch(/^pdf 57 MB · from [^·]*$/);
  expect(group.getAllByRole("checkbox").some(item => (item as HTMLInputElement).checked)).toBe(false);
  expect(names()).toHaveLength(6);
  expect((dialog.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(group.getByRole("button", { name: "Show all 6" }));
  expect(names()).toHaveLength(7);
  fireEvent.click(group.getByRole("checkbox", { name: /^still/ }));
  await dialog.findByRole("button", { name: "Delete 1 earlier version, 59 MB" });
  expect(requests.at(-1)).toMatchObject({ last: ["still"] });
  fireEvent.click(group.getByRole("checkbox", { name: "All of them" }));
  await dialog.findByRole("button", { name: "Delete 6 earlier versions, 345 MB" });
  expect(requests.at(-1)).toMatchObject({ last: "all" });
  // One taken off again leaves the others.
  fireEvent.click(group.getByRole("checkbox", { name: /^still/ }));
  await dialog.findByRole("button", { name: "Delete 5 earlier versions, 286 MB" });
  expect(requests.at(-1)).toMatchObject({ last: ["site-workspace", "c", "pdf", "e", "f"] });
  // Another choice keeps the ticks.
  fireEvent.click(dialog.getByRole("radio", { name: "Everything" }));
  await waitFor(() => expect(requests.at(-1)).toMatchObject({ what: "all", last: ["site-workspace", "c", "pdf", "e", "f"] }));
});

it("does not ask an older, offline or closed computer, and says what to do", async () => {
  const { requests } = open((id, request) => plan(id, request), [{ id: "a", name: "Laptop" }, { id: "b", name: "Desk", version: "0.30.137" }, { id: "c", name: "Attic", ready: false }, { id: "d", name: "Shared", control: false }]);
  const dialog = await start();
  const of = (name: string) => within(dialog.getByRole("region", { name }));
  expect(of("Desk").getByText("Needs ftown 0.30.138 or later (it has 0.30.137). Update it first, in Computers.")).toBeTruthy();
  expect(of("Attic").getByText("Offline or not connected.")).toBeTruthy();
  expect(of("Shared").getByText("This browser may look at Shared, but not change it.")).toBeTruthy();
  for (const name of ["Desk", "Attic", "Shared"]) expect((of(name).getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
  expect(requests).toEqual([]);
});

it("says to update first when a computer of unknown version does not know the request", async () => {
  open(() => "Invalid skills request");
  const dialog = await start();
  fireEvent.click(box(dialog, /^Laptop/));
  expect((await dialog.findByRole("alert")).textContent).toBe("It needs ftown 0.30.138 or later for this. Update it first.");
});

it("shows the result of each computer: one that refuses stops no other, and can be looked at again", async () => {
  let refuse = "The earlier versions changed since you looked. Nothing was deleted; look at the plan again";
  open((id, request) => id === "b" && request.expect ? refuse : plan(id, request, { goes: { count: 1, bytes: MB }, ...(request.expect ? { freeing: true } : {}) }));
  const dialog = await start();
  fireEvent.click(box(dialog, /^Laptop/)); fireEvent.click(box(dialog, /^Desk/));
  fireEvent.click(await dialog.findByRole("button", { name: "Delete 2 earlier versions, 2 MB" }));
  expect((await dialog.findByRole("alert")).textContent).toBe(`${refuse}.`);
  expect(dialog.getByText("Deleted: 1 earlier version, 1 MB. The room gets free in the next moments.")).toBeTruthy();
  refuse = "Command timed out";
  fireEvent.click(dialog.getByRole("button", { name: "Look at Desk again" }));
  fireEvent.click(await dialog.findByRole("button", { name: "Delete 1 earlier version, 1 MB" }));
  expect((await dialog.findByRole("alert")).textContent).toBe("No answer yet; it may still be working. Look at the plan again.");
});

it("shows the plan of the last choice, also when an earlier answer comes later, and deletes nothing meanwhile", async () => {
  const waiting = new Map<unknown, (answer: SkillCleanAnswer) => void>();
  open((id, request) => new Promise(resolve => waiting.set(request.what, answer => resolve({ ...plan(id, request), ...answer }))));
  const dialog = await start();
  fireEvent.click(box(dialog, /^Laptop/));
  fireEvent.click(dialog.getByRole("radio", { name: "Everything" }));
  await waitFor(() => expect(waiting.size).toBe(2));
  await act(async () => waiting.get("all")!({ what: "all", goes: { count: 9, bytes: 9 * MB } } as SkillCleanAnswer));
  await act(async () => waiting.get("older")!({ what: "older", goes: { count: 1, bytes: MB } } as SkillCleanAnswer));
  expect(dialog.getByText("Goes: 9 earlier versions, 9 MB.")).toBeTruthy();
  fireEvent.click(dialog.getByRole("radio", { name: /^All but/ }));
  expect((dialog.getByRole("button", { name: /^Delete/ }) as HTMLButtonElement).disabled).toBe(true);
});

it("names what stays, what could not be deleted and what an interrupted clean-up left", async () => {
  open((id, request) => plan(id, request, { goes: { count: 1, bytes: MB }, rest: { count: 2, bytes: 3 * MB }, other: 4 * MB, kept: [{ reason: "linked", count: 1, bytes: MB, skills: [{ name: "pdf", count: 1, bytes: MB, path: "~/.claude/skills/pdf" }] }, { reason: "recent", count: 5, bytes: MB, skills: [{ name: "x", count: 5, bytes: MB }] }],
    ...(request.expect ? { failed: [{ path: "~/.ftown/skill-backups/y", text: "No permission" }] } : {}) }));
  const dialog = await start();
  fireEvent.click(box(dialog, /^Laptop/));
  await dialog.findByText("Also goes, left by a clean-up that was interrupted: 3 MB.");
  const stays = dialog.getByText("What stays").closest("details")!;
  expect([...stays.querySelectorAll("li")].map(item => item.textContent)).toEqual(["1 earlier version, 1 MB: a skill on this computer is a link into it (pdf, ~/.claude/skills/pdf)", "5 earlier versions, 1 MB: not older than 30 days", "4 MB that ftown did not put there"]);
  fireEvent.click(dialog.getByRole("button", { name: "Delete 1 earlier version, 4 MB" }));
  await dialog.findByText("Done, but not everything could be deleted.");
  expect(dialog.getByText("~/.ftown/skill-backups/y")).toBeTruthy();
});

it("names a kept folder without SKILL.md with its size instead of saying that there is nothing", async () => {
  open((id, request) => plan(id, request), [{ id: "a", name: "Laptop" }]);
  fireEvent.click(await screen.findByText(/^Deleted skills/));
  const item = (await screen.findByText("gone")).closest("details")!;
  item.open = true; fireEvent(item, new Event("toggle"));
  await within(item).findByText(/^A folder without a readable SKILL\.md on Laptop, .*, 60 MB\. ftown cannot bring it back; it is in/);
  expect(within(item).getByText("· a folder without SKILL.md")).toBeTruthy();
  expect(within(item).queryByText("There are none any more.")).toBeNull();
});
