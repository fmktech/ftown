// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES, SESSION_IMAGE_UNIT_BYTES, type UploadSessionImagePayload } from "@ftown/protocol/session-images";
import type { Command, CommandResponse } from "@/types";
import { SessionImages } from "../../../bridge/src/session-images";
import { ImagePasteError, NO_ANSWER_MS, PIECE_MS, readImages, uploadImage } from "./session-image-upload";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (size: number) => { const bytes = new Uint8Array(size); bytes.set(PNG); for (let i = 8; i < size; i++) bytes[i] = (i * 31) & 0xff; return bytes; };
const target = { bridgeId: "b1", sessionId: "s1" };
const fail = (code: string): CommandResponse => ({ requestId: "r", success: false, error: "raw", data: { code } });

function bridge(answer?: (payload: UploadSessionImagePayload, call: number) => CommandResponse | Error | undefined) {
  const chunks = new Map<number, Buffer>(); const calls: UploadSessionImagePayload[] = [];
  const send = async (command: Command): Promise<CommandResponse> => {
    const payload = command.payload as unknown as UploadSessionImagePayload; calls.push(payload);
    const special = answer?.(payload, calls.length);
    if (special instanceof Error) throw special;
    if (special) return special;
    chunks.set(payload.offset, Buffer.from(payload.dataBase64, "base64"));
    const received = [...chunks.values()].reduce((sum, chunk) => sum + chunk.length, 0);
    return { requestId: command.requestId, success: true, data: received === payload.totalBytes ? { state: "complete", path: "/data/image-1.png" } : { state: "partial" } };
  };
  return { send, calls, forget: () => chunks.clear(), bytes: () => Buffer.concat([...chunks].sort(([a], [b]) => a - b).map(([, chunk]) => chunk)) };
}

describe("readImages", () => {
  it("accepts the four image types by content, whatever the name says", async () => {
    const bytes = png(20);
    expect(await readImages([new File([bytes], "x.txt", { type: "text/plain" })])).toEqual([bytes]);
  });
  it.each([
    ["another type", [new File(["%PDF-1.7"], "a.png", { type: "image/png" })], /Only PNG, JPEG, GIF and WebP/],
    ["one bad file among good ones", [new File([png(9)], "a.png"), new File(["x"], "b.txt")], /Only PNG, JPEG, GIF and WebP/],
    ["an empty file", [new File([], "a.png")], /Only PNG, JPEG, GIF and WebP/],
    ["a file over the limit", [new File([png(SESSION_IMAGE_MAX_BYTES + 1)], "a.png")], /up to 10 MB/],
    ["too many files", Array.from({ length: 11 }, () => new File([png(9)], "a.png")), /at most 10 images/],
  ])("refuses %s with one sentence", async (_name, files, message) => {
    await expect(readImages(files)).rejects.toThrow(message);
  });
});

describe("uploadImage", () => {
  it("sends the whole image in chunks with its size and hash", async () => {
    const bytes = png(SESSION_IMAGE_CHUNK_BYTES * 4 + 7); const owner = bridge();
    const { path, uploadId } = await uploadImage(owner.send, target, bytes);
    expect(path).toBe("/data/image-1.png");
    expect(owner.bytes().equals(Buffer.from(bytes))).toBe(true);
    expect(owner.calls).toHaveLength(5);
    for (const call of owner.calls) expect(call).toMatchObject({ ...target, uploadId, totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  });
  it("sends a chunk again when its delivery is uncertain", async () => {
    const owner = bridge((_payload, call) => call === 1 ? fail("outcome_unknown") : call === 2 ? new Error("upload_session_image timed out") : undefined);
    expect((await uploadImage(owner.send, target, png(50), { retryDelayMs: 0 })).path).toBe("/data/image-1.png");
    expect(owner.calls).toHaveLength(3);
  });
  it.each(["epoch_changed", "expired"])("goes on after the bridge restarted (%s) and lost the first chunks", async code => {
    const bytes = png(SESSION_IMAGE_CHUNK_BYTES * 5); let restarted = false;
    const owner = bridge(({ offset }) => {
      if (offset !== SESSION_IMAGE_CHUNK_BYTES * 3 || restarted) return undefined;
      restarted = true; owner.forget(); return fail(code);
    });
    expect((await uploadImage(owner.send, target, bytes, { retryDelayMs: 0 })).path).toBe("/data/image-1.png");
    expect(owner.bytes().equals(Buffer.from(bytes))).toBe(true);
  });
  it.each([["session_unavailable", "gone"], ["permission_denied", "denied"], ["busy", "busy"], ["storage", "failed"]])("reports %s as %s", async (code, reason) => {
    const owner = bridge(() => fail(code)), upload = uploadImage(owner.send, target, png(50), { retryDelayMs: 0 });
    await expect(upload).rejects.toMatchObject({ reason }); await expect(upload).rejects.toBeInstanceOf(ImagePasteError); expect(owner.calls).toHaveLength(1);
  });
});

/** The computer's real part, over a line that carries `rate` bytes a second, and none while it is `gone`. */
describe("over a slow line", () => {
  let folder: string, images: SessionImages, storing = 0;
  beforeEach(async () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] }); folder = await mkdtemp(join(tmpdir(), "ftown-image-")); images = computer(); });
  afterEach(async () => { vi.useRealTimers(); await rm(folder, { recursive: true, force: true }); });
  const computer = () => new SessionImages({ sessionDir: () => folder, sessionIds: async () => [], inSessionDir: async (_id, work) => work(folder) });
  class Line {
    free = 0; gone = false; asked: Array<{ offset?: number; bytes: number; cancel?: boolean }> = []; dead: Array<() => void> = []; answers = 0;
    constructor(public rate: number, public way = 100, private knowsUnits = true) {}
    send = (command: Command, options?: { timeoutMs?: number }): Promise<CommandResponse> => new Promise((resolve, reject) => {
      const payload = command.payload as unknown as UploadSessionImagePayload & { cancel?: boolean }, bytes = payload.dataBase64?.length ?? 0;
      if (this.gone) { reject(new Error("offline")); return; }
      this.asked.push({ offset: payload.offset, bytes: Math.floor(bytes * 3 / 4), cancel: payload.cancel });
      const now = Date.now(); this.free = Math.max(now, this.free) + 1.35 * bytes / this.rate * 1000;
      const limit = setTimeout(() => reject(new Error("timed out")), options?.timeoutMs ?? 40_000), end = () => { clearTimeout(limit); reject(new Error("the connection ended")); }; this.dead.push(end);
      setTimeout(() => { void (async () => {
        let response: CommandResponse;
        storing++; // the real disk does not follow the false clock
        try { response = { requestId: command.requestId, success: true, data: payload.cancel ? (images.cancel(payload), { state: "cancelled" }) : await images.upload(payload) }; if (!this.knowsUnits) delete (response.data as { received?: number }).received; }
        catch (error) { response = { requestId: command.requestId, success: false, error: "x", data: { code: (error as { code?: string }).code ?? "failed" } }; }
        storing--;
        setTimeout(() => { if (!this.gone) { this.answers++; clearTimeout(limit); resolve(response); } }, this.way);
      })(); }, this.free - now);
    });
    cut() { this.gone = true; this.free = 0; for (const end of this.dead.splice(0)) end(); }
  }
  async function run<T>(work: Promise<T>): Promise<T> { let over = false; const end = work.then(() => { over = true; }, () => { over = true; }); while (!over) { if (!storing) await vi.advanceTimersByTimeAsync(20); await new Promise(resolve => setImmediate(resolve)); } await end; return work; }
  const stored = async (path: string, bytes: Uint8Array) => expect(Buffer.from(bytes).equals(await readFile(path))).toBe(true);

  it.each([[5, 100_000], [20, 500_000], [1000, 2_000_000]])("%i KB/s: arrives whole, nothing twice, and tells how far it is", async (kb, size) => {
    const line = new Line(kb * 1000), bytes = png(size), told: number[] = []; const { path } = await run(uploadImage(line.send, target, bytes, { unitBytes: SESSION_IMAGE_UNIT_BYTES, onProgress: done => told.push(done) }));
    await stored(path, bytes); expect(line.asked.reduce((sum, piece) => sum + piece.bytes, 0)).toBeLessThan(size + 3 * line.asked.length); expect(told.at(-1)).toBe(1); expect([...told].sort((a, b) => a - b)).toEqual(told);
  });
  it.each([5_000, 20_000, 45_000, 70_000])("goes on after a gap of %i ms, on a new connection", async gap => {
    const line = new Line(100_000), bytes = png(1_000_000), again: boolean[] = [], work = uploadImage(line.send, target, bytes, { unitBytes: SESSION_IMAGE_UNIT_BYTES, onProgress: (_done, more) => again.push(more) });
    setTimeout(() => line.cut(), 5000); setTimeout(() => { line.gone = false; }, 5000 + gap);
    const { path } = await run(work); await stored(path, bytes); expect(again.includes(true)).toBe(gap > 60_000);
  });
  it("ends with a sentence when the computer stays away", async () => {
    const line = new Line(100_000), work = uploadImage(line.send, target, png(1_000_000), { unitBytes: SESSION_IMAGE_UNIT_BYTES }); setTimeout(() => line.cut(), 3000); const began = Date.now();
    await expect(run(work)).rejects.toMatchObject({ reason: "unreachable" }); expect(Date.now() - began).toBeLessThan(NO_ANSWER_MS + 10_000);
  });
  it("begins once more when the computer has forgotten the upload, and only once", async () => {
    const line = new Line(100_000), bytes = png(1_000_000), work = uploadImage(line.send, target, bytes, { unitBytes: SESSION_IMAGE_UNIT_BYTES }); setTimeout(() => { images = computer(); }, 5000); await stored((await run(work)).path, bytes);
    const twice = uploadImage(line.send, target, png(1_000_000), { unitBytes: SESSION_IMAGE_UNIT_BYTES }); setTimeout(() => { images = computer(); }, 5000); setTimeout(() => { images = computer(); }, 12_000); await expect(run(twice)).rejects.toMatchObject({ reason: "failed" });
  });
  it("an older computer gets whole pieces of 96 KB", async () => {
    const line = new Line(100_000, 100, false), bytes = png(500_000); await stored((await run(uploadImage(line.send, target, bytes))).path, bytes); expect(line.asked.every(piece => piece.offset! % SESSION_IMAGE_CHUNK_BYTES === 0)).toBe(true); expect(line.asked).toHaveLength(6);
  });
  it("waits on for a piece on a line that has become very slow, without a second copy behind it", async () => {
    const line = new Line(1_000_000), bytes = png(800_000), work = uploadImage(line.send, target, bytes, { unitBytes: SESSION_IMAGE_UNIT_BYTES }); setTimeout(() => { line.free = Date.now() + 50_000; }, 300);
    await stored((await run(work)).path, bytes); const offsets = line.asked.map(piece => piece.offset); expect(new Set(offsets).size).toBe(offsets.length);
  });
  it("sends a piece again, and smaller, when it had no answer for 110 s on a living connection; the second time it ends", async () => {
    const line = new Line(1_000_000), bytes = png(800_000), work = uploadImage(line.send, target, bytes, { unitBytes: SESSION_IMAGE_UNIT_BYTES }); let before = 0;
    setTimeout(() => { line.free = Date.now() + 115_000; before = line.asked.length; }, 300);
    await stored((await run(work)).path, bytes); expect(line.asked[before + 1].bytes).toBeGreaterThanOrEqual(line.asked[before + 4].bytes);
    const dead = new Line(1_000_000), began = Date.now(), end = uploadImage(dead.send, target, png(800_000), { unitBytes: SESSION_IMAGE_UNIT_BYTES }); setTimeout(() => { dead.free = Date.now() + 900_000; }, 300);
    await expect(run(end)).rejects.toMatchObject({ reason: "unreachable" }); expect(Date.now() - began).toBeLessThan(2 * PIECE_MS + 5000);
  });
  it("Cancel stops at once, tells the computer, and three of them do not block the next", async () => {
    const line = new Line(20_000);
    for (let i = 0; i < 3; i++) { const stop = new AbortController(), work = uploadImage(line.send, target, png(500_000), { unitBytes: SESSION_IMAGE_UNIT_BYTES, signal: stop.signal }); setTimeout(() => stop.abort(), 4000); await expect(run(work)).rejects.toMatchObject({ reason: "cancelled" }); }
    expect(line.asked.filter(piece => piece.cancel)).toHaveLength(3); const bytes = png(50_000); await stored((await run(uploadImage(line.send, target, bytes, { unitBytes: SESSION_IMAGE_UNIT_BYTES }))).path, bytes);
  });
  it("Cancel tells an older computer nothing it does not know", async () => {
    const line = new Line(20_000), stop = new AbortController(), work = uploadImage(line.send, target, png(500_000), { signal: stop.signal }); setTimeout(() => stop.abort(), 4000);
    await expect(run(work)).rejects.toMatchObject({ reason: "cancelled" }); expect(line.asked.some(piece => piece.cancel)).toBe(false);
  });
});
