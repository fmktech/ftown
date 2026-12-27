// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Command, CommandResponse } from "@/types";
import { skillAllowedOn } from "../../../bridge/src/skills-matrix";
import type { SkillAllowed, SkillChangeAnswer, SkillChangeRequest, SkillInventory, SkillPerComputer } from "../../../bridge/src/skills-protocol";
import { SkillsPage } from "./SkillsPage";

/**
 * The contract: nobody gains or loses a skill that no person said and no plan named before the yes.
 * Clicks through the real window against the real engine of three computers. Its list can be old, computers can be out of reach, and somebody else
 * can choose while it is open. Whoever was not touched in the window keeps what counted at the moment of the yes, and the plan says what comes.
 * SKILL_WINDOW_SEED and SKILL_WINDOW_RUNS choose the runs.
 */
const SEED = Number(process.env.SKILL_WINDOW_SEED ?? 1), RUNS = Number(process.env.SKILL_WINDOW_RUNS ?? 8);
const ACCOUNTS = { A: ["claude:work", "claude:private"], B: ["claude:work", "claude:client"], C: ["claude:home"] }, ids = ["A", "B", "C"] as const;
type Id = typeof ids[number];
interface Computer { plan(request: unknown): Promise<SkillChangeAnswer>; edit(text: string): Promise<unknown>; home: string; share(computers: "all" | string[] | undefined, more: Partial<SkillChangeRequest> & { shows?: Id[] }): Promise<unknown>; restart(change: () => Promise<void>): Promise<void>; where(): Promise<string>; states(): Promise<Record<string, string>>; listed(): Promise<SkillInventory>; ask(request: unknown): Promise<SkillChangeAnswer> }
type Entry = Record<string, unknown>;
/** The engine is no part of the page and uses Node, so it is loaded only here, and the types of the page do not include it. */
const bridge = (file: string) => vi.importActual(`../../../bridge/src/${file}`);
const { createSkillService } = await bridge("skill-inventory") as { createSkillService: (options: { scan: () => Promise<SkillInventory> }) => { page(request: unknown): Promise<unknown> } };
const { allowedOf, choiceOfVersion, contentMark, sameAllowed } = await bridge("skill-reach") as { contentMark: (one: Entry) => string; allowedOf: (one: Entry) => SkillAllowed; choiceOfVersion: (one: Entry) => { kind: "plain" | "lost" } | { kind: "known"; reach: { rest: { choice: SkillAllowed }; on: SkillPerComputer["on"] } }; sameAllowed: (a: SkillAllowed, b: SkillAllowed) => boolean };
const { skillChangeRequest } = await bridge("skill-sharing") as { skillChangeRequest: (value: unknown) => SkillChangeRequest };
const { networkWith } = await bridge("skill-sync-network.test") as { networkWith: (t: { after(end: () => unknown): void }, accounts: Record<string, string[]>, ...names: string[]) => Promise<Record<Id, Computer> & { away: Set<string>; gone: Set<string>; rounds(times?: number): Promise<void> }> };
const NOBODY: SkillAllowed = { harnesses: [], accounts: {} };
const used = { stale: 0, meanwhile: 0, unreachable: 0, lost: 0, unpaired: 0, hidden: 0, off: 0, listed: 0, unseen: 0, refused: 0, again: 0, plain: 0, everybody: 0, reset: 0, keeps: 0, relisted: 0, back: 0, anew: 0, sides: 0, copies: 0, untouched: 0, later: 0, confirmed: 0 };
const ends: Array<() => unknown> = [];
afterEach(async () => { cleanup(); for (const end of ends.splice(0).reverse()) await end(); });
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
const numbers = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

for (let run = 0; run < RUNS; run++) it(`seed ${SEED + run}`, async () => {
  const next = numbers(SEED + run), random = (n: number) => Math.floor(next() * n), log: string[] = [];
  const net = await networkWith({ after: end => { ends.push(end); } }, ACCOUNTS, ...ids);
  const record = (id: Id) => join(net[id].home, ".ftown/shared-skills.json");
  const state = async () => { const file = JSON.parse(await readFile(record("A"), "utf8").catch(() => "{}")); return file.sync?.pdf?.state === "shared" ? file.sync.pdf : undefined; };
  /** Who gets it at each place by the record of A. */
  const counts = async (): Promise<Record<string, SkillAllowed> | undefined> => {
    const one = await state(), choice = one && choiceOfVersion(one);
    if (!choice || choice.kind === "lost") return undefined;
    if (choice.kind !== "known") return Object.fromEntries(["rest", ...ids].map(id => [id, allowedOf(one!)]));
    const { rest, on } = choice.reach, plain = { rest, on };
    return Object.fromEntries(["rest", ...ids].map(id => [id, id === "rest" ? rest : skillAllowedOn(plain, id)]));
  };
  const some = (id: Id | "rest"): SkillAllowed => { if (!random(4)) return NOBODY; const all = ["default", ...ACCOUNTS[id === "rest" ? "B" : id].map(name => name.slice(7))].filter(() => random(2)); return { harnesses: ["claude"], accounts: { claude: all } }; };
  let list: "all" | "listed" | "off" = "all";
  const elsewhere = async (by?: Id) => {
    const who = ids.filter(id => id !== "A" && !net.away.has(id)), one = by ?? who[random(who.length)], target = by ?? ids[random(3)];
    if (!one || !await state()) return false;
    const value = some(target); log.push(`${one} chooses ${JSON.stringify(value)} for ${target}`);
    const change: Partial<SkillChangeRequest> & { shows: Id[] } = { chosen: { on: [{ for: [target], choice: value }] }, shows: [...ids] };
    // It can have been taken off the list, or this one was: then nobody can choose for it there, nor nobody at all for a skill of its own.
    const plan = await net[one].plan({ action: "share", ...change }).catch((error: Error) => { if (list !== "off" || !/ does not go to |^No skill named pdf was found|^No harness was found that could read it/.test(error.message)) throw error; });
    // It can be like that already.
    if (!plan || plan.nothing) return false;
    await net[one].share(undefined, change);
    await net.rounds(1);
    return true;
  };

  // The page sees every computer, also one that is paired only with another one.
  // In every eighth run C was taken off the list, the page does not show it, and the skill goes to all again.
  const returns = (SEED + run) % 8 === 6;
  // Rare by chance, too: the choice is lost, C is not on the page, and the skill goes to all. An edit there is all that A still has of C, as the two are not paired.
  const forgot = (SEED + run) % 8 === 1;
  const unpaired = returns || forgot || !random(3);
  if (unpaired) { net.gone.add("A C").add("C A"); used.unpaired++; log.push("A and C are not paired"); }
  // This browser may be allowed to use only two of them.
  // In every eighth run C has a choice of its own, is not on the page, and everybody is chosen there: nobody may touch that choice.
  const keeps = (SEED + run) % 8 === 5;
  // In every eighth run A and B choose apart: for that the skill goes to both, and nobody edits it: with a copy of its own there, which one counts is asked first.
  const parts = (SEED + run) % 8 === 3;
  // In every sixteenth run there is one choice for all of them, as before.
  const plain = (SEED + run) % 16 === 7;
  const hidden = !plain && (keeps || forgot || returns || !!random(2)), shown = hidden ? ids.filter(id => id !== "C") : [...ids];
  if (hidden) { used.hidden++; log.push("the page does not show C"); }
  const start = plain ? 1 : keeps || forgot || parts ? 2 : unpaired && random(2) ? 4 : hidden ? 2 + random(2) : random(5);
  if (start) {
    const settings: Partial<SkillChangeRequest> = start === 1 ? (used.plain++, { accounts: ["work"] }) : start === 4 ? (used.everybody++, {}) : { chosen: { rest: random(2) ? NOBODY : some("rest"), on: ids.filter(id => random(3) || (keeps && id === "C")).map(id => ({ for: [id], choice: some(id) })) } };
    // The list can name one that the page does not show, and one can have been taken off it.
    list = keeps || forgot || parts ? "all" : returns ? "off" : unpaired && hidden && !random(3) ? "all" : hidden ? (["all", "listed", "off", "off"] as const)[random(4)] : "all";
    if (list !== "all") net.gone.clear();
    await net.A.share(list === "all" ? "all" : ["B", "C"], { ...settings, shows: [...ids] }); log.push(`start ${list} ${JSON.stringify(settings)}`);
    await net.rounds(2);
    // The two were paired once: only so A could put C on a list.
    if (unpaired) net.gone.add("A C").add("C A");
    // It then has a number of its own in the version, which A hears of through B.
    if (hidden && list === "all" && (forgot || (!parts && random(2)))) { log.push("C edits it"); await net.C.edit("two"); await net.rounds(2); }
    else if (hidden && (list !== "listed" || random(4)) && await elsewhere("C")) await net.rounds(2);
    if (list === "off") { await net.B.share(["A"], {}); await net.rounds(2); used.off++; } else if (list === "listed") used.listed++;
  }
  // The window is opened with "Choose anew": what counts at A is what it begins with.
  let anew = false, apart = 0;
  if (parts) {
    net.away.add("B");
    for (const [id, one] of [["A", "work"], ["B", "client"]] as const) for (const choice of [{ harnesses: ["claude"], accounts: { claude: [one] } }, NOBODY]) {
      const change = { chosen: { on: [{ for: [id], choice }] }, shows: [...ids] };
      const plan = await net[id].plan({ action: "share", ...change });
      if (plan.nothing) continue;
      await net[id].share(undefined, change); log.push(`${id} chooses ${JSON.stringify(choice)} for itself, apart`); apart++; break;
    }
    net.away.clear(); await net.rounds(2);
    expect(apart, log.join("\n")).toBe(2);
    anew = true;
  }
  for (const id of ["B", "C"] as const) if (!anew && !random(3)) { net.away.add(id); used.unreachable++; log.push(`${id} is out of reach`); }
  const lost = !keeps && !anew && (!!random(hidden && list === "all" ? 4 : 2) || forgot) && !!(await state())?.reach;
  if (lost) net.away.add("B").add("C");
  if (lost) {
    used.lost++; log.push("A lost the choice");
    await net.A.restart(async () => { const file = JSON.parse(await readFile(record("A"), "utf8")); delete file.sync.pdf.reach; delete file.sync.pdf.before; await writeFile(record("A"), JSON.stringify(file)); await rm(join(net.A.home, ".ftown/skill-sync"), { recursive: true, force: true }); });
  }
  /** Whether A has any trace of C. Without one it cannot know that C has the skill. */
  /** Who has it on each computer by the record of A: null when it is not on the list there. */
  const contract = async () => { const one = await state(), all = await counts(); return one && all ? Object.fromEntries(ids.map(id => [id, one.computers === "all" || one.computers.includes(id) ? all[id] : null])) : undefined; };
  const trace = async () => { const one = await state(); return !!one && (Object.keys(one.version).some(key => key.startsWith("C.")) || !!one.reach?.on.some((entry: { for: string[] }) => entry.for.includes("C"))); };
  const services = Object.fromEntries(ids.map(id => [id, createSkillService({ scan: () => net[id].listed() })]));
  const wrong: string[] = [];
  const send = async (command: Command): Promise<CommandResponse> => {
    const { bridgeId, ...payload } = command.payload as unknown as { bridgeId: Id };
    try {
      const data = (command.type as string) === "list_skills" ? await services[bridgeId].page(payload) : await (async () => {
        const request = skillChangeRequest(payload), now = await state(), answer = await net[bridgeId].ask(request);
        // Whatever is planned or done is for exactly what the page had read.
        if (request.action === "share" && request.saw?.mark !== (now ? contentMark(now) : null)) wrong.push(`${answer.done ? "done" : "planned"} for a page that had not read what counts`);
        return answer;
      })();
      return { requestId: "r", success: true, data: JSON.parse(JSON.stringify(data)) } as CommandResponse;
    } catch (error) { return { requestId: "r", success: false, error: (error as Error).message } as CommandResponse; }
  };
  render(<SkillsPage computers={shown.map(id => ({ id, name: `Computer ${id}`, ready: !net.away.has(id), control: true, version: "0.30.142" }))} send={send} close={vi.fn()} />);
  const context = () => log.join("\n");
  try {
    fireEvent.click(await screen.findByRole("button", { name: /^pdf/ }, { timeout: 10_000 }));
    await waitFor(() => expect(document.querySelector(".skeleton, [aria-busy=true]")).toBeNull());
    // The three buttons of the question by turns. One of the two choices: it ends the question, and the window has named who gains or loses.
    const side = anew ? [undefined, "A", "B"][Math.floor((SEED + run) / 8) % 3] : undefined;
    // Not before one of the two is used: a third choice would rightly be shown first, or asked about after the answer.
    if (!side && random(2) && await elsewhere()) used.stale++;
    if (anew) used[side ? "sides" : "anew"]++;
    if (side) {
      const links = () => Promise.all(ids.map(async id => (await net[id].where()).replaceAll("=", ""))), then = await links();
      await waitFor(() => { expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false); fireEvent.click(screen.getByRole("button", { name: `Use the choice of Computer ${side}` })); }, { timeout: 10_000 });
      log.push(`use the choice of ${side}`);
      const element = await screen.findByRole("dialog", { name: /“pdf”/ }), yes = () => within(element).getByRole("button", { name: "Keep this version" }) as HTMLButtonElement;
      await waitFor(() => { expect(yes().disabled || yes().getAttribute("aria-disabled") === "true", element.textContent!).toBe(false); }, { timeout: 10_000 });
      const told = element.textContent!;
      fireEvent.click(yes());
      await waitFor(() => expect(element.querySelector(".skill-done"), element.textContent!).toBeTruthy(), { timeout: 10_000 });
      await net.rounds(3);
      expect([(await net.A.states()).B, (await net.B.states()).A], context()).toEqual(["same", "same"]);
      const now = await links();
      ids.forEach((id, index) => { if (now[index] !== then[index]) expect(told, `${id} went from "${then[index]}" to "${now[index]}"\n${context()}`).toMatch(new RegExp(`Computer ${id}|Not on this page: .*\\b${id}\\b`)); });
      return;
    }
    if (anew) await waitFor(() => { expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false); fireEvent.click(screen.getByRole("button", { name: "Choose anew" })); }, { timeout: 10_000 });
    else fireEvent.click(await screen.findByRole("button", { name: /^(Share|Change sharing) pdf on Computer A$/ }));
    const element = await screen.findByRole("dialog", { name: anew ? "Who gets “pdf”?" : /^Share “pdf”/ }), dialog = within(element);
    const settled = () => waitFor(() => expect(dialog.queryByText("Looking at the folders…")).toBeNull(), { timeout: 10_000 });
    await settled();
    if (!start || list === "off") { fireEvent.click(dialog.getByRole("radio", { name: /^All computers/ })); await settled(); }
    const each = dialog.getByRole("radio", { name: "Choose for each computer" }) as HTMLInputElement, switched = !each.checked;
    if (switched) { fireEvent.click(each); await settled(); log.push("each"); }
    const touched = new Set<string>(), place = (id: Id) => [...element.querySelectorAll(".skill-who details")].find(one => one.querySelector("strong")!.textContent === `Computer ${id}`)!;
    let later = switched;
    const touch = async (id: Id) => { const boxes = place(id).querySelectorAll<HTMLInputElement>("input"), box = boxes[random(boxes.length)]; log.push(`click ${id} ${box.closest("label")!.textContent}`); touched.add(id); fireEvent.click(box); await settled(); };
    for (let clicks = 1 + random(3); clicks > 0; clicks--) {
      // With a list there are no computers added later.
      if (list === "listed" || random(6)) await touch(shown[random(shown.length)]);
      else { later = true; used.later++; log.push("click later"); fireEvent.click(dialog.getByRole("checkbox", { name: /^Computers added later/ })); await settled(); }
    }
    if (random(3) === 0 && await elsewhere()) used.meanwhile++;
    const yes = () => dialog.getByRole("button", { name: /^(Share|Move|Save)$/ }) as HTMLButtonElement;
    if (lost) for (const id of shown) if (!touched.has(id)) { expect(dialog.getByText(/^Choose who gets it on/), context()).toBeTruthy(); expect(yes().disabled, context()).toBe(true); await touch(id); }
    // All of them the same again: every computer on the page is said by this, the others are not.
    const everybody = keeps || !random(4);
    if (everybody) { log.push("everybody"); fireEvent.click(dialog.getByRole("radio", { name: /^All harnesses and accounts/ })); await settled(); for (const id of shown) touched.add(id); later = true; }
    // Somebody takes C off the list, or puts it back, while this window is open.
    if (start && !lost && !net.away.has("B") && !random(4)) {
      const now = (await state())?.computers, to: "all" | string[] = now === "all" ? ["A", "B"] : "all";
      if (now) { log.push(`B changes the list to ${to}`); used.relisted++; await net.B.share(to, {}); await net.rounds(1); }
    }
    let own: SkillAllowed | undefined, before: Awaited<ReturnType<typeof counts>>, had: Awaited<ReturnType<typeof contract>>, unshown = "", said: string[] = [], traced = false, fields: string[] = [], done = false;
    for (let tries = 0; tries < 3 && !done; tries++) {
      const again = dialog.queryByRole("button", { name: "Try again" });
      if (again) { fireEvent.click(again); await settled(); }
      // Two copies on this computer: a person says which one counts.
      const copy = element.querySelector<HTMLInputElement>(".skill-pick input:not(:disabled)");
      if (copy && !element.querySelector(".skill-pick input:checked")) { log.push("the first of two copies"); used.copies++; fireEvent.click(copy); await settled(); }
      const why = dialog.queryByRole("alert")?.textContent ?? "";
      // Nothing can be done from a page that does not show somebody whom it would concern. It says who, and nothing has changed.
      if (/This page does not show/.test(why)) { used.refused++; expect(hidden, context()).toBe(true); return; }
      if (yes().disabled) return;
      before = await counts(); had = await contract(); traced = await trace();
      own = (await state())?.reach?.on.find((entry: { for: string[] }) => entry.for.includes("C"))?.choice ?? undefined;
      unshown = [...element.querySelectorAll(".skill-unshown li")].map(line => line.textContent).join(" ");
      if (hidden && list === "all" && lost && traced && !before) { used.unseen++; expect(element.textContent, context()).toContain(everybody ? "It gets it too, in all its harnesses and accounts." : "It gets what you choose for computers added later."); }
      said = [...element.querySelectorAll(".skill-gets:not(.skill-unshown) li")].filter(line => !hidden || !/^C\b/.test(line.querySelector("strong")?.textContent ?? line.textContent!)).map(line => line.querySelector("span")!.textContent!);
      fields = [...element.querySelectorAll(".skill-who-line")].map(line => line.textContent!);
      if (element.textContent!.includes("This has changed since you looked")) used.again++;
      fireEvent.click(yes());
      await waitFor(() => expect(dialog.queryByText("Changing…")).toBeNull(), { timeout: 10_000 });
      done = !!element.querySelector(".skill-done");
      if (!done) log.push(`not done: ${dialog.queryByRole("alert")?.textContent}`);
    }
    expect(done, context()).toBe(true);
    used.confirmed++;
    expect(wrong, context()).toEqual([]);
    const now = (await contract())!, rest = (await counts())!.rest;
    if (hidden && had && had.C === null && now.C !== null) {
      used.back++;
      if (!everybody) expect(unpaired, `C is paired, is not on the page and was not on the list: this has to be refused\n${context()}`).toBe(true);
    }
    if (/gets what you choose for computers added later/.test(unshown)) expect(now.C && sameAllowed(now.C, rest), `${unshown} But C gets ${JSON.stringify(now.C)}, and later ones ${JSON.stringify(rest)}\n${context()}`).toBe(true);
    if (/gets it too, in all its harnesses and accounts/.test(unshown)) expect(now.C, `${unshown}\n${context()}`).toEqual({ harnesses: "all", accounts: {} });
    if (everybody) used.reset++;
    if (everybody && hidden && own && had?.C) { used.keeps++; expect(now.C && sameAllowed(now.C, own), `a person chose ${JSON.stringify(own)} for C, and it is ${JSON.stringify(now.C)}: "${unshown}"\n${context()}`).toBe(true); }
    if (had) { const has = now; for (const id of ids) {
      const same = had[id] === null || has[id] === null ? had[id] === has[id] : sameAllowed(had[id]!, has[id]!);
      const named = shown.includes(id) || (id === "C" && (/\bC\b|one more computer/.test(unshown)) && !/keeps what it has/.test(unshown));
      if (!same && !touched.has(id) && !named) expect.fail(`${id} went from ${JSON.stringify(had[id])} to ${JSON.stringify(has[id])}, and nobody said or named it: "${unshown}"\n${context()}`);
      if (id === "C" && /\bC\b.*keeps what it has/.test(unshown)) expect(same, `the plan says that C keeps it\n${context()}`).toBe(true);
    } }
    const after = (await counts())!;
    expect(after, context()).toBeTruthy();
    
    if (before) for (const id of ids) if ((id !== "C" || !hidden) && !touched.has(id) && (shown.includes(id) || traced || !later)) { used.untouched++; expect(sameAllowed(after[id], before[id]), `${id} was not touched and went from ${JSON.stringify(before[id])} to ${JSON.stringify(after[id])}\n${context()}`).toBe(true); }
    if (before && !later) expect(sameAllowed(after.rest, before.rest), `later computers changed\n${context()}`).toBe(true);
    // The plan and the boxes say the same, and that is what counts now. The names are looked up in the harnesses of that computer when the page knows them.
    shown.forEach((id, index) => {
      const claude = after[id].harnesses === "all" || after[id].harnesses.includes("claude") ? after[id].accounts.claude ?? "all" : [], own = ["default", ...ACCOUNTS[id].map(name => name.slice(7))];
      const gets = own.filter(account => claude === "all" || claude.includes(account)), text = `${id}: ${said[index]} | ${fields[index]} | ${JSON.stringify(after[id])}\n${context()}`;
      if (net.away.has(id)) { if (claude !== "all") for (const account of claude) expect(said[index], text).toContain(account); else expect(said[index], text).toMatch(/^All/); return; }
      expect(own.filter(account => new RegExp(`\\b${account}\\b`, "i").test(said[index].match(/Claude: ([^·]*)/)?.[1] ?? "")), text).toEqual(gets);
      if (!everybody && !/^All,/.test(fields[index])) expect(fields[index], text).toBe(said[index]);
    });
    if (said.length > shown.length) expect(/^Nobody/.test(said[shown.length]), `later: ${said[shown.length]} ${JSON.stringify(after.rest)}\n${context()}`).toBe(!after.rest.harnesses.length || (after.rest.harnesses !== "all" && !!after.rest.accounts.claude && !after.rest.accounts.claude.length));
  } catch (error) { if (error instanceof Error && !error.message.includes("start") && !error.message.includes("each")) error.message += `\n${context()}`; throw error; }
}, 60_000);

afterAll(() => {
  if (process.env.SKILL_WINDOW_RUNS) process.stderr.write(`USED ${JSON.stringify(used)}\n`);
  if (RUNS >= 40) for (const [what, count] of Object.entries(used)) expect(count, `never happened: ${what}`).toBeGreaterThan(0);
});
