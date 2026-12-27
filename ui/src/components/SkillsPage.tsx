"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Command, CommandResponse, ShellType } from "@/types";
import { useSkills, type SkillsComputer } from "@/hooks/useSkills";
import { SKILLS_BACKUPS_SINCE, SKILLS_CHANGE_SINCE, SKILLS_CLEAN_SINCE, SKILLS_DELETE_SINCE, SKILLS_PER_COMPUTER_SINCE, SKILLS_SINCE, type Skill, type SkillInventory, type SkillState } from "../../../bridge/src/skills-protocol";
import { skillAllowedOn, skillAllowedText, compareSkills, installedReaders, isManaged, newestVersion, readersOf, SKILL_SOURCE_TEXT, SKILL_STATE_TEXT,
  skillRecoveredText, type SkillCell, type SkillComputer, type SkillRow } from "../../../bridge/src/skills-matrix";
import { shortNames } from "@/lib/short-names";
import { HarnessIcon, harnessLabel } from "./HarnessIcon";
import { SkillDeleteDialog, type DeleteTarget } from "./SkillDeleteDialog";
import { SkillCleanDialog, type CleanTarget } from "./SkillCleanDialog";
import { SkillChangeDialog, type SkillAction } from "./SkillChangeDialog";
import { UNSHOWN_COMPUTER, isSynced, isUnderway, questionsOf, SkillSyncSection, syncedComputers } from "./SkillSync";
import { EarlierVersions, formatBytes, RemovedSkills, useBackups, useTurns } from "./SkillVersions";
import { SKILLS_SYNC_SINCE } from "../../../bridge/src/skill-sync-protocol";

interface Props {
  computers: SkillsComputer[];
  send: (command: Command) => Promise<CommandResponse>;
  close: () => void;
}

const harnessName = (id: string): string => harnessLabel(id as ShellType) ?? id;
const plural = (count: number, word: string): string => `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

const joinHomes = (...lists: string[][][]): string[][] => lists.flat().reduce<string[][]>((homes, home) => { const met = homes.filter(other => other.some(id => home.includes(id))); return [...homes.filter(other => !met.includes(other)), [...new Set([...met.flat(), ...home])]]; }, []);
/** For whom a skill is now, on each computer when it was chosen that way. */
const sharedOn = (copies: readonly Skill[]): SkillAction["shared"] => { const copy = copies.find(copy => copy.shared); return copy?.shared && { harnesses: copy.shared.harnesses, accounts: copy.shared.accounts, ...(copy.shared.allowed && { allowed: copy.shared.allowed }), ...(copy.sync?.perComputer && { perComputer: copy.sync.perComputer }), ...(copy.sync?.unknown && { unknown: true }) }; };

const CELL: Record<SkillCell["state"], { mark: string; text: string }> = {
  same: { mark: "✓", text: "Same" }, single: { mark: "✓", text: "Only here" }, differs: { mark: "≠", text: "Differs" }, broken: { mark: "!", text: "Broken" },
  unchecked: { mark: "?", text: "Not compared" }, missing: { mark: "–", text: "Not there" }, unknown: { mark: "·", text: "Not known" },
};

/** Icons of the harnesses that read these copies; faded when none of their programs is on that computer. */
function Harnesses({ copies, computer }: { copies: readonly Skill[]; computer: SkillComputer }) {
  const installed = installedReaders(copies, computer.inventory);
  const shown = installed.length ? installed : readersOf(copies);
  if (!shown.length) return null;
  const names = shown.map(harnessName).join(", ");
  return <span className="skills-harnesses" data-installed={installed.length > 0} title={installed.length ? `Read by ${names}` : `${names}: not installed on ${computer.name}`}>
    <span className="sr-only">{installed.length ? `, read by ${names}` : `, for ${names}, not installed`}</span>
    <span aria-hidden="true">{shown.map(id => <HarnessIcon key={id} harness={id as ShellType} size={15} title={harnessName(id)} />)}</span>
  </span>;
}

const REASON: Partial<Record<SkillState, string>> = {
  "broken-link": "link target is gone", "link-loop": "links point at each other", "no-skill-file": "no SKILL.md", "bad-front-matter": "name or description cannot be read",
  unreadable: "cannot be read", "outside-link": "links to files outside it", "too-large": "too large", "timed-out": "took too long to read",
};

interface Stated { cell: SkillCell; managed: boolean; /** No other computer has it. */ alone: boolean }
function stateText({ cell, managed, alone }: Stated): string {
  const label = cell.versions.length ? `Version ${cell.versions.join(" + ")}`
    : managed && (cell.state === "same" || cell.state === "single") ? "Managed" : cell.state === "single" && !alone ? "OK" : CELL[cell.state].text;
  const reason = cell.state === "broken" || cell.state === "unchecked" ? cell.copies.map(copy => REASON[copy.state]).find(Boolean) : undefined;
  return reason ? `${label}: ${reason}` : label;
}

function StateLabel({ many, ...stated }: Stated & { /** Letters instead of words. */ many: boolean }) {
  const { cell, managed } = stated, { mark } = CELL[cell.state], text = stateText(stated);
  // Another program looks after these, so a computer without a copy is normal.
  if (managed && cell.state === "missing") return <span className="skills-state" data-state="missing"><span aria-hidden="true">–</span><span className="sr-only">{text}</span></span>;
  return <span className="skills-state" data-state={cell.state}><span aria-hidden="true">{mark}</span><span className="skills-state-text">{text}</span>
    {many && cell.versions.length > 0 && <span className="skills-state-versions" aria-hidden="true">{cell.versions.map(version => <span key={version} className="skills-version">{version}</span>)}</span>}</span>;
}

/** From this many computers on a column has room for a sign only. */
const MANY = 4;
const SIGNS: ReadonlyArray<[mark: string, text: string]> = [["✓", "OK"], ["≠", "Differs; the letter is the version"], ["–", "Not there"], ["!", "Broken"], ["?", "Not compared"], ["·", "Not known"]];
/** What the signs in these rows mean. A screen reader reads the words in each cell instead. */
function Signs({ rows, shown }: { rows: readonly SkillRow[]; shown: readonly SkillComputer[] }) {
  const ids = new Set(shown.map(computer => computer.id));
  const marks = new Set(rows.flatMap(row => row.cells.flatMap(cell => ids.has(cell.computerId) ? CELL[cell.state].mark : [])));
  return <p className="skills-signs" aria-hidden="true">{SIGNS.filter(([mark]) => marks.has(mark)).map(([mark, text]) => <span key={mark}><b>{mark}</b> {text}</span>)}</p>;
}

/** Older by number; an unknown version is asked and answers for itself. */
function isOlder(version: string | undefined, than: string): boolean {
  const [own, least] = [version, than].map(value => /^(\d+)\.(\d+)\.(\d+)/.exec(value ?? "")?.slice(1).map(Number));
  if (!own || !least) return false;
  const at = own.findIndex((part, index) => part !== least[index]);
  return at >= 0 && own[at] < least[at];
}
/** Why skills cannot be changed on a computer now. */
function blockedReason(computer: SkillsComputer | undefined): string | undefined {
  if (!computer?.ready) return `${computer?.name ?? "The selected computer"} is offline or not connected. Its skills can be changed when it is back.`;
  if (isOlder(computer.version, SKILLS_CHANGE_SINCE)) return `${computer.name} needs ftown ${SKILLS_CHANGE_SINCE} or later to share skills (it has ${computer.version}). Update it in Computers.`;
  return computer.control === false ? `This browser may look at ${computer.name}, but not change it.` : undefined;
}

/** Computers whose earlier versions this browser may see now. */
const withBackups = (known: readonly SkillsComputer[]) => known.filter(computer => computer.version && !isOlder(computer.version, SKILLS_BACKUPS_SINCE) && !blockedReason(computer));
const nameIn = (known: readonly SkillsComputer[]) => (id: string) => known.find(computer => computer.id === id)?.name ?? UNSHOWN_COMPUTER;

/** Why a skill that ftown does not share cannot be deleted on a computer now. */
function deleteBlocked(computer: SkillsComputer | undefined): string | undefined {
  return blockedReason(computer) ?? (computer && isOlder(computer.version, SKILLS_DELETE_SINCE) ? `${computer.name} needs ftown ${SKILLS_DELETE_SINCE} or later to delete a skill that is not shared (it has ${computer.version}). Update it in Computers.` : undefined);
}

/** Why earlier versions cannot be cleaned up on a computer now. */
function cleanBlocked(computer: SkillsComputer): string | undefined {
  if (!computer.ready) return "Offline or not connected.";
  return blockedReason(computer) ?? (isOlder(computer.version, SKILLS_CLEAN_SINCE) ? `Needs ftown ${SKILLS_CLEAN_SINCE} or later (it has ${computer.version}). Update it first, in Computers.` : undefined);
}

function SkillActions({ info, cell, computer, name, synced, act, erase }: { /** The harnesses and accounts of the computer. */ info?: SkillInventory["harnesses"]; /** Deletes a skill that is not shared. */ erase: () => void; cell: SkillCell; computer: SkillsComputer; name: string; synced: SkillAction["synced"]; act: (action: SkillAction) => void }) {
  const reason = useId();
  const blocked = blockedReason(computer);
  const shared = cell.copies.find(copy => copy.shared)?.shared;
  const own = cell.copies.filter(copy => copy.source === "user");
  if (!own.length) return null;
  const counts = sharedOn(cell.copies), lost = counts?.unknown;
  const allowed = counts?.perComputer ? skillAllowedOn(counts.perComputer, computer.id) : counts?.allowed;
  const exact = allowed && !lost ? skillAllowedText(allowed, info, harnessName) : undefined;
  const old = !blocked && !shared ? deleteBlocked(computer) : undefined;
  const differing = new Set(own.map(copy => copy.hash ?? copy.places[0].path)).size > 1;
  const button = (kind: SkillAction["kind"], label: string) => <button type="button" className="btn-ghost" disabled={!!blocked} aria-describedby={blocked && reason}
    aria-label={`${label} ${name} on ${computer.name}`} onClick={() => act({ kind, name, computer, shared: sharedOn(cell.copies), synced })}>{label}</button>;
  return <div className="skill-actions">
    {shared && <p>Shared by ftown{exact ? exact === "nobody" ? ", but nobody gets it here" : ` for ${exact}` : lost ? "; for whom is not known here" : <> for {shared.harnesses === "all" ? "all harnesses" : shared.harnesses.map(harnessName).join(", ")}{shared.accounts === "all" ? " and accounts" : ` (accounts: ${shared.accounts.join(", ")})`}</>}.
      {shared.changed.length > 0 && <> Its link was changed or removed at {shared.changed.join(", ")}.</>}</p>}
    <div role="group" aria-label={`Change ${name} on ${computer.name}`}>
      {/* One button that changes its word keeps the focus when the list is refreshed. */}
      {button(shared ? "unshare" : "share", shared ? "Stop sharing" : "Share")}
      {shared && button("share", "Change sharing")}
      {differing && button("diff", "Compare")}
      {shared ? button("remove", "Delete") : <button type="button" className="btn-ghost" disabled={!!(blocked ?? old)} aria-describedby={blocked ?? old ? reason : undefined} aria-label={`Delete ${name} on ${computer.name}`} onClick={erase}>Delete</button>}
    </div>
    {(blocked ?? old) && <p id={reason} className="skills-facts">{blocked ?? old}</p>}
  </div>;
}

function ComputerNotice({ computer, version, listed, retry }: { computer: SkillComputer; version?: string; /** Skills that a row of this page explains. */ listed: ReadonlySet<string>; retry: () => void }) {
  const { status, inventory, name } = computer;
  const changes = <>
    {inventory?.interrupted && <li data-status="interrupted"><strong>{name}</strong><span>A change was interrupted ({inventory.interrupted.action} {inventory.interrupted.name}). Nothing is lost; the next start of ftown there or change of a shared skill finishes or undoes it.</span></li>}
    {inventory?.recovered && <li data-status="recovered"><strong>{name}</strong><span>{skillRecoveredText(inventory.recovered)}</span></li>}
    {inventory?.unfinished && <li data-status="unfinished"><strong>{name}</strong><span>Old folders could not be moved to the backup yet: {inventory.unfinished.join(", ")}. ftown tries again when it starts and with the next change of a skill.</span></li>}
    {inventory?.syncQuestions?.filter(question => !listed.has(question.name)).map(question => <li key={question.name} data-status="question"><strong>{name}</strong><span>{question.states.some(({ removed }) => removed)
      ? `${question.name} was removed here, but changed on a computer that is not connected to this page. You can choose when it is.` : `${question.name} cannot be taken over here: ${question.states.find(({ text }) => text)?.text ?? "it was refused"}`}</span></li>)}
    {inventory?.sharedUnreadable && <li data-status="error"><strong>{name}</strong><span>ftown cannot read its record of shared skills (~/.ftown/shared-skills.json).</span></li>}
  </>;
  if (status === "ready" && !inventory?.incomplete) return changes;
  const text = status === "loading" ? inventory ? "Refreshing…" : "Loading skills…"
    : status === "offline" ? "Offline or not connected. Its skills are not known."
      : status === "outdated" ? `Needs ftown ${SKILLS_SINCE} or later to list skills${version ? ` (it has ${version})` : ""}. Update it in Computers.`
        : status === "error" ? `Could not list its skills: ${computer.error}`
          : `The list is not complete${inventory?.issues.length ? `: ${inventory.issues.slice(0, 3).map(issue => `${issue.path} ${issue.problem === "unreadable" ? "cannot be read" : issue.problem === "too-many" ? "has too many entries" : "took too long"}`).join("; ")}` : "; reading it took too long"}.`;
  return <li data-status={status}><strong>{name}</strong><span>{text}</span>
    {(status === "error" || status === "ready") && <button type="button" className="btn-ghost" onClick={retry} aria-label={`Try ${name} again`}>Try again</button>}</li>;
}

function CopyDetails({ copy, inventory }: { copy: Skill; inventory?: SkillInventory }) {
  const accounts = new Map(inventory?.harnesses.flatMap(harness => (harness.accounts ?? []).map(account => [`${harness.id} ${account.id}`, account.label ?? account.id] as const)));
  const installed = new Set(inventory?.harnesses.filter(harness => harness.installed).map(harness => harness.id));
  return <div className="skills-copy">
    {copy.state !== "ok" && <p className="skills-problem">{SKILL_STATE_TEXT[copy.state]}</p>}
    <ul className="skills-places">{copy.places.map(place => <li key={place.path}>
      <code>{place.path}</code>
      {place.link && <span className="skills-link">Link to <code>{place.link}</code></span>}
      {place.readers.some(reader => installed.has(reader.harness)) && <ul aria-label="Read by">{place.readers.filter(reader => installed.has(reader.harness)).map(reader => <li key={reader.harness}>
        <span aria-hidden="true"><HarnessIcon harness={reader.harness as ShellType} size={14} /></span>{harnessName(reader.harness)}
        {reader.accounts && (reader.accounts.length > 1 || reader.accounts[0] !== "default") && <> ({reader.accounts.map(id => accounts.get(`${reader.harness} ${id}`) ?? id).join(", ")})</>}
      </li>)}</ul>}
      {place.readers.some(reader => !installed.has(reader.harness)) && <p className="skills-facts">Not installed here, but would read it: {place.readers.filter(reader => !installed.has(reader.harness)).map(reader => harnessName(reader.harness)).join(", ")}</p>}
    </li>)}</ul>
    {copy.files > 0 && <p className="skills-facts">{plural(copy.files, "file")} · {formatBytes(copy.bytes)}
      {copy.modifiedAt !== null && <> · changed <time dateTime={new Date(copy.modifiedAt).toISOString()}>{new Date(copy.modifiedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></>}</p>}
  </div>;
}

function SkillDetails({ row, computers, known, kept, later, fresh, send, act, erase, close }: { erase: (computer: string) => void; kept: ReturnType<typeof useBackups>; later: ReturnType<typeof useTurns>; fresh: unknown; send: Props["send"]; row: SkillRow; computers: readonly SkillComputer[]; known: readonly SkillsComputer[]; act: (action: SkillAction) => void; close: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  useEffect(() => { heading.current?.focus(); }, [row.key]);
  // The button that had the focus can be gone after a refresh: do not leave the keyboard nowhere.
  const shared = row.cells.map(cell => cell.copies.some(copy => copy.shared)).join();
  useEffect(() => { if (document.activeElement === document.body || !document.activeElement) heading.current?.focus(); }, [shared]);
  const newest = newestVersion(row);
  const away = isManaged(row.source) ? [] : computers.filter(computer => computer.status === "offline");
  const names = (test: (cell: SkillCell) => boolean) => row.cells.filter(test).map(cell => computers.find(computer => computer.id === cell.computerId)?.name ?? cell.computerId);
  const holders = names(cell => cell.copies.some(copy => copy.hash));
  const missing = names(cell => cell.state === "missing");
  const copiesOn = (id: string) => row.cells.find(cell => cell.computerId === id)?.copies ?? [];
  return <section className="skills-details" aria-labelledby={id}>
    <header><button type="button" className="btn-ghost skills-back" onClick={close}>← All skills</button>
      <button type="button" className="btn-ghost skills-details-close" aria-label={`Close ${row.name}`} onClick={close}>×</button>
      <h3 id={id} ref={heading} tabIndex={-1}>{row.name}</h3>
      <p className="skills-source">{row.plugin ?? SKILL_SOURCE_TEXT[row.source]}{isManaged(row.source) && " · managed there, so it is changed and deleted there, not by ftown"}{row.source === "ftown" && " · cannot be deleted, because every setup puts it back"}</p></header>
    <p className="skills-description">{row.description || "No description."}</p>
    <SkillSyncSection row={row} computers={computers} known={known} blocked={id => blockedReason(known.find(computer => computer.id === id))} act={act} />
    <h4>Content</h4>
    {row.differs ? <ul className="skills-versions">{row.versions.map(version => <li key={version.hash}><span className="skills-version">{version.letter}</span>
      <span>{names(cell => cell.copies.some(copy => copy.hash === version.hash)).join(", ")}
        {version.modifiedAt !== null && <span className="skills-changed"> · changed {new Date(version.modifiedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>}
        {version.letter === newest && <strong> · changed last</strong>}</span></li>)}</ul>
      : <p>{holders.length > 1 ? `The same on ${holders.join(", ")}.` : holders.length ? `Only on ${holders[0]}.` : "Could not be compared."}</p>}
    {missing.length > 0 && <p>Not on {missing.join(", ")}.</p>}
    {away.length > 0 && <p>Offline: {away.map(computer => computer.name).join(", ")}. What is there is not known, and it cannot be changed now.</p>}
    <div className="skills-computers">{row.cells.filter(cell => cell.copies.length).map(cell => {
      const computer = computers.find(candidate => candidate.id === cell.computerId);
      return <section key={cell.computerId} className="skills-computer" aria-label={computer?.name}>
        <h4>{computer?.name} {cell.versions.map(version => <span key={version} className="skills-version">{version}</span>)}</h4>
        {cell.copies.map(copy => <CopyDetails key={copy.places[0].path} copy={copy} inventory={computer?.inventory} />)}
        {known.some(candidate => candidate.id === cell.computerId) && <SkillActions info={computer?.inventory?.harnesses} cell={cell} name={row.name} synced={syncedComputers(row, cell.computerId)} computer={known.find(candidate => candidate.id === cell.computerId)!} act={act} erase={() => erase(cell.computerId)} />}
      </section>;
    })}</div>
    {!isManaged(row.source) && <EarlierVersions key={row.name} kept={kept} later={later} name={row.name} computers={withBackups(known)} fresh={fresh} send={send} nameOf={nameIn(known)} act={act} here={id => copiesOn(id).length > 0} placesOn={id => copiesOn(id).flatMap(copy => copy.places.map(place => place.path))}
      sharing={id => ({ shared: sharedOn(copiesOn(id)), synced: syncedComputers(row, id) })} />}
  </section>;
}

/** Whether managed skills are listed, remembered in this browser. */
const MANAGED_KEY = "ftown:skillsManaged";
function managedShown(): boolean { try { return localStorage.getItem(MANAGED_KEY) === "shown"; } catch { return false; } }

export function SkillsPage({ computers: known, send, close }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const title = useId();
  const { computers, refresh, retry } = useSkills(known, send);
  const [search, setSearch] = useState("");
  const [only, setOnly] = useState("");
  const [harness, setHarness] = useState("");
  const [differing, setDiffering] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [managed, setManaged] = useState(managedShown);
  const managedToggle = useRef<HTMLButtonElement>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [action, setAction] = useState<SkillAction | null>(null);
  /** What a computer said last, also when it is off now. */
  const heard = (id: string) => { const computer = computers.find(candidate => candidate.id === id); return computer?.inventory ?? computer?.last; };
  const copiesAt = (id: string) => heard(id)?.skills.filter(skill => skill.name === action?.name && skill.source === "user") ?? [];
  /** What the list of its computer says of this skill: the change goes only to exactly this. */
  const recordOf = ({ name, computer, other, kind }: SkillAction): Partial<SkillAction> => {
    const copies = heard(computer.id)?.skills.filter(skill => skill.name === name && skill.source === "user") ?? [], sync = copies.find(copy => copy.shared)?.sync;
    const states = [...copies.flatMap(copy => copy.sync?.states ?? []), ...heard(computer.id)?.syncQuestions?.find(question => question.name === name)?.states ?? []];
    return { mark: sync?.mark ?? null, ...(other && { otherMark: states.find(state => state.id === other.id && state.mark)?.mark }), ...(kind !== "pick" && kind !== "diff" && { shared: sharedOn(copies), synced: sync?.computers ?? null }) };
  };
  const act = (next: SkillAction) => { const record = recordOf(next), { mark, otherMark } = record; setAction({ ...next, ...(next.anew || next.again ? record : { mark, otherMark }) }); };
  /** Asked for by the window, when the computer said that this page is behind. */
  const [renewed, setRenewed] = useState(0);
  const renewing = useRef(async () => {});
  useEffect(() => { renewing.current = async () => { await refresh(true); setRenewed(count => count + 1); }; });
  const renew = useCallback(() => renewing.current(), []);
  const [given, setGiven] = useState(0);
  if (action && given !== renewed) { setGiven(renewed); setAction({ ...action, ...recordOf(action) }); }
  /** Home folders as all computers of this page tell of them: one of them can know what another one does not. */
  const shownKey = JSON.stringify(joinHomes(known.map(({ id }) => [id]), known.flatMap(({ id }) => { const list = heard(id); return [...list?.computers?.flatMap(({ home }) => home ? [home] : []) ?? [], ...list?.skills.flatMap(skill => skill.sync?.home ? [skill.sync.home] : []) ?? []]; })));
  const shows = useMemo(() => JSON.parse(shownKey) as string[][], [shownKey]);
  /** A skill that is not shared, and the computers chosen at first. */
  const [erasing, setErasing] = useState<{ name: string; targets: DeleteTarget[]; initial: string[]; keeps: string[] } | null>(null);
  const [cleaning, setCleaning] = useState(false);
  /** The skill that was changed last: the list follows it until every computer that is there has it. */
  const [follow, setFollow] = useState<{ name: string; ended: boolean } | null>(null);
  const [rounds, setRounds] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    // Not on touch devices, where focus would open the keyboard over the list.
    if (window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) field.current?.focus();
    return () => dialog?.close();
  }, []);

  const inventories = computers.map(computer => computer.inventory).filter(inventory => inventory !== undefined);
  const harnesses = [...new Set(inventories.flatMap(inventory => inventory.harnesses.filter(entry => entry.installed && entry.known).map(entry => entry.id)))];
  const unknownHarnesses = [...new Set(inventories.flatMap(inventory => inventory.harnesses.filter(entry => entry.installed && !entry.known).map(entry => entry.id)))];
  const compared = harness ? computers.map(computer => computer.inventory
    ? { ...computer, inventory: { ...computer.inventory, skills: computer.inventory.skills.filter(skill => readersOf([skill]).includes(harness)) } } : computer) : computers;
  const signature = inventories.map(inventory => `${inventory.bridgeId} ${inventory.takenAt}`).join() + computers.map(computer => `${computer.id} ${computer.status}`).join() + harness;
  // Comparing hundreds of skills on every key press would be wasted work: the inputs change only with the signature.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const all = useMemo(() => compareSkills(compared), [signature]);
  /** Changes with every new list, also after a change by the user. */
  const taken = inventories.map(inventory => `${inventory.bridgeId} ${inventory.takenAt}`).join();
  const words = search.trim().toLowerCase();
  // A computer that gave no list has a notice above the table; a column of "not known" would say nothing more.
  const shown = computers.filter(computer => (!only || computer.id === only) && (computer.inventory || computer.status === "loading"));
  const short = shortNames(computers.map(computer => computer.name));
  const shortOf = new Map(computers.map((computer, index) => [computer.id, short[index]]));
  const matching = all.filter(row => (!words || row.name.toLowerCase().includes(words) || row.plugin?.toLowerCase().includes(words))
    && (!differing || row.differs) && (!choosing || questionsOf(row).length > 0) && (!only || row.cells.some(cell => cell.computerId === only && cell.copies.length)));
  const listed = managed ? all : all.filter(row => !isManaged(row.source)), managedCount = all.filter(row => isManaged(row.source)).length;
  const rows = managed ? matching : matching.filter(row => !isManaged(row.source)), hidden = matching.length - rows.length;
  const groups = [
    { name: "Your skills", rows: rows.filter(row => !isManaged(row.source)) },
    { name: "Managed by plugins, claude.ai or an administrator", rows: rows.filter(row => isManaged(row.source)) },
  ].filter(group => group.rows.length);
  const open = all.find(row => row.key === openKey);
  const loading = computers.some(computer => computer.status === "loading");
  /** One question to each computer for the whole list; the versions of a skill only when they are unfolded. */
  const later = useTurns(), kept = useBackups(withBackups(known), "", taken, send, later, !loading);
  const underway = !!follow && all.some(row => row.name === follow.name && !isManaged(row.source) && isUnderway(row, id => computers.find(computer => computer.id === id)?.status === "ready", follow.ended));
  const again = useRef(refresh);
  useEffect(() => { again.current = refresh; });
  useEffect(() => {
    if (!underway || loading) return;
    // Soon at first; rarely when a computer does not get on.
    const timer = setTimeout(() => void again.current(true).then(() => setRounds(count => count + 1)), rounds < 10 ? 3_000 : 15_000);
    return () => clearTimeout(timer);
  }, [underway, loading, rounds]);
  const differs = listed.filter(row => row.differs).length;
  // A removed skill leaves the list, and its details with it.
  const vanished = openKey !== null && !open && !loading && !action && !erasing && !cleaning;
  useEffect(() => { if (vanished) { setOpenKey(null); if (!document.activeElement || document.activeElement === document.body) heading.current?.focus(); } }, [vanished]);
  const questions = all.filter(row => questionsOf(row).length > 0);
  const asked = new Set(questions.map(row => row.name));
  const filtered = !!(words || only || harness || differing || choosing);
  const closeDetails = () => { setOpenKey(null); requestAnimationFrame(() => opener.current?.focus()); };
  /** From the row, or from the details of one computer. A shared skill goes with its links, and everywhere if the user says so. */
  const erase = (row: SkillRow, on?: string) => {
    const shared = row.cells.filter(cell => (!on || cell.computerId === on) && cell.copies.some(copy => copy.shared));
    const lead = shared.find(cell => !blockedReason(known.find(computer => computer.id === cell.computerId))) ?? shared[0];
    if (lead) {
      const computer = known.find(candidate => candidate.id === lead.computerId);
      const synced = syncedComputers(row, lead.computerId), shares = (cell: SkillCell) => cell.copies.some(copy => copy.shared);
      // From the row it reads as if all of them went.
      const keeps = on ? [] : row.cells.filter(cell => cell.copies.length && cell !== lead && !(shares(cell) && (synced === "all" || synced?.includes(cell.computerId)))).map(cell => nameIn(known)(cell.computerId));
      if (computer) act({ kind: "remove", name: row.name, computer, shared: sharedOn(lead.copies), synced, keeps });
      return;
    }
    const targets = row.cells.filter(cell => cell.copies.length && !cell.copies.some(copy => copy.shared)).flatMap((cell): DeleteTarget[] => {
      const computer = known.find(candidate => candidate.id === cell.computerId);
      const other = row.cells.find(from => from.copies.some(copy => copy.sync?.states.some(({ id, state }) => id === cell.computerId && state === "different")));
      return computer ? [{ id: computer.id, name: computer.name, blocked: deleteBlocked(computer), offeredBy: other && nameIn(known)(other.computerId) }] : [];
    });
    const keeps = row.cells.filter(cell => cell.copies.some(copy => copy.shared)).map(cell => nameIn(known)(cell.computerId));
    setErasing({ name: row.name, targets, keeps, initial: on ? [on] : targets.map(target => target.id) });
  };
  const showManaged = (show: boolean) => {
    setManaged(show);
    try { localStorage.setItem(MANAGED_KEY, show ? "shown" : "hidden"); } catch { /* It then counts for this page only. */ }
    if (!show && open && isManaged(open.source)) setOpenKey(null);
  };
  const back = () => { if (open) closeDetails(); else close(); };
  const notices = computers.filter(computer => computer.status !== "ready" || computer.inventory?.incomplete || computer.inventory?.interrupted || computer.inventory?.recovered || computer.inventory?.unfinished || computer.inventory?.sharedUnreadable || computer.inventory?.syncQuestions?.some(question => !asked.has(question.name)));

  return <dialog ref={ref} className="skills-page" style={{ "--computers": known.length } as CSSProperties} aria-labelledby={title} onCancel={event => { event.preventDefault(); back(); }}
    // Chrome closes a dialog on a second Escape in a row without asking it; a handled key does not get that far.
    onKeyDown={event => { if (event.key !== "Escape" || (event.target === field.current && search)) return; event.preventDefault(); back(); }}
    onClose={() => { if (!ref.current?.open) close(); }}>
    <header className="skills-heading">
      <div><h2 id={title} ref={heading} tabIndex={-1}>Skills</h2><p role="status">{inventories.length ? `${plural(listed.length, "skill")} on ${plural(inventories.length, "computer")}${differs ? ` · ${differs} ${differs === 1 ? "differs" : "differ"}` : ""}` : loading ? "Loading…" : "No computer has answered"}</p></div>
      <button type="button" className="btn-ghost" disabled={loading || !known.some(computer => computer.ready)} onClick={() => void refresh()}>Refresh</button>
      <button type="button" className="btn-ghost" aria-label="Close skills" onClick={close}>×</button>
    </header>
    <div className="skills-body" data-details={!!open}>
      <div className="skills-main">
        <div className="skills-filters" role="search" aria-label="Filter skills">
          <input ref={field} type="search" aria-label="Search skills by name" placeholder="Search by name" value={search} onChange={event => setSearch(event.target.value)} />
          <select aria-label="Computer" value={only} onChange={event => setOnly(event.target.value)}><option value="">All computers</option>
            {computers.map(computer => <option key={computer.id} value={computer.id}>{computer.name}</option>)}</select>
          <select aria-label="Harness" value={harness} onChange={event => setHarness(event.target.value)}><option value="">All harnesses</option>
            {harnesses.map(id => <option key={id} value={id}>{harnessName(id)}</option>)}</select>
          <button type="button" className="skills-toggle" aria-pressed={differing} onClick={() => setDiffering(value => !value)}><span aria-hidden="true">≠</span> Differs{differs ? ` (${differs})` : ""}</button>
          {(managedCount > 0 || managed) && <button ref={managedToggle} type="button" className="skills-toggle" aria-pressed={managed} title="Skills that a plugin, claude.ai or an administrator manages" onClick={() => showManaged(!managed)}>Managed ({managedCount})</button>}
          {(questions.length > 0 || choosing) && <button type="button" className="skills-toggle" aria-pressed={choosing} onClick={() => setChoosing(value => !value)}><span aria-hidden="true">?</span> Your choice needed ({questions.length})</button>}
        </div>
        {notices.length > 0 && <ul className="skills-notices" aria-label="Computers that need attention">{notices.map(computer => <ComputerNotice key={computer.id} computer={computer} listed={asked}
          version={known.find(candidate => candidate.id === computer.id)?.version} retry={() => retry(computer.id)} />)}</ul>}
        {unknownHarnesses.length > 0 && <p className="skills-note">{unknownHarnesses.map(harnessName).join(", ")}: which folders it reads skills from is not known.</p>}
        {!known.length ? <p className="skills-empty">No computers yet.</p>
          : !rows.length ? loading && !inventories.length ? <div className="skills-loading" aria-hidden="true">{[0, 1, 2, 3, 4].map(index => <div key={index} className="skeleton" />)}</div>
            : <div className="skills-empty">{hidden > 0 ? <><p>{filtered ? `None of your skills matches, but ${plural(hidden, "managed skill")} ${hidden === 1 ? "does" : "do"}.` : `No skills of your own. ${plural(hidden, "managed skill")} ${hidden === 1 ? "is" : "are"} hidden.`}</p>
              <button type="button" className="btn-ghost" onClick={() => { showManaged(true); managedToggle.current?.focus(); }}>Show managed skills</button></>
              : filtered && all.length + Number(!!harness) > 0 ? <><p>No skill matches.</p>
              <button type="button" className="btn-ghost" onClick={() => { setSearch(""); setOnly(""); setHarness(""); setDiffering(false); setChoosing(false); showManaged(false); }}>Clear filters</button></>
              : inventories.length ? <p>No skills found{loading ? " yet" : ""}.</p> : !loading && <p>Skills appear here when a computer is online and up to date.</p>}</div>
            : <>{shown.length >= MANY && <Signs rows={rows} shown={shown} />}
            <table role="table" className="skills-table" data-many={shown.length >= MANY} style={{ "--columns": shown.length } as CSSProperties}><caption className="sr-only">Skills by computer</caption>
              <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Skill</th>{shown.map(computer => <th role="columnheader" scope="col" key={computer.id} title={computer.name}><span aria-hidden="true">{shortOf.get(computer.id)}</span><span className="sr-only">{computer.name}</span></th>)}<th role="columnheader" scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              {groups.map(group => <tbody role="rowgroup" key={group.name}>
                <tr role="row" className="skills-group"><th role="columnheader" scope="colgroup" colSpan={shown.length + 2}><div>{group.name} <span>{group.rows.length}</span></div></th></tr>
                {group.rows.map(row => {
                  const foreign = isManaged(row.source);
                  const alone = shown.length > 1 && !loading && row.cells.filter(cell => cell.copies.length).length === 1;
                  const absent = foreign ? [] : shown.filter(computer => row.cells.some(cell => cell.computerId === computer.id && cell.state === "missing"));
                  return <tr role="row" key={row.key} data-open={row.key === openKey}>
                  <th role="rowheader" scope="row"><button type="button" aria-expanded={row.key === openKey} onClick={event => { opener.current = event.currentTarget; setOpenKey(row.key); }}>
                    <span className="skills-name">{row.name}</span>{row.cells.some(cell => cell.copies.some(copy => copy.shared)) && <span className="skills-tag" data-shared="true">{isSynced(row) ? "Synced" : "Shared"}</span>}{questionsOf(row).length > 0 && <span className="skills-tag" data-question="true">Your choice needed</span>}{row.source !== "user" && <span className="skills-tag">{row.plugin ?? SKILL_SOURCE_TEXT[row.source]}</span>}</button>
                    {(row.description || row.cells.some(cell => cell.copies.some(copy => copy.state === "ok"))) && <span className="skills-summary">{row.description || "No description"}</span>}</th>
                  {shown.map(computer => {
                    const cell = row.cells.find(candidate => candidate.computerId === computer.id)!;
                    return <td role="cell" key={computer.id} data-state={cell.state}><span className="skills-cell-name" aria-hidden="true">{shortOf.get(computer.id)}</span>
                      <span className="skills-cell" title={`${computer.name}: ${stateText({ cell, managed: foreign, alone })}`}><StateLabel cell={cell} managed={foreign} alone={alone} many={shown.length >= MANY} /><Harnesses copies={cell.copies} computer={computer} /></span></td>;
                  })}
                  <td role="cell" className="skills-row-actions">{row.source === "user" && <button type="button" className="btn-ghost" aria-label={`Delete ${row.name}`} onClick={() => erase(row)}>Delete</button>}</td>
                  {/* Phones show this line instead of one line per computer. */}
                  {absent.length > 0 && <td role="cell" className="skills-absent">Not on {absent.map(computer => computer.name).join(", ")}</td>}
                </tr>;
                })}
              </tbody>)}
            </table></>}
        {!filtered && <RemovedSkills clean={() => setCleaning(true)} kept={kept} later={later} present={new Set(all.filter(row => !isManaged(row.source)).map(row => row.name))} computers={withBackups(known)} fresh={taken} send={send} nameOf={nameIn(known)} act={act} />}
      </div>
      {open && <SkillDetails row={open} computers={computers} known={known} kept={kept} later={later} fresh={taken} send={send} act={act} erase={id => erase(open, id)} close={closeDetails} />}
    </div>
    {cleaning && <SkillCleanDialog targets={known.map((computer): CleanTarget => { const own = kept.known.find(({ id }) => id === computer.id); return { id: computer.id, name: computer.name, bytes: own?.answer.bytes, blocked: cleanBlocked(computer) }; }).filter(target => target.blocked || target.bytes !== 0)}
      alsoOn={(name, id) => all.filter(row => row.name === name && !isManaged(row.source)).flatMap(row => row.cells.filter(cell => cell.computerId !== id && cell.copies.some(copy => copy.hash)).map(cell => nameIn(known)(cell.computerId)))}
      size={formatBytes} send={send} changed={() => void refresh(true)} close={() => setCleaning(false)} />}
    {erasing && <SkillDeleteDialog key={erasing.name} {...erasing} targets={erasing.targets.map(target => { const computer = known.find(candidate => candidate.id === target.id); return { ...target, blocked: deleteBlocked(computer) }; })}
      away={computers.filter(computer => computer.status === "offline" && !erasing.targets.some(target => target.id === computer.id)).map(computer => computer.name)} send={send} changed={() => void refresh(true)}
      close={() => { setErasing(null); requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) heading.current?.focus(); }); }} />}
    {action && <SkillChangeDialog homes={shows} shows={shows} renew={renew} renewed={given} harnesses={computers.find(computer => computer.id === action.computer.id)?.inventory?.harnesses} key={`${action.kind} ${action.computer.id} ${action.name} ${action.backup?.id}`} action={action} send={send} blocked={blockedReason(known.find(computer => computer.id === action.computer.id))}
      perComputer={!!known.find(computer => computer.id === action.computer.id)?.version && !isOlder(known.find(computer => computer.id === action.computer.id)?.version, SKILLS_PER_COMPUTER_SINCE)} copies={copiesAt(action.computer.id)}
      canSync={!isOlder(known.find(computer => computer.id === action.computer.id)?.version, SKILLS_SYNC_SINCE)}
      others={known.filter(computer => computer.id !== action.computer.id).map(({ id, name, ready, version }) => ({ id, name, info: heard(id)?.harnesses, copies: copiesAt(id), older: isOlder(version, SKILLS_PER_COMPUTER_SINCE), versionKnown: !!version, ...(!ready ? { note: "offline, gets it later" } : isOlder(version, SKILLS_SYNC_SINCE) && { note: `needs ftown ${SKILLS_SYNC_SINCE}` }) }))}
      changed={ended => { setFollow({ name: action.name, ended: !!ended }); setRounds(0); void refresh(true); }} close={() => setAction(null)} />}
  </dialog>;
}
