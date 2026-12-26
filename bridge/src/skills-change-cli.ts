import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { apiResponse, loadPointer } from './cli-client.js';
import { localSyncSchema, SKILLS_SYNC_PATH, SKILLS_SYNC_SINCE, syncResultSchema } from './skill-sync-protocol.js';
import { newestCopy, SKILL_UNFINISHED_TEXT, skillSyncPlanText, skillDoneText, skillRecoveredText, skillStepText, SKILL_BACKUP_TEXT } from './skills-matrix.js';
import { errorText, skillsUsage, type SkillsAsk } from './skills-cli.js';
import { plainText, SKILL_NAME_CHARS, SKILLS_BACKUPS_SINCE, skillBackupsSchema, skillChangeSchema, skillDiffSchema, SKILLS_CHANGE_PATH, SKILLS_CHANGE_SINCE, SKILLS_DELETE_SINCE, type SkillBackupsAnswer, type SkillChangeAnswer, type SkillChangeRequest, type SkillDiffAnswer } from './skills-protocol.js';

interface Options { /** Where it runs; null: here. */ target: string | null; /** For diff: the computer to compare with. */ against: string | null; request: SkillChangeRequest; dryRun: boolean; yes: boolean; json: boolean }

function parse(raw: string[], cwd: string): Options {
  const [action, ...rest] = raw;
  const request: SkillChangeRequest = { action: (action === 'pick' || action === 'restore' ? 'share' : action) as SkillChangeRequest['action'], name: '' };
  const options: Options = { target: null, against: null, request, dryRun: false, yes: false, json: false };
  const listed = (text: string) => [...new Set(text.split(',').map(item => item.trim()).filter(Boolean))];
  const names: string[] = [], bridges: string[] = [];
  const computers = new Set<string>();
  const changes = action !== 'diff' && action !== 'backups';
  for (let index = 0; index < rest.length; index++) {
    const [name, inline] = rest[index].split(/=(.*)/s);
    const value = () => {
      const given = inline ?? rest[++index];
      if (!given || given.startsWith('--')) throw new Error(`${name} needs a value`);
      return given;
    };
    if (rest[index] === '--json') options.json = true;
    else if (rest[index] === '--dry-run' && changes) options.dryRun = true;
    else if (rest[index] === '--yes' && changes) options.yes = true;
    else if (name === '--on') { if (options.target) throw new Error('Use --on once'); options.target = value(); }
    else if (name === '--bridge') { const list = listed(value()); if (!list.length) throw new Error('--bridge needs a value'); bridges.push(...list); }
    else if (rest[index] === '--all' && action === 'share') computers.add('all');
    else if (rest[index] === '--only-here' && action === 'share') computers.add('here');
    else if (rest[index] === '--all' && (action === 'unshare' || action === 'remove')) request.everywhere = true;
    else if (name === '--copy' && action === 'remove') (request.copies ??= []).push(value());
    else if ((action === 'share' && ['--from', '--harness', '--account'].includes(name)) || (name === '--from' && action === 'pick') || (name === '--backup' && (action === 'share' || action === 'diff' || action === 'restore'))) {
      const given = value();
      if (name === '--backup') request.backup = given;
      else if (name === '--from') request.from = given;
      else {
        const list = listed(given);
        if (!list.length) throw new Error(`${name} needs a value`);
        request[name === '--harness' ? 'harnesses' : 'accounts'] = list.includes('all') ? 'all' : list;
      }
    } else if (rest[index].startsWith('-')) throw new Error(`Unknown option ${rest[index]} for ${action}`);
    else names.push(rest[index]);
  }
  if (action === 'pick') {
    if (names.length !== 2) throw new Error('Expected: ftown skills pick <name> here|<computer>');
    request.pick = names.pop()!;
    if (request.from !== undefined && request.pick !== 'here') throw new Error('Use --from only with "here": it says which copy of this computer to keep');
  }
  if (action === 'backups' && !names.length) names.push('');
  if (names.length !== 1) throw new Error(`Expected: ftown skills ${action} <name>`);
  request.name = names[0];
  if (action === 'restore') {
    if (!request.backup) throw new Error(`--backup is missing; ftown skills backups ${request.name} shows the ids`);
    request.back = true;
  }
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

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
const two = (value: number) => String(value).padStart(2, '0');
function stamp(time: number): string {
  const at = new Date(time);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}
const day = (time: number | null, what = 'changed') => time === null ? '' : `, ${what} ${stamp(time)}`;

function planText(plan: SkillChangeAnswer, names: ReadonlyMap<string, string>): string {
  const lines = plan.fileCount === 0 ? [] : [`Files of ${plan.name} (${plan.fileCount}, ${size(plan.bytes)}):`, ...plan.files.map(file => `  ${file.path}${file.script ? '   script' : ''}`)];
  if (plan.fileCount > plan.files.length) lines.push(`  … and ${plan.fileCount - plan.files.length} more`);
  if (plan.steps.length) lines.push('', plan.done ? 'Changed:' : 'Changes:', ...plan.steps.map(step => `  ${step.path}: ${skillStepText(step, plan.back)}`));
  if (plan.gone?.length) lines.push('', `Files that go away: ${plan.gone.join(', ')}`);
  if (plan.brought?.length) lines.push('', `New or changed scripts: ${plan.brought.join(', ')}`);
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

export function backupLines({ name, skills, bytes, versions, more, links }: SkillBackupsAnswer, target: string | null, nameOf: (id: string) => string): string {
  const on = target === null ? '' : ` --on ${target}`;
  if (!name) return skills.length ? [...skills.map(skill => `${skill.name}: ${skill.count} earlier version${skill.count === 1 ? '' : 's'}${day(skill.at, 'the last from')}${skill.here ? '' : '; the skill is not here any more'}`),
    '', `All of them take ${size(bytes)} in ~/.ftown/skill-backups. ftown deletes none.`, `Look at them: ftown skills backups <name>${on}`].join('\n') : 'No earlier versions of any skill.';
  const gone = links?.length ? ['', 'Deleted links; what they led to was not touched:', ...links.map(({ path, link, at }) => `  ${stamp(at)}  ${path} -> ${link}`)] : [];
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
  const others = sync?.computers === 'all' ? ['all your other computers'] : (sync?.computers ?? []).filter(id => id !== bridgeId).map(nameOf);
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

export async function runSkillChange(raw: string[], deps: { ask?: SkillsAsk; cwd?: string; confirm?: (question: string) => Promise<boolean> },
  out: (text: string) => void, err: (text: string) => void): Promise<number> {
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
    if (plan.nothing) { out(json ? JSON.stringify(plan, null, 2) : [`${plan.name} is already shared like this. Nothing to do.`, ...leftText(plan)].join('\n')); return 0; }
    const names = json ? new Map<string, string>() : await computerNames(ask, plan);
    if (!json) out(planText(plan, names));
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
