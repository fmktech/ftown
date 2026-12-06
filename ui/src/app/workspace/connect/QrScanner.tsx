'use client';
import { useEffect, useRef, useState } from 'react';
import { decodeQr, decodeQrFile, invalidInvitation, invitationFragment } from './invitation-qr';

type State = 'idle' | 'starting' | 'scanning';
const startTimeoutMs = 15_000;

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
    setState('idle');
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const media = navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
      // A late stream (after cancel or timeout) must still have its tracks stopped.
      media.then(late => { if (id !== session.current) stop(late); }, () => {});
      const acquired = await Promise.race([media, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), startTimeoutMs);
      })]);
      if (id !== session.current) { stop(acquired); return; }
      stream.current = acquired;
      const element = video.current;
      if (!element) { cancel(); return; }
      element.srcObject = acquired;
      await element.play();
      if (id !== session.current) return;
      setState('scanning');
      scan(id);
    } catch (reason) {
      if (id !== session.current) return;
      cancel();
      setError(cameraError(reason));
    } finally { clearTimeout(timer); }
  }

  function scan(id: number) {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let lastRejected = '';
    const tick = () => {
      if (id !== session.current) return;
      const element = video.current;
      if (context && element && element.readyState >= 2 && element.videoWidth > 0) {
        canvas.width = element.videoWidth; canvas.height = element.videoHeight;
        context.drawImage(element, 0, 0);
        const text = decodeQr(context.getImageData(0, 0, canvas.width, canvas.height));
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
    if (!file) return;
    cancel(); setError('');
    try {
      const text = await decodeQrFile(file);
      if (!text) { setError('No QR code was found in that image.'); return; }
      accept(text, false);
    } catch { setError('That image could not be read. Try another photo.'); }
  }

  const active = state !== 'idle';
  return <div className="space-y-2">
    <div className={active ? 'relative overflow-hidden rounded border border-[var(--border-muted)] bg-black' : 'hidden'}>
      <video ref={video} aria-label="Camera preview" playsInline muted autoPlay className="block aspect-square w-full object-cover" />
      {state === 'starting' && <p role="status" className="absolute inset-0 grid place-items-center text-sm text-white">Starting camera…</p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {active
        ? <button type="button" className="btn-ghost min-h-11" onClick={cancel}>Cancel scan</button>
        : <button type="button" className="btn-ghost min-h-11" onClick={() => void start()}>Scan QR code</button>}
      <label className="btn-ghost inline-flex min-h-11 cursor-pointer items-center">Choose QR image
        <input type="file" accept="image/*" className="sr-only" onChange={event => void chooseFile(event.currentTarget)} /></label>
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}
