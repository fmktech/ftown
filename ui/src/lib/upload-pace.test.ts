import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UploadPace } from "./upload-pace";

const UNIT = 8192, LARGEST = 98_304, MOST = 3 * LARGEST;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** A line that carries `rate` bytes a second, 1.8 for each byte of an image, in order. The way back costs only time. */
class Line {
  free = 0; sent: { bytes: number; queue: number }[] = [];
  constructor(public rate: number, public way: number) {}
  send(bytes: number): Promise<void> {
    const now = Date.now(), start = Math.max(now, this.free); this.free = start + 1.8 * bytes / this.rate * 1000;
    this.sent.push({ bytes, queue: this.free - now });
    return new Promise(done => setTimeout(done, this.free - now + this.way));
  }
}
async function upload(pace: UploadPace, line: Line, total: number, unit = UNIT) {
  const began = Date.now(); let offset = 0; const under = new Set<Promise<void>>();
  while (offset < total) {
    const size = Math.min(pace.next(unit, LARGEST), total - offset);
    if (!size) { await pace.room(); continue; }
    const done = pace.begin(size); offset += size; const piece = line.send(size).then(() => { done(true); under.delete(piece); }); under.add(piece);
  }
  await Promise.all(under); return Date.now() - began;
}
const run = async <T>(work: Promise<T>) => { let result: T | undefined, over = false; void work.then(value => { result = value; over = true; }); while (!over) await vi.advanceTimersByTimeAsync(20); return result!; };
/** Three pieces of 96 KB at once, as before. */
async function before(line: Line, total: number) {
  const began = Date.now(); let offset = 0;
  await Promise.all(Array.from({ length: 3 }, async () => { while (offset < total) { const size = Math.min(LARGEST, total - offset); offset += size; await line.send(size); } }));
  return Date.now() - began;
}

it.each([[5, 100], [20, 100], [30, 200], [100, 50], [1000, 40], [10_000, 5], [10_000, 300], [10_000, 800], [20, 800], [1000, 1500]])("%i KB/s, %i ms there and back: little under way, and nearly as quick as the line", async (kb, way) => {
  const total = 2_000_000, line = new Line(kb * 1000, way), took = await run(upload(new UploadPace(MOST), line, total)), was = await run(before(new Line(kb * 1000, way), total));
  expect(took).toBeLessThanOrEqual(was * 1.1 + 4 * way + 100);
  // What waits on the line, so how late a letter comes.
  expect(Math.max(...line.sent.slice(3).map(piece => piece.queue))).toBeLessThanOrEqual(3000);
});

it("follows a line that becomes slow and quick again", async () => {
  const line = new Line(1_000_000, 50), work = upload(new UploadPace(MOST), line, 6_000_000);
  setTimeout(() => { line.rate = 20_000; }, 2000); setTimeout(() => { line.rate = 1_000_000; }, 40_000);
  const took = await run(work), slow = line.sent.filter(piece => piece.bytes === UNIT).length;
  expect(slow).toBeGreaterThan(20); expect(took).toBeLessThan(55_000); expect(line.sent.at(-3)!.bytes).toBe(LARGEST);
});

it("a second upload begins with what the first one found out, and two at once share it", async () => {
  const pace = new UploadPace(MOST), line = new Line(1_000_000, 300); await run(upload(pace, line, 2_000_000)); line.sent = []; const alone = await run(upload(pace, line, 1_000_000)); expect(line.sent[0].bytes).toBe(LARGEST);
  const slow = new Line(20_000, 100), both = new UploadPace(MOST); await run(Promise.all([upload(both, slow, 200_000), upload(both, slow, 200_000)])); expect(alone).toBeLessThan(3000);
  expect(Math.max(...slow.sent.slice(3).map(piece => piece.queue))).toBeLessThanOrEqual(3000);
});

it("takes less while something else fills the line", async () => {
  const pace = new UploadPace(MOST), line = new Line(100_000, 50), work = upload(pace, line, 1_000_000); setTimeout(() => { void line.send(200_000); }, 3000); await run(work);
  const during = line.sent.findIndex(piece => piece.bytes === 200_000); expect(line.sent.slice(during + 1, during + 6).reduce((sum, piece) => sum + piece.bytes, 0)).toBeLessThan(5 * LARGEST / 3);
});

it("an older computer gets whole pieces of 96 KB, one after another while the line is slow", async () => {
  const slow = new Line(20_000, 100); await run(upload(new UploadPace(MOST), slow, 600_000, LARGEST)); expect(Math.max(...slow.sent.map(piece => piece.queue))).toBeLessThan(9000);
  const quick = new Line(10_000_000, 5); await run(upload(new UploadPace(MOST), quick, 2_000_000, LARGEST)); expect(new Set(quick.sent.slice(0, -1).map(piece => piece.bytes))).toEqual(new Set([LARGEST]));
});

it("counts a piece out once, also when it is told twice how it ended", () => {
  const pace = new UploadPace(MOST), first = pace.begin(LARGEST); first(true); first(false); first(true);
  let under = 0, size: number; while ((size = pace.next(UNIT, LARGEST))) { pace.begin(size); under += size; } const fresh = new UploadPace(MOST); fresh.begin(LARGEST)(true); let same = 0; while ((size = fresh.next(UNIT, LARGEST))) { fresh.begin(size); same += size; } expect(under).toBe(same);
});

it("begins small again after a piece was not answered", () => {
  const pace = new UploadPace(MOST); for (let i = 0; i < 20; i++) { const size = pace.next(UNIT, LARGEST); pace.begin(size)(true); } expect(pace.next(UNIT, LARGEST)).toBe(LARGEST);
  pace.begin(LARGEST)(false); expect(pace.next(UNIT, LARGEST)).toBe(UNIT);
});
