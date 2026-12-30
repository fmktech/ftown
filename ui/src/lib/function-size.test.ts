import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const PAGE = 'server/app/workspace/connect/page.js';
let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ftown-function-')); });
afterEach(() => { rmSync(dir, { recursive: true }); });

const file = (name: string, bytes = 10) => { const path = join(dir, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, ''); truncateSync(path, bytes); };
/** A function and the files that Next has noted for it. */
const made = (name: string, files: string[]) => { file(name); writeFileSync(join(dir, `${name}.nft.json`), JSON.stringify({ version: 1, files })); };
const look = () => { const done = spawnSync(process.execPath, ['scripts/function-size.mjs', dir], { encoding: 'utf8' }); return { code: done.status, says: done.stdout }; };

it('functions with only their own files are fine, and the largest is named', () => {
  file('server/chunks/1.js', 3e6); file('react-loadable-manifest.json');
  made(PAGE, ['../../../chunks/1.js', '../../../../react-loadable-manifest.json']); made('server/app/api/health/route.js', []);
  expect(look()).toEqual({ code: 0, says: expect.stringContaining(`the largest is ${PAGE} with 3.0 MB`) });
});

it.each(['cache/webpack/server-production/0.pack', 'cache/.previewinfo', 'trace', 'types/app/page.ts', 'diagnostics/build.json', 'static/chunks/1.js', 'standalone/server.js'])('one small file of the build in a function is red: %s', name => {
  file(name); made(PAGE, []); made('server/app/api/health/route.js', [`../../../../${name}`]);
  const { code, says } = look(); expect(code).toBe(1); expect(says).toContain(`WRONG server/app/api/health/route.js takes 1 files along that only the build needs: ${name}`);
});

it('a function over the limit is red, whatever is in it; the list of x only for files of the build', () => {
  file('server/chunks/1.js', 26e6); made(PAGE, []); made('next-server.js', ['server/chunks/1.js']); expect(look().code).toBe(0);
  made(PAGE, ['../../../chunks/1.js']); expect(look()).toEqual({ code: 1, says: expect.stringContaining(`WRONG ${PAGE} has 26.0 MB in 2 files, limit 25`) });
});

it('without the list of the page the check is red, because it would see nothing', () => {
  made('server/app/api/health/route.js', []); expect(look().code).toBe(1);
});
