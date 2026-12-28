// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/lib/workspace-offline', () => ({ saveLoadedFiles: saved }));
let missing = false, asked = 0;
/** A new page: nothing is loaded yet. */
async function page() {
  vi.resetModules();
  vi.doMock('jsqr', () => { asked++; if (missing) throw new Error('ChunkLoadError'); return { default: (data: unknown) => data ? { data: 'text' } : null }; });
  return import('./invitation-qr');
}
beforeEach(() => { missing = false; asked = 0; saved.mockClear(); });
afterEach(() => { vi.doUnmock('jsqr'); });
const image = { data: new Uint8ClampedArray(4), width: 1, height: 1 } as ImageData;

it('asks for the reader once for all, and hands its file to the saved page', async () => {
  const { loadQrReader } = await page();
  expect(asked).toBe(0);
  const [read, same] = await Promise.all([loadQrReader(), loadQrReader()]);
  expect(read(image)).toBe('text'); expect(same).toBe(read); expect(asked).toBe(1); expect(saved).toHaveBeenCalledTimes(1);
});
it('asks again after the file was missing once', async () => {
  const { loadQrReader } = await page();
  missing = true; await expect(loadQrReader()).rejects.toThrow(); expect(saved).not.toHaveBeenCalled();
  missing = false; expect((await loadQrReader())(image)).toBe('text');
});
it('reads a link without the reader', async () => {
  const { invitationFragment } = await page();
  expect(() => invitationFragment('https://other.example/workspace/connect#x', 'https://ftown.example')).toThrow(); expect(asked).toBe(0);
});

it('loads quietly only when the line is quiet, and asks again while it is busy', async () => {
  const { loadQrReaderLater } = await page(), answers = ['busy', 'busy', 'quiet'] as const; let n = 0;
  const seen: number[] = [], quiet = vi.fn(async () => { seen.push(asked); return answers[n++]; });
  await loadQrReaderLater(quiet, new AbortController().signal);
  expect(quiet).toHaveBeenCalledTimes(3); expect(seen).toEqual([0, 0, 0]);
  await vi.waitFor(() => expect(asked).toBe(1));
});
it('asks no more once the connection is thrown away', async () => {
  const { loadQrReaderLater } = await page(), quiet = vi.fn(async () => 'ended' as const);
  await loadQrReaderLater(quiet, new AbortController().signal);
  expect(quiet).toHaveBeenCalledTimes(1); expect(asked).toBe(0);
});
it('loads nothing for a page that has gone meanwhile', async () => {
  const { loadQrReaderLater } = await page(), gone = new AbortController();
  await loadQrReaderLater(async () => { gone.abort(); return 'quiet'; }, gone.signal);
  await new Promise(resolve => setTimeout(resolve)); expect(asked).toBe(0);
});
it('says nothing when the quiet load fails, and the next tap asks again', async () => {
  const { loadQrReader, loadQrReaderLater } = await page(); missing = true;
  await loadQrReaderLater(async () => 'quiet', new AbortController().signal);
  await vi.waitFor(() => expect(asked).toBe(1));
  missing = false; expect(await loadQrReader()).toBeTypeOf('function');
});
