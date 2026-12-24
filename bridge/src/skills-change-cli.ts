import { isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { apiResponse, loadPointer } from './cli-client.js';
import { extractBridgeOption } from './peers-cli.js';
import { newestCopy, SKILL_UNFINISHED_TEXT, skillDoneText, skillRecoveredText, skillStepText } from './skills-matrix.js';
import { errorText, skillsUsage, type SkillsAsk } from './skills-cli.js';
import { skillChangeSchema, skillDiffSchema, SKILLS_CHANGE_PATH, SKILLS_CHANGE_SINCE, type SkillChangeAnswer, type SkillChangeRequest, type SkillDiffAnswer } from './skills-protocol.js';

interface Options { target: string | null; request: SkillChangeRequest; dryRun: boolean; yes: boolean; json: boolean }

function parse(raw: string[], cwd: string): Options {
  // Before --bridge is read, which takes one computer.
  if (raw.includes('--all') || raw.includes('--all-bridges')) throw new Error('One computer at a time for now: changing a skill on all computers is not possible yet. Use --bridge <peer> for another one');
  if (raw.filter(arg => arg === '--bridge' || arg.startsWith('--bridge=')).length > 1) throw new Error('One computer at a time for now: use --bridge once');
  const { args, target } = extractBridgeOption(raw);
  const [action, ...rest] = args;
  const request: SkillChangeRequest = { action: action as SkillChangeRequest['action'], name: '' };
  const options: Options = { target: target ?? null, request, dryRun: false, yes: false, json: false };
  const names: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const [name, inline] = rest[index].split(/=(.*)/s);
    if (rest[index] === '--json') options.json = true;
    else if (rest[index] === '--dry-run' && action !== 'diff') options.dryRun = true;
    else if (rest[index] === '--yes' && action !== 'diff') options.yes = true;
    else if (action === 'share' && ['--from', '--harness', '--account'].includes(name)) {
      const value = inline ?? rest[++index];
      if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
      if (name === '--from') {
        if (target && !isAbsolute(value) && !value.startsWith('~/')) throw new Error('--from needs a full path or one that starts with ~/ for another computer');
        request.from = value.startsWith('~/') ? value : resolve(cwd, value);
      } else {
        const list = [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))];
        if (!list.length) throw new Error(`${name} needs a value`);
        const choice = list.includes('all') ? 'all' as const : list;
        if (name === '--harness') request.harnesses = choice; else request.accounts = choice;
      }
    } else if (rest[index].startsWith('-')) throw new Error(`Unknown option ${rest[index]} for ${action}`);
    else names.push(rest[index]);
  }
  if (names.length !== 1) throw new Error(`Expected: ftown skills ${action} <name>`);
  request.name = names[0];
  return options;
}

const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
const two = (value: number) => String(value).padStart(2, '0');
function day(time: number | null): string {
  if (time === null) return '';
  const at = new Date(time);
  return `, changed ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

function planText(plan: SkillChangeAnswer): string {
  const lines = [`Files of ${plan.name} (${plan.fileCount}, ${size(plan.bytes)}):`, ...plan.files.map(file => `  ${file.path}${file.script ? '   script' : ''}`)];
  if (plan.fileCount > plan.files.length) lines.push(`  … and ${plan.fileCount - plan.files.length} more`);
  if (plan.steps.length) lines.push('', plan.done ? 'Changed:' : 'Changes:', ...plan.steps.map(step => `  ${step.path}: ${skillStepText(step)}`));
  return [...lines, ...leftText(plan)].join('\n');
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
  try {
    const pointer = deps.ask ? null : loadPointer();
    const ask: SkillsAsk = deps.ask ?? ((method, path, body) => apiResponse(pointer!, method, path, body));
    const send = async (body: SkillChangeRequest): Promise<unknown> => {
      const answer = target === null ? await ask('POST', SKILLS_CHANGE_PATH, body)
        : await ask('POST', '/api/peers/http', { bridge: target, method: 'POST', path: SKILLS_CHANGE_PATH, body, timeoutMs: 60_000 });
      if (answer.status === 403) throw new Error(`${target ?? 'The bridge of this computer'} does not accept this: its ftown is older than ${SKILLS_CHANGE_SINCE}, or it does not let this computer make changes`);
      if (answer.status !== 200) throw new Error(errorText(answer.body, answer.status));
      return answer.body;
    };
    if (request.action === 'diff') {
      const parsed = skillDiffSchema.safeParse(await send(request));
      if (!parsed.success) throw new Error('Invalid skills answer');
      out(json ? JSON.stringify(parsed.data, null, 2) : diffLines(parsed.data));
      return 0;
    }
    const change = async (body: SkillChangeRequest) => {
      const parsed = skillChangeSchema.safeParse(await send(body));
      if (!parsed.success || parsed.data.name !== request.name || parsed.data.action !== request.action) throw new Error('Invalid skills answer');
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
        if (pick) err(`Pick the one to keep, the others go to the backup: ftown skills share ${plan.name} --from ${pick}`);
      }
      return 1;
    }
    if (plan.unfinished) err(SKILL_UNFINISHED_TEXT);
    if (plan.nothing) { out(json ? JSON.stringify(plan, null, 2) : [`${plan.name} is already shared like this. Nothing to do.`, ...leftText(plan)].join('\n')); return 0; }
    if (!json) out(planText(plan));
    if (options.dryRun) { out(json ? JSON.stringify(plan, null, 2) : '\nNothing was changed (--dry-run).'); return 0; }
    if (!options.yes) {
      const confirm = deps.confirm ?? (!deps.ask && !json && process.stdin.isTTY ? askOnTerminal : undefined);
      if (confirm) { if (!await confirm(`${request.action === 'share' ? 'Share' : request.action === 'unshare' ? 'Stop sharing' : 'Remove'} ${plan.name}?`)) { err('Nothing was changed.'); return 1; } }
      else {
        if (json) out(JSON.stringify(plan, null, 2));
        err(`Nothing was changed. Look at the files and places${request.action === 'share' ? ', the scripts too' : ''}, then use --yes to ${request.action} it.`);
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
