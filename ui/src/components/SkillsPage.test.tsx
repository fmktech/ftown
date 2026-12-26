// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill } from "../../../bridge/src/skills-protocol";
import { SkillsPage } from "./SkillsPage";

afterEach(cleanup);
beforeEach(() => {
  // Most of these tests look at every skill; hidden is the default.
  localStorage.setItem("ftown:skillsManaged", "shown");
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

const skill = (name: string, hash: string | null, harness = "claude", extra: Partial<Skill> = {}): Skill => ({ name, description: `About ${name}`, source: "user", state: "ok",
  hash: hash && hash.repeat(64), files: 3, bytes: 2048, modifiedAt: 1_700_000_000_000, places: [{ path: `~/.${harness}/skills/${name}`, readers: [{ harness, ...(harness === "claude" && { accounts: ["default", "work"] }) }] }], ...extra });
const page = (bridgeId: string, skills: Skill[], extra = {}) => ({ bridgeId, takenAt: 1, incomplete: false, issues: [], total: skills.length, nextCursor: null, skills,
  harnesses: [{ id: "claude", known: true, installed: true, accounts: [{ id: "default" }, { id: "work", label: "Client work" }] }, { id: "codex", known: true, installed: true },
    { id: "grok", known: true, installed: false }, { id: "kimi-code", known: false, installed: false }], ...extra });
const ok = (data: unknown): CommandResponse => ({ requestId: "r", success: true, data } as CommandResponse);
const refused = (error: string): CommandResponse => ({ requestId: "r", success: false, error });
const bridgeOf = (command: Command) => (command.payload as unknown as { bridgeId: string }).bridgeId;
const computers = [{ id: "a", name: "Laptop", ready: true }, { id: "b", name: "Desk", ready: true }];
const lists: Record<string, Skill[]> = {
  a: [skill("pdf", "1"), skill("notes", "1"), skill("bad", null, "codex", { state: "broken-link" }), skill("docx", "5", "claude", { source: "claude.ai" })],
  b: [skill("pdf", "1"), skill("notes", "2", "codex", { modifiedAt: 1_800_000_000_000 })],
};
const send = vi.fn(async (command: Command) => ok(page(bridgeOf(command), lists[bridgeOf(command)])));
const cells = (name: string) => within(screen.getByRole("button", { name: new RegExp(`^${name}`) }).closest("tr")!).getAllByRole("cell").flatMap(cell => cell.querySelector(".skills-state")?.textContent ?? []);

it("shows per computer whether a skill is the same, differs, is missing, broken or managed", async () => {
  render(<SkillsPage computers={computers} send={send} close={vi.fn()} />);
  await screen.findByText("4 skills on 2 computers · 1 differs");
  expect(cells("pdf")).toEqual(["✓Same", "✓Same"]);
  expect(cells("notes")).toEqual(["≠Version A", "≠Version B"]);
  expect(cells("bad")).toEqual(["!Broken: link target is gone", "–Not there"]);
  expect(screen.getByText("Not on Desk")).toBeTruthy();
  expect(cells("docx")).toEqual(["✓Managed", "–Not there"]);
  expect(send.mock.calls[0][0]).toMatchObject({ type: "list_skills", payload: { bridgeId: "a" } });
});

it("shows a sign for each of many computers, with its words for a screen reader and on hover", async () => {
  const names = ["Laptop.local", "Linda-Berg-QX7PL2M9RD.local", "Linda-Berg-QX7PL2M9RK.local", "Desk"];
  const four = ["a", "b", "a2", "b2"].map((id, index) => ({ id, name: names[index], ready: true }));
  const { container } = render(<SkillsPage computers={four} send={async command => ok(page(bridgeOf(command), lists[bridgeOf(command)[0]]))} close={vi.fn()} />);
  await screen.findByText("4 skills on 4 computers · 1 differs");
  const table = screen.getByRole("table");
  expect(table.dataset.many).toBe("true");
  expect(table.style.getPropertyValue("--columns")).toBe("4");
  expect(screen.getByRole("dialog").style.getPropertyValue("--computers")).toBe("4");
  // Short to look at, whole to hear and on hover; two similar names stay two.
  const heads = screen.getAllByRole("columnheader").filter(head => head.title);
  expect(heads.map(head => head.title)).toEqual(names);
  expect(heads.map(head => head.querySelector(".sr-only")!.textContent)).toEqual(names);
  expect(heads.map(head => head.querySelector("[aria-hidden]")!.textContent)).toEqual(["Laptop", "Linda-Berg-Q…PL2M9RD", "Linda-Berg-Q…PL2M9RK", "Desk"]);
  const row = screen.getByRole("button", { name: /^notes/ }).closest("tr")!;
  const states = [...row.querySelectorAll("td[data-state]")] as HTMLElement[];
  const hover = (cell: Element) => (cell.querySelector(".skills-cell") as HTMLElement).title;
  expect(states.map(hover)).toEqual(["Laptop.local: Version A", `${names[1]}: Version B`, `${names[2]}: Version A`, "Desk: Version B"]);
  expect(states.map(cell => cell.querySelector(".skills-state-text")!.textContent)).toEqual(["Version A", "Version B", "Version A", "Version B"]);
  expect(states.map(cell => cell.querySelector(".skills-state-versions[aria-hidden]")!.textContent)).toEqual(["A", "B", "A", "B"]);
  expect(hover(screen.getByRole("button", { name: /^bad/ }).closest("tr")!.querySelector("td[data-state=broken]")!)).toBe("Laptop.local: Broken: link target is gone");
  // Only the signs that are there, and not for a screen reader, which has the words.
  const signs = container.querySelector(".skills-signs[aria-hidden]")!;
  expect(signs.textContent).toBe("✓ OK≠ Differs; the letter is the version– Not there! Broken");
  fireEvent.click(screen.getByRole("button", { name: /Differs/ }));
  expect(container.querySelector(".skills-signs")!.textContent).toBe("≠ Differs; the letter is the version");
  // One computer has room for words.
  fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "a" } });
  expect(table.dataset.many).toBe("false");
  expect(container.querySelector(".skills-signs,.skills-state-versions")).toBeNull();
});

it("filters by name, difference, harness and computer, and clears the filters", async () => {
  render(<SkillsPage computers={computers} send={send} close={vi.fn()} />);
  await screen.findByText(/4 skills/);
  const names = () => screen.queryAllByRole("rowheader").map(row => row.querySelector(".skills-name")!.textContent);
  expect(names()).toEqual(["bad", "notes", "pdf", "docx"]);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "PD" } });
  expect(names()).toEqual(["pdf"]);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: /Differs/ }));
  expect(names()).toEqual(["notes"]);
  fireEvent.click(screen.getByRole("button", { name: /Differs/ }));
  fireEvent.change(screen.getByRole("combobox", { name: "Harness" }), { target: { value: "codex" } });
  expect(names()).toEqual(["bad", "notes"]);
  expect(cells("notes")).toEqual(["–Not there", "✓Only here"]);
  fireEvent.change(screen.getByRole("combobox", { name: "Computer" }), { target: { value: "b" } });
  expect(names()).toEqual(["notes"]);
  expect(screen.queryByRole("columnheader", { name: "Laptop" })).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } });
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(names()).toHaveLength(3);
});

it("hides managed skills until asked, says so when only they match, and remembers the choice", async () => {
  localStorage.clear();
  const open = async (expected: string) => { const { unmount } = render(<SkillsPage computers={computers} send={send} close={vi.fn()} />); await screen.findByText(expected); return unmount; };
  const names = () => screen.queryAllByRole("rowheader").map(row => row.querySelector(".skills-name")!.textContent);
  const managed = () => screen.getByRole("button", { name: "Managed (1)" });
  const search = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
  let unmount = await open("3 skills on 2 computers · 1 differs");
  expect(names()).toEqual(["bad", "notes", "pdf"]);
  expect(managed().getAttribute("aria-pressed")).toBe("false");
  search("doc");
  expect(screen.getByText("None of your skills matches, but 1 managed skill does.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show managed skills" }));
  expect(names()).toEqual(["docx"]);
  expect(document.activeElement).toBe(managed());
  expect(managed().getAttribute("aria-pressed")).toBe("true");
  unmount();
  unmount = await open("4 skills on 2 computers · 1 differs");
  // Hiding them closes the details of one.
  fireEvent.click(screen.getByRole("button", { name: /^docx/ }));
  expect(screen.getByRole("region", { name: "docx" })).toBeTruthy();
  fireEvent.click(managed());
  expect(screen.queryByRole("region", { name: "docx" })).toBeNull();
  fireEvent.click(managed());
  search("zzz");
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(names()).toEqual(["bad", "notes", "pdf"]);
  unmount();
  await open("3 skills on 2 computers · 1 differs");
});

it("says that a computer has managed skills only, and works without storage", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  render(<SkillsPage computers={[computers[0]]} send={async () => ok(page("a", [lists.a[3]]))} close={vi.fn()} />);
  await screen.findByText("No skills of your own. 1 managed skill is hidden.");
  fireEvent.click(screen.getByRole("button", { name: "Show managed skills" }));
  expect(screen.getByText("docx")).toBeTruthy();
  vi.restoreAllMocks();
});

it("opens a skill with its places, accounts, size and matching computers, and returns focus", async () => {
  const close = vi.fn();
  render(<SkillsPage computers={computers} send={send} close={close} />);
  await screen.findByText(/4 skills/);
  const row = screen.getByRole("button", { name: /^pdf/ });
  fireEvent.click(row);
  const details = screen.getByRole("region", { name: "pdf" });
  expect(document.activeElement).toBe(within(details).getByRole("heading", { name: "pdf" }));
  expect(within(details).getByText("About pdf")).toBeTruthy();
  expect(within(details).getByText("The same on Laptop, Desk.")).toBeTruthy();
  const laptop = within(details).getByRole("region", { name: "Laptop" });
  expect(laptop.textContent).toContain("~/.claude/skills/pdf");
  expect(laptop.textContent).toContain("Claude (default, Client work)");
  expect(laptop.textContent).toContain("3 files · 2 KB · changed");
  fireEvent.click(screen.getByRole("button", { name: /^notes/ }));
  const versions = within(screen.getByRole("region", { name: "notes" }));
  expect(versions.getByText("· changed last").closest("li")!.textContent).toMatch(/^BDesk · changed .* · changed last$/);
  fireEvent.click(versions.getByRole("button", { name: "Close notes" }));
  fireEvent.click(row);
  // Escape closes the details first, then the page.
  const cancel = () => fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  cancel();
  expect(screen.queryByRole("region", { name: "pdf" })).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(close).not.toHaveBeenCalled();
  cancel();
  expect(close).toHaveBeenCalledOnce();
});

it("shows fast answers while a slow computer loads, and names offline, old and failing ones", async () => {
  let finish!: (value: CommandResponse) => void;
  let fail = true;
  const mixed = async (command: Command): Promise<CommandResponse> => {
    switch (bridgeOf(command)) {
      case "slow": return new Promise(resolve => { finish = resolve; });
      case "old": return { ...refused("Encrypted request rejected"), data: { code: "permission_denied" } } as CommandResponse;
      case "odd": return fail ? refused("Command timed out") : ok(page("odd", []));
      default: return ok(page("a", lists.a));
    }
  };
  render(<SkillsPage send={mixed} close={vi.fn()} computers={[computers[0], { id: "slow", name: "Slow", ready: true }, { id: "old", name: "Old", ready: true, version: "0.30.117" },
    { id: "odd", name: "Odd", ready: true }, { id: "off", name: "Off", ready: false }]} />);
  await screen.findByText(/4 skills on 1 computer/);
  const notices = within(screen.getByRole("list", { name: "Computers that need attention" })).getAllByRole("listitem").map(item => item.textContent);
  expect(notices).toEqual(["SlowLoading skills…", "OldNeeds ftown 0.30.121 or later to list skills (it has 0.30.117). Update it in Computers.",
    "OddCould not list its skills: Command timed outTry again", "OffOffline or not connected. Its skills are not known."]);
  expect(cells("pdf")).toEqual(["✓OK", "·Not known"]);
  await act(async () => finish(ok(page("slow", [skill("pdf", "1")]))));
  expect(cells("pdf")).toEqual(["✓Same", "✓Same"]);
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Try Odd again" }));
  await screen.findByText(/on 3 computers/);
});

it("asks a computer once it comes online and reads every page", async () => {
  const paged = vi.fn(async (command: Command) => {
    const { cursor } = command.payload as unknown as { cursor?: string };
    return ok(page("a", [skill(cursor ? "two" : "one", "1")], { total: 2, nextCursor: cursor ? null : "next" }));
  });
  const { rerender } = render(<SkillsPage computers={[{ ...computers[0], ready: false }]} send={paged} close={vi.fn()} />);
  expect(screen.getByText("Skills appear here when a computer is online and up to date.")).toBeTruthy();
  expect(paged).not.toHaveBeenCalled();
  rerender(<SkillsPage computers={[computers[0]]} send={paged} close={vi.fn()} />);
  await screen.findByText("2 skills on 1 computer");
  expect(paged).toHaveBeenCalledTimes(2);
});

it("says when a list is incomplete, empty, or a harness's folders are not known", async () => {
  const { unmount } = render(<SkillsPage computers={[computers[0]]} close={vi.fn()} send={async () => ok(page("a", [], { incomplete: true, issues: [{ path: "~/.codex/skills", problem: "unreadable" }],
    harnesses: [{ id: "kimi-code", known: false, installed: true }] }))} />);
  await screen.findByText("The list is not complete: ~/.codex/skills cannot be read.");
  expect(screen.getByText("Kimi Code: which folders it reads skills from is not known.")).toBeTruthy();
  unmount();
  render(<SkillsPage computers={[computers[0]]} close={vi.fn()} send={async () => ok(page("a", []))} />);
  await screen.findByText("No skills found.");
});

it("lists a skill without a description as working", async () => {
  render(<SkillsPage computers={[computers[0]]} close={vi.fn()} send={async () => ok(page("a", [skill("plain", "1", "claude", { description: "" })]))} />);
  await screen.findByText("No description");
  expect(cells("plain")).toEqual(["✓OK"]);
});

it("focuses the search field, but not on a touch device", () => {
  for (const fine of [true, false]) {
    vi.stubGlobal("matchMedia", () => ({ matches: fine }));
    const { unmount } = render(<SkillsPage computers={computers} send={send} close={vi.fn()} />);
    expect(document.activeElement === screen.getByRole("searchbox")).toBe(fine);
    unmount();
  }
  vi.unstubAllGlobals();
});
