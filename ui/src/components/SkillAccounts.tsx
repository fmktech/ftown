"use client";

import { useEffect, useId, useRef } from "react";
import type { ShellType } from "@/types";
import type { Skill, SkillAllowed, SkillHarnessInfo } from "../../../bridge/src/skills-protocol";
import { SKILL_LATER_NOBODY, skillAccountName, skillAllowedText, usableHarnesses } from "../../../bridge/src/skills-matrix";
import { HarnessIcon, harnessLabel } from "./HarnessIcon";

/** One place that can get the skill: a computer, or two bridges on one home folder. */
export interface AccountPlace { ids: string[]; name: string; /** Its harnesses and accounts, when they were ever heard. */ info?: readonly SkillHarnessInfo[]; note?: string;
  /** Its ftown does not know a choice for each computer. */ older?: boolean; /** The copies of this skill there now. */ copies: readonly Skill[] }

export const EVERYBODY: SkillAllowed = { harnesses: "all", accounts: {} };
export const NOBODY: SkillAllowed = { harnesses: [], accounts: {} };
export const isEverybody = ({ harnesses, accounts }: SkillAllowed): boolean => harnesses === "all" && [accounts.claude, accounts.codex].every(list => list === undefined || list === "all");
export const isNobody = (allowed: SkillAllowed): boolean => skillAllowedText(allowed) === "nobody";
const harnessOf = (id: string) => harnessLabel(id as ShellType) ?? id;
type WithAccounts = "claude" | "codex";
const hasAccounts = (harness: SkillHarnessInfo): harness is SkillHarnessInfo & { id: WithAccounts } => (harness.id === "claude" || harness.id === "codex") && !!harness.accounts?.length;

/** Accounts chosen in one harness of this computer; `null`: the harness has none, and gets it or not. */
function chosenIn(allowed: SkillAllowed, harness: SkillHarnessInfo): string[] | null | undefined {
  if (allowed.harnesses !== "all" && !allowed.harnesses.includes(harness.id)) return undefined;
  if (!hasAccounts(harness)) return null;
  const list = allowed.accounts[harness.id], ids = harness.accounts!.map(account => account.id);
  const found = list === undefined || list === "all" ? ids : ids.filter(id => list.includes(id));
  return found.length ? found : undefined;
}
/** Everything that gets it now, by name: nothing that is added later. */
export function spelledOut(allowed: SkillAllowed, info: readonly SkillHarnessInfo[]): SkillAllowed {
  const harnesses: string[] = [], accounts: SkillAllowed["accounts"] = {};
  for (const harness of usableHarnesses(info)) { const chosen = chosenIn(allowed, harness); if (chosen === undefined) continue; harnesses.push(harness.id); if (chosen && hasAccounts(harness)) accounts[harness.id] = chosen; }
  return { harnesses, accounts };
}
const without = (allowed: SkillAllowed, harness: string): SkillAllowed => { const accounts = { ...allowed.accounts }; delete accounts[harness as WithAccounts]; return { harnesses: (allowed.harnesses as string[]).filter(id => id !== harness), accounts }; };
function withAccounts(allowed: SkillAllowed, harness: SkillHarnessInfo, ids: string[] | null): SkillAllowed {
  const rest = without(allowed, harness.id);
  return ids?.length === 0 ? rest : { harnesses: [...rest.harnesses as string[], harness.id], accounts: ids ? { ...rest.accounts, [harness.id]: ids } : rest.accounts };
}

/** Who gets the skill at one place with this choice and did not have it, and who has it and does not get it any more. */
export function accountChanges({ info, copies }: AccountPlace, allowed: SkillAllowed | undefined): { gets: string[]; loses: string[]; /** Has a copy of its own there, which another computer cannot take away. */ keeps: string[] } {
  const gets: string[] = [], loses: string[] = [], keeps: string[] = [];
  if (!allowed) return { gets, loses, keeps };
  const chosenReader = ({ harness, accounts }: { harness: string; accounts?: string[] }) => { const known = (info ?? []).find(one => one.id === harness), chosen = known && chosenIn(allowed, known); return chosen === null || (!!chosen && (!accounts || accounts.some(id => chosen.includes(id)))); };
  /** A folder that somebody chosen reads stays, and everybody else who reads it keeps the skill. The one for all harnesses stays only when all of them were chosen. */
  const stays = ({ path, readers }: Skill["places"][number]) => path.includes("/.agents/") ? readers.every(chosenReader) : readers.some(chosenReader);
  for (const harness of usableHarnesses(info ?? [])) {
    const chosen = chosenIn(allowed, harness);
    const all = hasAccounts(harness) ? harness.accounts! : [undefined];
    for (const account of all) {
      const read = copies.flatMap(copy => copy.places.filter(place => !place.path.includes("/.ftown/") && place.readers.some(reader => reader.harness === harness.id && (!account || !reader.accounts || reader.accounts.includes(account.id)))).map(place => ({ copy, place })));
      const name = account && all.length > 1 ? `${harnessOf(harness.id)} ${skillAccountName(account)}` : harnessOf(harness.id);
      const wanted = chosen === null || (!!chosen && !!account && chosen.includes(account.id));
      if (wanted && !read.length) gets.push(name);
      else if (!wanted && read.length && !read.some(({ place }) => stays(place))) (read.some(({ copy }) => copy.shared) ? loses : keeps).push(name);
    }
  }
  return { gets, loses, keeps };
}

function Mixed({ checked, mixed, change, children }: { checked: boolean; mixed: boolean; change: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { if (box.current) box.current.indeterminate = mixed; }, [mixed]);
  return <label><input ref={box} type="checkbox" checked={checked} onChange={change} /> {children}</label>;
}

const Mine = () => <span className="skill-mine">Your choice</span>;
export function SkillAccountsField({ mine, places, each, later, value, disabled, setEach, setLater, change }: {
  /** What the user had chosen when the record turned out to be another one. */ mine?: { at: (id: string) => boolean; later: boolean; each: boolean };
  places: readonly AccountPlace[]; each: boolean; /** Undefined: it is not for computers that are added later. */ later: SkillAllowed | undefined; /** Undefined: nobody knows, so it must be chosen. */ value: (place: AccountPlace) => SkillAllowed | undefined; disabled: boolean;
  setEach: (each: boolean) => void; setLater: (later: boolean) => void; change: (place: AccountPlace, allowed: SkillAllowed) => void;
}) {
  const group = useId();
  return <fieldset className="skill-audience skill-reach" disabled={disabled}><legend>Who gets it?</legend>
    <label><input type="radio" name={group} checked={!each} onChange={() => setEach(false)} /> <span>All harnesses and accounts, also those added later{mine?.each && !each && <Mine />}</span></label>
    <label><input type="radio" name={group} checked={each} onChange={() => setEach(true)} /> <span>{places.length > 1 || later !== undefined ? "Choose for each computer" : "Choose accounts"}{mine?.each && each && <Mine />}</span></label>
    {each && <div className="skill-who">
      {places.map(place => { const known = value(place), allowed = known ?? NOBODY, all = isEverybody(allowed), harnesses = usableHarnesses(place.info ?? []);
        const line = place.older ? "Needs an update to choose accounts" : !known ? "Not known. Choose who gets it" : all ? "All, also those added later" : place.info ? skillAllowedText(allowed, place.info, harnessOf) : skillAllowedText(allowed, undefined, harnessOf);
        return <details key={place.ids[0]} open={places.length < 3 || undefined}><summary><span><strong>{place.name}</strong>{mine?.at(place.ids[0]) && <Mine />}<span className="skill-who-line" data-warn={place.older || !known}>{line === "nobody" ? "Nobody" : line}</span>
            {(place.note || !place.info) && <span className="skills-changed">{[place.note, !place.info && "Its accounts are not known now"].filter(Boolean).join(". ")}.</span>}</span></summary>
          <div><label><input type="checkbox" checked={all} onChange={() => change(place, !all ? EVERYBODY : place.info ? spelledOut(allowed, place.info) : NOBODY)} /> <span>All on this computer, also those added later</span></label>
            {!all && harnesses.map(harness => { const chosen = chosenIn(allowed, harness), accounts = hasAccounts(harness) ? harness.accounts! : [];
              const own = spelledOut(allowed, place.info!);
              return <div key={harness.id} role="group" aria-label={`${harnessOf(harness.id)} on ${place.name}`}>
                <Mixed checked={chosen !== undefined} mixed={!!chosen && chosen.length < accounts.length} change={() => change(place, chosen !== undefined ? without(own, harness.id) : withAccounts(own, harness, accounts.length ? accounts.map(account => account.id) : null))}>
                  <span aria-hidden="true"><HarnessIcon harness={harness.id as ShellType} size={14} /></span> <span>{harnessOf(harness.id)}</span></Mixed>
                {accounts.length > 1 && <div className="skill-who-accounts">{accounts.map(account => <label key={account.id}><input type="checkbox" checked={!!chosen?.includes(account.id)}
                  onChange={() => change(place, withAccounts(own, harness, chosen?.includes(account.id) ? chosen.filter(id => id !== account.id) : [...chosen ?? [], account.id]))} /> <span>{skillAccountName(account)}</span></label>)}</div>}
              </div>; })}
          </div></details>; })}
      {later !== undefined && <Mixed checked={isEverybody(later)} mixed={!isEverybody(later) && !isNobody(later)} change={() => setLater(!isEverybody(later))}><span>Computers added later get it too, in all accounts{mine?.later && <Mine />}
        {!isEverybody(later) && !isNobody(later) && <span className="skills-changed">Now: {skillAllowedText(later, undefined, harnessOf)}</span>}</span></Mixed>}
    </div>}
  </fieldset>;
}

const list = (names: readonly string[]) => names.join(", ");
const textOf = (allowed: SkillAllowed, place: AccountPlace) => { const text = skillAllowedText(allowed, place.info, harnessOf); return text === "nobody" ? "nobody" : text; };
const sameChoice = (a: SkillAllowed, b: SkillAllowed) => skillAllowedText(a) === skillAllowedText(b);
/** Who gets the skill on each computer, and who loses it, before the yes. */
export function AccountPlan({ places, each, value, chosenAt, later, was }: { /** What counted until now; given when a choice of somebody is replaced by one for everybody. */ was?: (place: AccountPlace) => SkillAllowed | undefined; /** Undefined: it is not for computers that are added later. */ later: SkillAllowed | undefined; places: readonly AccountPlace[]; each: boolean; /** What the computer answered, not what this page believes. */ value: (place: AccountPlace) => SkillAllowed | undefined; /** The computer that makes the change: there a copy of its own goes too. */ chosenAt: string }) {
  return <><h3>Who gets it</h3><ul className="skill-gets">{places.map(place => {
    const before = was?.(place), allowed = value(place), { gets, loses, keeps } = accountChanges(place, allowed), here = place.ids.includes(chosenAt), gone = here ? [...loses, ...keeps] : loses;
    return <li key={place.ids[0]}><strong>{place.name}</strong><span>{!allowed ? "Not known" : place.info ? (text => text === "nobody" ? "Nobody" : text)(skillAllowedText(allowed, place.info, harnessOf)) : isEverybody(allowed) ? "All its harnesses and accounts. Which ones it has is not known now" : (text => text === "nobody" ? "Nobody" : text)(skillAllowedText(allowed, undefined, harnessOf))}</span>
      {before && allowed && !sameChoice(before, allowed) && <span data-change="gets"><span aria-hidden="true">+</span><span>Until now: {textOf(before, place)}</span></span>}
      {each && gets.length > 0 && <span data-change="gets"><span aria-hidden="true">+</span><span>{list(gets)} {gets.length === 1 ? "gets" : "get"} it</span></span>}
      {each && gone.length > 0 && <span data-change="loses"><span aria-hidden="true">−</span><span>{list(gone)} {gone.length === 1 ? "loses" : "lose"} it</span></span>}
      {!here && keeps.length > 0 && <span>{list(keeps)} {keeps.length === 1 ? "keeps its own copy" : "keep their own copies"}; delete {keeps.length === 1 ? "it" : "them"} from the details</span>}</li>;
  })}{later !== undefined && <li><strong>Computers added later</strong><span>{isEverybody(later) ? "All harnesses and accounts" : isNobody(later) ? SKILL_LATER_NOBODY.replace(/^n/, "N") : skillAllowedText(later, undefined, harnessOf)}</span></li>}</ul></>;
}
/** Of all places: how many accounts get it, and how many lose it. `all`: places that get it in all accounts, but nobody knows how many these are. */
export function countChanges(places: readonly AccountPlace[], value: (place: AccountPlace) => SkillAllowed | undefined, chosenAt: string): { gets: number; loses: number; all: string[] } {
  return places.reduce((sum, place) => { const allowed = value(place), { gets, loses, keeps } = accountChanges(place, allowed); return { all: !place.info && allowed && isEverybody(allowed) ? [...sum.all, place.name] : sum.all, gets: sum.gets + gets.length, loses: sum.loses + loses.length + (place.ids.includes(chosenAt) ? keeps.length : 0) }; }, { gets: 0, loses: 0, all: [] as string[] });
}
