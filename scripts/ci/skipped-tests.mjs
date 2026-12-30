// A test that is skipped counts as fine, so one that falls out by mistake is seen by nobody. This compares the skipped tests of the
// bridge with the list for the job, scripts/ci/skipped/<job>.txt: one that is not on the list makes the job red.
//
// As a reporter of node --test it writes a line for each skipped test and one at the end. As a command it compares:
//   node scripts/ci/skipped-tests.mjs <job> <file written by the reporter>
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(import.meta.dirname, '../..');

export default async function* reporter(source) {
  let tests = 0;
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    tests++;
    const set = value => value !== undefined && value !== false;
    if (!set(data.skip) && !set(data.todo)) continue;
    // A test marked todo may even fail, and the run stays green.
    const why = set(data.skip) ? (typeof data.skip === 'string' ? data.skip : '') : typeof data.todo === 'string' && data.todo ? `todo: ${data.todo}` : 'todo';
    yield JSON.stringify({ file: relative(root, data.file ?? '').split(sep).join('/'), name: data.name, why }) + '\n';
  }
  // Without this line the run has not come to its end.
  yield JSON.stringify({ tests }) + '\n';
}

/** Lines "file | name"; "#" begins the reason for the ones below it. */
export function readList(text) {
  const tests = [];
  let why = '';
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    if (line.startsWith('#')) { why = line.slice(1).trim(); continue; }
    const cut = line.indexOf(' | ');
    if (cut < 1) throw new Error(`Line ${index + 1} is not "file | name": ${line}`);
    if (!why) throw new Error(`Line ${index + 1} has no reason above it: ${line}`);
    tests.push(`${line.slice(0, cut)} | ${line.slice(cut + 3)}`);
  }
  return tests;
}

/** Counted, as two tests of one file can have the same name. */
const without = (all, some) => {
  const left = new Map();
  for (const one of some) left.set(one, (left.get(one) ?? 0) + 1);
  return all.filter(one => { const count = left.get(one) ?? 0; if (count) left.set(one, count - 1); return !count; });
};

/** What a run has written, against the list. `extra` is red, `back` (on the list, but it ran or is gone) only a hint. */
export function compare(listed, written) {
  const lines = written.split('\n').filter(Boolean).map(line => JSON.parse(line)), end = lines.at(-1);
  if (!Number.isInteger(end?.tests)) throw new Error('The run has not written its end');
  if (!end.tests) throw new Error('The run had no test');
  const why = new Map(), skipped = lines.slice(0, -1).map(({ file, name, why: reason }) => { const key = `${file} | ${name}`; why.set(key, reason); return key; });
  return { tests: end.tests, skipped: skipped.length, extra: without(skipped, listed).map(key => ({ key, why: why.get(key) })), back: without(listed, skipped) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [job, file] = process.argv.slice(2), list = join(root, 'scripts/ci/skipped', `${job}.txt`);
  try {
    if (!/^[a-z-]+$/.test(job ?? '') || !existsSync(list)) throw new Error(`There is no list for the job "${job}"`);
    if (!file || !existsSync(file)) throw new Error('The run has written nothing about its skipped tests');
    const { tests, skipped, extra, back } = compare(readList(readFileSync(list, 'utf8')), readFileSync(file, 'utf8'));
    console.log(`${skipped} of ${tests} tests and groups were skipped.`);
    for (const key of back) console.log(`::notice::On the list of skipped tests, but it was not skipped: ${key}. Its line in scripts/ci/skipped/${job}.txt can go.`);
    for (const { key, why } of extra) console.log(`::error::Skipped, but not on the list: ${key}${why && ` (${why})`}`);
    if (extra.length) console.log(`Something is missing in this job, or the test needs a line with its reason in scripts/ci/skipped/${job}.txt.`);
    process.exitCode = extra.length ? 1 : 0;
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
