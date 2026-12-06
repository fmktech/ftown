// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';
import { PasteInvitation } from './PasteInvitation';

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
  decoded.value = null; frames = [];
  getUserMedia = vi.fn();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 10, height: 10, close: vi.fn() })));
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
  Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { configurable: true, get: () => 4 });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 10 });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 10 });
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(400), width: 10, height: 10 }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const runFrame = () => act(() => { const callback = frames.shift(); callback?.(0); });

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
