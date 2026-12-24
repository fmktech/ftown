import { v4 as uuidv4 } from "uuid";
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES, SESSION_IMAGE_MAX_PER_PASTE, sessionImageType, type PasteSessionImagesPayload,
  type SessionImageErrorCode, type UploadSessionImagePayload, type UploadSessionImageResult } from "@ftown/protocol/session-images";
import type { Command, CommandResponse } from "@/types";

export type SendCommand = (command: Command) => Promise<CommandResponse>;
export interface ImageTarget { bridgeId: string; sessionId: string }

/** Why images did not reach their session. `refused` carries its own sentence; the caller words the others with names. */
export type ImagePasteFailure = "refused" | "gone" | "denied" | "unreachable" | "uncertain" | "busy" | "failed";
export class ImagePasteError extends Error {
  constructor(readonly reason: ImagePasteFailure, message: string = reason) { super(message); this.name = "ImagePasteError"; }
}

/** Chunks on their way at once: enough to fill a slow link, few enough to leave room for other commands. */
const PARALLEL_CHUNKS = 3;
const ATTEMPTS = 3;
const REASONS: Partial<Record<string, ImagePasteFailure>> = {
  session_unavailable: "gone", permission_denied: "denied", approval_required: "denied", busy: "busy",
  no_data_connection: "unreachable", outcome_unknown: "unreachable",
  // The bridge restarted, or the command waited too long on the way.
  epoch_changed: "unreachable", expired: "unreachable",
} satisfies Partial<Record<SessionImageErrorCode | "permission_denied" | "approval_required" | "no_data_connection" | "outcome_unknown" | "epoch_changed" | "expired", ImagePasteFailure>>;

/** Reads the files, or throws one sentence for the person when any of them cannot be pasted. */
export async function readImages(files: readonly File[]): Promise<Uint8Array[]> {
  const refuse = (message: string) => new ImagePasteError("refused", message);
  if (files.length > SESSION_IMAGE_MAX_PER_PASTE) throw refuse(`You can paste at most ${SESSION_IMAGE_MAX_PER_PASTE} images at once.`);
  if (files.some(file => file.size > SESSION_IMAGE_MAX_BYTES)) throw refuse("Images can be up to 10 MB.");
  const images = await Promise.all(files.map(async file => new Uint8Array(await file.arrayBuffer())))
    .catch(() => { throw refuse("The browser could not read this file."); });
  if (images.some(bytes => !sessionImageType(bytes))) throw refuse("Only PNG, JPEG, GIF and WebP images can be pasted.");
  return images;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

/** One command, with its failure as an ImagePasteError. A send that throws (offline, timed out) counts as unreachable. */
async function request<T>(send: SendCommand, type: "upload_session_image" | "paste_session_images", payload: UploadSessionImagePayload | PasteSessionImagesPayload): Promise<T> {
  let response: CommandResponse;
  try { response = await send({ type, requestId: uuidv4(), payload }); }
  catch { throw new ImagePasteError("unreachable"); }
  if (response.success) return response.data as T;
  const code = (response.data as { code?: unknown } | undefined)?.code;
  throw new ImagePasteError((typeof code === "string" && REASONS[code]) || "failed");
}

/** Sends one image in chunks. The bridge accepts a repeated chunk, so an uncertain delivery is simply sent again. */
export async function uploadImage(send: SendCommand, target: ImageTarget, bytes: Uint8Array, retryDelayMs = 1_000): Promise<{ uploadId: string; path: string }> {
  const uploadId = uuidv4();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  let next = 0; let stopped = false; let path: string | undefined;
  const sendChunk = async (offset: number) => {
    const payload = { ...target, uploadId, sha256, totalBytes: bytes.length, offset, dataBase64: base64(bytes.subarray(offset, offset + SESSION_IMAGE_CHUNK_BYTES)) };
    for (let attempt = 1; ; attempt++) {
      try { return await request<UploadSessionImageResult>(send, "upload_session_image", payload); }
      catch (error) {
        if (stopped || attempt === ATTEMPTS || !(error instanceof ImagePasteError) || error.reason !== "unreachable") throw error;
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
      }
    }
  };
  const worker = async () => {
    while (!stopped && next < bytes.length) {
      const offset = next; next += SESSION_IMAGE_CHUNK_BYTES;
      try {
        const result = await sendChunk(offset);
        if (result.state === "complete") path = result.path;
      } catch (error) { stopped = true; throw error; }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_CHUNKS }, worker));
  if (path === undefined) {
    // Every chunk was accepted but the file is not complete: the bridge restarted and lost the first ones. Send them all once more.
    next = 0;
    await Promise.all(Array.from({ length: PARALLEL_CHUNKS }, worker));
  }
  if (path === undefined) throw new ImagePasteError("failed");
  return { uploadId, path };
}

/** Has the bridge paste finished uploads into a session this browser does not show. Never repeated: it could paste twice. */
export async function pasteUploadedImages(send: SendCommand, target: ImageTarget, uploadIds: string[], bracketed: boolean): Promise<void> {
  try { await request(send, "paste_session_images", { ...target, uploadIds, bracketed }); }
  catch (error) { throw error instanceof ImagePasteError && error.reason === "unreachable" ? new ImagePasteError("uncertain") : error; }
}
