// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillChangeAnswer } from "../../../bridge/src/skills-protocol";
import type { SkillsComputer } from "@/hooks/useSkills";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const digest = "d".repeat(64);
const skill = (name: string, extra: Partial<Skill> = {}): Skill => ({ name, description: "About", source: "user", state: "ok", hash: "1".repeat(64), files: 2, bytes: 100, modifiedAt: 1_700_000_000_000,
  places: [{ path: `~/.claude/skills/${name}`, readers: [{ harness: "claude", accounts: ["default"] }] }], ...extra });
const sharedSkill = (name: string) => skill(name, { shared: { harnesses: "all", accounts: "all", changed: [] } });
const plan = (extra: Partial<SkillChangeAnswer> = {}): SkillChangeAnswer => ({ bridgeId: "a", action: "share", name: "pdf", digest, done: false, nothing: false, conflict: [], left: [], alsoRead: [], unknown: [], backup: null,
  files: [{ path: "SKILL.md", bytes: 50, script: false }, { path: "run.sh", bytes: 50, script: true }], fileCount: 2, bytes: 100,
  steps: [{ path: "~/.ftown/shared-skills/pdf", to: "copy", was: "nothing" }, { path: "~/.claude/skills/pdf", to: "link", was: "folder" }], ...extra });
const ok = (data: unknown) => ({ requestId: "r", success: true, data } as CommandResponse);
const laptop: SkillsComputer = { id: "a", name: "Laptop", ready: true, control: true };

/** One computer: `skills` is what it lists now, `answer` what it says to a change request. */
function open(state: { skills: Skill[]; answer: (request: Record<string, unknown>) => CommandResponse | Promise<CommandResponse> }, computer: SkillsComputer = laptop) {
  const requests: Array<Record<string, unknown>> = [];
  let scans = 0;
  const send = async (command: Command): Promise<CommandResponse> => {
    if ((command.type as string) === "list_skills") return ok({ bridgeId: "a", takenAt: ++scans, incomplete: false, issues: [], total: state.skills.length, nextCursor: null, skills: state.skills,
      harnesses: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }, { id: "work", label: "Client work" }] }, { id: "codex", known: true, installed: true }, { id: "grok", known: true, installed: false }] });
    const { bridgeId, ...request } = command.payload as unknown as Record<string, unknown>;
    expect([command.type, bridgeId]).toEqual(["change_skill", "a"]);
    requests.push(request);
    return state.answer(request);
  };
  const close = vi.fn();
  const view = render(<SkillsPage computers={[computer]} send={send} close={close} />);
  return { requests, close, rerender: (next: SkillsComputer) => view.rerender(<SkillsPage computers={[next]} send={send} close={close} />) };
}
const openSkill = async (name = "pdf") => fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
const question = (name: RegExp) => screen.findByRole("dialog", { name });

it("shows the files, scripts and places first, changes only what was shown, and names the backup", async () => {
  const state = { skills: [skill("pdf")], answer: (request: Record<string, unknown>): CommandResponse => {
    if (!request.expect) return ok(plan({ alsoRead: ["cursor"], unknown: ["kimi-code"] }));
    state.skills = [sharedSkill("pdf")];
    return ok(plan({ done: true, backup: "~/.ftown/skill-backups/pdf/now" }));
  } };
  const { requests } = open(state);
  await openSkill();
  const share = screen.getByRole("button", { name: "Share pdf on Laptop" });
  share.focus();
  fireEvent.click(share);
  const dialog = within(await question(/^Share “pdf” on Laptop\?$/));
  expect(dialog.getByText(/^ftown keeps one copy on Laptop and links it/)).toBeTruthy();
  expect(document.activeElement).toBe(dialog.getByRole("heading", { level: 2 }));
  await dialog.findByText("run.sh");
  expect(dialog.getByText("run.sh").closest("li")!.textContent).toBe("run.shscript");
  expect(dialog.getByText("link to the shared copy; the folder there now goes to the backup")).toBeTruthy();
  expect(dialog.getByText(/^Not chosen, but also gets the skill: Cursor/)).toBeTruthy();
  expect(dialog.getByText(/^Kimi Code gets nothing/)).toBeTruthy();
  expect(requests).toEqual([{ action: "share", name: "pdf" }]);
  fireEvent.click(dialog.getByRole("button", { name: "Share" }));
  await dialog.findByText("pdf is shared. Backup, kept until you delete it: ~/.ftown/skill-backups/pdf/now");
  expect(requests[1]).toEqual({ action: "share", name: "pdf", expect: digest });
  // The page behind it is read again; the same button now stops the sharing and gets the focus back.
  const stop = await screen.findByRole("button", { name: "Stop sharing pdf on Laptop" });
  fireEvent.click(dialog.getByRole("button", { name: "Close" }));
  expect(document.activeElement).toBe(stop);
  expect(screen.getByRole("button", { name: "Delete pdf on Laptop" })).toBeTruthy();
});

it("lets the user pick between different copies and compare them; nothing is chosen for them", async () => {
  const conflict = ["~/.agents/skills/pdf", "~/.claude/skills/pdf"].map(path => ({ paths: [path], files: 1, bytes: 1, modifiedAt: path.includes("claude") ? 1_700_000_000_000 : 1_700_000_060_000, readable: true,
    readers: path.includes("claude") ? [{ harness: "claude", accounts: ["default"] }] : [{ harness: "codex" }] }));
  const { requests } = open({ skills: [skill("pdf"), skill("pdf", { hash: "2".repeat(64), places: [{ path: "~/.agents/skills/pdf", readers: [] }] })], answer: request => request.action === "diff"
    ? ok({ bridgeId: "a", name: "pdf", unreadable: [], versions: conflict.map(({ paths }, index) => ({ letter: "AB"[index], paths, shared: false, files: 1, modifiedAt: null })),
      comparisons: [{ from: "A", to: "B", more: false, files: [{ path: "SKILL.md", status: "changed", text: "@@ -1 +1 @@\n-two\n+one\n" }, { path: "x.png", status: "removed" }] }] })
    : ok(request.from ? plan() : plan({ conflict, steps: [], files: [], fileCount: 0 })) });
  await openSkill();
  expect(screen.getByRole("button", { name: "Compare pdf on Laptop" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Share pdf on Laptop" }));
  const dialog = within(await question(/^Share “pdf”/));
  const choices = await dialog.findAllByRole("radio");
  expect(choices.map(choice => (choice as HTMLInputElement).checked)).toEqual([false, false]);
  expect((dialog.getByRole("button", { name: "Share" }) as HTMLButtonElement).disabled).toBe(true);
  // Who uses each one, which is newer, and the time, because both changed on one day.
  const labels = choices.map(choice => choice.closest("label")!.textContent);
  expect(labels[0]).toMatch(/\d:\d\d.* · newer.*Used by .*Codex$/);
  expect(labels[1]).toMatch(/\d:\d\d.*Used by .*Claude \(default\)$/);
  expect(labels[1]).not.toContain("newer");
  fireEvent.click(dialog.getByRole("button", { name: "Compare them" }));
  expect((await dialog.findByText("+one")).dataset.line).toBe("+");
  expect(dialog.getByText("only in A")).toBeTruthy();
  fireEvent.click(choices[1]);
  await waitFor(() => expect((dialog.getByRole("button", { name: "Share" }) as HTMLButtonElement).disabled).toBe(false));
  expect(dialog.getByText("+one").compareDocumentPosition(dialog.getByText(/^What changes on /))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(dialog.getByRole("button", { name: "Share" }));
  await waitFor(() => expect(requests.at(-1)).toEqual({ action: "share", name: "pdf", from: "~/.claude/skills/pdf", expect: digest }));
});

it("removes a shared skill after the question, and the page goes back to the list", async () => {
  const state = { skills: [sharedSkill("pdf"), skill("other")], answer: (request: Record<string, unknown>): CommandResponse => {
    if (request.expect) state.skills = [skill("other")];
    return ok(plan({ action: "remove", done: !!request.expect, steps: [{ path: "~/.claude/skills/pdf", to: "nothing", was: "own-link" }] }));
  } };
  open(state);
  await openSkill();
  fireEvent.click(screen.getByRole("button", { name: "Delete pdf on Laptop" }));
  const dialog = within(await question(/^Delete “pdf” from Laptop\?$/));
  await dialog.findByText("the link goes");
  fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
  fireEvent.click(await dialog.findByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "pdf" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Skills" })));
});

it("shows a refusal, can ask again, and cannot be closed while the computer changes something", async () => {
  let finish!: (value: CommandResponse) => void;
  let refuse = true;
  const { close } = open({ skills: [skill("pdf")], answer: request => request.expect ? new Promise(resolve => { finish = resolve; })
    : refuse ? { requestId: "r", success: false, error: "pdf cannot be shared: .env may hold passwords or keys" } : ok(plan()) });
  await openSkill();
  fireEvent.click(screen.getByRole("button", { name: "Share pdf on Laptop" }));
  const element = await question(/^Share “pdf”/);
  const dialog = within(element);
  expect((await dialog.findByRole("alert")).textContent).toBe("pdf cannot be shared: .env may hold passwords or keys.");
  refuse = false;
  fireEvent.click(dialog.getByRole("button", { name: "Try again" }));
  await dialog.findByText("run.sh");
  fireEvent.click(dialog.getByRole("button", { name: "Share" }));
  await dialog.findByText("Changing…");
  // The heading has the focus again after a button that is gone.
  expect(element.contains(document.activeElement)).toBe(true);
  const cancel = () => expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
  cancel();
  expect(screen.queryByRole("dialog", { name: /^Share/ })).toBeTruthy();
  await act(async () => finish({ requestId: "r", success: false, error: "The disk is full. Everything was put back" }));
  expect(dialog.getByRole("alert").textContent).toContain("Everything was put back.");
  // The plan is out of date now: it is asked for again before anything is changed.
  expect(dialog.queryByRole("button", { name: "Share" })).toBeNull();
  expect(dialog.getByRole("button", { name: "Try again" })).toBeTruthy();
  cancel();
  expect(screen.queryByRole("dialog", { name: /^Share/ })).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it("shares with chosen harnesses and accounts only, says who reads it all the same, and wants at least one", async () => {
  const { requests } = open({ skills: [skill("pdf")], answer: request => ok(plan({ alsoRead: Array.isArray(request.harnesses) && !request.harnesses.includes("codex") ? ["codex"] : [], done: !!request.expect })) });
  await openSkill();
  fireEvent.click(screen.getByRole("button", { name: "Share pdf on Laptop" }));
  const dialog = within(await question(/^Share “pdf”/));
  await dialog.findByText("run.sh");
  const box = (name: string | RegExp) => dialog.getByRole("checkbox", { name }) as HTMLInputElement;
  expect(box(/^All harnesses/).checked).toBe(true);
  fireEvent.click(box(/^All harnesses/));
  expect([box("Claude").checked, box("Codex").checked, box("Default account").checked, box("Client work").checked]).toEqual([true, true, true, true]);
  fireEvent.click(box("Codex"));
  fireEvent.click(box("Client work"));
  await dialog.findByText(/^Not chosen, but also gets the skill: Codex/);
  await waitFor(() => expect(dialog.getByRole("button", { name: "Share" }).getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(dialog.getByRole("button", { name: "Share" }));
  await waitFor(() => expect(requests.at(-1)).toEqual({ action: "share", name: "pdf", harnesses: ["claude"], accounts: ["default"], expect: digest }));
});

it("does not share with nobody, and offers no second try where it cannot help", async () => {
  const { requests } = open({ skills: [skill("pdf")], answer: request => request.harnesses ? { requestId: "r", success: false, error: "Encrypted request rejected", data: { code: "permission_denied" } } as CommandResponse : ok(plan()) });
  await openSkill();
  fireEvent.click(screen.getByRole("button", { name: "Share pdf on Laptop" }));
  const dialog = within(await question(/^Share “pdf”/));
  await dialog.findByText("run.sh");
  fireEvent.click(dialog.getByRole("checkbox", { name: /^All harnesses/ }));
  await dialog.findByRole("alert");
  expect(dialog.queryByRole("button", { name: "Try again" })).toBeNull();
  const asked = requests.length;
  for (const name of ["Claude", "Codex"]) fireEvent.click(dialog.getByRole("checkbox", { name }));
  expect(dialog.getByText("Choose at least one harness and account.")).toBeTruthy();
  expect(requests.length).toBe(asked + 1);
});

it("disables the actions with the reason for an older, read-only or lost computer", async () => {
  const { rerender } = open({ skills: [skill("pdf")], answer: () => ok(plan()) }, { ...laptop, version: "0.30.123" });
  await openSkill();
  const share = () => screen.getByRole("button", { name: "Share pdf on Laptop" }) as HTMLButtonElement;
  const reason = () => share().disabled && document.getElementById(share().getAttribute("aria-describedby")!)!.textContent;
  expect(reason()).toBe("Laptop needs ftown 0.30.125 or later to share skills (it has 0.30.123). Update it in Computers.");
  rerender({ ...laptop, version: "0.31.0", control: false });
  expect(reason()).toBe("This browser may look at Laptop, but not change it.");
  rerender({ ...laptop, version: "0.31.0" });
  expect(share().disabled).toBe(false);
  fireEvent.click(share());
  const dialog = within(await question(/^Share/));
  await dialog.findByText("run.sh");
  rerender({ ...laptop, ready: false });
  expect((dialog.getByRole("button", { name: "Share" }) as HTMLButtonElement).disabled).toBe(true);
  expect(dialog.getByText(/Laptop is offline or not connected/)).toBeTruthy();
});

it("offers nothing for skills that others manage", async () => {
  localStorage.setItem("ftown:skillsManaged", "shown");
  open({ skills: [skill("docx", { source: "claude.ai" }), skill("lint", { source: "plugin", plugin: "x" })], answer: () => ok(plan()) });
  for (const name of ["docx", "lint"]) { await openSkill(name); expect(screen.queryByRole("button", { name: /^(Share|Delete|Compare|Stop sharing)/ })).toBeNull(); }
});
