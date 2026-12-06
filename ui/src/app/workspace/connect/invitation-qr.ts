import jsQR from 'jsqr';
import { parseWorkspacePairingLink } from '../../../../../bridge/src/workspace/pq/pairing-link';

export const invalidInvitation = 'Use a current device invitation for this FTown site.';

/** Returns the pairing fragment for a same-origin device invitation, or throws. */
export function invitationFragment(text: string, origin = location.origin): string {
  const url = new URL(text.trim());
  if (url.origin !== origin || url.pathname !== '/workspace/connect') throw new Error(invalidInvitation);
  parseWorkspacePairingLink(url.hash, origin);
  return url.hash;
}

export function decodeQr(image: ImageData): string | null {
  return jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
}

const maxSide = 1600;
export async function decodeQrFile(file: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return decodeQr(context.getImageData(0, 0, canvas.width, canvas.height));
  } finally { bitmap.close?.(); }
}
