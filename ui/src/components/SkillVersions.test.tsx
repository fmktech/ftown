// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillBackupsAnswer } from "../../../bridge/src/skills-protocol";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const NAMES: Record<string, string> = { a: "Laptop", b: "Desk" };
type Version = SkillBackupsAnswer["versions"][number];
const version = (hash: string, day: number, extra: Partial<Version> = {}): Version => ({ id: `${day}/shared`, path: `~/x/${day}/shared`, hash: hash.repeat(64), at: Date.UTC(2026, 0, day, 12), files: 1, bytes: 10, current: false, action: "share", ...extra });
const skill: Skill = { name: "pdf", description: "About", source: "user", state: "ok", hash: "1".repeat(64), files: 1, bytes: 10, modifiedAt: null, places: [{ path: "~/.claude/skills/pdf", readers: [{ harness: "claude" }] }],
  shared: { harnesses: "all", accounts: "all", changed: [] }, sync: { computers: "all", by: "a", at: 1, brought: [], more: 0, states: [] } };

function open(kept: Record<string, Record<string, Version[]>>, { versions = {}, skills = { a: [skill], b: [skill] }, broken = [] as string[], hold }: { hold?: () => Promise<void>; versions?: Record<string, string>; skills?: Record<string, Skill[]>; broken?: string[] } = {}) {
  const requests: Array<Record<string, unknown>> = [];
  const send = async (command: Command): Promise<CommandResponse> => {
    const request = command.payload as unknown as Record<string, unknown>, id = request.bridgeId as string, name = request.name as string;
    const ok = (data: unknown) => ({ requestId: "r", success: true, data }) as CommandResponse;
    if ((command.type as string) === "list_skills") return ok({ bridgeId: id, takenAt: 1, incomplete: false, issues: [], total: skills[id].length, nextCursor: null, skills: skills[id], harnesses: [{ id: "claude", known: true, installed: true }] });
    requests.push(request);
    await hold?.();
    if (broken.includes(id)) return { requestId: "r", success: false, error: "no" } as CommandResponse;
    if (request.action === "backups") return ok({ bridgeId: id, name, skills: name ? [] : Object.entries(kept[id] ?? {}).map(([name, list]) => ({ name, count: list.length, at: 1, here: skills[id].some(skill => skill.name === name) })),
      bytes: name ? 0 : 2048 * Object.keys(kept[id] ?? {}).length, versions: name ? kept[id]?.[name] ?? [] : [], more: 0 });
    if (request.action === "diff") return ok({ bridgeId: id, name, versions: [], unreadable: [], comparisons: [] });
    return ok({ bridgeId: id, action: "share", name, digest: "d".repeat(64), done: !!request.expect, nothing: false, conflict: [], left: [], alsoRead: [], unknown: [], backup: null, files: [], fileCount: 0, bytes: 0, brought: ["fill.py"], gone: ["notes.md"],
      steps: [{ path: "~/.ftown/shared-skills/pdf", to: "copy", was: "folder" }], sync: { computers: "all", before: "all", everywhere: false } });
  };
  render(<SkillsPage computers={Object.keys(skills).map(id => ({ id, name: NAMES[id], ready: true, control: true, version: versions[id] ?? "9.0.0" }))} send={send} close={vi.fn()} />);
  return requests;
}
const openSkill = async () => fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
const unfold = async (text: string) => { const box = (await screen.findByText(text)).closest("details")!; box.open = true; fireEvent(box, new Event("toggle")); };
const rows = async (count: number) => { await unfold("Earlier versions"); const heading = await screen.findByText(`Earlier versions (${count})`); return within(heading.closest("details")!); };

it("lists a version kept on several computers once, folded, newest first", async () => {
  open({ a: { pdf: [version("2", 5, { by: "b" }), version("1", 3, { current: true })] }, b: { pdf: [version("3", 6, { action: "remove" }), version("2", 4)] } });
  await openSkill();
  const list = await rows(3);
  const text = list.getAllByRole("listitem", { hidden: true }).map(item => item.textContent!);
  expect(text[0]).toMatch(/Jan 6.*Deleted · 1 file, 10 B.*Kept on Desk/);
  expect(text[1]).toMatch(/Jan 5.*Replaced by the version of Desk.*Kept on Laptop and Desk/);
  expect(text[2]).toMatch(/Jan 3.*Same files as now/);
  expect(list.getAllByText("Use this version")).toHaveLength(2);
});

it("uses an earlier version only after a yes that names its scripts and computers", async () => {
  const requests = open({ a: { pdf: [version("2", 5)] } });
  await openSkill();
  const list = await rows(1);
  fireEvent.click(list.getByText("Compare"));
  await waitFor(() => expect(requests.at(-1)).toMatchObject({ bridgeId: "a", action: "diff", backup: "5/shared" }));
  fireEvent.click(await screen.findByText("Close"));
  fireEvent.click(list.getByText("Use this version"));
  const dialog = within(await screen.findByRole("dialog", { name: /^Use the “pdf” of Jan 5/ }));
  expect((await dialog.findByText("New or changed scripts:")).parentElement!.textContent).toContain("fill.py");
  expect(dialog.getByText("Files that go away:").parentElement!.textContent).toContain("notes.md");
  expect(dialog.getByText("Computers: all your computers, also ones you add later.")).toBeTruthy();
  expect(requests.some(request => request.expect)).toBe(false);
  // Who gets it stays as it is.
  expect(dialog.queryByText("Who gets it?")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Use this version" }));
  await dialog.findByText("Shared");
  expect(requests.find(request => request.expect)).toEqual({ bridgeId: "a", name: "pdf", action: "share", backup: "5/shared", expect: "d".repeat(64), saw: { mark: null, shows: expect.arrayContaining([["a"]]) } });
});

it("shows five, then all", async () => {
  open({ a: { pdf: Array.from({ length: 7 }, (_, index) => version(String(index + 2), 20 - index)) } });
  await openSkill();
  const list = await rows(7);
  expect(list.getAllByRole("listitem", { hidden: true })).toHaveLength(5);
  fireEvent.click(list.getByText("Show all 7"));
  expect(list.getAllByRole("listitem", { hidden: true })).toHaveLength(7);
});

it("offers removed skills at the end of the list, and nothing when there are none", async () => {
  const requests = open({ a: { pdf: [version("2", 5)], old: [version("4", 2, { action: "remove" })] }, b: { old: [version("4", 2, { action: "remove" })] } });
  fireEvent.click(await screen.findByText("Deleted skills (1)"));
  const group = within(screen.getByText("Deleted skills (1)").closest("details")!);
  await unfold("old");
  await group.findByText(/1 version$/);
  expect(group.queryByText("Compare")).toBeNull();
  expect(screen.getByText(/^Earlier versions take/).textContent).toBe("Earlier versions take 4 KB on Laptop and 2 KB on Desk. ftown deletes none of them by itself. Clean up…");
  expect(group.queryByText("Use this version")).toBeNull();
  fireEvent.click(group.getByText("Bring back"));
  const dialog = await screen.findByRole("dialog", { name: /^Bring back the “old” of Jan 2/ });
  expect(await within(dialog).findByRole("button", { name: "Bring back" })).toBeTruthy();
  await waitFor(() => expect(requests.at(-1)).toMatchObject({ bridgeId: "a", action: "share", name: "old", backup: "2/shared" }));
  // Here the user says who gets it.
  expect(await screen.findByText("Who gets it?")).toBeTruthy();
  cleanup();
  open({ a: { pdf: [version("2", 5)] } });
  await screen.findByText(/^Earlier versions take/);
  expect(screen.queryByText(/^Deleted skills/)).toBeNull();
});

it("asks no older computer, and says which one did not answer", async () => {
  const requests = open({ a: { pdf: [version("2", 5)] } }, { versions: { b: "0.30.131" } });
  await openSkill();
  await rows(1);
  expect(requests.every(request => request.bridgeId === "a")).toBe(true);
  cleanup();
  open({ a: { pdf: [version("2", 5)] } }, { broken: ["b"] });
  await openSkill();
  expect((await rows(1)).getByText("Not known for Desk: it did not answer.")).toBeTruthy();
});

it("asks each computer once for the whole list, and for the versions of a skill only when they are unfolded", async () => {
  const old = Object.fromEntries(Array.from({ length: 45 }, (_, index) => [`old-${index}`, [version("4", 2, { action: "remove" })]]));
  const requests = open({ a: { pdf: [version("2", 5)], ...old }, b: old });
  await unfold("Deleted skills (45)");
  await openSkill();
  const box = (await screen.findByText("Earlier versions")).closest("details")!;
  expect(box.open).toBe(false);
  expect(requests.map(({ bridgeId, name }) => [bridgeId, name])).toEqual([["a", ""], ["b", ""]]);
  await unfold("old-7");
  await waitFor(() => expect(requests.slice(2).map(({ bridgeId, name }) => [bridgeId, name])).toEqual([["a", "old-7"], ["b", "old-7"]]));
  await rows(1);
  // Only the computer that has some is asked.
  expect(requests.slice(4).map(({ bridgeId, name }) => [bridgeId, name])).toEqual([["a", "pdf"]]);
});

it("has no section for a skill without earlier versions", async () => {
  open({ a: { other: [version("2", 5)] } });
  await screen.findByText(/^Earlier versions take/);
  await openSkill();
  await screen.findByText("Content");
  expect(screen.queryByText("Earlier versions")).toBeNull();
});

it("asks a computer only a few things at a time, however many skills are unfolded", async () => {
  const old = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`old-${index}`, [version("4", 2, { action: "remove" })]]));
  let waiting: Array<() => void> = [], most = 0, answered = 0, held = false;
  const requests = open({ a: old }, { hold: () => held ? new Promise(resolve => { waiting.push(resolve); most = Math.max(most, waiting.length); }) : Promise.resolve() });
  const group = (await screen.findByText("Deleted skills (60)")).closest("details")!;
  held = true;
  for (const box of group.querySelectorAll("details")) { box.open = true; fireEvent(box, new Event("toggle")); }
  while (answered < 60) { await waitFor(() => expect(waiting.length).toBeGreaterThan(0)); const now = waiting; waiting = []; answered += now.length; now.forEach(go => go()); }
  await waitFor(() => expect(within(group).getAllByText("Bring back")).toHaveLength(60));
  expect(most).toBe(3);
  // One for the list of each of the two computers.
  expect(requests).toHaveLength(62);
});

it("lets the user choose the computer when several have the version and none syncs the skill", async () => {
  const lone = { ...skill, sync: undefined, shared: undefined } as Skill, both = { pdf: [version("2", 5)] };
  const requests = open({ a: both, b: both }, { skills: { a: [lone], b: [lone] } });
  await openSkill();
  const list = await rows(1);
  fireEvent.change(list.getByLabelText("Computer for the version of", { exact: false }), { target: { value: "b" } });
  fireEvent.click(list.getByText("Use this version"));
  await waitFor(() => expect(requests.at(-1)).toMatchObject({ bridgeId: "b", action: "share", backup: "5/shared" }));
  cleanup();
  // A synced skill changes on all of them: nothing to choose.
  open({ a: both, b: both });
  await openSkill();
  expect((await rows(1)).queryByRole("combobox", { hidden: true })).toBeNull();
});
