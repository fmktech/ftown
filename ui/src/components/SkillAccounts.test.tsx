// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillChangeAnswer, SkillInventory } from "../../../bridge/src/skills-protocol";
import type { SkillsComputer } from "@/hooks/useSkills";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
const NEW = "0.30.138", digest = "d".repeat(64);
const HARNESSES: Record<string, SkillInventory["harnesses"]> = {
  a: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }, { id: "work", label: "Work" }, { id: "private", label: "Private" }] }, { id: "codex", known: true, installed: true, accounts: [{ id: "default" }] }],
  b: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }, { id: "client", label: "Client North" }] }],
  c: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }] }],
};
const skill = (extra: Partial<Skill> = {}): Skill => ({ name: "pdf", description: "About", source: "user", state: "ok", hash: "1".repeat(64), files: 1, bytes: 100, modifiedAt: 1, places: [{ path: "~/.claude-work/skills/pdf", readers: [{ harness: "claude", accounts: ["work"] }] }], ...extra });
const plan = (extra: Partial<SkillChangeAnswer> = {}): SkillChangeAnswer => ({ bridgeId: "a", action: "share", name: "pdf", digest, done: false, nothing: false, conflict: [], left: [], alsoRead: [], unknown: [], backup: null, files: [], fileCount: 0, bytes: 0, steps: [{ path: "~/.claude/skills/pdf", to: "link", was: "nothing" }], ...extra });
const computer = (id: string, name: string, extra: Partial<SkillsComputer> = {}): SkillsComputer => ({ id, name, ready: true, control: true, version: NEW, ...extra });
const ok = (data: unknown) => ({ requestId: "r", success: true, data } as CommandResponse);

function open(computers: SkillsComputer[], skills: Record<string, Skill[]>, more: Partial<SkillInventory> = {}) {
  const requests: Array<Record<string, unknown>> = [];
  const send = async (command: Command): Promise<CommandResponse> => {
    const { bridgeId, ...request } = command.payload as unknown as Record<string, unknown>;
    if ((command.type as string) === "list_skills") return ok({ bridgeId, takenAt: 1, incomplete: false, issues: [], total: 1, nextCursor: null, skills: skills[bridgeId as string] ?? [], harnesses: HARNESSES[bridgeId as string], ...more });
    if (request.action !== "share") return ok({ bridgeId, name: request.name, skills: [], bytes: 0, versions: [], more: 0 });
    requests.push(request);
    return ok(plan({ bridgeId: bridgeId as string, done: !!request.expect }));
  };
  const view = render(<SkillsPage computers={computers} send={send} close={vi.fn()} />);
  return { requests, again: (next: SkillsComputer[]) => view.rerender(<SkillsPage computers={next} send={send} close={vi.fn()} />) };
}
const dialogFor = async (button: string) => {
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  fireEvent.click(await screen.findByRole("button", { name: button }));
  return within(await screen.findByRole("dialog", { name: /^Share “pdf”/ }));
};
const box = (dialog: ReturnType<typeof within>, group: string, name: string) => within(dialog.getByRole("group", { name: group })).getByRole("checkbox", { name }) as HTMLInputElement;
const last = (requests: unknown[]) => requests.at(-1);

it("names the accounts of each computer before the yes, also when nothing was chosen", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "All computers, also those added later" }));
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", computers: "all" }));
  const items = await waitFor(() => { const list = dialog.getByRole("heading", { name: "Who gets it" }).nextElementSibling!; expect(list.children).toHaveLength(3); return [...list.children].map(item => item.textContent); });
  expect(items).toEqual(["LaptopClaude: Default, Work, Private · Codex", "StudioClaude: Default, Client North", "Computers added laterAll harnesses and accounts"]);
  expect(dialog.getByRole("button", { name: "Share" })).toBeTruthy();
});

it("moves a skill from one account to another with one yes, and the button says so", async () => {
  const { requests } = open([computer("a", "Laptop")], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "Choose accounts" }));
  fireEvent.click(dialog.getByRole("checkbox", { name: "All on this computer, also those added later" }));
  fireEvent.click(box(dialog, "Codex on Laptop", "Codex"));
  for (const name of ["Default", "Work"]) fireEvent.click(box(dialog, "Claude on Laptop", name));
  expect(box(dialog, "Claude on Laptop", "Claude").indeterminate).toBe(true);
  const move = await dialog.findByRole("button", { name: "Move" });
  expect(dialog.getByText(/^1 account gets it/).textContent).toBe("1 account gets it, 1 loses it");
  expect(dialog.getByText("Claude Private gets it")).toBeTruthy();
  expect(dialog.getByText("Claude Work loses it")).toBeTruthy();
  const chosen = { on: [{ for: ["a"], choice: { harnesses: ["claude"], accounts: { claude: ["private"] } } }], rest: { harnesses: [], accounts: {} } };
  expect(last(requests)).toEqual({ action: "share", name: "pdf", chosen, move: true });
  await waitFor(() => expect(move.getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(move);
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", chosen, move: true, expect: digest }));
});

it("chooses accounts that only the other computer has; computers added later start without it", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "All computers, also those added later" }));
  fireEvent.click(dialog.getByRole("radio", { name: "Choose for each computer" }));
  const later = dialog.getByRole("checkbox", { name: /^Computers added later/ }) as HTMLInputElement;
  expect(later.checked).toBe(false);
  expect((await dialog.findByRole("heading", { name: "Who gets it" })).nextElementSibling!.lastElementChild!.textContent).toBe("Computers added laterNobody, until you choose there");
  fireEvent.click(dialog.getAllByRole("checkbox", { name: /^All on this computer/ })[1]);
  fireEvent.click(box(dialog, "Claude on Studio", "Default"));
  const all = { harnesses: "all", accounts: {} }, client = { harnesses: ["claude"], accounts: { claude: ["client"] } };
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", computers: "all", move: true, chosen: { rest: { harnesses: [], accounts: {} }, on: [{ for: ["a"], choice: all }, { for: ["b"], choice: client }] } }));
  fireEvent.click(later);
  await waitFor(() => expect((last(requests) as { chosen: { rest: unknown } }).chosen.rest).toEqual(all));
  // The last account unticked everywhere: there is nothing to say yes to.
  fireEvent.click(later);
  fireEvent.click(box(dialog, "Claude on Studio", "Client North"));
  for (const checkbox of [dialog.getAllByRole("checkbox", { name: /^All on this computer/ })[0]]) fireEvent.click(checkbox);
  for (const harness of ["Claude", "Codex"]) fireEvent.click(box(dialog, `${harness} on Laptop`, harness));
  expect(dialog.getByText("Choose at least one account.")).toBeTruthy();
  expect((dialog.getByRole("button", { name: /^(Share|Save)$/ }) as HTMLButtonElement).disabled).toBe(true);
});

it("shows what counts now on each computer, and says save when somebody only loses it", async () => {
  const shared = (computers: "all" | string[]) => skill({ places: [{ path: "~/.ftown/shared-skills/pdf", readers: [] }, { path: "~/.claude-work/skills/pdf", link: "~/.ftown/shared-skills/pdf", readers: [{ harness: "claude", accounts: ["work"] }] }, { path: "~/.claude-private/skills/pdf", link: "~/.ftown/shared-skills/pdf", readers: [{ harness: "claude", accounts: ["private"] }] }],
    shared: { harnesses: ["claude"], accounts: ["chosen-per-computer-0123456789ab"], changed: [] }, sync: { computers, by: "a", at: 1, brought: [], more: 0, states: [{ id: "b", state: "same" }],
      perComputer: { rest: { harnesses: [], accounts: {} }, on: [{ for: ["a"], choice: { harnesses: ["claude"], accounts: { claude: ["work", "private"] } } }, { for: ["b"], choice: { harnesses: ["claude"], accounts: { claude: ["client"] } } }] } } });
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [shared("all")], b: [{ ...shared("all"), places: [{ path: "~/.claude-client/skills/pdf", link: "~/.ftown/shared-skills/pdf", readers: [{ harness: "claude", accounts: ["client"] }] }] }] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  const section = within(await screen.findByRole("list", { name: "Who gets it" }));
  expect(section.getAllByRole("listitem").map(item => item.textContent)).toEqual(["LaptopClaude: Work, Private", "StudioClaude: Client North", "Computers added laterNobody, until you choose there"]);
  expect(screen.getByText("Shared by ftown for Claude: Work, Private.")).toBeTruthy();
  expect(document.body.textContent).not.toContain("chosen-per-computer");
  fireEvent.click(screen.getByRole("button", { name: "Change sharing pdf on Laptop" }));
  const dialog = within(await screen.findByRole("dialog", { name: /^Share “pdf”/ }));
  expect(last(requests)).toEqual({ action: "share", name: "pdf" });
  expect([box(dialog, "Claude on Laptop", "Work").checked, box(dialog, "Claude on Laptop", "Default").checked, box(dialog, "Claude on Studio", "Client North").checked]).toEqual([true, false, true]);
  fireEvent.click(box(dialog, "Claude on Laptop", "Work"));
  await dialog.findByRole("button", { name: "Save" });
  // What was chosen for computers that come later is not touched.
  expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { on: [{ for: ["a"], choice: { harnesses: ["claude"], accounts: { claude: ["private"] } } }, { for: ["b"], choice: { harnesses: ["claude"], accounts: { claude: ["client"] } } }] } });
});

it("waits for the update of an older computer, or leaves it out", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio", { version: "0.30.137" }), computer("c", "Office")], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "All computers, also those added later" }));
  fireEvent.click(dialog.getByRole("radio", { name: "Choose for each computer" }));
  expect(dialog.getByRole("alert").textContent).toBe("Studio has an older ftown and cannot take a choice of accounts. Update it first, or leave it out.");
  expect((dialog.getByRole("button", { name: "Share" }) as HTMLButtonElement).disabled).toBe(true);
  // Beside the buttons, so that nobody has to scroll to it.
  expect(dialog.getByRole("button", { name: "Leave Studio out" }).closest(".skill-buttons")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "Leave Studio out" }));
  await waitFor(() => expect((last(requests) as { computers: unknown }).computers).toEqual(["c"]));
  expect(dialog.queryByRole("alert")).toBeNull();
});

it("two bridges on one home are one line, and a computer that is off shows its last known accounts", async () => {
  const home = { computers: [{ id: "c", home: ["b", "c"] }] };
  const all = [computer("a", "Laptop"), computer("b", "Studio"), computer("c", "Studio 2")];
  const { requests, again } = open(all, { a: [skill()] }, home);
  await screen.findByRole("button", { name: /^pdf/ });
  await waitFor(() => expect(screen.getAllByRole("columnheader").length).toBeGreaterThan(3));
  again([all[0], { ...all[1], ready: false }, { ...all[2], ready: false }]);
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "All computers, also those added later" }));
  fireEvent.click(dialog.getByRole("radio", { name: "Choose for each computer" }));
  fireEvent.click(dialog.getAllByRole("checkbox", { name: /^All on this computer/ })[1]);
  fireEvent.click(box(dialog, "Claude on Studio and Studio 2", "Default"));
  await waitFor(() => expect((last(requests) as { chosen: { on: unknown[] } }).chosen.on[1]).toEqual({ for: ["b", "c"], choice: { harnesses: ["claude"], accounts: { claude: ["client"] } } }));
});

it("a computer whose accounts are not known counts in the sum by name", async () => {
  open([computer("a", "Laptop"), computer("b", "Studio", { ready: false })], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "All computers, also those added later" }));
  fireEvent.click(dialog.getByRole("radio", { name: "Choose for each computer" }));
  fireEvent.click(dialog.getAllByRole("checkbox", { name: /^All on this computer/ })[0]);
  for (const name of ["Default", "Work"]) fireEvent.click(box(dialog, "Claude on Laptop", name));
  fireEvent.click(box(dialog, "Codex on Laptop", "Codex"));
  await dialog.findByRole("button", { name: "Move" });
  expect(dialog.getByText(/^1 account gets it/).textContent).toBe("1 account gets it, and all on Studio, 1 loses it");
  expect(dialog.getByText("All its harnesses and accounts. Which ones it has is not known now")).toBeTruthy();
});

it("a skill on this computer alone shows its exact choice, also when Claude and Codex differ", async () => {
  const link = (folder: string, harness: string, accounts: string[]) => ({ path: `~/${folder}/skills/pdf`, link: "~/.ftown/shared-skills/pdf", readers: [{ harness, accounts }] });
  open([computer("a", "Laptop")], { a: [skill({ places: [{ path: "~/.ftown/shared-skills/pdf", readers: [] }, link(".claude-work", "claude", ["work"]), link(".codex", "codex", ["default"])],
    shared: { harnesses: ["claude", "codex"], accounts: [], allowed: { harnesses: ["claude", "codex"], accounts: { claude: ["work"], codex: ["default"] } }, changed: [] } })] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  expect(await screen.findByText("Shared by ftown for Claude: Work · Codex.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Change sharing pdf on Laptop" }));
  const dialog = within(await screen.findByRole("dialog", { name: /^Share “pdf”/ }));
  expect(["Default", "Work", "Private"].map(name => box(dialog, "Claude on Laptop", name).checked)).toEqual([false, true, false]);
  expect(box(dialog, "Codex on Laptop", "Codex").checked).toBe(true);
});

it("two bridges on one home are one checkbox in the list of computers, and go and stay together", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio"), computer("c", "Studio 2"), computer("d", "Laptop 2")], { a: [skill()] }, { computers: [{ id: "c", home: ["b", "c"] }, { id: "d", home: ["a", "d"] }] });
  const dialog = await dialogFor("Share pdf on Laptop");
  expect(dialog.getByRole("radio", { name: "Only Laptop and Laptop 2" })).toBeTruthy();
  fireEvent.click(dialog.getByRole("radio", { name: "Chosen computers" }));
  const group = within(dialog.getByRole("group", { name: "Computers" }));
  expect(group.getAllByRole("checkbox")).toHaveLength(1);
  const both = group.getByRole("checkbox", { name: "Studio and Studio 2" }) as HTMLInputElement;
  expect(both.checked).toBe(true);
  await waitFor(() => expect((last(requests) as { computers: string[] }).computers).toEqual(expect.arrayContaining(["b", "c"])));
  fireEvent.click(both);
  expect(both.checked).toBe(false);
  fireEvent.click(both);
  await waitFor(() => expect((last(requests) as { computers: string[] }).computers).toEqual(expect.arrayContaining(["b", "c"])));
});

it("a choice nobody knows any more is asked for on that computer; an older one keeps the list for all", async () => {
  const lost = skill({ shared: { harnesses: [], accounts: ["chosen-per-computer-0123456789ab"], changed: [] }, sync: { computers: "all", by: "a", at: 1, brought: [], more: 0, states: [], unknown: true, problem: "It is not known who gets it here" } });
  open([computer("a", "Laptop")], { a: [lost] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Choose who gets it on Laptop" }));
  expect(within(await screen.findByRole("dialog", { name: /^Share “pdf”/ })).getByRole("radio", { name: /^Choose/, checked: true })).toBeTruthy();
  cleanup();
  open([computer("a", "Laptop", { version: "0.30.137" })], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  expect(dialog.queryByRole("radio", { name: "Choose accounts" })).toBeNull();
  expect(dialog.getByRole("checkbox", { name: "All harnesses and accounts, also those added later" })).toBeTruthy();
});
