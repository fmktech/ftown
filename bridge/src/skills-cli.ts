import { hostname } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { apiResponse, loadPointer } from './cli-client.js';
import { extractBridgeOption } from './peers-cli.js';
import { SKILL_FOLDERS, SKILL_HARNESSES } from './skill-roots.js';
import { skillKeptText, isUnknownReach, skillSides, skillGoesToLines, compareSkills, installedReaders, needsPick, SKILL_SYNC_TEXT, skillComputersText, skillReachText, skillRecoveredText, isManaged, readersOf, SKILL_SOURCE_TEXT, SKILL_STATE_TEXT, type SkillCell, type SkillComputer } from './skills-matrix.js';
import { collectSkills, plainText, SKILL_NAME_CHARS, SKILLS_PATH, SKILLS_SINCE, type Skill } from './skills-protocol.js';

export const skillsUsage = `Usage: ftown skills list [--bridge <peer> | --all-bridges] [--harness <name>] [--project <folder>] [--json]
       ftown skills diff <name> [--bridge <peer> | --backup <id>]
       ftown skills backups [<name>]
       ftown skills backups clean --older-than-30-days | --keep-newest | --all [--last-copies | --last <skill>,…]
       ftown skills share <name> [--all | --bridge <peer>,… | --only-here] [--from <folder> | --backup <id>] [--harness a,b] [--account x,y]
       ftown skills unshare <name> [--all]
       ftown skills remove <name> [--all | --copy <path>]
       ftown skills restore <name> --backup <id>
       ftown skills pick <name> here|<peer> [--from <folder>] [--harness a,b] [--account x,y]
       ftown skills sync

list     The agent skills of this computer: where each one is, which harnesses and accounts read it, and its state
diff     Compare the copies of a skill on this computer, or with --bridge the one here with the one another computer syncs,
         or with --backup the one here with an earlier version
backups  Earlier versions of a skill on this computer, newest first; without a name every skill that has some, also removed ones.
         With clean: delete them for good. The last copy of a skill that is not here any more stays, unless --last names it;
         --last-copies takes them all. For a skill that is called "clean": ftown skills backups -- clean
share    Keep one copy in ~/.ftown/shared-skills and link it into the folder of every installed harness and account,
         or only the chosen ones. Copies that differ: nothing happens until --from names the one to keep.
         With --all or --bridge other computers get it too, and later every edit made on any of them, scripts included
unshare  Put a real copy back in every place that has the link. This computer stops syncing it; with --all every computer does
remove   Delete a skill: a shared one with its links, here or with --all on every computer that syncs it; any other one of
         yours from every folder of this computer, or only from the places --copy names. Of a link only the link goes
restore  Put a skill that was not shared back where it was deleted; ftown skills backups shows the ids
pick     After changes on two computers: keep the version here or that of the named computer, on all of them;
         with "here" and --account or --harness it is chosen anew who gets it
sync     Exchange changes with the other computers now; the bridge does it by itself every 30 seconds

Without a terminal to ask on, a change needs --yes; otherwise the plan is shown and nothing is changed.
What a change replaces is kept in ~/.ftown/skill-backups; ftown deletes it only with "backups clean". To take back an edit, share again with
--backup and an id that ftown skills backups shows. --dry-run and --json work with every change; --on <peer> makes it on another computer.

  --bridge <peer>    Another computer of this account (id, id prefix or name; see ftown bridges)
                     With share: the computers that get the skill of this one. With diff: the one to compare with.
                     In 0.30.125 both ran on that computer instead; for that use --on <peer>
  --only-here        No longer sync it with other computers
  --all-bridges      Compare every computer: one row per skill, one column per computer, "!" where copies differ
  --harness <name>   Only skills this harness reads (${SKILL_HARNESSES.join(', ')})
  --project <folder> Include the skills of this project folder. For this computer alone the current folder is the default;
                     for other computers give an absolute path
  --from <folder>    The copy to share; the others go to the backup
  --copy <path>      Delete only this copy or link; can be given several times
  --backup <id>      An earlier version, as ftown skills backups names it
  --account <ids>    Only these Claude and Codex accounts (default: all; see ftown accounts list), on every computer.
                     <computer>:<account> chooses for one computer: here:private,studio:client. For one harness alone:
                     studio:codex/default. studio:all is every account, studio:none is nobody there; others:none is for
                     all computers that are not named, also ones added later. One that is not named keeps what it has.
                     When ftown no longer knows who gets a skill, name every computer: the refusal lists them
  --move             With share: copies of its own in accounts that were not chosen go to the backup
  --dry-run          Show what would change, and change nothing
  --yes              Do not ask: the plan is shown and carried out as it comes, for all computers it names
  --json             Machine-readable output with every place, account, size, date and content hash`;

export type SkillsAsk = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
interface Options { target: string | null; all: boolean; json: boolean; harness?: string; project?: string }

function parse(raw: string[]): Options {
  const { args, target } = extractBridgeOption(raw);
  if (args[0] !== 'list') throw new Error(args[0] ? `Unknown skills command "${args[0]}"` : 'Expected: ftown skills list');
  const options: Options = { target: target ?? null, all: false, json: false };
  for (let index = 1; index < args.length; index++) {
    const [name, inline] = args[index].split(/=(.*)/s);
    if (args[index] === '--all-bridges') options.all = true;
    else if (args[index] === '--json') options.json = true;
    else if (name === '--harness' || name === '--project') {
      const value = inline ?? args[++index];
      if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
      options[name === '--harness' ? 'harness' : 'project'] = value;
    } else throw new Error(`Unknown option ${args[index]}`);
  }
  if (options.all && options.target) throw new Error('Use --bridge or --all-bridges, not both');
  if (options.harness && !(options.harness in SKILL_FOLDERS)) throw new Error(`Unknown harness "${options.harness}" (known: ${SKILL_HARNESSES.join(', ')})`);
  if (options.harness && !SKILL_FOLDERS[options.harness as keyof typeof SKILL_FOLDERS]) throw new Error(`Which folders ${options.harness} reads skills from is not known`);
  if (options.target && options.project && !isAbsolute(options.project)) throw new Error('--project needs an absolute path for another computer');
  return options;
}

export const errorText = (body: unknown, status: number): string => {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return typeof error === 'string' ? plainText(error, 500) : `HTTP ${status}`;
};

export async function readComputer(ask: SkillsAsk, computer: { id: string; name: string }, bridge: string | null, project?: string, expected?: string): Promise<SkillComputer> {
  let failure: { status: number; body: unknown } | undefined;
  try {
    const inventory = await collectSkills(async cursor => {
      const body = { ...(cursor ? { cursor } : project && { project }) };
      const answer = bridge === null ? await ask('POST', SKILLS_PATH, body)
        : await ask('POST', '/api/peers/http', { bridge, method: 'POST', path: SKILLS_PATH, body, timeoutMs: 40_000 });
      if (answer.status !== 200) { failure = answer; throw new Error(errorText(answer.body, answer.status)); }
      return answer.body;
    }, expected);
    return { id: inventory.bridgeId, name: computer.name, status: 'ready', inventory };
  } catch (error) {
    // A bridge refuses a path it does not know, as every ftown before this list does.
    const status = !failure ? 'error' : failure.status === 403 ? 'outdated' : failure.status === 503 || failure.status === 504 ? 'offline' : 'error';
    return { ...computer, status, error: status === 'outdated' ? `its ftown is older than ${SKILLS_SINCE}` : error instanceof Error ? error.message : String(error) };
  }
}

async function readComputers(ask: SkillsAsk, options: Options, here: { name: string; cwd: string }): Promise<SkillComputer[]> {
  const local = { id: 'this', name: here.name };
  if (!options.all && !options.target) return [await readComputer(ask, local, null, resolve(here.cwd, options.project ?? '.'))];
  if (options.target) return [await readComputer(ask, { id: options.target, name: options.target }, options.target, options.project)];
  const project = options.project && resolve(here.cwd, options.project);
  const listed = await ask('GET', '/api/peers?probe=1');
  if (listed.status !== 200) throw new Error(errorText(listed.body, listed.status));
  const peers = (listed.body as { peers?: Array<{ bridgeId: string; label?: string; online?: boolean }> } | null)?.peers ?? [];
  return Promise.all([readComputer(ask, local, null, project), ...peers.map(({ bridgeId, label, online }): Promise<SkillComputer> => {
    const peer = { id: bridgeId, name: plainText(label || bridgeId, SKILL_NAME_CHARS) };
    return online === false ? Promise.resolve({ ...peer, status: 'offline', error: 'did not answer' }) : readComputer(ask, peer, bridgeId, project, bridgeId);
  })]);
}

function cellText(cell: SkillCell): string {
  if (cell.state === 'missing') return '-';
  if (cell.state === 'unknown') return '?';
  const problem = cell.copies.find(copy => copy.state !== 'ok');
  if (cell.state === 'broken' || cell.state === 'unchecked') return SKILL_STATE_TEXT[problem?.state ?? 'unreadable'].split(';')[0];
  return cell.state === 'differs' ? `version ${cell.versions.join('+')}` : 'ok';
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
  return rows.map(row => row.map((value, column) => column === row.length - 1 ? value : value.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

/** How the synced skills of one computer stand on the others. */
function syncLines({ name, inventory }: SkillComputer, all: boolean, nameOf: (id: string) => string): string[] {
  const at = all ? `${name}: ` : '';
  const lines: string[] = [];
  const say = (skill: string, states: NonNullable<Skill['sync']>['states']) => {
    const shown = new Set<string>();
    for (const { id, state, text, reach } of states) if (reach) {
      // Computers that hold the same choice are one side of the question.
      const key = JSON.stringify([reach.there, reach.only]);
      if (shown.has(key)) continue;
      shown.add(key);
      const sides = skillSides(reach, { nameOf }, [inventory!.bridgeId, id]);
      if (sides) {
        lines.push(`${at}  ${nameOf(id)}: ${reach.only ? 'same files, but another choice of who gets them' : `${SKILL_SYNC_TEXT[state]}, and another choice of who gets the skill`}`);
        for (const [side, who] of [['here', inventory!.bridgeId], ['there', id]] as const) lines.push(`${at}    The choice of ${nameOf(who)}:`, ...sides.map(place => `${at}      ${place.differs ? '≠' : ' '} ${place.name}: ${place[side].text}`));
        continue;
      }
      const others = states.filter(item => item.reach && JSON.stringify([item.reach.there, item.reach.only]) === key).map(item => nameOf(item.id)).join(', ');
      lines.push(`${at}  ${others}: ${reach.only ? 'same files, but another choice of who gets them' : `${SKILL_SYNC_TEXT[state]}, and another choice of who gets the skill`}`,
        `${at}    ${nameOf(inventory!.bridgeId)}: ${skillReachText(reach.here, reach.there, nameOf)}`, `${at}    ${others}: ${skillReachText(reach.there, reach.here, nameOf)}`);
    } else if (!all || needsPick(state) || state === 'refused') lines.push(`${at}  ${nameOf(id)}: ${SKILL_SYNC_TEXT[state]}${text ? ` (${text})` : ''}`);
    const open = states.find(({ state }) => needsPick(state));
    if (!open) return;
    // The other computer's own skill does not leave it: the choice is made where both can be seen.
    if (open.state === 'different') lines.push(`${at}  Pick on ${nameOf(open.id)}: ftown skills pick ${skill} here|${nameOf(inventory!.bridgeId)}`);
    else if (open.reach && isUnknownReach(open.reach.here) && isUnknownReach(open.reach.there)) lines.push(`${at}  Choose anew who gets it, with the files here: ftown skills pick ${skill} here --account <computer>:<account>,...,others:<account>`);
    else if (open.reach?.only) lines.push(`${at}  Pick the choice that is right for all: ftown skills pick ${skill} here|${nameOf(open.id)}`);
    else lines.push(`${at}  Compare: ftown skills diff ${skill} --bridge ${nameOf(open.id)}. Pick: ftown skills pick ${skill} here|${nameOf(open.id)}`);
  };
  const seen = new Set<string>();
  for (const { name: skill, sync } of inventory!.skills) {
    if (!sync || seen.has(skill)) continue;
    seen.add(skill);
    if (sync.computers) lines.push(`${at}${skill} is synced with ${skillComputersText(sync.computers, nameOf, inventory!.computers?.flatMap(({ home }) => home ? [home] : []), sync.perComputer)}. Last change: ${nameOf(sync.by!)}, ${stamp(sync.at!)}.`
      + (sync.brought.length ? ` It brought new or changed scripts: ${sync.brought.join(', ')}${sync.more ? ` and ${sync.more} more` : ''}.` : ''));
    else lines.push(sync.off ? `${at}${skill} is no longer synced here since ${stamp(sync.off.at)}: ${all ? 'it' : 'this computer'} was taken off the list.` : `${at}${skill} is not synced here.`);
    if (sync.perComputer) for (const { name, text } of skillGoesToLines({ bridgeId: inventory!.bridgeId, goesTo: sync.perComputer, sync: { computers: sync.computers, before: null, everywhere: false } }, { nameOf, infoOf: id => id === inventory!.bridgeId ? inventory!.harnesses : undefined })) lines.push(`${at}  ${name}: ${text}`);
    if (sync.noneHere && !sync.problem) lines.push(`${at}  Here: none of the chosen harnesses and accounts is on this computer`);
    if (sync.kept) lines.push(`${at}  Here: ${skillKeptText(sync.kept)}. To take it away, say again who gets it: ftown skills share ${skill} --account <account>`);
    if (sync.problem) lines.push(`${at}  Here: ${sync.problem}`);
    say(skill, sync.states);
  }
  for (const { name: skill, states } of inventory!.syncQuestions ?? []) { lines.push(`${at}${skill} is not on this computer.`); say(skill, states); }
  return lines;
}
const stamp = (time: number) => { const two = (value: number) => String(value).padStart(2, '0'), at = new Date(time); return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`; };

interface Deps { ask?: SkillsAsk; name?: string; cwd?: string; out?: (text: string) => void; err?: (text: string) => void; /** Absent without a terminal to ask on. */ confirm?: (question: string) => Promise<boolean> }

export async function runSkills(raw: string[], deps: Deps = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const err = deps.err ?? console.error;
  if (!raw.length || raw.includes('--help') || raw.includes('-h')) { out(skillsUsage); return 0; }
  if (raw[0] === 'sync') return (await import('./skills-change-cli.js')).runSkillSync(raw, deps, out, err);
  if (['share', 'unshare', 'remove', 'restore', 'diff', 'pick', 'backups'].includes(raw[0])) return (await import('./skills-change-cli.js')).runSkillChange(raw, deps, out, err);
  let options: Options;
  try { options = parse(raw); }
  catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); err(skillsUsage); return 1; }
  try {
    const pointer = deps.ask ? null : loadPointer();
    const ask: SkillsAsk = deps.ask ?? ((method, path, body) => apiResponse(pointer!, method, path, body));
    let computers = await readComputers(ask, options, { name: deps.name ?? hostname(), cwd: deps.cwd ?? process.cwd() });
    if (options.harness) computers = computers.map(computer => computer.inventory
      ? { ...computer, inventory: { ...computer.inventory, skills: computer.inventory.skills.filter(skill => readersOf([skill]).includes(options.harness!)) } } : computer);
    const rows = compareSkills(computers);
    const ready = computers.filter(computer => computer.status === 'ready');
    if (options.json) {
      out(JSON.stringify({ computers, skills: rows.map(({ cells, ...row }) => ({ ...row,
        computers: cells.map(({ computerId, state, versions, copies }) => ({ id: computerId, state, versions, harnesses: readersOf(copies) })) })) }, null, 2));
      return ready.length ? 0 : 1;
    }
    if (rows.length) {
      if (options.all) out(table([['', 'SKILL', 'SOURCE', ...computers.map(computer => computer.name)],
        ...rows.map(row => [row.differs ? '!' : '', row.name, row.plugin ?? SKILL_SOURCE_TEXT[row.source], ...row.cells.map(cellText)])]));
      else out(table([['', 'SKILL', 'SOURCE', 'STATE', 'READ BY', 'FOLDER'], ...rows.flatMap(row => row.cells[0].copies.map(copy => {
        const readers = installedReaders([copy], computers[0].inventory);
        return [row.differs ? '!' : '', copy.name, copy.plugin ?? SKILL_SOURCE_TEXT[copy.source], SKILL_STATE_TEXT[copy.state].split(';')[0],
          (readers.length ? readers : readersOf([copy]).map(reader => `(${reader})`)).join(', ') || '-', copy.places[0].path];
      }))]));
    } else if (ready.length) out('No skills found.');
    const synced = ready.some(({ inventory }) => inventory!.syncQuestions || inventory!.skills.some(skill => skill.sync));
    const names = synced ? await (await import('./skills-change-cli.js')).computerNames(ask) : new Map<string, string>();
    const notes = [
      ...ready.flatMap(computer => syncLines(computer, options.all, id => id === computer.id ? computer.name : names.get(id) ?? computers.find(other => other.id === id)?.name ?? id)),
      ...rows.some(row => row.differs) ? ['"!" marks a skill whose copies have different content.'] : [],
      ...options.all && rows.some(row => row.cells.some(cell => cell.state === 'missing' || cell.state === 'unknown')) ? ['"-" not there, "?" not known.'] : [],
      ...!options.all && rows.some(row => row.cells[0].copies.some(copy => readersOf([copy]).length && !installedReaders([copy], computers[0].inventory).length))
        ? ['(name): reads this folder, but its program was not found on the computer.'] : [],
      ...rows.some(row => isManaged(row.source)) ? ['Skills from a plugin, claude.ai or an administrator are managed there.'] : [],
      ...ready.flatMap(({ name, inventory }) => {
        const at = options.all ? `${name}: ` : '';
        const shared = inventory!.skills.filter(skill => skill.shared);
        return [
          ...shared.length ? [`${at}Shared by ftown: ${shared.map(skill => skill.name).join(', ')}.`] : [],
          ...shared.filter(skill => skill.shared!.changed.length).map(skill => `${at}${skill.name}: the link of ftown was changed or removed at ${skill.shared!.changed.join(', ')}.`),
          ...inventory!.interrupted ? [`${at}A change was interrupted (${inventory!.interrupted.action} ${inventory!.interrupted.name}). Nothing is lost; the next start of the bridge or change of a shared skill finishes or undoes it.`] : [],
          ...inventory!.recovered ? [`${at}${skillRecoveredText(inventory!.recovered)}`] : [],
          ...inventory!.unfinished ? [`${at}Old folders could not be moved to the backup yet: ${inventory!.unfinished.join(', ')}. ftown tries again when it starts and with the next change of a skill.`] : [],
          ...inventory!.backups ? [`${at}What changes replaced is kept in ${inventory!.backups} until you delete it.`] : [],
          ...inventory!.sharedUnreadable ? [`${at}ftown cannot read its record of shared skills (~/.ftown/shared-skills.json).`] : [],
        ];
      }),
      ...!options.harness ? SKILL_HARNESSES.filter(harness => ready.some(computer => computer.inventory!.harnesses.some(info => info.id === harness && !info.known && info.installed)))
        .map(harness => `${harness}: which folders it reads skills from is not known.`) : [],
      ...ready.filter(computer => computer.inventory!.incomplete).map(computer => {
        const paths = computer.inventory!.issues.map(issue => `${issue.path} (${issue.problem})`);
        return `${computer.name}: the list is not complete${paths.length ? `: ${paths.join(', ')}` : ''}.`;
      }),
    ];
    if (notes.length) out((rows.length ? '\n' : '') + notes.join('\n'));
    for (const computer of computers) if (computer.status !== 'ready') err(`${computer.name}: ${computer.status === 'outdated' ? 'update needed; ' : computer.status === 'offline' ? 'offline; ' : ''}${computer.error}`);
    return ready.length ? 0 : 1;
  } catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); return 1; }
}
