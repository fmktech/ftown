// @vitest-environment jsdom
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import type { SkillAllowed, SkillChangeAnswer, SkillChangeRequest, SkillInventory } from "../../../bridge/src/skills-protocol";
import { SkillsPage } from "./SkillsPage";

/** Every button of a question goes once through the page, the check of requests and the engine as they are: nothing here is made up for the test. */
const ACCOUNTS = { A: ["claude:work", "claude:private"], B: ["claude:client"], C: ["claude:home"] };
type Id = keyof typeof ACCOUNTS;
type More = Partial<SkillChangeRequest> & { shows?: Id[] };
interface Computer { home: string; restart(change: () => Promise<void>): Promise<void>; share(computers: "all" | string[] | undefined, more?: More): Promise<unknown>; edit(text: string): Promise<unknown>; listed(): Promise<SkillInventory>; ask(request: unknown): Promise<SkillChangeAnswer>; where(): Promise<string>; shared(): Promise<string | null>; states(): Promise<Record<string, string>> }
const bridge = (file: string) => vi.importActual(`../../../bridge/src/${file}`);
const { createSkillService } = await bridge("skill-inventory") as { createSkillService: (options: { scan: () => Promise<SkillInventory> }) => { page(request: unknown): Promise<unknown> } };
const { skillChangeRequest } = await bridge("skill-sharing") as { skillChangeRequest: (value: unknown) => SkillChangeRequest };
const { networkWith } = await bridge("skill-sync-network.test") as { networkWith: (t: { after(end: () => unknown): void }, accounts: Record<string, string[]>, ...names: string[]) => Promise<Record<Id, Computer> & { away: Set<string>; gone: Set<string>; plainChoice: Set<string>; rounds(times?: number): Promise<void> }> };
const ends: Array<() => unknown> = [];
afterEach(async () => { cleanup(); for (const end of ends.splice(0).reverse()) await end(); });
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
const claude = (...accounts: string[]): SkillAllowed => ({ harnesses: ["claude"], accounts: { claude: accounts } }), nobody: SkillAllowed = { harnesses: [], accounts: {} };
const only = (id: Id, choice: SkillAllowed): More => ({ chosen: { on: [{ for: [id], choice }] } });
const network = () => networkWith({ after: end => { ends.push(end); } }, ACCOUNTS, "A", "B", "C");
type Net = Awaited<ReturnType<typeof network>>;
const page = async (net: Net, ...shown: Id[]) => {
  const services = Object.fromEntries(shown.map(id => [id, createSkillService({ scan: () => net[id].listed() })]));
  const send = async (command: Command): Promise<CommandResponse> => {
    const { bridgeId, ...payload } = command.payload as unknown as { bridgeId: Id };
    try { return { requestId: "r", success: true, data: JSON.parse(JSON.stringify((command.type as string) === "list_skills" ? await services[bridgeId].page(payload) : await net[bridgeId].ask(skillChangeRequest(payload)))) } as CommandResponse; }
    catch (error) { return { requestId: "r", success: false, error: (error as Error).message } as CommandResponse; }
  };
  render(<SkillsPage computers={shown.map(id => ({ id, name: `Computer ${id}`, ready: true, control: true, version: "0.30.142" }))} send={send} close={vi.fn()} />);
  await press(/^pdf/);
  // Every list is there: with only some of them the question is seen from another computer.
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false), { timeout: 10_000 });
};
const window = async () => { const element = await screen.findByRole("dialog", { name: /“pdf”/ }).catch(() => { throw new Error(`No window: ${document.body.textContent}`); }); return within(element); };
/** Finds and clicks in one go: while lists are still coming in, the page can build a question anew between the two. */
const press = (name: string | RegExp) => waitFor(() => { fireEvent.click(screen.getByRole("button", { name })); }, { timeout: 10_000 });
const said = () => document.querySelector(".skill-change")?.textContent ?? "no window";
const yes = async (dialog: ReturnType<typeof within>, name: RegExp) => {
  await waitFor(() => { const alert = dialog.queryByRole("alert"); if (alert) throw new Error(alert.textContent!); const button = dialog.queryByRole("button", { name }) as HTMLButtonElement | null; if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") throw new Error(`Not ready: ${said()}`); }, { timeout: 10_000 });
  fireEvent.click(dialog.getByRole("button", { name }));
  await waitFor(() => { if (!document.querySelector(".skill-done")) throw new Error(`Not done: ${said()}`); }, { timeout: 10_000 });
};
const settled = async (net: Net) => { await net.rounds(); for (const id of ["A", "B", "C"] as const) for (const [other, state] of Object.entries(await net[id].states())) expect(`${id} ${other} ${state}`).toBe(`${id} ${other} same`); };

/** A gives C the skill, B gives it itself, and neither knew. */
const apart = async (files: boolean): Promise<Net> => {
  const net = await network();
  await net.A.share("all", { chosen: { rest: nobody, on: [] } });
  await net.rounds();
  net.away.add("B");
  await net.A.share(undefined, only("C", claude("home")));
  if (files) await net.A.edit("of A");
  await net.rounds();
  await net.B.share(undefined, only("B", claude("client")));
  if (files) await net.B.edit("of B");
  net.away.clear();
  await net.rounds();
  return net;
};
for (const files of [false, true]) for (const side of ["A", "B"] as const) it(`${files ? "keep the one" : "use the choice"} of ${side}`, async () => {
  const net = await apart(files);
  await page(net, "A", "B", "C");
  await press(`${files ? "Keep the one" : "Use the choice"} of Computer ${side}`);
  const dialog = await window();
  // Its own copy in the folder of Claude stands beside the shared one: which files are kept is asked, too.
  if (files && side === "A") fireEvent.click((await dialog.findAllByRole("radio", {}, { timeout: 10_000 }))[0]);
  await yes(dialog, /^(Keep this version|Use this choice|Share|Save)$/);
  await settled(net);
  expect([await net.B.where(), await net.C.where()]).toEqual(side === "A" ? ["", "claude:home"] : ["claude:client", ""]);
  if (files) expect([await net.A.shared(), await net.B.shared(), await net.C.shared()]).toEqual(Array(3).fill(`of ${side}`));
}, 60_000);

for (const everybody of [true, false]) it(`choose anew: ${everybody ? "everybody" : "for each computer"}`, async () => {
  const net = await apart(false);
  await page(net, "A", "B", "C");
  await press("Choose anew");
  const dialog = await window(), looked = () => waitFor(() => expect(dialog.queryByText("Looking at the folders…")).toBeNull(), { timeout: 10_000 });
  await looked();
  if (everybody) fireEvent.click(dialog.getByRole("radio", { name: /^All harnesses and accounts/ }));
  else for (const [id, account] of [["A", "Work"], ["B", "Client"]] as const) {
    const place = [...document.querySelectorAll<HTMLElement>(".skill-who details")].find(one => one.querySelector("strong")!.textContent === `Computer ${id}`)!;
    fireEvent.click(within(place).getByRole("checkbox", { name: new RegExp(`^${account}$`, "i"), hidden: true }));
    await looked();
  }
  await yes(dialog, /^(Share|Save|Move)$/);
  await settled(net);
  const got = await Promise.all((["A", "B", "C"] as const).map(id => net[id].where()));
  expect(got).toEqual(everybody ? [expect.stringContaining("claude:private"), expect.stringContaining("claude:client"), expect.stringContaining("claude:home")] : [expect.stringContaining("claude:work"), "claude:client", "claude:home"]);
}, 60_000);

it("choose anew where the own choice is not known: every computer is asked for, and that counts", async () => {
  const net = await network();
  for (const pair of ["A C", "C A"]) net.gone.add(pair);
  net.plainChoice.add("C");
  await net.A.share("all");
  await net.rounds();
  await net.A.share(undefined, { chosen: { later: nobody, on: [] }, shows: ["A", "B"] });
  await net.rounds();
  net.plainChoice.clear();
  await net.B.share(undefined, { ...only("B", claude("client")), shows: ["A", "B"] });
  await net.rounds();
  await page(net, "B", "C");
  expect(screen.queryByRole("button", { name: "Use the choice of Computer C" })).toBeNull();
  await press("Choose anew");
  const dialog = await window(), looked = () => waitFor(() => expect(dialog.queryByText("Looking at the folders…")).toBeNull(), { timeout: 10_000 });
  await looked();
  fireEvent.click(dialog.getByRole("radio", { name: /^All harnesses and accounts/ }));
  await yes(dialog, /^(Share|Save|Move)$/);
  await settled(net);
  expect([await net.B.where(), await net.C.where()]).toEqual([expect.stringContaining("claude:client"), expect.stringContaining("claude:home")]);
}, 60_000);

it("the button of a refusal leads to a choice that is accepted", async () => {
  const net = await network();
  await net.A.share(["B"], { chosen: { rest: nobody, on: [{ for: ["A"], choice: claude("work") }] } });
  await net.rounds();
  await page(net, "A", "B");
  await press("Change sharing pdf on Computer A");
  const dialog = await window();
  fireEvent.click(dialog.getByRole("radio", { name: /^All computers/ }));
  fireEvent.click(await dialog.findByRole("button", { name: "Choose single computers instead of all" }, { timeout: 10_000 }));
  await waitFor(() => expect(dialog.queryByRole("alert")).toBeNull());
  const place = await waitFor(() => { const found = [...document.querySelectorAll<HTMLElement>(".skill-who details")].find(one => one.querySelector("strong")!.textContent === "Computer B"); expect(found).toBeTruthy(); return found!; });
  fireEvent.click(within(place).getByRole("checkbox", { name: /^Client$/i, hidden: true }));
  await yes(dialog, /^(Share|Save|Move)$/);
  await net.rounds();
  expect([await net.B.where(), await net.C.where(), await net.C.shared()]).toEqual(["claude:client", "", null]);
}, 60_000);

for (const files of [false, true]) for (const side of files ? ["A", "B"] as const : ["A"] as const) it(`neither side knows its choice (${files ? `other files, those of ${side} stay` : "the same files"}): only a new choice is offered, and it ends the question`, async () => {
  const net = await apart(files);
  net.away.add("C");
  for (const id of ["A", "B"] as const) await net[id].restart(async () => {
    const path = join(net[id].home, ".ftown/shared-skills.json"), record = JSON.parse(await readFile(path, "utf8"));
    delete record.sync.pdf.reach; delete record.sync.pdf.before;
    await writeFile(path, JSON.stringify(record));
    await rm(join(net[id].home, ".ftown/skill-sync"), { recursive: true, force: true });
  });
  await net.rounds();
  await page(net, "A", "B", "C");
  const name = files ? `Keep the files of Computer ${side} and choose anew` : "Choose anew";
  await screen.findByRole("button", { name }, { timeout: 10_000 });
  expect(screen.queryByRole("button", { name: /^(Use the choice|Keep the one) of/ })).toBeNull();
  // Said for one of them alone it would be refused: the question is the one place for it.
  expect(screen.queryAllByRole("button", { name: /^Choose who gets it on/ }).map(button => button.textContent)).toEqual([]);
  await press(name);
  const dialog = await window(), looked = () => waitFor(() => expect(dialog.queryByText("Looking at the folders…")).toBeNull(), { timeout: 10_000 });
  await looked();
  fireEvent.click(dialog.getByRole("radio", { name: /^All harnesses and accounts/ }));
  if (files && side === "A") {
    const copies = () => [...document.querySelectorAll<HTMLInputElement>('.skill-pick input')].filter(one => /shared-skills/.test(one.closest("label")?.textContent ?? ""));
    await waitFor(() => expect(copies()).toHaveLength(1), { timeout: 10_000 });
    fireEvent.click(copies()[0]);
    await looked();
  }
  await yes(dialog, /^(Share|Save|Move)$/);
  net.away.clear();
  await settled(net);
  expect([await net.B.where(), await net.C.where()]).toEqual([expect.stringContaining("claude:client"), expect.stringContaining("claude:home")]);
  if (files) expect([await net.A.shared(), await net.B.shared(), await net.C.shared()]).toEqual(Array(3).fill(`of ${side}`));
}, 60_000);

for (const at of ["A", "B"] as const) it(`takes the skill from those who kept it without being chosen, asked for at ${at}`, async () => {
  const net = await network();
  for (const id of ["A", "B", "C"]) net.plainChoice.add(id);
  await net.A.share("all");
  await net.rounds();
  await net.A.share(undefined, { harnesses: "all", accounts: ["work"] });
  await net.rounds();
  net.plainChoice.clear();
  await net.B.edit("after the update");
  await net.rounds();
  const kept = ["agents claude claude:work", "agents claude", "agents claude"];
  expect(await Promise.all([net.A.where(), net.B.where(), net.C.where()])).toEqual(kept);
  await page(net, "A", "B", "C");
  await waitFor(() => { for (const id of ["A", "B", "C"]) expect(document.body.textContent).toContain(`Computer ${id}: Claude Default, Codex still have it`); }, { timeout: 10_000 });
  fireEvent.click(screen.getAllByRole("button", { name: "Take it away from them" })[["A", "B", "C"].indexOf(at)]);
  const dialog = await window();
  await waitFor(() => expect(dialog.getByText(/Whoever is not chosen loses it on every computer/)).toBeTruthy(), { timeout: 10_000 });
  // The window names who loses it on each computer, before the yes.
  expect(document.querySelectorAll('.skill-change [data-change="loses"]').length).toBe(3);
  await yes(dialog, /^(Share|Save|Move)$/);
  await settled(net);
  expect(await Promise.all([net.A.where(), net.B.where(), net.C.where()])).toEqual(["claude:work", "", ""]);
  expect((await net.C.listed()).skills.some(skill => skill.sync?.kept)).toBe(false);
}, 60_000);

it("takes a link that was kept from one computer with a choice for each", async () => {
  const net = await network();
  await net.A.share("all");
  await net.rounds();
  for (const name of ["claude", "codex"]) await rm(join(net.C.home, "bin", name));
  await net.A.share(undefined, { chosen: { rest: { harnesses: "all", accounts: { claude: ["home"], codex: [] } }, on: [] } });
  await net.rounds();
  for (const name of ["claude", "codex"]) await writeFile(join(net.C.home, "bin", name), "#!/bin/sh\n", { mode: 0o755 });
  await net.A.edit("two");
  await net.rounds();
  expect(await net.C.where()).toBe("agents claude:home");
  await page(net, "A", "B", "C");
  await press(/^Take it away from/);
  await yes(await window(), /^(Share|Save|Move)$/);
  await settled(net);
  expect(await net.C.where()).toBe("claude:home");
}, 60_000);

it("puts a computer on the list again that shared it with everybody itself: what the window says of it is what happens", async () => {
  const net = await network();
  await net.A.share("all", { harnesses: ["claude"], accounts: ["default"] });
  await net.rounds();
  await net.A.share(["A", "C"]);
  await net.rounds();
  await net.B.share(undefined, { harnesses: "all", accounts: "all" });
  await net.rounds();
  const had = await net.B.where();
  expect(had).toBe("agents claude claude:client");
  await page(net, "A", "B", "C");
  await waitFor(() => { fireEvent.click(screen.getByRole("button", { name: "Change sharing pdf on Computer A" })); }, { timeout: 10_000 });
  const dialog = await window();
  fireEvent.click(await dialog.findByRole("radio", { name: /^All computers/ }));
  await waitFor(() => { const button = document.querySelector<HTMLButtonElement>(".skill-buttons .btn-accent"); if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") throw new Error(said()); }, { timeout: 10_000 });
  const loses = [...document.querySelectorAll('.skill-change .skill-gets li')].find(line => line.textContent!.startsWith("Computer B"))?.querySelector('[data-change="loses"]')?.textContent ?? "";
  await yes(dialog, /^(Share|Save|Move)$/);
  await settled(net);
  const now = await net.B.where();
  expect([loses, now]).toEqual(["−Claude client, Codex lose it", "claude"]);
}, 60_000);
