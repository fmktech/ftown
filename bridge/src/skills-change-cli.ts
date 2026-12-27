import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { apiResponse, loadPointer } from './cli-client.js';
import { localSyncSchema, SKILLS_SYNC_PATH, SKILLS_SYNC_SINCE, syncResultSchema } from './skill-sync-protocol.js';
import { skillGoesToLines, newestCopy, SKILL_UNFINISHED_TEXT, skillHomeText, skillPlaceNames, skillSyncPlanText, skillDoneText, skillRecoveredText, skillStepText, SKILL_BACKUP_TEXT } from './skills-matrix.js';
import { errorText, readComputer, skillsUsage, type SkillsAsk } from './skills-cli.js';
import { plainText, SKILL_NAME_CHARS, SKILLS_BACKUPS_SINCE, skillBackupsSchema, skillChangeSchema, skillCleanSchema, SKILLS_CLEAN_SINCE, type SkillCleanAnswer, type SkillCleanReason, type SkillAllowed, type SkillHarnessInfo, SKILLS_PER_COMPUTER_SINCE, skillDiffSchema, SKILLS_CHANGE_PATH, SKILLS_CHANGE_SINCE, SKILLS_DELETE_SINCE, type SkillBackupsAnswer, type SkillChangeAnswer, type SkillChangeRequest, type SkillDiffAnswer } from './skills-protocol.js';

interface Options { /** Where it runs; null: here. */ target: string | null; /** For diff: the computer to compare with. */ against: string | null; request: SkillChangeRequest; dryRun: boolean; yes: boolean; json: boolean }

function parse(raw: string[], cwd: string): Options {
  const [action, ...rest] = raw;
  const request: SkillChangeRequest = { action: (action === 'pick' || action === 'restore' ? 'share' : action) as SkillChangeRequest['action'], name: '' };
  const options: Options = { target: null, against: null, request, dryRun: false, yes: false, json: false };
  const listed = (text: string) => [...new Set(text.split(',').map(item => item.trim()).filter(Boolean))];
  const names: string[] = [], bridges: string[] = [];
  const computers = new Set<string>(), accounts: string[] = [];
  const changes = action !== 'diff' && action !== 'backups';
  for (let index = 0; index < rest.length; index++) {
    const [name, inline] = rest[index].split(/=(.*)/s);
    const value = () => {
      const given = inline ?? rest[++index];
      if (!given || given.startsWith('--')) throw new Error(`${name} needs a value`);
      return given;
    };
    if (rest[index] === '--' && action === 'backups') { names.push(...rest.slice(index + 1)); break; }
    if (rest[index] === '--json') options.json = true;
    else if (rest[index] === '--dry-run' && changes) options.dryRun = true;
    else if (rest[index] === '--yes' && changes) options.yes = true;
    else if (name === '--on') { if (options.target) throw new Error('Use --on once'); options.target = value(); }
    else if (name === '--bridge') { const list = listed(value()); if (!list.length) throw new Error('--bridge needs a value'); bridges.push(...list); }
    else if (rest[index] === '--all' && action === 'share') computers.add('all');
    else if (rest[index] === '--move' && action === 'share') request.move = true;
    else if (rest[index] === '--only-here' && action === 'share') computers.add('here');
    else if (rest[index] === '--all' && (action === 'unshare' || action === 'remove')) request.everywhere = true;
    else if (name === '--copy' && action === 'remove') (request.copies ??= []).push(value());
    else if ((action === 'share' && ['--from', '--harness', '--account'].includes(name)) || (['--from', '--harness', '--account'].includes(name) && action === 'pick') || (name === '--backup' && (action === 'share' || action === 'diff' || action === 'restore'))) {
      const given = value();
      if (name === '--backup') request.backup = given;
      else if (name === '--from') request.from = given;
      else {
        const list = listed(given);
        if (!list.length) throw new Error(`${name} needs a value`);
        if (name === '--account') accounts.push(...list);
        else request.harnesses = list.includes('all') ? 'all' : list;
      }
    } else if (rest[index].startsWith('-')) throw new Error(`Unknown option ${rest[index]} for ${action}`);
    else names.push(rest[index]);
  }
  if (action === 'pick') {
    if (names.length !== 2) throw new Error('Expected: ftown skills pick <name> here|<computer>');
    request.pick = names.pop()!;
    if (request.from !== undefined && request.pick !== 'here') throw new Error('Use --from only with "here": it says which copy of this computer to keep');
    if ((request.harnesses !== undefined || accounts.length) && request.pick !== 'here') throw new Error('Use --harness and --account only with "here": the new choice goes with the files of this computer');
  }
  if (action === 'backups' && !names.length) names.push('');
  if (names.length !== 1) throw new Error(`Expected: ftown skills ${action} <name>`);
  request.name = names[0];
  if (action === 'restore') {
    if (!request.backup) throw new Error(`--backup is missing; ftown skills backups ${request.name} shows the ids`);
    request.back = true;
  }
  if (accounts.length) chooseAccounts(request, accounts);
  if (request.copies && request.everywhere) throw new Error('Use --copy or --all, not both');
  if (action === 'share') {
    if (computers.size + (bridges.length ? 1 : 0) > 1) throw new Error('Use one of --all, --bridge and --only-here');
    if (bridges.length) request.computers = bridges;
    else if (computers.size) request.computers = computers.has('all') ? 'all' : 'here';
  } else if (bridges.length) {
    if (bridges.length > 1) throw new Error('Use --bridge once');
    if (action === 'diff') options.against = bridges[0];
    else if (options.target) throw new Error('Use --on or --bridge, not both');
    // One computer ends something for itself: there is only one meaning.
    else options.target = bridges[0];
  }
  if (options.against && options.target) throw new Error('Use --on or --bridge, not both');
  if (options.against && request.backup) throw new Error('Use --bridge or --backup, not both');
  if (request.from && request.backup) throw new Error('Use --from or --backup, not both');
  if (request.from && !request.from.startsWith('~/')) {
    if (options.target && !isAbsolute(request.from)) throw new Error('--from needs a full path or one that starts with ~/ for another computer');
    if (!options.target) request.from = resolve(cwd, request.from);
  }
  if (request.copies?.some(path => !path.startsWith('~/') && !isAbsolute(path)) && options.target) throw new Error('--copy needs a full path or one that starts with ~/ for another computer');
  if (request.copies) request.copies = request.copies.map(path => path.startsWith('~/') ? path : resolve(cwd, path));
  return options;
}

/** `work`: this account on every computer. `studio:work`: there only; also `studio:codex/default`, `studio:all` and `studio:none`. */
function chooseAccounts(request: SkillChangeRequest, given: string[]): void {
  const on = new Map<string, string[]>(), plain: string[] = [];
  for (const item of given) {
    // The name of a computer can have a colon, an account cannot.
    const end = item.lastIndexOf(':');
    if (end < 0) { plain.push(item); continue; }
    const computer = item.slice(0, end).trim(), account = item.slice(end + 1).trim();
    if (!computer || !account) throw new Error(`"${item}" is not <computer>:<account>`);
    on.set(computer, [...on.get(computer) ?? [], account]);
  }
  if (!on.size) { request.accounts = plain.includes('all') ? 'all' : plain; return; }
  const allowed = (computer: string, accounts: string[]): SkillAllowed => {
    if (accounts.length > 1 && accounts.some(account => account === 'all' || account === 'none')) throw new Error(`${computer}: "all" and "none" go with no other account`);
    if (accounts[0] === 'none') return { harnesses: [], accounts: {} };
    const harnesses = request.harnesses ?? 'all';
    if (accounts[0] === 'all') return { harnesses, accounts: {} };
    const chosen: { claude: string[]; codex: string[] } = { claude: [], codex: [] };
    for (const account of accounts) {
      const [harness, id, ...more] = account.split('/');
      if (id === undefined) { chosen.claude.push(account); chosen.codex.push(account); }
      else if (more.length || !id || (harness !== 'claude' && harness !== 'codex')) throw new Error(`"${account}" is not <account>, claude/<account> or codex/<account>`);
      else chosen[harness].push(id);
    }
    return { harnesses, accounts: chosen };
  };
  const others = on.get('others');
  if (others && plain.length) throw new Error('Use others:<account> or an account without a computer, not both');
  on.delete('others');
  const rest = others ?? (plain.length ? plain : undefined);
  request.chosen = { ...(rest && { rest: allowed('others', rest) }), on: [...on].map(([computer, accounts]) => ({ for: [computer], choice: allowed(computer, accounts) })) };
  delete request.harnesses;
}

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
const two = (value: number) => String(value).padStart(2, '0');
function stamp(time: number): string {
  const at = new Date(time);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}
const day = (time: number | null, what = 'changed') => time === null ? '' : `, ${what} ${stamp(time)}`;

function planText(plan: SkillChangeAnswer, names: ReadonlyMap<string, string>, infos: ReadonlyMap<string, readonly SkillHarnessInfo[]>): string {
  const lines = plan.fileCount === 0 ? [] : [`Files of ${plan.name} (${plan.fileCount}, ${size(plan.bytes)}):`, ...plan.files.map(file => `  ${file.path}${file.script ? '   script' : ''}`)];
  if (plan.fileCount > plan.files.length) lines.push(`  … and ${plan.fileCount - plan.files.length} more`);
  if (plan.steps.length) lines.push('', plan.done ? 'Changed:' : 'Changes:', ...plan.steps.map(step => `  ${step.path}: ${skillStepText(step, plan.back)}`));
  if (plan.gone?.length) lines.push('', `Files that go away: ${plan.gone.join(', ')}`);
  if (plan.brought?.length) lines.push('', `New or changed scripts: ${plan.brought.join(', ')}`);
  const goes = skillGoesToLines(plan, { nameOf: id => names.get(id) ?? (id === plan.bridgeId ? 'this computer' : id), infoOf: id => infos.get(id) }, [...names.keys()]);
  if (goes.length) lines.push('', 'Who gets it:', ...goes.map(({ name, text }) => `  ${name}: ${text}`));
  return [...lines, ...leftText(plan), ...skillSyncPlanText(plan, id => names.get(id) ?? id).flatMap(line => ['', line]),
    ...plan.sync && !plan.sync.computers && !plan.sync.everywhere ? ['For all of them use --all.'] : []].join('\n').trimStart();
}
function leftText(plan: SkillChangeAnswer): string[] {
  return [
    ...plan.left.length ? ['', 'Left as they are:', ...plan.left.map(place => `  ${place.path}: ${place.reason}`)] : [],
    ...plan.alsoRead.length ? ['', `Not chosen, but also gets the skill, because it reads one of these folders: ${plan.alsoRead.join(', ')}.`] : [],
    ...plan.action === 'share' && plan.unknown.length ? ['', `Gets nothing, because its skill folder is not known: ${plan.unknown.join(', ')}.`] : [],
  ];
}

export function diffLines(diff: SkillDiffAnswer): string {
  const lines = diff.versions.length > 1 ? [`${diff.name} has ${diff.versions.length} versions here:`] : diff.versions.length ? [`All copies of ${diff.name} are the same:`] : [];
  for (const version of diff.versions) lines.push(...version.paths.map(path => `  ${diff.versions.length > 1 ? `${version.letter}  ` : ''}${path}${day(version.modifiedAt)}`));
  if (diff.unreadable.length) lines.push('Not compared:', ...diff.unreadable.map(path => `  ${path}`));
  for (const { from, to, files, more } of diff.comparisons) {
    lines.push('', `${from} → ${to}`);
    for (const file of files) {
      lines.push(`  ${file.path}: ${file.status === 'added' ? `only in ${to}` : file.status === 'removed' ? `only in ${from}` : `differs${file.note ? ` (${file.note})` : ''}`}`);
      if (file.text) lines.push(...file.text.trimEnd().split('\n').map(line => `    ${line}`));
    }
    if (more) lines.push('  … and more files');
  }
  return lines.join('\n');
}

export function backupLines({ name, skills, bytes, versions, more, links, folders }: SkillBackupsAnswer, target: string | null, nameOf: (id: string) => string): string {
  const on = target === null ? '' : ` --on ${target}`;
  if (!name) return skills.length ? [...skills.map(skill => `${skill.name}: ${skill.count} earlier version${skill.count === 1 ? '' : 's'}${day(skill.at, 'the last from')}${skill.here ? '' : '; the skill is not here any more'}`),
    '', `All of them take ${size(bytes)} in ~/.ftown/skill-backups. ftown deletes none by itself.`, `Clean up: ftown skills backups clean --older-than-30-days | --keep-newest | --all${on}`, `Look at them: ftown skills backups <name>${on}`].join('\n') : 'No earlier versions of any skill.';
  const gone = [...links?.length ? ['', 'Deleted links; what they led to was not touched:', ...links.map(({ path, link, at }) => `  ${stamp(at)}  ${path} -> ${link}`)] : [],
    ...folders?.length ? ['', 'Folders without a readable SKILL.md; ftown cannot bring them back:', ...folders.map(({ path, at, bytes }) => `  ${stamp(at)}  ${size(bytes)}  ${path}`)] : []];
  if (!versions.length) return [`No earlier versions of ${name}.`, ...gone].join('\n');
  const usable = versions.find(version => !version.current), deleted = versions.find(version => version.places);
  return [`Earlier versions of ${name}, newest first:`, ...versions.flatMap(({ id, at, action, by, files, bytes, current }) => [
    `  ${stamp(at)}  ${SKILL_BACKUP_TEXT(action, by && nameOf(by))} (${files} file${files === 1 ? '' : 's'}, ${size(bytes)})${current ? ', the same files as now' : ''}`, `    ${id}`]),
    ...gone,
    ...more ? [`  … and ${more} more in ~/.ftown/skill-backups`] : [],
    ...deleted ? ['', `Put it back where it was deleted: ftown skills restore ${name} --backup ${deleted.id}${on}`] : [],
    ...usable ? ['', `Compare with the one here: ftown skills diff ${name} --backup ${usable.id}${on}`, `Use one again: ftown skills share ${name} --backup ${usable.id}${on}`] : []].join('\n');
}

function question({ action, name, sync, bridgeId, back }: SkillChangeAnswer, nameOf: (id: string) => string): string {
  if (back) return `Put ${name} back?`;
  const everywhere = sync?.everywhere ? ' on every computer that syncs it' : '';
  if (action !== 'share') return `${action === 'unshare' ? 'Stop sharing' : 'Remove'} ${name}${everywhere}?`;
  const others = sync?.computers === 'all' ? ['all your other computers'] : skillPlaceNames((sync?.computers ?? []).filter(id => id !== bridgeId), nameOf, sync?.homes?.map(home => home.for));
  // Both ends by name: until 0.30.125 `share --bridge X` shared the copy of X instead.
  return others.length ? `Sync ${name} of ${nameOf(bridgeId)} with ${others.join(', ')}?` : `Share ${name}?`;
}
/** Names for the ids in an answer; the ids themselves when they cannot be read. */
export async function computerNames(ask: SkillsAsk, plan?: Pick<SkillChangeAnswer, 'bridgeId' | 'sync'>): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (plan && !plan.sync) return names;
  const listed = await ask('GET', '/api/peers').catch(() => null);
  for (const { bridgeId, label } of (listed?.status === 200 ? (listed.body as { peers?: Array<{ bridgeId: string; label?: string }> } | null)?.peers : null) ?? []) names.set(bridgeId, plainText(label || bridgeId, SKILL_NAME_CHARS));
  if (plan) names.set(plan.bridgeId, names.get(plan.bridgeId) ?? 'this computer');
  // With --on, the only id the list of this computer does not have is its own.
  const unknown = Array.isArray(plan?.sync?.computers) ? plan.sync.computers.filter(id => !names.has(id)) : [];
  if (unknown.length === 1 && names.get(plan!.bridgeId) !== 'this computer') names.set(unknown[0], 'this computer');
  return names;
}

/** The harnesses and accounts of the computers that get the skill, so that the plan can name them. One that does not answer is left out. */
async function infosFor(ask: SkillsAsk, plan: SkillChangeAnswer, target: string | null): Promise<Map<string, readonly SkillHarnessInfo[]>> {
  const infos = new Map<string, readonly SkillHarnessInfo[]>();
  if (!plan.goesTo) return infos;
  const read = async (id: string, bridge: string | null) => { const { inventory } = await readComputer(ask, { id, name: id }, bridge); if (inventory) infos.set(inventory.bridgeId, inventory.harnesses); };
  const computers = plan.sync?.computers ?? [];
  const listed = computers.length ? await ask('GET', '/api/peers?probe=1').catch(() => null) : null;
  const peers = ((listed?.status === 200 ? (listed.body as { peers?: Array<{ bridgeId: string; online?: boolean }> } | null)?.peers : null) ?? []).filter(({ bridgeId, online }) => online !== false && bridgeId !== plan.bridgeId && (computers === 'all' || computers.includes(bridgeId)));
  await Promise.all([read(plan.bridgeId, target), ...target !== null && computers.length ? [read('this', null)] : [], ...peers.map(({ bridgeId }) => read(bridgeId, bridgeId))]);
  return infos;
}

const CONTACT_TEXT: Record<string, string> = { waiting: 'waiting', outdated: 'update needed', 'same-folder': 'nothing to sync', failed: 'failed' };
export async function runSkillSync(raw: string[], deps: { ask?: SkillsAsk }, out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const json = raw.includes('--json');
  try {
    if (raw.slice(1).some(arg => arg !== '--json')) throw new Error('Expected: ftown skills sync [--json]');
    const pointer = deps.ask ? null : loadPointer();
    const ask: SkillsAsk = deps.ask ?? ((method, path, body) => apiResponse(pointer!, method, path, body));
    const answer = await ask('POST', SKILLS_SYNC_PATH, { action: 'now' });
    if (answer.status === 403) throw new Error(`The bridge of this computer is older than ${SKILLS_SYNC_SINCE}; restart it with the new version`);
    if (answer.status !== 200) throw new Error(errorText(answer.body, answer.status));
    const { computers } = syncResultSchema.parse(answer.body);
    if (json) out(JSON.stringify({ computers }, null, 2));
    else if (!computers.length) out('No other computer is paired with this one.');
    else for (const { name, state, text, took } of computers) out(`${name}: ${state === 'ok' ? took.length ? `took ${took.join(', ')}` : 'nothing new here' : `${CONTACT_TEXT[state] ?? state}${text ? `; ${text}` : ''}`}`);
    if (!json && computers.length) out('How each skill stands: ftown skills list');
    return computers.every(({ state }) => state !== 'failed') ? 0 : 1;
  } catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); return 1; }
}

async function askOnTerminal(question: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await terminal.question(`${question} [y/N] `)).trim()); } finally { terminal.close(); }
}

const CLEAN_CHOICES = { '--older-than-30-days': 'older', '--keep-newest': 'previous', '--all': 'all' } as const;
const CLEAN_REASONS: Record<SkillCleanReason, string> = { change: 'an unfinished or undone change needs it', question: 'you still have to choose between two versions of the skill', linked: 'a skill on this computer is a link into it', newest: 'the newest version', recent: 'not older than 30 days' };
const units = ({ count, bytes }: { count: number; bytes: number }) => `${count} earlier version${count === 1 ? '' : 's'}, ${size(bytes)}`;

export function cleanLines(plan: SkillCleanAnswer): string {
  const lines: string[] = [], { goes, choices, last, lastTotal, lastKept, rest, other, more } = plan;
  const listed = (skills: ReadonlyArray<{ name: string; count: number; bytes: number }>) => skills.map(skill => `  ${skill.name}: ${units(skill)}`);
  if (goes.count) lines.push(`${plan.done ? 'Deleted' : 'This deletes'} ${units(goes)}:`, ...listed(plan.skills), ...more.count ? [`  … and ${units(more)}`] : []);
  else lines.push(plan.what === 'older' ? 'Nothing that may go is older than 30 days.' : plan.what === 'previous' ? 'There is only the newest version of each skill.' : 'Nothing goes with this choice alone.');
  if (rest.count) lines.push('', `${plan.done ? 'Also deleted' : 'Also goes'}, left by a clean-up that was interrupted: ${size(rest.bytes)}`);
  if (lastKept.count) {
    const stays = last.filter(skill => !skill.chosen), named = stays.reduce((count, skill) => count + skill.count, 0);
    lines.push('', `The last copies of skills that are not on this computer any more stay (${units(lastKept)}):`,
      ...stays.map(skill => `  ${skill.name}: ${size(skill.bytes)}${day(skill.at, 'from')}${skill.skill ? '' : '; no readable SKILL.md, so ftown cannot bring it back'}${skill.undone ? '; kept when a change was undone' : ''}`), ...named < lastKept.count ? [`  … and ${lastKept.count - named} more`] : [],
      'To delete them too: --last <skill>,… or --last-copies');
  }
  if (lastTotal.count > lastKept.count) lines.push('', `${plan.done ? 'Among them were' : 'Among them are'} the last copies of ${last.filter(skill => skill.chosen).map(skill => skill.name).join(', ')}.`);
  for (const { reason, skills, ...amount } of plan.kept) lines.push('', `Stays, ${CLEAN_REASONS[reason]}: ${units(amount)}`, ...reason === 'newest' || reason === 'recent' ? [] : skills.map(({ name, path }) => `  ${name}${path ? ` (${path})` : ''}`));
  if (other) lines.push('', `Not made by ftown, stays: ${size(other)}`);
  if (!plan.done && !goes.count && Object.values(choices).some(({ count }) => count)) lines.push('', ...Object.entries(CLEAN_CHOICES).filter(([, what]) => choices[what].count).map(([option, what]) => `${option} would delete ${units(choices[what])}.`));
  return lines.join('\n');
}

/** `ftown skills backups clean`: deletes earlier versions for good. */
async function runClean(raw: string[], deps: { ask?: SkillsAsk; confirm?: (question: string) => Promise<boolean> }, out: (text: string) => void, err: (text: string) => void): Promise<number> {
  const request: SkillChangeRequest = { action: 'clean', name: '' };
  let target: string | null = null, dryRun = false, yes = false, json = false;
  try {
    for (let index = 0; index < raw.length; index++) {
      const [name, inline] = raw[index].split(/=(.*)/s);
      const value = () => { const given = inline ?? raw[++index]; if (!given || given.startsWith('--')) throw new Error(`${name} needs a value`); return given; };
      if (Object.hasOwn(CLEAN_CHOICES, raw[index])) {
        if (request.what) throw new Error(`Use one of ${Object.keys(CLEAN_CHOICES).join(', ')}`);
        request.what = CLEAN_CHOICES[raw[index] as keyof typeof CLEAN_CHOICES];
      } else if (raw[index] === '--json') json = true;
      else if (raw[index] === '--dry-run') dryRun = true;
      else if (raw[index] === '--yes') yes = true;
      else if (name === '--on') { if (target) throw new Error('Use --on once'); target = value(); }
      else if (raw[index] === '--last-copies') request.last = 'all';
      else if (name === '--last') { const names = value().split(',').map(item => item.trim()).filter(Boolean); if (request.last !== 'all') request.last = [...new Set([...request.last ?? [], ...names])]; }
      else throw new Error(raw[index].startsWith('-') ? `Unknown option ${raw[index]} for backups clean` : `Expected no name after "backups clean". For the earlier versions of a skill that is called "clean": ftown skills backups -- clean`);
    }
    if (!request.what) throw new Error(`Say what goes: --older-than-30-days, --keep-newest (all but the newest version of each skill) or --all. Nothing was deleted. For the earlier versions of a skill that is called "clean": ftown skills backups -- clean`);
  } catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); return 1; }
  const where = target ?? 'The bridge of this computer';
  try {
    const pointer = deps.ask ? null : loadPointer();
    const ask: SkillsAsk = deps.ask ?? ((method, path, body) => apiResponse(pointer!, method, path, body));
    const send = async (body: SkillChangeRequest): Promise<SkillCleanAnswer> => {
      const answer = target === null ? await ask('POST', SKILLS_CHANGE_PATH, body) : await ask('POST', '/api/peers/http', { bridge: target, method: 'POST', path: SKILLS_CHANGE_PATH, body, timeoutMs: 60_000 });
      if (answer.status === 403) throw new Error(`${where} does not accept this: its ftown is older than ${SKILLS_CLEAN_SINCE}, or it does not let this computer make changes`);
      const text = answer.status === 200 ? '' : errorText(answer.body, answer.status);
      if (text === 'Invalid skills request') throw new Error(`${where} cannot clean up yet: its ftown is older than ${SKILLS_CLEAN_SINCE}. Update it first`);
      if (text) throw new Error(text);
      const parsed = skillCleanSchema.safeParse(answer.body);
      if (!parsed.success || parsed.data.what !== request.what) throw new Error('Invalid skills answer');
      return parsed.data;
    };
    const plan = await send(request);
    const unknown = Array.isArray(request.last) ? request.last.filter(name => !plan.last.some(skill => skill.chosen && skill.name.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase())) : [];
    // With a long list some are not named in the answer.
    if (unknown.length && plan.last.reduce((count, skill) => count + skill.count, 0) >= plan.lastTotal.count) throw new Error(`There is no last copy of ${unknown.join(', ')} to delete. Nothing was deleted`);
    if (!json) out(cleanLines(plan));
    if (!plan.goes.count && !plan.rest.count) { if (json) out(JSON.stringify(plan, null, 2)); return 0; }
    if (dryRun) { out(json ? JSON.stringify(plan, null, 2) : '\nNothing was deleted (--dry-run).'); return 0; }
    if (!json) out('\nThis cannot be undone: ftown keeps no other copy.');
    if (!yes) {
      const confirm = deps.confirm ?? (!deps.ask && !json && process.stdin.isTTY ? askOnTerminal : undefined);
      if (!confirm) { if (json) out(JSON.stringify(plan, null, 2)); err('Nothing was deleted. Look at the plan, then use --yes.'); return 1; }
      if (!await confirm(`Delete ${units(plan.goes)}${target === null ? '' : ` on ${target}`} for good?`)) { err('Nothing was deleted.'); return 1; }
    }
    const done = await send({ ...request, ...(plan.before !== undefined && { before: plan.before }), expect: plan.digest });
    if (!done.done) throw new Error('Nothing was deleted; look at the plan again');
    const failed = done.failed ?? [];
    if (json) out(JSON.stringify(done, null, 2));
    else out(`\n${failed.length ? 'Done, but not everything could be deleted.' : `Deleted: ${units(done.goes)}.`}${done.freeing ? ' The room gets free in the next moments.' : ''}`);
    for (const { path, text } of failed) err(`  ${path}: ${text}`);
    return failed.length ? 1 : 0;
  } catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); return 1; }
}

export async function runSkillChange(raw: string[], deps: { ask?: SkillsAsk; cwd?: string; confirm?: (question: string) => Promise<boolean> },
  out: (text: string) => void, err: (text: string) => void): Promise<number> {
  if (raw[0] === 'backups' && raw[1] === 'clean') return runClean(raw.slice(2), deps, out, err);
  let options: Options;
  try { options = parse(raw, deps.cwd ?? process.cwd()); }
  catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); err(skillsUsage); return 1; }
  const { request, target, json } = options;
  const picking = request.pick !== undefined;
  const verb = picking ? 'pick' : request.back ? 'restore' : request.action;
  try {
    const pointer = deps.ask ? null : loadPointer();
    const ask: SkillsAsk = deps.ask ?? ((method, path, body) => apiResponse(pointer!, method, path, body));
    const send = async (body: SkillChangeRequest): Promise<unknown> => {
      const answer = target === null ? await ask('POST', SKILLS_CHANGE_PATH, body)
        : await ask('POST', '/api/peers/http', { bridge: target, method: 'POST', path: SKILLS_CHANGE_PATH, body, timeoutMs: 60_000 });
      if (answer.status === 403) throw new Error(`${target ?? 'The bridge of this computer'} does not accept this: its ftown is older than ${SKILLS_CHANGE_SINCE}, or it does not let this computer make changes`);
      const text = answer.status === 200 ? '' : errorText(answer.body, answer.status);
      if (text === 'Invalid skills request' && (body.chosen || body.move)) throw new Error(`${target ?? 'The bridge of this computer'} cannot choose accounts for each computer yet: its ftown is older than ${SKILLS_PER_COMPUTER_SINCE}`);
      if (text === 'Invalid skills request' && (body.computers !== undefined || body.everywhere || body.pick !== undefined)) throw new Error(`${target ?? 'The bridge of this computer'} cannot sync skills yet: its ftown is older than ${SKILLS_SYNC_SINCE}`);
      if (text === 'Invalid skills request' && (body.back || body.copies)) throw new Error(`${target ?? 'The bridge of this computer'} cannot do this yet: its ftown is older than ${SKILLS_DELETE_SINCE}`);
      if (text === 'Invalid skills request' && (body.action === 'backups' || body.backup !== undefined)) throw new Error(`${target ?? 'The bridge of this computer'} cannot show earlier versions yet: its ftown is older than ${SKILLS_BACKUPS_SINCE}`);
      if (text.startsWith('No skill named') && Array.isArray(body.computers) && !target) throw new Error(`${text}. --bridge names the computers that get the skill of this one; to share a skill of another computer use --on`);
      if (text) throw new Error(text);
      return answer.body;
    };
    if (request.action === 'backups') {
      const parsed = skillBackupsSchema.safeParse(await send(request));
      if (!parsed.success || parsed.data.name !== request.name) throw new Error('Invalid skills answer');
      const names = parsed.data.versions.some(({ by }) => by) && !json ? await computerNames(ask) : new Map<string, string>();
      out(json ? JSON.stringify(parsed.data, null, 2) : backupLines(parsed.data, target, id => names.get(id) ?? id));
      return 0;
    }
    if (request.action === 'diff') {
      const compared = options.against === null ? null : await ask('POST', SKILLS_SYNC_PATH, localSyncSchema.parse({ action: 'compare', name: request.name, with: options.against }));
      if (compared && compared.status !== 200) throw new Error(errorText(compared.body, compared.status));
      const parsed = skillDiffSchema.safeParse(compared ? compared.body : await send(request));
      if (!parsed.success) throw new Error('Invalid skills answer');
      out(json ? JSON.stringify(parsed.data, null, 2) : diffLines(parsed.data));
      return 0;
    }
    const change = async (body: SkillChangeRequest) => {
      const parsed = skillChangeSchema.safeParse(await send(body));
      if (!parsed.success || parsed.data.name !== request.name || (!picking && parsed.data.action !== request.action)) throw new Error('Invalid skills answer');
      return parsed.data;
    };
    const plan = await change(request);
    if (plan.recovered) err(skillRecoveredText(plan.recovered));
    if (plan.conflict.length) {
      if (json) out(JSON.stringify(plan, null, 2));
      else {
        err(`${plan.name} has ${plan.conflict.length} different versions here. Nothing was changed.`);
        const newest = newestCopy(plan.conflict);
        for (const copy of plan.conflict) {
          err(`  ${copy.paths.join(', ')} (${copy.readable ? `${copy.files} files, ${size(copy.bytes)}${day(copy.modifiedAt)}${copy === newest ? `, ${plan.conflict.length === 2 ? 'newer' : 'newest'}` : ''}` : 'cannot be read'})`);
          err(`    used by ${copy.readers.map(reader => `${reader.harness}${reader.accounts ? ` (${reader.accounts.join(', ')})` : ''}`).join(', ') || 'no installed harness'}`);
        }
        const pick = plan.conflict.find(copy => copy.readable)?.paths[0];
        err(`Compare them: ftown skills diff ${plan.name}`);
        if (pick) err(`Pick the one to keep, the others go to the backup: ftown skills ${picking ? `pick ${plan.name} here` : `share ${plan.name}`} --from ${pick}`);
      }
      return 1;
    }
    if (plan.unfinished) err(SKILL_UNFINISHED_TEXT);
    if (plan.nothing) { out(json ? JSON.stringify(plan, null, 2) : [`${plan.name} is already shared like this. Nothing to do.`, ...plan.sync?.homes?.some(home => home.added.length) ? skillHomeText(plan.sync, await computerNames(ask, plan).then(names => (id: string) => names.get(id) ?? id)) : [], ...leftText(plan)].join('\n')); return 0; }
    const names = json ? new Map<string, string>() : await computerNames(ask, plan);
    if (!json) out(planText(plan, names, await infosFor(ask, plan, target)));
    if (options.dryRun) { out(json ? JSON.stringify(plan, null, 2) : '\nNothing was changed (--dry-run).'); return 0; }
    if (!options.yes) {
      const confirm = deps.confirm ?? (!deps.ask && !json && process.stdin.isTTY ? askOnTerminal : undefined);
      if (confirm) { if (!await confirm(question(plan, id => names.get(id) ?? id))) { err('Nothing was changed.'); return 1; } }
      else {
        if (json) out(JSON.stringify(plan, null, 2));
        err(`Nothing was changed. Look at the files and places${plan.action === 'share' ? ', the scripts too' : ''}, then use --yes to ${verb} it.`);
        return 1;
      }
    }
    const done = await change({ ...request, expect: plan.digest });
    if (!done.done) throw new Error('The skill was not changed; look at it again');
    if (json) out(JSON.stringify(done, null, 2));
    else out(`\n${skillDoneText(done)}`);
    if (done.unfinished && !plan.unfinished) err(SKILL_UNFINISHED_TEXT);
    return 0;
  } catch (error) { err(`ftown skills: ${error instanceof Error ? error.message : String(error)}`); return 1; }
}
