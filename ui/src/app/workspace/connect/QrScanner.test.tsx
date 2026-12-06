// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import jsQR from 'jsqr';
import { PasteInvitation } from './PasteInvitation';

const dims = vi.hoisted(() => ({ width: 10, height: 10 }));
const decoded = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('jsqr', () => ({ default: vi.fn(() => decoded.value === null ? null : { data: decoded.value }) }));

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

beforeEach(() => {
  decoded.value = null; frames = []; clock = 0; dims.width = 10; dims.height = 10; vi.mocked(jsQR).mockClear();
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
