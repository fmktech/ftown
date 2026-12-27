// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillAllowed, SkillChangeAnswer, SkillInventory, SkillPerComputer } from "../../../bridge/src/skills-protocol";
import { SKILL_CHANGED } from "../../../bridge/src/skills-protocol";
import type { SkillsComputer } from "@/hooks/useSkills";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
const NEW = "0.30.142", digest = "d".repeat(64);
const HARNESSES: Record<string, SkillInventory["harnesses"]> = {
  a: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }, { id: "work", label: "Work" }, { id: "private", label: "Private" }] }, { id: "codex", known: true, installed: true, accounts: [{ id: "default" }] }],
  b: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }, { id: "client", label: "Client North" }] }],
  c: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }] }],
};
const skill = (extra: Partial<Skill> = {}): Skill => ({ name: "pdf", description: "About", source: "user", state: "ok", hash: "1".repeat(64), files: 1, bytes: 100, modifiedAt: 1, places: [{ path: "~/.claude-work/skills/pdf", readers: [{ harness: "claude", accounts: ["work"] }] }], ...extra });
const plan = (extra: Partial<SkillChangeAnswer> = {}): SkillChangeAnswer => ({ bridgeId: "a", action: "share", name: "pdf", digest, done: false, nothing: false, conflict: [], left: [], alsoRead: [], unknown: [], backup: null, files: [], fileCount: 0, bytes: 0, steps: [{ path: "~/.claude/skills/pdf", to: "link", was: "nothing" }], ...extra });
const computer = (id: string, name: string, extra: Partial<SkillsComputer> = {}): SkillsComputer => ({ id, name, ready: true, control: true, version: NEW, ...extra });
const ok = (data: unknown) => ({ requestId: "r", success: true, data } as CommandResponse);

const all: SkillAllowed = { harnesses: "all", accounts: {} }, nobody: SkillAllowed = { harnesses: [], accounts: {} }, claude = (...ids: string[]): SkillAllowed => ({ harnesses: ["claude"], accounts: { claude: ids } });
/** Who gets it after a request, as the engine answers: what is not named keeps what is recorded there. */
function goesTo(request: Record<string, unknown>, recorded: SkillPerComputer | undefined, ids: string[]): SkillPerComputer | undefined {
  if (request.harnesses) return { rest: all, on: [] };
  const chosen = request.chosen as { rest?: SkillAllowed; later?: SkillAllowed; on: SkillPerComputer["on"] } | undefined, from = recorded ?? { rest: all, on: [] };
  if (!chosen) return recorded ?? from;
  const kept = from.on.filter(entry => !chosen.on.some(other => other.for.some(id => entry.for.includes(id))));
  const pins = chosen.later ? ids.filter(id => ![...kept, ...chosen.on].some(entry => entry.for.includes(id))).map(id => ({ for: [id], choice: from.rest })) : [];
  return { rest: chosen.later ?? chosen.rest ?? from.rest, on: [...kept, ...chosen.on, ...pins] };
}
interface Saw { mark: string | null; other?: string; shows: string[][] }
function open(computers: SkillsComputer[], skills: Record<string, Skill[]>, more: Partial<SkillInventory> = {}, /** What the engine has on record now, when that is not what the page was told. */ now?: () => SkillPerComputer | undefined, { unsure, refusal, unshown, compare }: { unsure?: string[]; refusal?: string; unshown?: NonNullable<SkillChangeAnswer["sync"]>["unshown"]; /** Refuses a page that is behind, as the engine does. */ compare?: boolean } = {}) {
  const requests: Array<Record<string, unknown>> = [], saw: Saw[] = [];
  const send = async (command: Command): Promise<CommandResponse> => {
    const { bridgeId, ...request } = command.payload as unknown as Record<string, unknown>;
    if ((command.type as string) === "list_skills") return ok({ bridgeId, takenAt: 1, incomplete: false, issues: [], total: 1, nextCursor: null, skills: skills[bridgeId as string] ?? [], harnesses: HARNESSES[bridgeId as string], ...more });
    if (refusal && (refusal.includes("\n") ? request.computers === "all" : Array.isArray(request.computers))) return { requestId: "r", success: false, error: refusal } as CommandResponse;
    if (request.action !== "share") return ok({ bridgeId, name: request.name, skills: [], bytes: 0, versions: [], more: 0 });
    // What the page showed goes with every change, and is looked at in one place.
    if (request.saw) { saw.push(request.saw as Saw); delete request.saw; }
    requests.push(request);
    if (compare && saw.at(-1)?.mark !== (skills[bridgeId as string]?.[0]?.sync?.mark ?? null)) return { requestId: "r", success: false, error: SKILL_CHANGED } as CommandResponse;
    const shown = skills[bridgeId as string]?.[0], plain = shown?.shared && !shown.sync?.unknown ? { rest: shown.shared.allowed ?? { harnesses: shown.shared.harnesses, accounts: shown.shared.accounts === "all" ? {} : { claude: shown.shared.accounts, codex: shown.shared.accounts } }, on: [] } : undefined;
    const answer = goesTo(request, now ? now() : shown?.sync?.perComputer ?? plain, computers.map(({ id }) => id));
    return ok(plan({ bridgeId: bridgeId as string, done: !!request.expect, ...(!(shown?.sync?.unknown && !request.chosen) && answer && { goesTo: answer }), ...((!!request.pick || unsure || unshown) && { sync: { computers: "all" as const, before: "all" as const, everywhere: false, ...(unsure && { unsure }), ...(unshown && { unshown }) } }) }));
  };
  const view = render(<SkillsPage computers={computers} send={send} close={vi.fn()} />);
  return { requests, saw, again: (next: SkillsComputer[]) => view.rerender(<SkillsPage computers={next} send={send} close={vi.fn()} />) };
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
  const chosen = { on: [{ for: ["a"], choice: { harnesses: ["claude"], accounts: { claude: ["private"] } } }], later: { harnesses: [], accounts: {} } };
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
  const client = { harnesses: ["claude"], accounts: { claude: ["client"] } };
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", computers: "all", move: true, chosen: { later: { harnesses: [], accounts: {} }, on: [{ for: ["a"], choice: all }, { for: ["b"], choice: client }] } }));
  fireEvent.click(later);
  await waitFor(() => expect((last(requests) as { chosen: { later: unknown } }).chosen.later).toEqual(all));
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
  // Only what was touched: the others and those that come later keep what they have, whatever that is by now.
  expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { on: [{ for: ["a"], choice: { harnesses: ["claude"], accounts: { claude: ["private"] } } }] } });
});

it("waits for the update of an older computer, or leaves it out", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio", { version: "0.30.138" }), computer("c", "Office")], { a: [skill()] });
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
  open([computer("a", "Laptop", { version: "0.30.138" })], { a: [skill()] });
  const dialog = await dialogFor("Share pdf on Laptop");
  expect(dialog.queryByRole("radio", { name: "Choose accounts" })).toBeNull();
  expect(dialog.getByRole("checkbox", { name: "All harnesses and accounts, also those added later" })).toBeTruthy();
});

/** Shared on all computers, with this choice. */
const sharedFor = (perComputer?: SkillPerComputer, extra: Partial<NonNullable<Skill["sync"]>> = {}, accounts = ["chosen-per-computer-0123456789ab"]): Skill => skill({ places: [{ path: "~/.ftown/shared-skills/pdf", readers: [] }, { path: "~/.claude-work/skills/pdf", link: "~/.ftown/shared-skills/pdf", readers: [{ harness: "claude", accounts: ["work"] }] }],
  shared: { harnesses: ["claude"], accounts, changed: [] }, sync: { computers: "all", by: "a", at: 1, brought: [], more: 0, states: [{ id: "b", state: "same" }], ...(perComputer && { perComputer }), ...extra } });
const change = async () => { fireEvent.click(await screen.findByRole("button", { name: /^pdf/ })); fireEvent.click(await screen.findByRole("button", { name: /^(Change sharing pdf|Choose who gets it) on Laptop$|^Change sharing pdf on Laptop$/ })); return within(await screen.findByRole("dialog", { name: /^Share “pdf”/ })); };
const gets = async (dialog: ReturnType<typeof within>) => [...(await dialog.findByRole("heading", { name: "Who gets it" })).nextElementSibling!.children].map(item => item.textContent);

it("does not undo what somebody chose elsewhere while the page was open, and shows what counts now", async () => {
  const told: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("client") }] };
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor(told)] }, {}, () => ({ rest: nobody, on: [told.on[0], { for: ["b"], choice: nobody }] }));
  const dialog = await change();
  expect((await gets(dialog))[1]).toBe("StudioNobody");
  expect(box(dialog, "Claude on Studio", "Client North").checked).toBe(false);
  fireEvent.click(box(dialog, "Claude on Laptop", "Private"));
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { on: [{ for: ["a"], choice: claude("work", "private") }] } }));
  expect((await gets(dialog))[1]).toBe("StudioNobody");
});

it("a computer whose accounts are not known keeps what is recorded for it: a choice elsewhere never widens it", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio", { ready: false })], { a: [sharedFor(undefined, {}, ["work"])] });
  const dialog = await change();
  expect((await gets(dialog))[1]).toBe("StudioClaude: work");
  fireEvent.click(box(dialog, "Claude on Laptop", "Private"));
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { on: [{ for: ["a"], choice: claude("work", "private") }] } }));
  expect((await gets(dialog))[1]).toBe("StudioClaude: work");
});

it("a choice that got lost is asked for on every computer, and nothing is filled in for them", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio", { ready: false })], { a: [sharedFor(undefined, { unknown: true })] });
  const dialog = await change();
  expect(dialog.getByText("Choose who gets it on Laptop and Studio.")).toBeTruthy();
  fireEvent.click(box(dialog, "Claude on Laptop", "Work"));
  expect(dialog.getByText("Choose who gets it on Studio.")).toBeTruthy();
  expect(requests.every(request => !request.chosen)).toBe(true);
  fireEvent.click(dialog.getAllByRole("checkbox", { name: /^All on this computer/ })[1]);
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { later: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: all }] } }));
});

it("names who gets it on computers that are added later, also when that is neither everybody nor nobody", async () => {
  const there = skill({ places: [{ path: "~/.claude-client/skills/pdf", link: "~/.ftown/shared-skills/pdf", readers: [{ harness: "claude", accounts: ["client"] }] }], shared: { harnesses: ["claude"], accounts: ["chosen-per-computer-0123456789ab"], changed: [] } });
  const { requests, saw } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor({ rest: claude("work"), on: [{ for: ["b"], choice: claude("client") }] })], b: [there] });
  const dialog = await change();
  expect(await gets(dialog)).toEqual(["LaptopClaude: Work", "StudioClaude: Client North", "Computers added laterClaude: work"]);
  const later = dialog.getByRole("checkbox", { name: /^Computers added later/ }) as HTMLInputElement;
  expect([later.checked, later.indeterminate]).toEqual([false, true]);
  expect(dialog.getByText("Now: Claude: work")).toBeTruthy();
  fireEvent.click(later);
  // The engine keeps who followed it until now.
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { later: all, on: [] } }));
  expect(saw.at(-1)).toEqual({ mark: null, shows: [["a"], ["b"]] });
  expect(await gets(dialog)).toEqual(["LaptopClaude: Work", "StudioClaude: Client North", "Computers added laterAll harnesses and accounts"]);
  fireEvent.click(later);
  await waitFor(() => expect(last(requests)).toEqual({ action: "share", name: "pdf", move: true, chosen: { later: nobody, on: [] } }));
});

it("says that a harness loses it only when the folder it reads goes", async () => {
  const link = (path: string, ...readers: Array<{ harness: string; accounts?: string[] }>) => ({ path, link: "~/.ftown/shared-skills/pdf", readers });
  const shared = { ...sharedFor({ rest: nobody, on: [{ for: ["a"], choice: all }] }), places: [{ path: "~/.ftown/shared-skills/pdf", readers: [] }, link("~/.claude/skills/pdf", { harness: "claude", accounts: ["default"] }, { harness: "opencode" }), link("~/.agents/skills/pdf", { harness: "codex", accounts: ["default"] }, { harness: "opencode" })] };
  const { requests } = open([computer("a", "Laptop")], { a: [{ ...shared, places: shared.places.slice(0, 2) }] }, { harnesses: [...HARNESSES.a, { id: "opencode", known: true, installed: true }] });
  const dialog = await change();
  fireEvent.click(dialog.getByRole("checkbox", { name: "All on this computer, also those added later" }));
  fireEvent.click(box(dialog, "OpenCode on Laptop", "OpenCode"));
  await waitFor(() => expect(requests.length).toBeGreaterThan(2));
  // OpenCode still reads the folder of Claude, which stays; the plan names it as "also gets".
  expect((await gets(dialog))[0]).not.toContain("loses");
  cleanup();
  open([computer("a", "Laptop")], { a: [shared] }, { harnesses: [...HARNESSES.a, { id: "opencode", known: true, installed: true }] });
  const again = await change();
  fireEvent.click(again.getByRole("checkbox", { name: "All on this computer, also those added later" }));
  fireEvent.click(box(again, "Claude on Laptop", "Claude"));
  fireEvent.click(box(again, "OpenCode on Laptop", "OpenCode"));
  // The folder for everybody goes when not all who read it were chosen: Codex gets its own.
  await again.findByText(/OpenCode loses? it|OpenCode lose it/);
});

it("says who gets it on every computer when one of two versions is kept, with what others chose meanwhile", async () => {
  const told: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("client") }] };
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio"), computer("c", "Office")], { a: [sharedFor(told, { states: [{ id: "b", state: "conflict" }] })] }, {}, () => ({ ...told, on: [...told.on, { for: ["c"], choice: claude("default") }] }));
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  fireEvent.click((await screen.findAllByRole("button", { name: "Keep the one of Laptop" }))[0]);
  const dialog = within(await screen.findByRole("dialog", { name: "Keep the “pdf” of Laptop?" }));
  expect((await gets(dialog)).map(line => line!.replace(/[+−].*/, ""))).toEqual(["LaptopClaude: Work", "StudioClaude: Client North", "OfficeClaude", "Computers added laterNobody, until you choose there"]);
  expect(last(requests)).toEqual({ action: "share", name: "pdf", pick: "here" });
});

it("says of which computer nobody knows whether it can take the choice, and names a computer in a refusal", async () => {
  const id = "0f0f0f0f-1111-4222-8333-444444444444";
  open([computer("a", "Laptop"), computer("b", "Studio"), computer(id, "Office", { version: undefined })], { a: [sharedFor({ rest: nobody, on: [{ for: ["a"], choice: claude("work") }] })] }, {}, undefined, { unsure: ["b", id], refusal: `${id} is not paired with this computer, so it cannot be added from here.` });
  const dialog = await change();
  fireEvent.click(box(dialog, "Claude on Laptop", "Private"));
  // The page knows the version of Studio itself.
  expect(await dialog.findByText(/^Not known whether/)).toHaveProperty("textContent", "Not known whether Office can take this choice. An ftown before 0.30.142 gives the skill to fewer accounts, never to more.");
  fireEvent.click(dialog.getByRole("radio", { name: "Chosen computers" }));
  expect((await dialog.findByText(/is not paired/)).textContent).toBe("Office is not paired with this computer, so it cannot be added from here.");
});

it("somebody changed it since the window opened: shows how it is now, keeps the user's choice marked, and needs another yes", async () => {
  const at = (perComputer: SkillPerComputer, mark: string) => [sharedFor(perComputer, { mark })];
  const skills = { a: at({ rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("client") }] }, "m1") };
  const { requests, saw } = open([computer("a", "Laptop"), computer("b", "Studio")], skills, {}, () => skills.a[0].sync!.perComputer, { compare: true });
  const dialog = await change();
  fireEvent.click(box(dialog, "Claude on Laptop", "Private"));
  const yes = await dialog.findByRole("button", { name: "Save" }).catch(() => dialog.getByRole("button", { name: "Share" }));
  await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBe("false"));
  expect(dialog.queryByText("Your choice")).toBeNull();
  // Somebody else takes the default account of Studio in, and this window has not heard of it.
  skills.a = at({ rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("client", "default") }] }, "m2");
  fireEvent.click(yes);
  await dialog.findByText(/^This has changed since you looked\. What you chose is kept and marked\./);
  await waitFor(() => expect(saw.at(-1)).toEqual({ mark: "m2", shows: [["a"], ["b"]] }));
  // Nothing was done: there was one yes, to the old record, and only plans since.
  expect(requests.filter(request => request.expect)).toHaveLength(1);
  expect((last(requests) as { expect?: string }).expect).toBeUndefined();
  expect(dialog.getAllByText("Your choice")).toHaveLength(1);
  expect(dialog.getByText("Your choice").closest("li, section, div")!.textContent).toContain("Laptop");
  expect(box(dialog, "Claude on Laptop", "Private").checked).toBe(true);
  await waitFor(() => expect(box(dialog, "Claude on Studio", "Default").checked).toBe(true));
  await waitFor(() => expect(dialog.getByRole("button", { name: /^(Save|Share|Move)$/ }).getAttribute("aria-disabled")).toBe("false"));
  // Still only the first one: the yes was not carried over to the new plan.
  expect(requests.filter(request => request.expect)).toHaveLength(1);
  fireEvent.click(dialog.getByRole("button", { name: /^(Save|Share|Move)$/ }));
  await waitFor(() => expect(requests.filter(request => request.expect)).toHaveLength(2));
  expect(last(requests)).toMatchObject({ chosen: { on: [{ for: ["a"] }] } });
});

it("a record that changes again and again ends in an error with a way to try again, not in a loop", async () => {
  const skills = { a: [sharedFor({ rest: all, on: [] })] };
  const { requests } = open([computer("a", "Laptop")], new Proxy(skills, { get: (all, id) => (all as Record<string | symbol, Skill[]>)[id]?.map(one => ({ ...one, sync: { ...one.sync!, mark: crypto.randomUUID() } })) }), {}, undefined, { compare: true });
  const dialog = await change();
  await dialog.findByRole("button", { name: "Try again" });
  expect(requests.length).toBeLessThanOrEqual(5);
});

it("names a computer that this page does not show, and what happens there", async () => {
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [skill()] }, {}, undefined, { unshown: [{ names: ["Attic"], more: 0, what: "gets" }, { names: [], more: 1, what: "keeps" }] });
  const dialog = await dialogFor("Share pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: "All computers, also those added later" }));
  await waitFor(() => expect(last(requests)).toMatchObject({ computers: "all" }));
  const gets = await dialog.findByText("Not on this page: Attic. It gets it too, in all its harnesses and accounts.");
  expect(gets.closest("[data-change]")!.getAttribute("data-change")).toBe("gets");
  expect(dialog.getByText("Not on this page: one more computer that may have it. It keeps what it has.").closest("[data-change]")).toBeNull();
});

it("everybody in place of a choice for some: says who had what until now, and counts who gets it", async () => {
  const skills = { a: [sharedFor({ rest: all, on: [{ for: ["b"], choice: claude("client") }] })] };
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], skills);
  const dialog = await change();
  // Ticked here and not saved: that is not what counted until now.
  fireEvent.click(box(dialog, "Claude on Studio", "Default"));
  await waitFor(() => expect(last(requests)).toMatchObject({ chosen: { on: [{ for: ["b"] }] } }));
  await waitFor(() => expect(dialog.getByRole("button", { name: /^(Save|Share|Move)$/ }).getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(dialog.getByRole("radio", { name: /^All harnesses and accounts/ }));
  await waitFor(() => expect(last(requests)).toMatchObject({ harnesses: "all", accounts: "all" }));
  const list = await waitFor(() => { const found = dialog.getByRole("heading", { name: "Who gets it" }).nextElementSibling!; expect(found.textContent).toContain("Until now"); return found; });
  const [laptop, studio] = [...list.children].map(item => item.textContent);
  expect(laptop).not.toContain("Until now");
  expect(studio).toMatch(/Until now: Claude: Client North(?!,)/);
  expect(dialog.getByText("Until now: Claude: Client North").closest("[data-change]")).toBeNull();
});

it("a choice between two versions tells what the page had read of both, and loads anew when that is not so any more", async () => {
  const told: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("client") }] };
  for (const [button, pick, other] of [["Keep the one of Laptop", "here", "b1"], ["Keep the one of Studio", "b", "b1"]] as const) {
    const skills = { a: [sharedFor(told, { mark: "a1", states: [{ id: "b", state: "conflict", mark: "b1" }] })] };
    const { requests, saw } = open([computer("a", "Laptop"), computer("b", "Studio")], skills, {}, () => told, { compare: true });
    fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
    fireEvent.click((await screen.findAllByRole("button", { name: button }))[0]);
    const dialog = within(await screen.findByRole("dialog", { name: /^Keep the “pdf”/ }));
    await dialog.findByRole("heading", { name: "Who gets it" });
    expect(last(requests)).toEqual({ action: "share", name: "pdf", pick });
    expect(saw.at(-1)).toEqual({ mark: "a1", other, shows: [["a"], ["b"]] });
    skills.a = [sharedFor(told, { mark: "a2", states: [{ id: "b", state: "conflict", mark: "b2" }] })];
    const yes = dialog.getByRole("button", { name: /^Keep this version$|^Share$/ });
    await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(yes);
    await dialog.findByText(/^This has changed since you looked/);
    await waitFor(() => expect(saw.at(-1)).toEqual({ mark: "a2", other: "b2", shows: [["a"], ["b"]] }));
    cleanup();
  }
});

it("shows two choices made apart whole, with who gains and who loses, and offers a new one over both", async () => {
  const mine: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("client") }] }, theirs: SkillPerComputer = { rest: all, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: claude("default") }] };
  const side = (perComputer: SkillPerComputer) => ({ computers: "all" as const, harnesses: "all" as const, accounts: ["chosen-per-computer-x"], perComputer });
  const { requests, saw } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor(mine, { mark: "a1", states: [{ id: "b", state: "conflict", mark: "b1", reach: { here: side(mine), there: side(theirs), only: true } }] })] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  const question = within(await screen.findByRole("group", { name: "Your choice for pdf" }));
  const lines = (name: string) => within(question.getByRole("region", { name })).getAllByRole("listitem").map(item => [...item.children].map(child => child.textContent).join(" | "));
  // Each computer has its own choice now: only the other one changes something there.
  expect(lines("The choice of Laptop")).toEqual(["Studio | Claude: Client North | +Claude: Client North gets it | −Claude: Default loses it", "Computers added later | nobody, until you choose there"]);
  expect(lines("The choice of Studio")).toEqual(["Studio | Claude: Default", "Computers added later | all harnesses and accounts"]);
  question.getByText("The same in both: Laptop");
  question.getByText(/changes of its files wait between these computers, too/);
  fireEvent.click(question.getByRole("button", { name: "Choose anew" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Who gets “pdf”?" }));
  await dialog.findByRole("heading", { name: "Who gets it" });
  fireEvent.click(dialog.getByRole("radio", { name: /^All harnesses and accounts/ }));
  await waitFor(() => expect(last(requests)).toMatchObject({ action: "share", pick: "here", harnesses: "all", accounts: "all" }));
  expect(saw.at(-1)).toMatchObject({ mark: "a1", other: "b1" });
});

it("a refusal says first what is wrong, then the ways out; the first one is a button", async () => {
  const told: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }] };
  const refusal = ["This page does not show Office, so ftown cannot tell what would change there", "Choose single computers instead of all", "Open ftown in a browser that shows Office"].join("\n");
  const { requests } = open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor(told, { computers: ["a", "b"] })] }, {}, undefined, { refusal });
  const dialog = await dialogFor("Change sharing pdf on Laptop");
  fireEvent.click(dialog.getByRole("radio", { name: /^All computers/ }));
  const alert = within(await dialog.findByRole("alert"));
  alert.getByText("This page does not show Office, so ftown cannot tell what would change there.");
  expect(alert.getAllByRole("listitem").map(item => item.textContent)).toEqual(["Choose single computers instead of all", "Open ftown in a browser that shows Office"]);
  fireEvent.click(alert.getByRole("button", { name: "Choose single computers instead of all" }));
  await waitFor(() => expect(last(requests)).toMatchObject({ computers: ["b"] }));
  expect((dialog.getByRole("radio", { name: "Chosen computers" }) as HTMLInputElement).checked).toBe(true);
});

it("asks once when a computer that the page does not show has one of the two choices", async () => {
  const mine: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }] }, theirs: SkillPerComputer = { rest: nobody, on: [{ for: ["b"], choice: claude("client") }] };
  const side = (perComputer: SkillPerComputer, mark: string) => ({ computers: "all" as const, harnesses: "all" as const, accounts: [`chosen-per-computer-${mark}`], perComputer }), [one, two] = [side(mine, "1"), side(theirs, "2")];
  const asks = (id: string, here: typeof one, there: typeof one) => ({ id, state: "conflict" as const, mark: `${id}1`, reach: { here, there, only: true } });
  open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor(mine, { states: [asks("b", one, two), { id: "hidden", state: "same" }] })], b: [sharedFor(theirs, { states: [asks("a", two, one), asks("hidden", two, one)] })] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  expect((await screen.findAllByRole("group", { name: "Your choice for pdf" })).length).toBe(1);
  expect(screen.getAllByRole("region", { name: /^The choice of/ }).map(item => item.getAttribute("aria-label"))).toEqual(["The choice of Laptop and a computer that this page does not show", "The choice of Studio"]);
});

it("six computers: only what differs stands in the two choices, each with its own button; the rest is one line", async () => {
  const names = ["Laptop", "Studio", "Mini", "Travel", "Lab", "Den"], ids = ["a", "b", "c", "d", "e", "f"];
  const chosen = (b: SkillAllowed, more: SkillPerComputer["on"] = []): SkillPerComputer => ({ rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: b }, ...ids.slice(2).filter(id => !more.some(entry => entry.for.includes(id))).map(id => ({ for: [id], choice: claude("default") })), ...more] });
  const side = (perComputer: SkillPerComputer, computers: "all" | string[] = "all") => ({ computers, harnesses: "all" as const, accounts: ["chosen-per-computer-x"], perComputer });
  const show = async (here: ReturnType<typeof side>, there: ReturnType<typeof side>, shown = 6) => {
    cleanup();
    const { requests } = open(ids.slice(0, shown).map((id, index) => computer(id, names[index])), { a: [sharedFor(here.perComputer, { mark: "a1", states: [{ id: "b", state: "conflict", mark: "b1", reach: { here, there, only: true } }] })] });
    fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
    const element = await screen.findByRole("group", { name: "Your choice for pdf" }), question = within(element);
    const of = (name: string) => within(question.getByRole("region", { name: `The choice of ${name}` }));
    return { requests, element, question, of, places: (name: string) => of(name).getAllByRole("listitem").map(item => item.querySelector("strong")!.textContent) };
  };
  // More than three: folded, and the line says how many.
  const many = await show(side(chosen(claude("client"))), side(chosen(claude("default"))));
  expect([many.places("Laptop"), many.places("Studio")]).toEqual([["Studio"], ["Studio"]]);
  const folded = many.element.querySelector("details")!;
  expect([folded.open, folded.querySelector("summary")!.textContent]).toEqual([false, "The same in both: 5 computers and those added later"]);
  expect([...folded.querySelectorAll("li")].map(item => item.textContent)).toEqual(["Laptop", "Mini", "Travel", "Lab", "Den", "Computers added later"]);
  many.of("Laptop").getByRole("button", { name: "Use the choice of Laptop" });
  fireEvent.click(many.of("Studio").getByRole("button", { name: "Use the choice of Studio" }));
  await waitFor(() => expect(last(many.requests)).toMatchObject({ pick: "b" }));
  // Up to three: they are named at once.
  const few = await show(side(chosen(claude("client")), ["a", "b", "c", "d"]), side(chosen(claude("default")), ["a", "b", "c", "d"]));
  expect(few.element.querySelector("details")).toBeNull();
  few.question.getByText("The same in both: Laptop, Mini, Travel");
  // Two that the page does not show are one entry with a number.
  const hidden = await show(side(chosen(claude("client")), ["a", "b", "e", "f"]), side(chosen(claude("default")), ["a", "b", "e", "f"]), 2);
  hidden.question.getByText("The same in both: Laptop, 2 computers that this page does not show");
});

it("does not call two choices the same when they differ only for accounts added later", async () => {
  const every = claude("default", "work", "client"), mine: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: every }] }, theirs: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }, { for: ["b"], choice: { harnesses: ["claude"], accounts: {} } }] };
  const side = (perComputer: SkillPerComputer) => ({ computers: ["a", "b"], harnesses: "all" as const, accounts: ["chosen-per-computer-x"], perComputer });
  open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor(mine, { mark: "a1", states: [{ id: "b", state: "conflict", mark: "b1", reach: { here: side(mine), there: side(theirs), only: true } }] })] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  const question = within(await screen.findByRole("group", { name: "Your choice for pdf" }));
  expect(within(question.getByRole("region", { name: "The choice of Studio" })).getByRole("listitem").textContent).toBe("StudioClaude: all accounts");
  question.getByText("The same in both: Laptop");
});

it("names the computer of the button first and counts the others, also one that is off and has told nothing", async () => {
  const mine: SkillPerComputer = { rest: nobody, on: [{ for: ["a"], choice: claude("work") }] }, theirs: SkillPerComputer = { rest: nobody, on: [{ for: ["b"], choice: claude("client") }] };
  const side = (perComputer: SkillPerComputer) => ({ computers: "all" as const, harnesses: "all" as const, accounts: [`chosen-per-computer-${perComputer === mine ? "1" : "2"}`], perComputer });
  const asks = (id: string) => ({ id, state: "conflict" as const, mark: `${id}1`, reach: { here: side(theirs), there: side(mine), only: true } });
  const holds = (id: string) => [sharedFor(mine, { states: [{ ...asks("b"), reach: { here: side(mine), there: side(theirs), only: true } }, ...["a", "c", "d"].filter(other => other !== id).map(other => ({ id: other, state: "same" as const }))] })];
  open([computer("a", "Laptop"), computer("b", "Studio"), computer("c", "Mini"), computer("d", "Lab", { ready: false })], { a: holds("a"), b: [sharedFor(theirs, { states: ["a", "c", "d"].map(asks) })], c: holds("c") });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  const question = within(await screen.findByRole("group", { name: "Your choice for pdf" }));
  within(question.getByRole("region", { name: "The choice of Laptop and 2 more computers" })).getByRole("button", { name: "Use the choice of Laptop" });
  within(question.getByRole("region", { name: "The choice of Studio" })).getByRole("button", { name: "Use the choice of Studio" });
});

it("offers no choice that is not known, but the other one and a new one", async () => {
  const theirs: SkillPerComputer = { rest: nobody, on: [{ for: ["b"], choice: claude("client") }] };
  const side = (perComputer?: SkillPerComputer) => ({ computers: "all" as const, harnesses: "all" as const, accounts: [`chosen-per-computer-${perComputer ? "2" : "1"}`], ...(perComputer && { perComputer }) });
  open([computer("a", "Laptop"), computer("b", "Studio")], { a: [sharedFor(undefined, { mark: "a1", unknown: true, states: [{ id: "b", state: "conflict", mark: "b1", reach: { here: side(), there: side(theirs), only: true } }] })] });
  fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
  const question = within(await screen.findByRole("group", { name: "Your choice for pdf" }));
  question.getByText(/it is not known who gets it by this choice/);
  expect(question.getAllByRole("button").map(button => button.textContent)).toEqual(["Use the choice of Studio", "Choose anew"]);
});
