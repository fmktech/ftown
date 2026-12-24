/** Bytes of a frame before its payload: 16-byte stream id, then the kind. */
export const FRAME_HEADER = 17;

/** FIFO whose head operations are O(1) amortised: no Array.shift(). */
export class Fifo<T> {
  private items: (T | undefined)[] = [];
  private head = 0;
  get length(): number { return this.items.length - this.head; }
  push(value: T): void { this.items.push(value); }
  peek(): T | undefined { return this.items[this.head]; }
  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const value = this.items[this.head];
    this.items[this.head++] = undefined;
    if (this.head === this.items.length) this.clear();
    else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return value;
  }
  clear(): void { this.items = []; this.head = 0; }
}

/** Bytes and frames of one direction not yet covered by cumulative CREDIT. */
export class Window {
  private readonly ends = new Fifo<number>();
  private total = 0;
  private covered = 0;
  constructor(private readonly maxBytes: number, private readonly maxFrames: number) {}
  get bytes(): number { return this.total - this.covered; }
  get frames(): number { return this.ends.length; }
  get credited(): number { return this.covered; }
  fits(size: number): boolean {
    return this.bytes + size <= this.maxBytes && this.frames < this.maxFrames;
  }
  add(size: number): void {
    this.total += size;
    this.ends.push(this.total);
  }
  /** Retires every frame the cumulative CREDIT now covers; false if n exceeds the uncredited bytes. */
  credit(n: number): boolean {
    if (n <= 0 || n > this.bytes) return false;
    this.covered += n;
    for (let end = this.ends.peek(); end !== undefined && end <= this.covered; end = this.ends.peek()) this.ends.shift();
    return true;
  }
}

export function encodeFrame(id: string, kind: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.from([kind]), payload]);
}

export function frameId(frame: Buffer): string {
  const s = frame.subarray(0, 16).toString('hex');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
