// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import jsQR from 'jsqr';
import { PasteInvitation } from './PasteInvitation';
import { loadQrReader, type ReadQr } from './invitation-qr';

const dims = vi.hoisted(() => ({ width: 10, height: 10 }));
const decoded = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('jsqr', () => ({ default: vi.fn(() => decoded.value === null ? null : { data: decoded.value }) }));

vi.mock('./invitation-qr', async original => { const real = await original<typeof import('./invitation-qr')>(); return { ...real, loadQrReader: vi.fn(real.loadQrReader) }; });

const id = (c: string) => c.repeat(42) + 'A';
function invite(origin = window.location.origin) {
  return createWorkspacePairingLink({ version: 1, workspaceId: id('A'), namespace: id('B'), writerId: id('C'), writerKeyDigest: id('D'),
    inviteId: crypto.randomUUID(), secret: id('E'), expiresAt: Date.now() + 60_000, origin });
}

function fakeStream() {
  const track = { stop: vi.fn() };
  return { stream: { getTracks: () => [track] } as unknown as MediaStream, track };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
let getUserMedia: ReturnType<typeof vi.fn>;
let frames: FrameRequestCallback[];

// The page loads the reader late. Without this the first scan would wait for it too, on a busy machine longer than its limit.
beforeAll(async () => { await loadQrReader(); }, 60_000);
beforeEach(() => {
  decoded.value = null; frames = []; clock = 0; dims.width = 10; dims.height = 10; vi.mocked(jsQR).mockClear(); vi.mocked(loadQrReader).mockClear();
  getUserMedia = vi.fn();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 10, height: 10, close: vi.fn() })));
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
  Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { configurable: true, get: () => 4 });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => dims.width });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => dims.height });
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    drawImage: vi.fn(), getImageData: (_x: number, _y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(4), width, height }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

let clock = 0;
const runFrame = (step = 200) => act(() => { clock += step; const callback = frames.shift(); callback?.(clock); });

it('opens a valid same-origin invitation from the camera and stops the camera', async () => {
  const { stream, track } = fakeStream();
  getUserMedia.mockResolvedValue(stream);
  const open = vi.fn();
  render(<PasteInvitation open={open} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  await waitFor(() => expect(frames).toHaveLength(1));
  expect(getUserMedia).toHaveBeenCalledWith({ audio: false, video: { facingMode: { ideal: 'environment' } } });
  const video = screen.getByLabelText('Camera preview') as HTMLVideoElement;
  expect(video.hasAttribute('playsinline')).toBe(true);
  expect(video.muted).toBe(true);
  runFrame();
  expect(open).not.toHaveBeenCalled();
  const link = invite();
  decoded.value = link;
  runFrame();
  expect(open).toHaveBeenCalledWith(new URL(link).hash);
  expect(track.stop).toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Scan QR code' })).toBeTruthy();
});

it('rejects a foreign-origin QR code and keeps scanning', async () => {
  const { stream, track } = fakeStream();
  getUserMedia.mockResolvedValue(stream);
  const open = vi.fn();
  render(<PasteInvitation open={open} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  await waitFor(() => expect(frames).toHaveLength(1));
  decoded.value = invite().replace(window.location.origin, 'https://evil.example');
  runFrame();
  expect(open).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toMatch(/not valid here/);
  expect(track.stop).not.toHaveBeenCalled();
  expect(frames).toHaveLength(1);
});

it('stops tracks on cancel and on unmount', async () => {
  const first = fakeStream();
  getUserMedia.mockResolvedValue(first.stream);
  const view = render(<PasteInvitation open={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  await screen.findByRole('button', { name: 'Cancel scan' });
  await waitFor(() => expect(frames).toHaveLength(1));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' }));
  expect(first.track.stop).toHaveBeenCalled();
  const second = fakeStream();
  getUserMedia.mockResolvedValue(second.stream);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  await waitFor(() => expect(frames.length).toBeGreaterThan(0));
  view.unmount();
  expect(second.track.stop).toHaveBeenCalled();
});

it('stops a camera that starts only after the scan was cancelled', async () => {
  const pending = deferred<MediaStream>();
  getUserMedia.mockReturnValue(pending.promise);
  render(<PasteInvitation open={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  expect(screen.getByRole('status').textContent).toMatch(/Starting camera/);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' }));
  const { stream, track } = fakeStream();
  await act(async () => { pending.resolve(stream); await pending.promise; });
  expect(track.stop).toHaveBeenCalled();
  expect(frames).toHaveLength(0);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('times out a camera that never starts and stops it if it arrives later', async () => {
  vi.useFakeTimers();
  try {
    const pending = deferred<MediaStream>();
    getUserMedia.mockReturnValue(pending.promise);
    render(<PasteInvitation open={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByRole('alert').textContent).toMatch(/did not start/);
    const { stream, track } = fakeStream();
    await act(async () => { pending.resolve(stream); await pending.promise; });
    expect(track.stop).toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('explains permission denial and offers the image fallback', async () => {
  getUserMedia.mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
  render(<PasteInvitation open={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/Camera access was denied/);
  expect(screen.getByRole('button', { name: 'Scan QR code' })).toBeTruthy();
  expect(screen.getByLabelText('Choose QR image')).toBeTruthy();
});

it('falls back when the camera API is unavailable (e.g. insecure context)', () => {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
  render(<PasteInvitation open={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  expect(screen.getByRole('alert').textContent).toMatch(/Choose a photo/);
});

it('opens a valid invitation from a local image', async () => {
  const link = invite();
  decoded.value = link;
  const open = vi.fn();
  render(<PasteInvitation open={open} />);
  const input = screen.getByLabelText('Choose QR image') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['x'], 'qr.png', { type: 'image/png' })] } });
  await waitFor(() => expect(open).toHaveBeenCalledWith(new URL(link).hash));
  expect(getUserMedia).not.toHaveBeenCalled();
});

it('reports images without a QR code or with an invalid invitation', async () => {
  const open = vi.fn();
  render(<PasteInvitation open={open} />);
  const input = screen.getByLabelText('Choose QR image') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
  expect((await screen.findByRole('alert')).textContent).toMatch(/No QR code/);
  decoded.value = 'https://example.com/not-an-invite';
  fireEvent.change(input, { target: { files: [new File(['x'], 'b.png', { type: 'image/png' })] } });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/current device invitation/));
  expect(open).not.toHaveBeenCalled();
});

it('still accepts a pasted invitation link', () => {
  const link = invite();
  const open = vi.fn();
  render(<PasteInvitation open={open} />);
  fireEvent.change(screen.getByLabelText('Private invitation link'), { target: { value: link } });
  fireEvent.click(screen.getByRole('button', { name: 'Open invitation' }));
  expect(open).toHaveBeenCalledWith(new URL(link).hash);
});

async function startScanning() {
  const camera = fakeStream();
  getUserMedia.mockResolvedValue(camera.stream);
  render(<PasteInvitation open={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  await waitFor(() => expect(frames).toHaveLength(1));
  return camera;
}

it('throttles camera decoding to about six frames per second', async () => {
  await startScanning();
  runFrame(200);
  for (let i = 0; i < 9; i++) runFrame(16);
  expect(jsQR).toHaveBeenCalledTimes(1);
  runFrame(16);
  expect(jsQR).toHaveBeenCalledTimes(2);
});

it('caps decode dimensions and only resizes the canvas when the stream size changes', async () => {
  dims.width = 1920; dims.height = 1080;
  const widthSetter = vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set');
  await startScanning();
  runFrame(); runFrame(); runFrame();
  expect(vi.mocked(jsQR).mock.calls[0].slice(1, 3)).toEqual([720, 405]);
  expect(widthSetter).toHaveBeenCalledTimes(1);
  widthSetter.mockRestore();
});

it('stops the camera when video playback never starts', async () => {
  vi.useFakeTimers();
  try {
    const { stream, track } = fakeStream();
    getUserMedia.mockResolvedValue(stream);
    HTMLMediaElement.prototype.play = vi.fn(() => new Promise<void>(() => {}));
    render(<PasteInvitation open={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByRole('alert').textContent).toMatch(/did not start/);
    expect(track.stop).toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('stops the camera when no canvas context is available', async () => {
  const { stream, track } = fakeStream();
  getUserMedia.mockResolvedValue(stream);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  render(<PasteInvitation open={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/cannot read the camera/);
  expect(track.stop).toHaveBeenCalled();
});

it('ignores a file result that finishes after unmount or a newer choice', async () => {
  const slow = deferred<ImageBitmap>();
  const bitmaps = vi.mocked(createImageBitmap);
  bitmaps.mockReturnValueOnce(slow.promise);
  decoded.value = invite();
  const open = vi.fn();
  const view = render(<PasteInvitation open={open} />);
  const input = screen.getByLabelText('Choose QR image') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(['x'], 'slow.png', { type: 'image/png' })] } });
  await waitFor(() => expect(bitmaps).toHaveBeenCalledTimes(1));
  decoded.value = null;
  fireEvent.change(input, { target: { files: [new File(['x'], 'fast.png', { type: 'image/png' })] } });
  expect((await screen.findByRole('alert')).textContent).toMatch(/No QR code/);
  decoded.value = invite();
  await act(async () => { slow.resolve({ width: 10, height: 10, close: vi.fn() } as unknown as ImageBitmap); await slow.promise; });
  expect(open).not.toHaveBeenCalled();

  const late = deferred<ImageBitmap>();
  bitmaps.mockReturnValueOnce(late.promise);
  fireEvent.change(input, { target: { files: [new File(['x'], 'late.png', { type: 'image/png' })] } });
  view.unmount();
  await act(async () => { late.resolve({ width: 10, height: 10, close: vi.fn() } as unknown as ImageBitmap); await late.promise; });
  expect(open).not.toHaveBeenCalled();
});

it('ignores a file result when a camera scan starts meanwhile', async () => {
  const slow = deferred<ImageBitmap>();
  vi.mocked(createImageBitmap).mockReturnValueOnce(slow.promise);
  getUserMedia.mockReturnValue(new Promise(() => {}));
  decoded.value = invite();
  const open = vi.fn();
  render(<PasteInvitation open={open} />);
  fireEvent.change(screen.getByLabelText('Choose QR image'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
  fireEvent.click(screen.getByRole('button', { name: 'Scan QR code' }));
  await act(async () => { slow.resolve({ width: 10, height: 10, close: vi.fn() } as unknown as ImageBitmap); await slow.promise; });
  expect(open).not.toHaveBeenCalled();
});

const picture = (name = 'qr.png') => fireEvent.change(screen.getByLabelText('Choose QR image'), { target: { files: [new File(['x'], name, { type: 'image/png' })] } });
const scanButton = () => screen.getByRole('button', { name: 'Scan QR code' });
/** The reader's file is on its way until the test lets it come or fail. */
function slowReader() { const file = deferred<ReadQr>(); vi.mocked(loadQrReader).mockReturnValueOnce(file.promise); return file; }
const settle = (act_: () => void) => act(async () => { act_(); await Promise.resolve(); });

it('asks for the reader with the tap and says that it loads once the camera is there', async () => {
  const camera = deferred<MediaStream>(), reader = slowReader(), { stream, track } = fakeStream(); getUserMedia.mockReturnValue(camera.promise);
  const open = vi.fn(); render(<PasteInvitation open={open} />); fireEvent.click(scanButton());
  expect(loadQrReader).toHaveBeenCalled(); expect(screen.getByRole('status').textContent).toBe('Starting camera…');
  await settle(() => camera.resolve(stream));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Loading the QR reader…')); expect(frames).toHaveLength(0);
  const link = invite(); await settle(() => reader.resolve(() => link)); await waitFor(() => expect(frames).toHaveLength(1)); expect(screen.queryByRole('status')).toBeNull();
  runFrame(); expect(open).toHaveBeenCalledWith(new URL(link).hash); expect(track.stop).toHaveBeenCalled();
});
it('has no time limit for the reader on a slow line', async () => {
  vi.useFakeTimers();
  try {
    const reader = slowReader(), { stream, track } = fakeStream(); getUserMedia.mockResolvedValue(stream);
    render(<PasteInvitation open={vi.fn()} />); fireEvent.click(scanButton());
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByRole('status').textContent).toBe('Loading the QR reader…'); expect(screen.queryByRole('alert')).toBeNull(); expect(track.stop).not.toHaveBeenCalled();
    await act(async () => { reader.resolve(() => null); await vi.advanceTimersByTimeAsync(0); }); expect(screen.queryByRole('status')).toBeNull(); expect(screen.getByRole('button', { name: 'Cancel scan' })).toBeTruthy();
  } finally { vi.useRealTimers(); }
});
it('switches the camera off when the reader does not come, and the next tap asks again', async () => {
  const reader = slowReader(), first = fakeStream(); getUserMedia.mockResolvedValue(first.stream);
  render(<PasteInvitation open={vi.fn()} />); fireEvent.click(scanButton());
  await screen.findByText('Loading the QR reader…'); await settle(() => reader.reject(new Error('ChunkLoadError')));
  expect((await screen.findByRole('alert')).textContent).toBe('The QR reader did not arrive. Check the connection and try again, or load the page again.');
  expect(first.track.stop).toHaveBeenCalled(); expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  getUserMedia.mockResolvedValue(fakeStream().stream); fireEvent.click(scanButton());
  await waitFor(() => expect(frames).toHaveLength(1)); expect(screen.queryByRole('alert')).toBeNull();
});
it('keeps the camera\'s own message when both are missing', async () => {
  const reader = slowReader(); getUserMedia.mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
  render(<PasteInvitation open={vi.fn()} />); fireEvent.click(scanButton());
  expect((await screen.findByRole('alert')).textContent).toMatch(/Camera access was denied/);
  await settle(() => reader.reject(new Error('ChunkLoadError'))); expect(screen.getByRole('alert').textContent).toMatch(/Camera access was denied/);
});
it.each(['comes', 'fails'])('does nothing when the scan was cancelled before the reader %s', async how => {
  const reader = slowReader(), { stream, track } = fakeStream(); getUserMedia.mockResolvedValue(stream);
  const open = vi.fn(); render(<PasteInvitation open={open} />); fireEvent.click(scanButton());
  await screen.findByText('Loading the QR reader…'); fireEvent.click(screen.getByRole('button', { name: 'Cancel scan' })); expect(track.stop).toHaveBeenCalled();
  await settle(() => how === 'comes' ? reader.resolve(() => invite()) : reader.reject(new Error('ChunkLoadError')));
  expect(frames).toHaveLength(0); expect(open).not.toHaveBeenCalled(); expect(screen.queryByRole('alert')).toBeNull(); expect(screen.queryByRole('status')).toBeNull();
});
it('does nothing when the page was left before the reader comes', async () => {
  const reader = slowReader(), open = vi.fn(), view = render(<PasteInvitation open={open} />); picture(); expect(screen.getByRole('status').textContent).toBe('Loading the QR reader…');
  view.unmount(); await settle(() => reader.resolve(() => invite())); expect(createImageBitmap).not.toHaveBeenCalled(); expect(open).not.toHaveBeenCalled();
});
it('reads only the newer picture when both waited for the reader', async () => {
  const reader = deferred<ReadQr>(); vi.mocked(loadQrReader).mockReturnValueOnce(reader.promise).mockReturnValueOnce(reader.promise);
  const link = invite(), open = vi.fn(); render(<PasteInvitation open={open} />); picture('old.png'); picture('new.png');
  await settle(() => reader.resolve(() => link)); await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  expect(vi.mocked(createImageBitmap).mock.calls.map(([file]) => (file as File).name)).toEqual(['new.png']); expect(screen.queryByRole('status')).toBeNull();
});
it('keeps the picture when the reader did not come, and reads it with "Try again"', async () => {
  const reader = slowReader(), link = invite(), open = vi.fn(); decoded.value = link; render(<PasteInvitation open={open} />); picture('kept.png');
  await settle(() => reader.reject(new Error('ChunkLoadError')));
  expect(screen.queryByRole('status')).toBeNull(); expect(screen.getByRole('alert').textContent).toMatch(/^The QR reader did not arrive/); expect(createImageBitmap).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await waitFor(() => expect(open).toHaveBeenCalledWith(new URL(link).hash));
  expect((vi.mocked(createImageBitmap).mock.calls[0][0] as File).name).toBe('kept.png'); expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull(); expect(screen.queryByRole('alert')).toBeNull();
});
it('forgets a kept picture when the camera is used instead', async () => {
  const reader = slowReader(); getUserMedia.mockReturnValue(new Promise(() => {})); render(<PasteInvitation open={vi.fn()} />); picture();
  await settle(() => reader.reject(new Error('ChunkLoadError'))); expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  fireEvent.click(scanButton()); expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});
it('does not blame the reader for a picture that cannot be read', async () => {
  vi.mocked(createImageBitmap).mockRejectedValueOnce(new Error('broken')); render(<PasteInvitation open={vi.fn()} />); picture();
  expect((await screen.findByRole('alert')).textContent).toBe('That image could not be read. Try another photo.'); expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});
