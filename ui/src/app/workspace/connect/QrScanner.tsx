'use client';
import { useEffect, useRef, useState } from 'react';
import { decodeQrFile, invalidInvitation, invitationFragment, loadQrReader, type ReadQr } from './invitation-qr';

type State = 'idle' | 'starting' | 'loading' | 'scanning';
const noReader = 'The QR reader did not arrive. Check the connection and try again, or load the page again.';
const startTimeoutMs = 15_000;
const maxDecodeSide = 720;
const decodeIntervalMs = 160; // ~6 decodes per second

function stop(stream: MediaStream | null) { stream?.getTracks().forEach(track => track.stop()); }

function cameraError(error: unknown): string {
  const name = (error as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Camera access was denied. Allow camera access in your browser settings, or choose a photo of the QR code.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found. Choose a photo of the QR code instead.';
  if (name === 'NotReadableError') return 'The camera is in use by another app. Close it and try again, or choose a photo.';
  if (name === 'TimeoutError') return 'The camera did not start. Try again, or choose a photo of the QR code.';
  return 'The camera could not start. Choose a photo of the QR code instead.';
}

/** Camera QR scanner with a local image fallback. Decoding happens on-device. */
export function QrScanner({ open }: { open: (fragment: string) => void }) {
  const [state, setState] = useState<State>('idle');
  const [error, setError] = useState('');
  /** A chosen picture waits for the reader. */
  const [reading, setReading] = useState(false);
  /** A chosen picture that the reader did not come for. */
  const [kept, setKept] = useState<File | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const session = useRef(0);
  const frame = useRef<number | null>(null);

  function cancel() {
    session.current += 1;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    stop(stream.current); stream.current = null;
    if (video.current) video.current.srcObject = null;
    setState('idle'); setReading(false); setKept(null);
  }
  useEffect(() => () => cancel(), []); // eslint-disable-line react-hooks/exhaustive-deps

  function accept(text: string | null, fromCamera: boolean): boolean {
    if (!text) return false;
    try { const fragment = invitationFragment(text); cancel(); setError(''); open(fragment); return true; }
    catch { setError(fromCamera ? `That QR code is not valid here. ${invalidInvitation}` : invalidInvitation); return false; }
  }

  async function start() {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('This browser cannot use the camera here. Choose a photo of the QR code instead.');
      return;
    }
    cancel();
    const id = ++session.current;
    setState('starting');
    // Together with the camera's question, and without a limit: on a slow line it may take longer than the camera.
    const reader = loadQrReader().catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One deadline covers both camera permission/startup and video playback.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), startTimeoutMs);
    });
    try {
      const media = navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
      // A late stream (after cancel or timeout) must still have its tracks stopped.
      media.then(late => { if (id !== session.current) stop(late); }, () => {});
      const acquired = await Promise.race([media, deadline]);
      if (id !== session.current) { stop(acquired); return; }
      stream.current = acquired;
      const element = video.current;
      if (!element) { cancel(); return; }
      element.srcObject = acquired;
      await Promise.race([element.play(), deadline]);
      if (id !== session.current) return;
      setState('loading');
      const read = await reader;
      if (id !== session.current) return;
      if (!read) { cancel(); setError(noReader); return; }
      setState('scanning');
      scan(id, read);
    } catch (reason) {
      if (id !== session.current) return;
      cancel();
      setError(cameraError(reason));
    } finally { clearTimeout(timer); }
  }

  function scan(id: number, read: ReadQr) {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) { cancel(); setError('This browser cannot read the camera. Choose a photo of the QR code instead.'); return; }
    let lastRejected = '';
    let lastDecode = -Infinity;
    const tick = (now: number) => {
      if (id !== session.current) return;
      const element = video.current;
      if (now - lastDecode >= decodeIntervalMs && element && element.readyState >= 2 && element.videoWidth > 0) {
        lastDecode = now;
        const scale = Math.min(1, maxDecodeSide / Math.max(element.videoWidth, element.videoHeight));
        const width = Math.max(1, Math.round(element.videoWidth * scale));
        const height = Math.max(1, Math.round(element.videoHeight * scale));
        // Resizing clears and reallocates the canvas, so only do it when the stream size changes.
        if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
        context.drawImage(element, 0, 0, width, height);
        const text = read(context.getImageData(0, 0, width, height));
        if (text && text !== lastRejected) {
          if (accept(text, true)) return;
          lastRejected = text;
        }
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }

  async function chooseFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (file) await readPicture(file);
  }

  async function readPicture(file: File) {
    cancel(); setError('');
    // cancel() bumped the session; a newer scan, file, or unmount bumps it again.
    const id = session.current;
    setReading(true);
    const read = await loadQrReader().catch(() => null);
    if (id !== session.current) return;
    setReading(false);
    if (!read) { setKept(file); setError(noReader); return; }
    try {
      const text = await decodeQrFile(file, read);
      if (id !== session.current) return;
      if (!text) { setError('No QR code was found in that image.'); return; }
      accept(text, false);
    } catch { if (id === session.current) setError('That image could not be read. Try another photo.'); }
  }

  const active = state !== 'idle';
  return <div className="space-y-2">
    <div className={active ? 'relative overflow-hidden rounded border border-[var(--border-muted)] bg-black' : 'hidden'}>
      <video ref={video} aria-label="Camera preview" playsInline muted autoPlay className="block aspect-square w-full object-cover" />
      {state === 'starting' && <p role="status" className="absolute inset-0 grid place-items-center text-sm text-white">Starting camera…</p>}
      {state === 'loading' && <p role="status" className="absolute inset-0 grid place-items-center text-sm text-white">Loading the QR reader…</p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {active
        ? <button type="button" className="btn-ghost min-h-11" onClick={cancel}>Cancel scan</button>
        : <button type="button" className="btn-ghost min-h-11" onClick={() => void start()}>Scan QR code</button>}
      <label className="btn-ghost inline-flex min-h-11 cursor-pointer items-center">Choose QR image
        <input type="file" accept="image/*" className="sr-only" onChange={event => void chooseFile(event.currentTarget)} /></label>
    </div>
    {reading && <p role="status">Loading the QR reader…</p>}
    {error && <p role="alert">{error}</p>}
    {kept && <button type="button" className="btn-ghost min-h-11" onClick={() => void readPicture(kept)}>Try again</button>}
  </div>;
}
