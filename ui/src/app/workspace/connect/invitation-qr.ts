import type { QuietEnd } from '@/lib/pq/workspace-terminal-transport';
import { saveLoadedFiles } from '@/lib/workspace-offline';
import { parseWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';

export const invalidInvitation = 'Use a current device invitation for this FTown site.';

/** Returns the pairing fragment for a same-origin device invitation, or throws. */
export function invitationFragment(text: string, origin = location.origin): string {
  const url = new URL(text.trim());
  if (url.origin !== origin || url.pathname !== '/workspace/connect') throw new Error(invalidInvitation);
  parseWorkspacePairingLink(url.hash, origin);
  return url.hash;
}

/** Reads the text of a QR code in a picture. */
export type ReadQr = (image: ImageData) => string | null;
let loading: Promise<ReadQr> | undefined;
/** The reader is large and rarely needed, so it is not part of the first page. Asked for once; after a failure the next call asks again. */
export function loadQrReader(): Promise<ReadQr> {
  loading ??= import('jsqr').then(({ default: jsQR }) => {
    void saveLoadedFiles().catch(() => {}); // Without it no code can be read offline; a pasted link still works.
    return image => jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
  }, error => { loading = undefined; throw error; });
  return loading;
}
/** So that a later scan does not wait, and works offline. Never while a terminal waits for the line. */
export async function loadQrReaderLater(quiet: (signal: AbortSignal) => Promise<QuietEnd>, signal: AbortSignal): Promise<void> {
  let end: QuietEnd;
  do end = await quiet(signal); while (end === 'busy' && !signal.aborted);
  if (end === 'quiet' && !signal.aborted) loadQrReader().catch(() => {});
}

const maxSide = 1600;
export async function decodeQrFile(file: Blob, read: ReadQr): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return read(context.getImageData(0, 0, canvas.width, canvas.height));
  } finally { bitmap.close?.(); }
}
