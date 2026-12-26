/** Images pasted in the browser and stored on the bridge that owns the session. Shared with the UI. */
export const SESSION_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** A piece of an image is any row of whole units; only the last unit of the image may be shorter. */
export const SESSION_IMAGE_UNIT_BYTES = 8_192;
/**
 * Most image bytes per command, 12 units. A command that goes through a gateway bridge is base64 encoded three times (chunk, envelope for the
 * owner, envelope for the gateway): 98,304 bytes become about 233 KB, under every message limit on the way (262,144 bytes on a
 * workspace session, 300,000 on the hub, 450,000 for an envelope).
 */
export const SESSION_IMAGE_CHUNK_BYTES = 98_304;
export const SESSION_IMAGE_MAX_PER_PASTE = 10;

export type SessionImageType = 'png' | 'jpg' | 'gif' | 'webp';

export type SessionImageErrorCode = 'invalid' | 'unsupported_type' | 'too_large' | 'busy' | 'corrupt' | 'session_unavailable' | 'storage';

/** Every piece describes the whole file, so there is no begin or end message and any unit can be sent again. Computers before 0.30.139 take only pieces of SESSION_IMAGE_CHUNK_BYTES. */
export interface UploadSessionImagePayload {
  bridgeId: string;
  sessionId: string;
  uploadId: string;
  sha256: string;
  totalBytes: number;
  offset: number;
  dataBase64: string;
}

/** The person cancelled: the pieces are forgotten. Only for a computer that announces `unitBytes`. */
export interface CancelSessionImagePayload {
  bridgeId: string;
  sessionId: string;
  uploadId: string;
  cancel: true;
}

/** `received`: how many bytes of the image the computer has. Less than before means that it has forgotten the upload. */
export type UploadSessionImageResult = { state: 'partial'; received?: number } | { state: 'cancelled' } | { state: 'complete'; path: string };

/** Pastes finished uploads into their session on the bridge, for a browser that shows another session by now. */
export interface PasteSessionImagesPayload {
  bridgeId: string;
  sessionId: string;
  uploadIds: string[];
  /** Whether the program had bracketed paste on when the paste began. */
  bracketed: boolean;
}

/** Part of the `list_sessions` answer. A bridge that leaves it out cannot receive images. */
export interface BridgeClipboardInfo {
  images: true;
  /** Pieces may be any row of units of this size, and an upload can be cancelled. Left out before 0.30.139. */
  unitBytes?: number;
  /** Whether programs on this computer can read a clipboard there. Left out until the bridge knows. */
  host?: boolean;
}

/** The real type of a file, from its first bytes. Names and declared types are not used. */
export function sessionImageType(bytes: Uint8Array): SessionImageType | null {
  const at = (offset: number, ...expected: number[]) => expected.every((byte, index) => bytes[offset + index] === byte);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpg';
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'webp';
  return null;
}

/** The text to paste for stored images: paths separated by spaces, escaped like a terminal does for a dropped file. */
export function pastedImagePaths(paths: readonly string[]): string {
  return paths.map(path => {
    // eslint-disable-next-line no-control-regex
    if (!path || /[\x00-\x1f\x7f-\x9f]/.test(path)) throw new Error('Invalid image path');
    return path.replace(/[ !"#$&'()*;<>?[\\\]^`{|}~]/g, '\\$&');
  }).join(' ');
}
