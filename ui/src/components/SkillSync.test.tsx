// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { Skill, SkillChangeAnswer } from "../../../bridge/src/skills-protocol";
import type { SkillsComputer } from "@/hooks/useSkills";
import { SkillsPage } from "./SkillsPage";

afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});

type Sync = NonNullable<Skill["sync"]>;
const NAMES: Record<string, string> = { a: "Laptop", b: "Desk", c: "Server" };
const sync = (states: Sync["states"], extra: Partial<Sync> = {}): Sync => ({ computers: "all", by: "b", at: 1_700_000_000_000, brought: [], more: 0, states, ...extra });
const skill = (hash: string, own?: Sync): Skill => ({ name: "pdf", description: "About", source: "user", state: "ok", hash: hash.repeat(64), files: 1, bytes: 10, modifiedAt: 1_700_000_000_000,
  places: [{ path: "~/.claude/skills/pdf", readers: [{ harness: "claude" }] }], ...(own && { shared: { harnesses: "all", accounts: "all", changed: [] }, sync: own }) });
const answer = (request: Record<string, unknown>, bridgeId: string): SkillChangeAnswer => ({ bridgeId, action: request.action as "share", name: "pdf", digest: "d".repeat(64), done: !!request.expect, nothing: false, conflict: [], left: [], alsoRead: [], unknown: [],
  backup: null, files: [], fileCount: 0, bytes: 0, steps: [{ path: "~/.ftown/shared-skills/pdf", to: "copy", was: "nothing" }],
  sync: { computers: request.action === "share" ? request.computers === "here" ? null : Array.isArray(request.computers) ? [bridgeId, ...request.computers as string[]] : "all" : null, before: "all", everywhere: request.everywhere === true, ...(request.pick !== undefined && { picked: request.pick === "here" ? "here" : "there" }) } } as SkillChangeAnswer);

function open(skills: Record<string, Skill[]>, extra: Partial<Record<string, Partial<SkillsComputer>>> = {}, refuse = false, hold?: (request: Record<string, unknown>) => Promise<void> | undefined, does?: "remove" | "copies") {
  const requests: Array<Record<string, unknown>> = [];
  let taken = 0;
  const send = async (command: Command): Promise<CommandResponse> => {
    const payload = command.payload as unknown as Record<string, unknown>, id = payload.bridgeId as string;
    if ((command.type as string) !== "list_skills") requests.push(payload);
    await hold?.(payload);
    if (refuse && payload.against) return { requestId: "r", success: false, error: "Invalid", data: { code: "invalid_command" } } as CommandResponse;
    const data = (command.type as string) === "list_skills" ? { bridgeId: id, takenAt: ++taken, incomplete: false, issues: [], total: skills[id].length, nextCursor: null, skills: skills[id], harnesses: [{ id: "claude", known: true, installed: true }] }
      : payload.action === "diff" ? { bridgeId: id, name: "pdf", versions: [{ letter: "A", paths: ["here"], shared: true, modifiedAt: null }, { letter: "B", paths: ["on Desk"], shared: true, modifiedAt: null }], unreadable: [], comparisons: [] } : { ...answer(payload, id), ...(does === "remove" && payload.pick !== undefined && { action: does }),
        ...(does === "copies" && payload.pick !== undefined && !payload.from && { steps: [], conflict: ["~/.claude/skills/pdf", "~/.codex/skills/pdf"].map(path => ({ paths: [path], readers: [], files: 1, bytes: 10, modifiedAt: 1_700_000_000_000, readable: true })) }) };
    return { requestId: "r", success: true, data } as CommandResponse;
  };
  render(<SkillsPage computers={Object.keys(skills).map(id => ({ id, name: NAMES[id], ready: true, control: true, version: "9.0.0", ...extra[id] }))} send={send} close={vi.fn()} />);
  return requests;
}
const openSkill = async () => fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }));
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const last = (requests: Array<Record<string, unknown>>) => requests.at(-1)!;

it("shows with whom a skill is synced, who changed it last, and new scripts", async () => {
  open({ a: [skill("1", sync([{ id: "b", state: "same" }, { id: "c", state: "refused", text: "too large" }], { brought: ["fill.py"], more: 2 }))], b: [skill("1", sync([{ id: "a", state: "same" }]))] });
  await openSkill();
  const section = within(screen.getByRole("region", { name: "Sync of pdf" }));
  expect(section.getByText(/^Last changed on Desk/)).toBeTruthy();
  expect(section.getByText(/^New or changed scripts/).closest("p")!.textContent).toContain("fill.py and 2 more");
  expect(section.getAllByRole("listitem").map(item => item.textContent)).toEqual(["✓Deskin sync", "!a computer that this page does not showrefused: too large"]);
  expect(section.queryByText("Choose a version")).toBeNull();
});

it("asks once for two versions, however many computers hold them, and sends the choice", async () => {
  const requests = open({ a: [skill("1", sync([{ id: "b", state: "conflict" }, { id: "c", state: "same" }]))], b: [skill("2", sync([{ id: "a", state: "conflict" }, { id: "c", state: "conflict" }]))],
    c: [skill("1", sync([{ id: "a", state: "same" }, { id: "b", state: "conflict" }]))] });
  await openSkill();
  const question = within(screen.getByRole("group", { name: "Your choice for pdf" }));
  expect(question.getByText(/one version is on Laptop and Server, the other on Desk/)).toBeTruthy();
  fireEvent.click(question.getByRole("button", { name: "Compare" }));
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "a", action: "diff", against: "b" }));
  press("Close");
  fireEvent.click(question.getByRole("button", { name: "Keep the one of Desk" }));
  await screen.findByText(/^The version of Desk replaces the one of Laptop/);
  expect(last(requests)).toMatchObject({ bridgeId: "a", action: "share", pick: "b" });
  expect(last(requests).expect).toBeUndefined();
  press("Keep this version");
  await waitFor(() => expect(last(requests)).toMatchObject({ pick: "b", expect: "d".repeat(64) }));
});

it("does not ask again when one computer already has the answer for both", async () => {
  open({ a: [skill("3", sync([{ id: "b", state: "sending" }, { id: "c", state: "sending" }]))], b: [skill("2", sync([{ id: "c", state: "conflict" }]))], c: [skill("1", sync([{ id: "b", state: "conflict" }]))] });
  await openSkill();
  expect(screen.queryByText("Choose a version")).toBeNull();
});

it("asks on a computer that can carry it out, and gives the reason when none can", async () => {
  const skills = { a: [skill("1", sync([{ id: "b", state: "conflict" }]))], b: [skill("2", sync([{ id: "a", state: "conflict" }]))] };
  const requests = open(skills, { a: { control: false } });
  await openSkill();
  press("Keep the one of Desk");
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "b", pick: "here" }));
  cleanup();
  open(skills, { a: { control: false }, b: { control: false } });
  await openSkill();
  const question = within(screen.getByRole("group", { name: "Your choice for pdf" }));
  expect((question.getByRole("button", { name: "Keep the one of Desk" }) as HTMLButtonElement).disabled).toBe(true);
  expect(question.getByText("This browser may look at Laptop, but not change it.")).toBeTruthy();
});

it("offers to keep or remove a skill that was removed on one computer and changed on another", async () => {
  const requests = open({ a: [], b: [skill("2", sync([{ id: "a", state: "conflict", removed: "there" }]))] });
  await openSkill();
  expect(screen.getByText(/^Removed on Laptop, but changed on Desk/)).toBeTruthy();
  press("Keep it");
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "b", pick: "here" }));
  press("Cancel");
  press("Delete it");
  await screen.findByRole("dialog", { name: "Delete “pdf” on every computer that syncs it?" });
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "b", pick: "a" }));
});

it("says that a computer removed it, also when only another one that is not on its list can tell", async () => {
  // Laptop removed it, Server is not on that list. Desk sees both sides, but may only be looked at.
  const requests = open({ a: [], b: [skill("2", sync([{ id: "a", state: "conflict", removed: "there" }, { id: "c", state: "same" }]))], c: [skill("2", sync([{ id: "a", state: "different" }, { id: "b", state: "same" }]))] }, { b: { control: false }, c: { control: false } });
  await openSkill();
  expect(screen.queryByText(/has another skill of this name/)).toBeNull();
  expect(screen.getAllByText("Keep it or delete it?")).toHaveLength(1);
  expect(screen.getByText(/^Removed on Laptop, but changed on (Desk and Server|Server and Desk)/)).toBeTruthy();
  press("Delete it");
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "a", pick: "here" }));
});

it("shares with chosen computers, and never with none", async () => {
  const requests = open({ a: [skill("1")], b: [], c: [] }, { c: { ready: false } });
  await openSkill();
  press("Share pdf on Laptop");
  const dialog = within(await screen.findByRole("dialog", { name: /^Share/ }));
  await dialog.findByText(/^What changes on /);
  expect(last(requests).computers).toBeUndefined();
  fireEvent.click(dialog.getByRole("radio", { name: "Chosen computers" }));
  await waitFor(() => expect(last(requests).computers).toEqual(["b", "c"]));
  expect(dialog.getByRole("checkbox", { name: /^Server.*offline, gets it later/ })).toBeTruthy();
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Server/ }));
  await waitFor(() => expect(last(requests).computers).toEqual(["b"]));
  await dialog.findByText("Computers: Laptop, Desk.");
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Desk/ }));
  expect(dialog.getByText("Choose at least one computer.")).toBeTruthy();
  expect((dialog.getByRole("button", { name: "Share" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(dialog.getByRole("radio", { name: /^All computers/ }));
  await dialog.findByText(/reaches the others later without a question/);
  await waitFor(() => expect(dialog.getByRole("button", { name: "Share" }).getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(dialog.getByRole("button", { name: "Share" }));
  await waitFor(() => expect(last(requests)).toMatchObject({ computers: "all", expect: "d".repeat(64) }));
});

it("keeps an older computer from syncing, with the version it needs", async () => {
  open({ a: [skill("1")], b: [] }, { a: { version: "0.30.125" } });
  await openSkill();
  press("Share pdf on Laptop");
  expect(await screen.findByText(/^To sync it with other computers, Laptop needs ftown/)).toBeTruthy();
  expect((screen.getByRole("radio", { name: /^All computers/ }) as HTMLInputElement).disabled).toBe(true);
});

it("removes a synced skill only here unless everywhere is chosen", async () => {
  const requests = open({ a: [skill("1", sync([{ id: "b", state: "same" }]))], b: [skill("1", sync([{ id: "a", state: "same" }]))] });
  await openSkill();
  press("Delete pdf on Laptop");
  await screen.findByText("Only Laptop stops syncing it; the others go on.");
  expect(last(requests).everywhere).toBeUndefined();
  fireEvent.click(screen.getByRole("radio", { name: "On every computer that syncs it" }));
  await screen.findByText(/^This deletes pdf on every computer/);
  await waitFor(() => expect(screen.getByRole("button", { name: "Delete" }).getAttribute("aria-disabled")).toBe("false"));
  press("Delete");
  await waitFor(() => expect(last(requests)).toMatchObject({ action: "remove", everywhere: true, expect: "d".repeat(64) }));
});

it("names the version a computer needs to compare two computers", async () => {
  open({ a: [skill("1", sync([{ id: "b", state: "conflict" }]))], b: [skill("2")] }, {}, true);
  await openSkill();
  press("Compare");
  expect((await screen.findByRole("alert")).textContent).toBe("Laptop needs ftown 0.30.129 or later for this.");
});

it("shows no plan of an earlier choice, and carries out only the one on screen", async () => {
  let answerNow = () => {};
  let slow = false;
  const requests = open({ a: [skill("1")], b: [], c: [] }, {}, false, request => slow && request.action === "share" && !request.expect ? new Promise<void>(resolve => { answerNow = resolve; }) : undefined);
  await openSkill();
  press("Share pdf on Laptop");
  const dialog = within(await screen.findByRole("dialog", { name: /^Share/ }));
  const share = () => dialog.getByRole("button", { name: "Share" }) as HTMLButtonElement;
  await dialog.findByText(/^What changes on /);
  fireEvent.click(dialog.getByRole("radio", { name: "Chosen computers" }));
  await dialog.findByText("Computers: Laptop, Desk, Server.");
  slow = true;
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Server/ }));
  // At once, before the answer.
  fireEvent.click(share());
  expect(share().disabled).toBe(true);
  expect(dialog.queryByText(/^Computers:/)).toBeNull();
  expect(requests.some(request => request.expect)).toBe(false);
  await act(async () => answerNow());
  await dialog.findByText("Computers: Laptop, Desk.");
  // The last one goes while its plan is on the way: that answer is for nobody.
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Server/ }));
  const late = answerNow;
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Server/ }));
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Desk/ }));
  await act(async () => { late(); answerNow(); });
  expect(share().disabled).toBe(true);
  expect(dialog.queryByText(/^What changes on /)).toBeNull();
  slow = false;
  fireEvent.click(dialog.getByRole("checkbox", { name: /^Desk/ }));
  await dialog.findByText("Computers: Laptop, Desk.");
  fireEvent.click(share());
  await waitFor(() => expect(last(requests)).toMatchObject({ computers: ["b"], expect: "d".repeat(64) }));
});

it("shows no plan of an earlier choice when removing either", async () => {
  let slow = false;
  const requests = open({ a: [skill("1", sync([{ id: "b", state: "same" }]))], b: [skill("1", sync([{ id: "a", state: "same" }]))] }, {}, false, () => slow ? new Promise<void>(() => {}) : undefined);
  await openSkill();
  press("Delete pdf on Laptop");
  await screen.findByText("Only Laptop stops syncing it; the others go on.");
  slow = true;
  fireEvent.click(screen.getByRole("radio", { name: "On every computer that syncs it" }));
  press("Delete");
  expect(screen.queryByText(/^What changes on /)).toBeNull();
  expect(requests.some(request => request.expect)).toBe(false);
});

it("follows a choice until every computer that is there has the version, then stops", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const skills = { a: [skill("1", sync([{ id: "b", state: "conflict" }, { id: "c", state: "waiting" }]))], b: [skill("2", sync([{ id: "a", state: "conflict" }]))], c: [] as Skill[] };
  let lists = 0;
  open(skills, { c: { ready: false } }, false, request => { if (!("action" in request)) lists++; if (request.expect) skills.a = [skill("1", sync([{ id: "b", state: "sending" }, { id: "c", state: "sending" }], { at: 1_800_000_000_000 }))]; return undefined; });
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^pdf/ }));
  press("Keep the one of Laptop");
  await settle();
  const before = lists;
  press("Keep this version");
  await settle();
  press("Close");
  const states = () => within(screen.getByRole("region", { name: "Sync of pdf" })).getAllByRole("listitem").map(item => item.textContent);
  expect(states()).toEqual(["…Deskgets this version at the next contact", "…Servergets it when it is back online"]);
  expect(screen.queryByText("Your choice needed")).toBeNull();
  await pass(3_000);
  expect(lists).toBe(before + 4);
  skills.a = [skill("1", sync([{ id: "b", state: "same" }, { id: "c", state: "sending" }], { at: 1_800_000_000_000 }))];
  skills.b = [skill("1", sync([{ id: "a", state: "same" }], { at: 1_800_000_000_000 }))];
  await pass(3_000);
  expect(states()[0]).toBe("✓Deskin sync");
  const done = lists;
  await pass(120_000);
  expect(lists).toBe(done);
});

it("stops following when the page is closed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const settle = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
  let lists = 0;
  open({ a: [skill("1", sync([{ id: "b", state: "sending" }]))], b: [] }, {}, false, request => { if (!("action" in request)) lists++; return undefined; });
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^pdf/ }));
  press("Stop sharing pdf on Laptop");
  await settle();
  press("Stop sharing");
  await settle();
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  const before = lists;
  expect(before).toBeGreaterThan(4);
  cleanup();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lists).toBe(before);
});

it.each([["a", "b"], ["b", "a"]])("asks about two skills when the computer that removed it has a new one (%s removed it)", async (gone, changed) => {
  const of: Record<string, Skill[]> = { [gone]: [skill("1", sync([{ id: changed, state: "here" }], { computers: null }))], [changed]: [skill("2", sync([{ id: gone, state: "conflict", removed: "there" }]))] };
  const requests = open({ a: of.a, b: of.b });
  const computers = { a: "Laptop", b: "Desk" } as Record<string, string>;
  await openSkill();
  expect(screen.queryByText(/^Removed on/)).toBeNull();
  expect(screen.getByText(new RegExp(`^${computers[gone]} has another skill of this name than the one on ${computers[changed]}`))).toBeTruthy();
  press(`Keep the one of ${computers[gone]}`);
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: gone, pick: "here" }));
});

it("never carries out a removal under a button that keeps", async () => {
  open({ a: [skill("1", sync([{ id: "b", state: "here" }]))], b: [skill("2", sync([]))] }, {}, false, undefined, "remove");
  await openSkill();
  press("Keep the one of Laptop");
  const dialog = within(await screen.findByRole("dialog", { name: /^Keep the “pdf” of Laptop/ }));
  expect((await dialog.findByRole("alert")).textContent).toMatch(/^Laptop would delete it instead\. Nothing was changed/);
  expect((dialog.queryByRole("button", { name: "Keep this version" }) as HTMLButtonElement | null)?.disabled ?? true).toBe(true);
});

it("asks which copy to keep when the computer that is kept has two", async () => {
  const requests = open({ a: [skill("1", sync([{ id: "b", state: "conflict" }]))], b: [skill("2", sync([{ id: "a", state: "conflict" }]))] }, {}, false, undefined, "copies");
  await openSkill();
  press("Keep the one of Laptop");
  const dialog = within(await screen.findByRole("dialog", { name: /^Keep the “pdf” of Laptop/ }));
  await dialog.findByText(/Laptop has 2 different versions/);
  fireEvent.click(dialog.getByRole("radio", { name: /codex/ }));
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "a", action: "share", pick: "here", from: "~/.codex/skills/pdf" }));
  await waitFor(() => expect((dialog.getByRole("button", { name: "Keep this version" }) as HTMLButtonElement).disabled).toBe(false));
  // Nothing else goes along: the bridge refuses a choice of computers or harnesses here.
  expect(Object.keys(last(requests)).sort()).toEqual(["action", "bridgeId", "from", "name", "pick", "saw"]);
  fireEvent.click(dialog.getByRole("button", { name: "Keep this version" }));
  await waitFor(() => expect(last(requests)).toMatchObject({ pick: "here", from: "~/.codex/skills/pdf", expect: "d".repeat(64) }));
});

it("does not say 'choose a version' when one computer removed the skill", async () => {
  open({ a: [], b: [skill("2", sync([{ id: "a", state: "conflict", removed: "there" }]))] });
  await openSkill();
  expect(screen.getAllByText(/Your choice needed/).length).toBe(2);
  expect(screen.getByText("Keep it or delete it?")).toBeTruthy();
  expect(screen.queryByText(/Choose a version/)).toBeNull();
});

it("shows both sides once when the files are the same and only whom they are for differs", async () => {
  const some = { computers: ["a", "b", "c"], harnesses: "all" as const, accounts: "all" as const }, all = { computers: "all" as const, harnesses: ["claude"], accounts: "all" as const };
  // Laptop and Server hold the same choice; Desk has another one.
  const against = (id: string) => ({ id, state: "conflict" as const, reach: { here: some, there: all, only: true } });
  const requests = open({ a: [skill("1", sync([against("b"), { id: "c", state: "same" }], { computers: ["a", "b", "c"] }))],
    b: [skill("1", sync(["a", "c"].map(id => ({ id, state: "conflict" as const, reach: { here: all, there: some, only: true } }))))],
    c: [skill("1", sync([{ id: "a", state: "same" }, against("b")], { computers: ["c", "b", "a"] }))] });
  await openSkill();
  const question = within(screen.getByRole("group", { name: "Your choice for pdf" }));
  expect(question.getByText("Who gets this skill?")).toBeTruthy();
  expect(question.getAllByRole("listitem").map(item => item.textContent)).toEqual(["Laptop and Server: for Laptop, Desk, Server; in all harnesses", "Desk: for all your computers, also ones you add later; only in Claude"]);
  expect(question.queryByRole("button", { name: "Compare" })).toBeNull();
  expect(screen.queryByText(/^Synced with/)).toBeNull();
  fireEvent.click(question.getByRole("button", { name: "Use the choice of Desk" }));
  await waitFor(() => expect(last(requests)).toMatchObject({ bridgeId: "a", action: "share", pick: "b" }));
});

it("names whom each version is for when the files differ as well, and asks once when one side knows more", async () => {
  const reach = { here: { computers: ["a"], harnesses: "all" as const, accounts: "all" as const }, there: { computers: "all" as const, harnesses: "all" as const, accounts: "all" as const }, only: false };
  open({ a: [skill("1", sync([{ id: "b", state: "conflict", reach }], { computers: ["a"] }))], b: [skill("2", sync([{ id: "a", state: "different" }]))] });
  await openSkill();
  const question = within(screen.getByRole("group", { name: "Your choice for pdf" }));
  expect(question.getAllByRole("listitem").map(item => item.textContent)).toEqual(["Laptop: for Laptop", "Desk: for all your computers, also ones you add later"]);
  expect(question.getByRole("button", { name: "Compare" })).toBeTruthy();
});

it("lets a computer that this page does not show be taken off the list, and names it so", async () => {
  const requests = open({ a: [skill("1", sync([{ id: "b", state: "same" }], { computers: ["a", "b", "gone"] }))], b: [skill("1", sync([{ id: "a", state: "same" }], { computers: ["a", "b", "gone"] }))] });
  await openSkill();
  press("Change sharing pdf on Laptop");
  const dialog = within(await screen.findByRole("dialog", { name: /^Share/ }));
  const gone = dialog.getByRole("checkbox", { name: "a computer that this page does not show" }) as HTMLInputElement;
  expect(gone.checked).toBe(true);
  fireEvent.click(gone);
  await dialog.findByText("Computers: Laptop, Desk.");
  expect(last(requests).computers).toEqual(["b"]);
  fireEvent.click(gone);
  await dialog.findByText("Computers: Laptop, Desk, a computer that this page does not show.");
});

it("ends 'refreshing' also when the list is asked for quietly meanwhile", async () => {
  let release = () => {};
  let slow = false, asked = 0;
  open({ a: [skill("1")], b: [] }, {}, false, request => {
    if (!slow || "action" in request) return undefined;
    // The two of Refresh come late; any later one fails.
    if (++asked > 2) return Promise.reject(new Error("lost"));
    return new Promise<void>(resolve => { const before = release; release = () => { before(); resolve(); }; });
  });
  await openSkill();
  press("Share pdf on Laptop");
  const dialog = within(await screen.findByRole("dialog", { name: /^Share/ }));
  await dialog.findByText(/^What changes on /);
  slow = true;
  press("Refresh");
  await waitFor(() => expect(screen.getAllByText("Refreshing…").length).toBe(2));
  fireEvent.click(dialog.getByRole("button", { name: "Share" }));
  await dialog.findByRole("button", { name: "Close" });
  slow = false;
  await act(async () => release());
  await waitFor(() => expect(screen.queryByText("Refreshing…")).toBeNull());
});

it("says on a computer that was taken off since when, and who shares the skill without it", async () => {
  open({ a: [skill("1", sync([], { computers: null, off: { by: "b", at: 1_700_000_000_000 } }))], b: [] });
  await openSkill();
  expect(within(screen.getByRole("region", { name: "Sync of pdf" })).getByText(/^Laptop: no longer synced since/).textContent).toMatch(/2023.*\. It was taken off the list; its copy stays\.$/);
});
