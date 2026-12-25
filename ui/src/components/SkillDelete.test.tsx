// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillBackupsAnswer, SkillChangeAnswer } from "../../../bridge/src/skills-protocol";
import type { SkillsComputer } from "@/hooks/useSkills";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  localStorage.setItem("ftown:skillsManaged", "shown");
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const digest = "d".repeat(64);
const skill = (paths: string[] = ["~/.claude/skills/pdf"], extra: Partial<Skill> = {}): Skill => ({ name: "pdf", description: "About", source: "user", state: "ok", hash: "1".repeat(64), files: 1, bytes: 10, modifiedAt: null,
  places: paths.map(path => ({ path, readers: [{ harness: "claude" }] })), ...extra });
type Request = Record<string, unknown> & { bridgeId: string };
const plan = (request: Request, paths: string[], links: Record<string, string> = {}): SkillChangeAnswer => {
  const chosen = (request.copies as string[] | undefined) ?? paths;
  return { bridgeId: request.bridgeId, action: "remove", name: "pdf", digest, done: !!request.expect, nothing: false, conflict: [], alsoRead: [], unknown: [], files: [], fileCount: 0, bytes: 0,
    backup: request.expect ? "~/.ftown/skill-backups/pdf/now" : null, copies: paths.map(path => ({ path, chosen: chosen.includes(path), ...(links[path] && { link: links[path] }) })),
    steps: chosen.map(path => ({ path, to: "nothing", was: links[path] ? "link" : "folder", ...(links[path] && { note: `${links[path]} stays` }) })),
    left: paths.filter(path => !chosen.includes(path)).map(path => ({ path, reason: "you did not choose it" })) };
};
const ok = (data: unknown) => ({ requestId: "r", success: true, data }) as CommandResponse;
const no = (error: string) => ({ requestId: "r", success: false, error }) as CommandResponse;
const COMPUTERS: SkillsComputer[] = [{ id: "a", name: "Laptop", ready: true, control: true, version: "0.30.134" }, { id: "b", name: "Desk", ready: true, control: true, version: "0.30.134" }];

function open(skills: Record<string, Skill[]>, answer: (request: Request) => CommandResponse, computers = COMPUTERS, backups: (request: Request) => Partial<SkillBackupsAnswer> = () => ({})) {
  const requests: Request[] = [];
  let scans = 0;
  render(<SkillsPage computers={computers} close={vi.fn()} send={async (command: Command) => {
    const request = command.payload as unknown as Request, id = request.bridgeId;
    if ((command.type as string) === "list_skills") return ok({ bridgeId: id, takenAt: ++scans, incomplete: false, issues: [], total: skills[id].length, nextCursor: null, skills: skills[id], harnesses: [{ id: "claude", known: true, installed: true }] });
    if (request.action === "backups") return ok({ bridgeId: id, name: request.name, skills: [], bytes: 0, versions: [], more: 0, ...backups(request) });
    requests.push(request);
    return answer(request);
  }} />);
  return requests;
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const dialog = async (name: RegExp) => within(await screen.findByRole("dialog", { name }));
const enabled = async (box: ReturnType<typeof within>, name: string) => waitFor(() => expect((box.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false));

it("deletes from the row on every computer that has it, each with its own plan, and names those that are off", async () => {
  const skills: Record<string, Skill[]> = { a: [skill()], b: [skill(["~/.codex/skills/pdf"])] };
  const requests = open(skills, request => { if (request.expect) skills[request.bridgeId] = []; return ok(plan(request, [skills[request.bridgeId][0]?.places[0].path ?? "x"])); },
    [...COMPUTERS, { id: "c", name: "Attic", ready: false }]);
  fireEvent.click(await screen.findByRole("button", { name: "Delete pdf" }));
  const box = await dialog(/^Delete “pdf”\?$/);
  await enabled(box, "Delete on 2 computers");
  expect(within(box.getByRole("region", { name: "Laptop" })).getByText("~/.claude/skills/pdf").closest("li")!.textContent).toBe("~/.claude/skills/pdfgoes to the backup");
  expect(within(box.getByRole("region", { name: "Desk" })).getByText("~/.codex/skills/pdf")).toBeTruthy();
  expect(box.getByText("A backup is kept. “Deleted skills” at the end of the list brings it back to the same places.")).toBeTruthy();
  expect(box.getByText("Not connected, so nothing is deleted there: Attic.")).toBeTruthy();
  expect(requests).toEqual([{ bridgeId: "a", action: "remove", name: "pdf" }, { bridgeId: "b", action: "remove", name: "pdf" }]);
  fireEvent.click(box.getByRole("button", { name: "Delete on 2 computers" }));
  await box.findByRole("heading", { name: "Deleted" });
  expect(box.getAllByText("pdf is deleted. Backup, kept until you delete it: ~/.ftown/skill-backups/pdf/now")).toHaveLength(2);
  expect(requests.slice(2)).toEqual([{ bridgeId: "a", action: "remove", name: "pdf", expect: digest }, { bridgeId: "b", action: "remove", name: "pdf", expect: digest }]);
  fireEvent.click(box.getByRole("button", { name: "Close" }));
  await screen.findByText("No skills found.");
});

it("deletes from the details of one computer, only the chosen places; a link is named as one", async () => {
  const paths = ["~/.agents/skills/pdf", "~/.claude/skills/pdf"];
  const requests = open({ a: [skill(paths)], b: [skill()] }, request => ok(plan(request, paths, { [paths[0]]: "~/dev/pdf" })));
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  press("Delete pdf on Laptop");
  const box = await dialog(/^Delete “pdf”\?$/);
  await enabled(box, "Delete");
  expect((box.getByRole("checkbox", { name: "Desk" }) as HTMLInputElement).checked).toBe(false);
  // Desk keeps it, so the list will not have it under the deleted ones.
  expect(box.getByText("A backup is kept. While “pdf” is still somewhere, “Earlier versions” in its details brings it back to the same places.")).toBeTruthy();
  expect(box.getByText("only the link goes (~/dev/pdf stays)")).toBeTruthy();
  fireEvent.click(box.getByRole("checkbox", { name: /^~\/\.claude/ }));
  await enabled(box, "Delete");
  expect(requests.at(-1)).toEqual({ bridgeId: "a", action: "remove", name: "pdf", copies: [paths[0]] });
  expect(box.getByText(/^Only a link goes, so there are no files to bring back/)).toBeTruthy();
  expect(box.queryByText(/^A backup is kept/)).toBeNull();
  fireEvent.click(box.getByRole("checkbox", { name: /^~\/\.agents/ }));
  expect(box.getByText("Choose at least one place, or take Laptop off.")).toBeTruthy();
  expect((box.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(box.getByRole("checkbox", { name: /^~\/\.claude/ }));
  await enabled(box, "Delete");
  fireEvent.click(box.getByRole("button", { name: "Delete" }));
  await box.findByRole("heading", { name: "Deleted" });
  expect(requests.at(-1)).toEqual({ bridgeId: "a", action: "remove", name: "pdf", copies: [paths[1]], expect: digest });
  expect(requests.some(request => request.bridgeId === "b")).toBe(false);
});

it("says on which computer it did not work, and lets the user look again there", async () => {
  let edited = true;
  const requests = open({ a: [skill()], b: [skill()] }, request => request.expect && request.bridgeId === "b" && edited ? no("Something changed since this was shown. Nothing was done; look at it again") : ok(plan(request, ["~/.claude/skills/pdf"])));
  fireEvent.click(await screen.findByRole("button", { name: "Delete pdf" }));
  const box = await dialog(/^Delete “pdf”\?$/);
  await enabled(box, "Delete on 2 computers");
  fireEvent.click(box.getByRole("button", { name: "Delete on 2 computers" }));
  await box.findByRole("heading", { name: "Deleted on 1 of 2" });
  expect(box.getByRole("alert").textContent).toMatch(/^Something changed since this was shown/);
  edited = false;
  fireEvent.click(box.getByRole("button", { name: "Look at Desk again" }));
  await enabled(box, "Delete");
  fireEvent.click(box.getByRole("button", { name: "Delete" }));
  await box.findByRole("heading", { name: "Deleted" });
  // The one that was done is not asked twice.
  expect(requests.filter(request => request.expect).map(request => request.bridgeId)).toEqual(["a", "b", "b"]);
});

it("offers no button that would fail: an older computer, one that may only be looked at, ftown's own and managed skills", async () => {
  const requests = open({ a: [skill(), skill(undefined, { name: "ftown", source: "ftown" }), skill(undefined, { name: "docx", source: "claude.ai" })], b: [skill()] }, request => ok(plan(request, ["~/.claude/skills/pdf"])),
    [COMPUTERS[0], { ...COMPUTERS[1], version: "0.30.133" }]);
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  expect((screen.getByRole("button", { name: "Delete pdf on Desk" }) as HTMLButtonElement).disabled).toBe(true);
  const text = "Desk needs ftown 0.30.134 or later to delete a skill that is not shared (it has 0.30.133). Update it in Computers.";
  expect(screen.getByText(text)).toBeTruthy();
  press("Delete pdf");
  const box = await dialog(/^Delete “pdf”\?$/);
  expect(box.getByText(text)).toBeTruthy();
  expect((box.getByRole("checkbox", { name: "Desk" }) as HTMLInputElement).disabled).toBe(true);
  await enabled(box, "Delete");
  expect(requests.map(request => request.bridgeId)).toEqual(["a"]);
  fireEvent.click(box.getByRole("button", { name: "Cancel" }));
  for (const name of ["ftown", "docx"]) expect(screen.queryByRole("button", { name: `Delete ${name}` })).toBeNull();
  press(/^ftown/); expect(screen.getByText(/cannot be deleted, because every setup puts it back/)).toBeTruthy();
  press(/^docx/); expect(screen.getByText(/changed and deleted there, not by ftown/)).toBeTruthy();
});

it("a shared skill keeps its own question, also from the row", async () => {
  const requests = open({ a: [skill(undefined, { shared: { harnesses: "all", accounts: "all", changed: [] }, sync: { computers: "all", brought: [], more: 0, states: [] } })], b: [skill()] }, request => ok(plan(request, ["~/.claude/skills/pdf"])));
  fireEvent.click(await screen.findByRole("button", { name: "Delete pdf" }));
  const box = await dialog(/^Delete “pdf” from Laptop\?$/);
  expect(box.getByText("Delete it where?")).toBeTruthy();
  expect(box.getByText("Desk keeps its own “pdf”. Delete it from the details.")).toBeTruthy();
  await waitFor(() => expect(requests).toEqual([{ bridgeId: "a", action: "remove", name: "pdf" }]));
});

it("warns that another skill of that name comes when this one is gone", async () => {
  open({ a: [skill()], b: [skill(undefined, { hash: "2".repeat(64), shared: { harnesses: "all", accounts: "all", changed: [] }, sync: { computers: "all", brought: [], more: 0, states: [{ id: "a", state: "different" }] } })] }, request => ok(plan(request, ["~/.claude/skills/pdf"])));
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  press("Delete pdf on Laptop");
  expect(await (await dialog(/^Delete “pdf” from Laptop\?$/)).findByText("Desk syncs another “pdf” with Laptop. That one comes when nothing of this name is there any more.")).toBeTruthy();
});

it("brings a deleted skill back to its places without sharing it, and shows where a deleted link led", async () => {
  const requests = open({ a: [] }, request => ok({ ...plan(request, []), action: "share", back: true, steps: [{ path: "~/.claude/skills/pdf", to: "copy", was: "nothing" }] }), [COMPUTERS[0]], request => request.name
    ? { versions: [{ id: "x/0-pdf", path: "~/x", hash: "1".repeat(64), at: 1, action: "remove", files: 1, bytes: 10, current: false, places: ["~/.claude/skills/pdf"] }], links: [{ path: "~/.codex/skills/pdf", link: "~/dev/pdf", at: 1 }] }
    : { skills: [{ name: "pdf", count: 1, at: 1, here: false }] });
  const unfold = async (text: string) => { const found = (await screen.findByText(text)).closest("details")!; found.open = true; fireEvent(found, new Event("toggle")); };
  await unfold("Deleted skills (1)"); await unfold("pdf");
  expect(await screen.findByText("Was in ~/.claude/skills/pdf")).toBeTruthy();
  expect(screen.getByText(/^Deleted link on Laptop/).textContent).toMatch(/~\/\.codex\/skills\/pdf led to ~\/dev\/pdf, which was not touched\.$/);
  press(/^Bring back pdf/);
  const box = await dialog(/^Bring back the “pdf” of/);
  expect(await box.findByText("comes back here")).toBeTruthy();
  expect(box.queryByText("Who gets it?")).toBeNull();
  fireEvent.click(box.getByRole("button", { name: "Bring back" }));
  expect(await box.findByText("pdf is back where it was. Backup, kept until you delete it: ~/.ftown/skill-backups/pdf/now")).toBeTruthy();
  expect(requests).toEqual([{ bridgeId: "a", name: "pdf", action: "share", backup: "x/0-pdf", back: true }, { bridgeId: "a", name: "pdf", action: "share", backup: "x/0-pdf", back: true, expect: digest }]);
});

it("brings it back where it was deleted while another computer still has it", async () => {
  const requests = open({ a: [skill()], b: [] }, request => ok({ ...plan(request, []), action: "share", back: true, steps: [{ path: "~/.claude/skills/pdf", to: "copy", was: "nothing" }] }), COMPUTERS, request => request.bridgeId === "a" ? {} : request.name
    ? { versions: [{ id: "x/0-pdf", path: "~/x", hash: "1".repeat(64), at: 1, action: "remove", files: 1, bytes: 10, current: false, places: ["~/.claude/skills/pdf"] }] } : { skills: [{ name: "pdf", count: 1, at: 1, here: false }] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  const found = (await screen.findByText(/^Earlier versions/)).closest("details")!; found.open = true; fireEvent(found, new Event("toggle"));
  fireEvent.click(await screen.findByRole("button", { name: /^Bring back pdf of .* on Desk$/ }));
  await waitFor(() => expect(requests).toEqual([{ bridgeId: "b", name: "pdf", action: "share", backup: "x/0-pdf", back: true }]));
});

it("looks again without choosing what the user left out, or what came since", async () => {
  const skills = "~/.claude/skills/pdf", left = "~/.agents/skills/pdf", later = "~/.codex/skills/pdf";
  let paths = [left, skills], refuse = true;
  const requests = open({ a: [skill([left, skills])] }, request => {
    if (request.expect && refuse) { refuse = false; paths = [left, skills, later]; return no("Something changed since this was shown. Nothing was done; look at it again"); }
    return ok(plan(request, paths));
  }, [COMPUTERS[0]]);
  fireEvent.click(await screen.findByRole("button", { name: "Delete pdf" }));
  const box = await dialog(/^Delete “pdf” from Laptop\?$/), ticked = () => box.getAllByRole("checkbox").map(item => (item as HTMLInputElement).checked);
  await enabled(box, "Delete");
  fireEvent.click(box.getByRole("checkbox", { name: /^~\/\.agents/ }));
  await enabled(box, "Delete");
  fireEvent.click(box.getByRole("button", { name: "Delete" }));
  fireEvent.click(await box.findByRole("button", { name: "Look at Laptop again" }));
  await enabled(box, "Delete");
  expect(ticked()).toEqual([false, true, false]);
  expect(box.getByText(/new since you first looked/).closest("li")!.textContent).toBe(`${later}stays · new since you first looked`);
  fireEvent.click(box.getByRole("button", { name: "Delete" }));
  await box.findByRole("heading", { name: "Deleted" });
  expect(requests.at(-1)).toEqual({ bridgeId: "a", action: "remove", name: "pdf", copies: [skills], expect: digest });
});

it("chooses nothing by itself when the only place left came after the first look", async () => {
  let paths = ["~/.claude/skills/pdf"];
  const requests = open({ a: [skill()] }, request => { if (request.expect) { paths = ["~/.codex/skills/pdf"]; return no("Something changed since this was shown"); } return ok(plan(request, paths)); }, [COMPUTERS[0]]);
  fireEvent.click(await screen.findByRole("button", { name: "Delete pdf" }));
  const box = await dialog(/^Delete “pdf” from Laptop\?$/);
  await enabled(box, "Delete");
  fireEvent.click(box.getByRole("button", { name: "Delete" }));
  fireEvent.click(await box.findByRole("button", { name: "Look at Laptop again" }));
  const place = await box.findByRole("checkbox", { name: /^~\/\.codex/ }) as HTMLInputElement;
  expect(place.checked).toBe(false);
  expect((box.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(place);
  await enabled(box, "Delete");
  expect(requests.filter(request => request.expect)).toHaveLength(1);
});
