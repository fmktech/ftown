import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { embeddedData } from './preview-limits.js';
import { PREVIEW_ASSET_LIMIT_BYTES as ASSET, PREVIEW_PAGE_LIMIT_BYTES as PAGE } from './session-preview-source.js';
import { SessionController } from './session-controller.js';
import type { Session } from './types.js';

const MB = 1024 * 1024;
const base64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');

async function setup(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ftown-preview-limits-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = { id: 's', name: 'test', command: 'shell', bridgeId: 'b', status: 'completed', createdAt: '', updatedAt: '', workingDir: root } as Session;
  const saved: string[] = [];
  const controller = new SessionController({
    store: { loadSession: async () => structuredClone(session), listSessions: async () => [session], clearTerminalLog: async () => {},
      saveSession: async (next: Session) => { saved.push(next.preview!.id); Object.assign(session, next); } },
    runner: { stop: () => false }, publishSessionUpdate: async () => {}, removeSession: async () => null,
    withSessionWrite: (_id: string, task: () => Promise<unknown>) => task(),
  } as never);
  const put = async (name: string, content: string | Buffer) => {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
    return join(root, name);
  };
  const refused = async (paths: string[], message: RegExp, add = false) => {
    const before = JSON.stringify([session.preview, session.previewSource]);
    const count = saved.length;
    const result = await (add ? controller.addPreview('s', paths) : controller.setPreview('s', paths));
    assert.ok(!result.ok, 'expected a refusal');
    assert.equal(result.code, 'too_large');
    assert.match(result.message, message);
    assert.equal(JSON.stringify([session.preview, session.previewSource]), before);
    assert.equal(saved.length, count);
  };
  const taken = async (paths: string[], add = false) => {
    const result = await (add ? controller.addPreview('s', paths) : controller.setPreview('s', paths));
    assert.ok(result.ok, result.ok ? '' : result.message);
    return result.session.preview!;
  };
  return { root, controller, put, refused, taken };
}

test('an embedded asset may have 1 MB: one byte more is refused with file, line, size, limit and way out', async t => {
  const { put, refused, taken } = await setup(t);
  const page = await put('demo.html', `<h1>Demo</h1>\n<img src="data:image/png;base64,${base64(ASSET)}">`);
  await taken([page]);
  await put('demo.html', `<h1>Demo</h1>\n<img src="data:image/png;base64,${base64(ASSET + 3)}">`);
  await refused([page], /^demo\.html, line 2: embedded picture 1\.1 MB, at most 1 MB\. Use a smaller/);
});

test('an embedded video is named also when the page itself is far too large, and the way out is not a shorter video', async t => {
  const { put, refused } = await setup(t);
  await refused([await put('demo.html', `<video src="data:video/mp4;base64,${base64(9 * MB)}"></video>`)],
    /^demo\.html, line 1: embedded video 9\.0 MB, at most 1 MB\. Previews do not play video\. Show a few pictures/);
});

test('an asset embedded in Markdown or in a script counts too', async t => {
  const { put, refused } = await setup(t);
  await refused([await put('notes.md', `![x](data:image/jpeg;base64,${base64(ASSET + 3)})`)], /^notes\.md, line 1: embedded picture/);
  const page = await put('index.html', '<link rel="stylesheet" href="site.css"><script src="app.js"></script>');
  const script = await put('app.js', `const picture = "data:image/png;base64,${base64(ASSET + 3)}";`);
  await refused([page, script], /^app\.js, line 1: embedded picture 1\.1 MB, at most 1 MB\./);
});

test('a file beside a page may have 1 MB, listed by name or in a directory', async t => {
  const { root, put, refused, taken } = await setup(t);
  const page = await put('site/index.html', '<img src="img/a.png">');
  const picture = await put('site/img/a.png', Buffer.alloc(ASSET));
  await taken([page, picture]);
  await taken([join(root, 'site')]);
  await appendFile(picture, 'x');
  await refused([page, picture], /^a\.png: picture 1\.1 MB, at most 1 MB\./);
  await refused([join(root, 'site')], /^img\/a\.png: picture 1\.1 MB, at most 1 MB\./);
});

test('scripts and stylesheets count for the page only, as files and embedded', async t => {
  const { root, put, refused, taken } = await setup(t);
  await put('site/index.html', '<script src="library.js"></script><link rel="stylesheet" href="site.css">');
  await put('site/site.css', 'h1 { color: red }');
  await put('site/library.js', 'x'.repeat(2 * MB));
  await taken([join(root, 'site')]);
  await taken([await put('embedded.html', `<script src="data:text/javascript;base64,${base64(2 * MB)}"></script>`)]);
  // A larger script beside it does not hide a picture that is too large.
  await refused([await put('both.html', `<script src="data:text/javascript;base64,${base64(2 * MB)}"></script><img src="data:image/png;base64,${base64(ASSET + 3)}">`)],
    /^both\.html, line 1: embedded picture 1\.1 MB/);
  await put('site/library.js', 'x'.repeat(2.5 * MB));
  await refused([join(root, 'site')], /^index\.html: 3\.4 MB with the files it loads, at most 3 MB\./);
});

test('a page may have 3 MB with the files it loads, and files it does not load are not counted', async t => {
  const { root, put, refused, taken } = await setup(t);
  await taken([await put('plain.html', 'x'.repeat(PAGE))]);
  await refused([await put('plain.html', 'x'.repeat(PAGE + 1))], /^plain\.html: 3\.1 MB, at most 3 MB\./);
  for (const name of ['a', 'b', 'c']) await put(`site/${name}.png`, Buffer.alloc(0.9 * MB, name));
  await put('site/index.html', '<img src="a.png"><img src="b.png">');
  await taken([join(root, 'site')]);
  await put('site/index.html', '<img src="a.png"><img src="b.png"><img src="c.png">');
  await refused([join(root, 'site')], /^index\.html: 3\.7 MB with the files it loads, at most 3 MB\./);
});

test('adding checks what is added only: a page that has grown since stays and is still shown', async t => {
  const { controller, put, refused, taken } = await setup(t);
  const first = await put('first.html', '<p>first</p>');
  await taken([first]);
  await appendFile(first, 'x'.repeat(5 * MB));
  await refused([await put('second.html', 'x'.repeat(PAGE + 1))], /^second\.html: 3\.1 MB/, true);
  const preview = await taken([await put('second.html', '<p>second</p>')], true);
  assert.deepEqual(preview.files.map(file => file.fileName), ['first.html', 'second.html']);
  const status = await controller.getPreviewStatus('s', preview.id, preview.files[0].id);
  assert.ok(status.ok && status.preview.state === 'ready');
  assert.ok(status.preview.totalBytes > 5 * MB);
});

test('data addresses are measured decoded, with and without base64, and end where the address ends', () => {
  const sizes = (text: string) => embeddedData(text).map(({ mime, bytes }) => [mime, bytes]);
  assert.deepEqual(sizes(`<img src="data:image/png;base64,${base64(300)}"> data:text/plain,hello world`), [['image/png', 300], ['text/plain', 5]]);
  assert.deepEqual(sizes(`url("data:image/svg+xml;utf8,<svg xmlns='x'/>") more`), [['image/svg+xml', 16]]);
  assert.deepEqual(sizes('url(data:font/woff2;charset=utf-8;base64,AAAA\n BBBB)CCCC'), [['font/woff2', 6]]);
  assert.deepEqual(sizes('data:,%41%42'), [['text/plain', 2]]);
  assert.deepEqual(sizes('the data: here; metadata:x'), []);
});

test('media that never plays is registered with one line about it, embedded or as a file', async t => {
  const { root, controller, put } = await setup(t);
  const video = `<video src="data:video/mp4;base64,${base64(300)}"></video>`;
  await put('site/index.html', `<h1>x</h1>\n${video}`);
  await put('site/demo.webm', 'x');
  await put('site/app.js', `const sound = "data:audio/mpeg;base64,${base64(300)}";`);
  const both = await controller.setPreview('s', [join(root, 'site')]);
  assert.ok(both.ok && both.session.preview);
  assert.equal(both.note, 'Previews do not play video or sound: demo.webm; index.html, line 2; app.js, line 1. Show a few pictures or a short animated WebP.');
  const added = await controller.addPreview('s', [await put('more.html', video)]);
  assert.ok(added.ok);
  assert.match(added.note ?? '', /^Previews do not play video or sound: more\.html, line 1\./);
  const quiet = await controller.setPreview('s', [await put('quiet.html', '<p>x</p>')]);
  assert.ok(quiet.ok && !('note' in quiet));
});

test('a page is refused too when it goes over what can be packed at all', async t => {
  const { root, put, refused } = await setup(t);
  const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  for (const name of names) await put(`site/${name}.png`, Buffer.alloc(0.95 * MB, name));
  await put('site/index.html', names.map(name => `<img src="${name}.png">`).join(''));
  await refused([join(root, 'site')], /^index\.html: too large with the files it loads, at most 3 MB\./);
});

test('a page that cannot be packed for another reason than its size is registered', async t => {
  const { root, put, taken } = await setup(t);
  await put('site/a.png', 'x');
  // So deep that reading the stylesheet fails.
  await put('site/index.html', `<style>${'@media x{'.repeat(100_000)}</style><img src="a.png">`);
  await taken([join(root, 'site')]);
});

test('with very many sounds only the lines of the named ones are worked out', async t => {
  const { controller, put } = await setup(t);
  const page = await put('many.html', '<audio src="data:audio/wav;base64,AAAA"></audio>\n'.repeat(30_000));
  const split = t.mock.method(String.prototype, 'split');
  const result = await controller.setPreview('s', [page]);
  assert.equal(split.mock.calls.filter(call => (call.arguments as unknown[])[0] === '\n').length, 3);
  assert.ok(result.ok);
  assert.match(result.note ?? '', /many\.html, line 1; many\.html, line 2; many\.html, line 3 and 29997 more\./);
});
