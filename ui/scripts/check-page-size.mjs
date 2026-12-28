// After `next build`: the zod package has its messages in some 60 languages, and all of them came with the page for a while.
// Webpack leaves out what is not used only if it finds the package's .js files, not its .cjs files.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ui = new URL('../', import.meta.url), page = '/workspace/connect/page', dutch = 'Ongeldige invoer';
const read = path => readFileSync(fileURLToPath(new URL(path, ui)), 'utf8');

if (!read('node_modules/zod/v4/locales/nl.js').includes(dutch)) throw new Error('zod has other Dutch messages now: put one of them here');
const files = JSON.parse(read('.next/app-build-manifest.json')).pages[page]?.filter(file => file.endsWith('.js')) ?? [];
if (!files.length) throw new Error(`The build has no scripts for ${page}`);
const found = files.filter(file => read('.next/' + file).includes(dutch));
if (found.length) throw new Error(`${page} loads the messages of zod in every language: ${found.join(', ')}. See "zod" under paths in tsconfig.json.`);
console.log(`${page}: ${files.length} scripts, without the languages of zod`);
