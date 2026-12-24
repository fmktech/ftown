// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_MAX_BYTES, type UploadSessionImagePayload } from "@ftown/protocol/session-images";
import type { Command, CommandResponse } from "@/types";
import { ImagePasteError, readImages, uploadImage } from "./session-image-upload";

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
    expect((await uploadImage(owner.send, target, png(50), 0)).path).toBe("/data/image-1.png");
    expect(owner.calls).toHaveLength(3);
  });
  it.each(["epoch_changed", "expired"])("goes on after the bridge restarted (%s) and lost the first chunks", async code => {
    const bytes = png(SESSION_IMAGE_CHUNK_BYTES * 5); let restarted = false;
    const owner = bridge(({ offset }) => {
      if (offset !== SESSION_IMAGE_CHUNK_BYTES * 3 || restarted) return undefined;
      restarted = true; owner.forget(); return fail(code);
    });
    expect((await uploadImage(owner.send, target, bytes, 0)).path).toBe("/data/image-1.png");
    expect(owner.bytes().equals(Buffer.from(bytes))).toBe(true);
  });
  it.each([["session_unavailable", "gone"], ["permission_denied", "denied"], ["no_data_connection", "unreachable"], ["busy", "busy"], ["storage", "failed"]])("reports %s as %s", async (code, reason) => {
    const owner = bridge(() => fail(code));
    await expect(uploadImage(owner.send, target, png(50), 0)).rejects.toMatchObject({ reason });
    await expect(uploadImage(owner.send, target, png(50), 0)).rejects.toBeInstanceOf(ImagePasteError);
  });
});
