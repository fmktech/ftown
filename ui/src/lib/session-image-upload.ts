import { v4 as uuidv4 } from "uuid";
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES, SESSION_IMAGE_MAX_PER_PASTE, sessionImageType, type PasteSessionImagesPayload,
  type SessionImageErrorCode, type CancelSessionImagePayload, type UploadSessionImagePayload, type UploadSessionImageResult } from "@ftown/protocol/session-images";
import type { Command, CommandResponse } from "@/types";
import { UploadPace } from "./upload-pace";

export type SendCommand = (command: Command, options?: { timeoutMs?: number }) => Promise<CommandResponse>;
export interface ImageTarget { bridgeId: string; sessionId: string }

/** Why images did not reach their session. `refused` carries its own sentence; the caller words the others with names. */
export type ImagePasteFailure = "refused" | "gone" | "denied" | "unreachable" | "uncertain" | "busy" | "failed" | "cancelled";
export class ImagePasteError extends Error {
  constructor(readonly reason: ImagePasteFailure, message: string = reason) { super(message); this.name = "ImagePasteError"; }
}

/** How long a piece may take, also on a connection that lives: requests and answers are thrown away on the way 120 s after they were made. */
export const PIECE_MS = 110_000;
/** Without any answer for this long the upload ends. The computer keeps the pieces for 60 s, so more than that finds out what it still has. */
export const NO_ANSWER_MS = 75_000;
/** The most under way at once: three pieces of the largest size. */
export const newUploadPace = () => new UploadPace(3 * SESSION_IMAGE_CHUNK_BYTES);

export interface UploadOptions {
  /** What the computer announced: pieces may be any row of units of this size, and it can be told to cancel. */
  unitBytes?: number;
  pace?: UploadPace;
  /** 0 to 1. `again`: the computer had forgotten the first pieces, all of them are sent once more. */
  onProgress?: (done: number, again: boolean) => void;
  signal?: AbortSignal;
  retryDelayMs?: number;
}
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
async function request<T>(send: SendCommand, type: "upload_session_image" | "paste_session_images", payload: UploadSessionImagePayload | CancelSessionImagePayload | PasteSessionImagesPayload, timeoutMs?: number): Promise<T> {
  let response: CommandResponse;
  try { response = await send({ type, requestId: uuidv4(), payload } as Command, timeoutMs === undefined ? undefined : { timeoutMs }); }
  catch { throw new ImagePasteError("unreachable"); }
  if (response.success) return response.data as T;
  const code = (response.data as { code?: unknown } | undefined)?.code;
  throw new ImagePasteError((typeof code === "string" && REASONS[code]) || "failed");
}

/**
 * Sends one image in pieces, only as much at once as the line carries. A piece without an answer is sent again only after its request has
 * failed, never behind a first copy that is still on its way; the computer ignores what it has already.
 */
export async function uploadImage(send: SendCommand, target: ImageTarget, bytes: Uint8Array, options: UploadOptions = {}): Promise<{ uploadId: string; path: string }> {
  const { unitBytes, pace = newUploadPace(), onProgress, signal, retryDelayMs = 1_000 } = options, unit = unitBytes ?? SESSION_IMAGE_CHUNK_BYTES;
  const uploadId = uuidv4();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const everything = () => [{ from: 0, to: bytes.length }];
  let todo = everything(), confirmed = 0, round = 0, answeredAt = Date.now(), path: string | undefined, failure: unknown, retryAt = 0, silentAt = 0;
  const underWay = new Set<Promise<void>>();
  const again = () => {
    if (round++) throw new ImagePasteError("failed");
    todo = everything(); confirmed = 0; onProgress?.(0, true);
  };
  const piece = async (from: number, to: number) => {
    const mine = round, before = confirmed, began = Date.now(), answered = pace.begin(to - from);
    try {
      const result = await request<UploadSessionImageResult>(send, "upload_session_image", { ...target, uploadId, sha256, totalBytes: bytes.length, offset: from, dataBase64: base64(bytes.subarray(from, to)) }, PIECE_MS);
      answered(true); answeredAt = Date.now(); silentAt = 0;
      if (result.state === "complete") { path = result.path; onProgress?.(1, round > 0); return; }
      if (mine !== round || result.state !== "partial") return;
      // Compared with the time when it was sent: answers can overtake each other.
      if (result.received !== undefined && result.received < before) { again(); return; }
      confirmed = result.received === undefined ? confirmed + to - from : Math.max(confirmed, result.received);
      onProgress?.(confirmed / bytes.length, round > 0);
    } catch (error) {
      answered(false);
      if (!(error instanceof ImagePasteError) || error.reason !== "unreachable") throw error;
      // The connection stood all the time: the line can have become too slow for a piece of this size. A smaller one gets one more chance.
      if (!silentAt && Date.now() - began >= PIECE_MS) silentAt = Date.now();
      // Pieces from before that moment say nothing new.
      if (began >= silentAt && Date.now() - Math.max(answeredAt, silentAt) >= NO_ANSWER_MS) throw error;
      if (mine === round) todo.unshift({ from, to });
      retryAt = Date.now() + Math.max(1, retryDelayMs); // never 0: the loop has to let timers run
    }
  };
  const cancelled = new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener("abort", () => resolve(), { once: true }); });
  while (path === undefined && failure === undefined && !signal?.aborted) {
    const wait = retryAt - Date.now();
    if (wait > 0) { await Promise.race([cancelled, new Promise(resolve => setTimeout(resolve, wait))]); continue; }
    const next = todo[0], size = next && Math.min(pace.next(unit, SESSION_IMAGE_CHUNK_BYTES), next.to - next.from);
    if (size) {
      const { from } = next; next.from += size; if (next.from >= next.to) todo.shift();
      const sent: Promise<void> = piece(from, from + size).catch(error => { failure ??= error; }).finally(() => underWay.delete(sent)); underWay.add(sent);
    } else if (next && !underWay.size) await Promise.race([cancelled, pace.room()]); // another upload to this computer fills the line
    else if (underWay.size) await Promise.race([cancelled, ...underWay]);
    // Every piece was taken but the image is not complete: the computer restarted and lost the first ones.
    else try { again(); } catch (error) { failure = error; }
  }
  if (path !== undefined) return { uploadId, path };
  if (!signal?.aborted) throw failure;
  // An older computer does not know it, and forgets the pieces after a minute.
  if (unitBytes) void request(send, "upload_session_image", { ...target, uploadId, cancel: true }).catch(() => undefined);
  throw new ImagePasteError("cancelled");
}

/** Has the bridge paste finished uploads into a session this browser does not show. Never repeated: it could paste twice. */
export async function pasteUploadedImages(send: SendCommand, target: ImageTarget, uploadIds: string[], bracketed: boolean): Promise<void> {
  try { await request(send, "paste_session_images", { ...target, uploadIds, bracketed }); }
  catch (error) { throw error instanceof ImagePasteError && error.reason === "unreachable" ? new ImagePasteError("uncertain") : error; }
}
