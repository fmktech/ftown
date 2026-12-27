import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SESSION_IMAGE_CHUNK_BYTES, SESSION_IMAGE_UNIT_BYTES, SESSION_IMAGE_MAX_BYTES, sessionImageType, type SessionImageErrorCode, type SessionImageType,
  type UploadSessionImagePayload, type UploadSessionImageResult } from './protocol/session-images.js';
import type { SessionStore } from './session-store.js';

const IMAGES_DIR = 'pasted-images';
const SWEEP_EVERY_MS = 60 * 60_000;
/** How long a finished upload answers a repeated chunk and can still be pasted. */
const FINISHED_MS = 10 * 60_000;
/** A piece of a cancelled upload can still be on its way over another connection for this long. */
const CANCELLED_MS = 2 * 60_000;
const MAX_CANCELLED = 256;
const UPLOAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** An image this new may still be waiting to be read by its program, so no size limit deletes it. */
const RECENT_MS = 60 * 60_000;

export interface SessionImageLimits {
  /** Uploads in progress. They are held in memory, at most SESSION_IMAGE_MAX_BYTES each. */
  sessionUploads: number;
  bridgeUploads: number;
  /** An upload without a new chunk for this long is dropped. */
  idleMs: number;
  /** Stored files per session. The oldest are deleted to make room, but none from the last hour. */
  sessionBytes: number;
  /** Stored files of all sessions on this bridge, with the same rule. */
  computerBytes: number;
  maxAgeMs: number;
}

const LIMITS: SessionImageLimits = { sessionUploads: 3, bridgeUploads: 8, idleMs: 60_000, sessionBytes: 100 * 1024 * 1024, computerBytes: 1024 * 1024 * 1024, maxAgeMs: 7 * 24 * 60 * 60_000 };

const MESSAGES: Record<SessionImageErrorCode, string> = {
  invalid: 'Invalid image upload.',
  unsupported_type: 'Only PNG, JPEG, GIF and WebP images can be pasted.',
  too_large: 'Images can be up to 10 MB.',
  busy: 'Too many images are being sent. Try again in a moment.',
  corrupt: 'The image was damaged on the way. Paste it again.',
  session_unavailable: 'The session is unavailable or not running.',
  storage: 'The image could not be saved on this computer.',
};

export class SessionImageError extends Error {
  constructor(readonly code: SessionImageErrorCode) { super(MESSAGES[code]); this.name = 'SessionImageError'; }
}

interface StoredImage { path: string; size: number; mtimeMs: number }

interface Upload {
  sessionId: string;
  sha256: string;
  totalBytes: number;
  received: number;
  /** By offset. */
  units: Map<number, Buffer>;
  idle: NodeJS.Timeout;
  /** Set once every byte is here; repeated chunks wait for the same answer. */
  finishing?: Promise<string>;
  finishedAt?: number;
  path?: string;
}

function parse(input: Omit<UploadSessionImagePayload, 'bridgeId'>): Buffer {
  const { sessionId, uploadId, sha256, totalBytes, offset, dataBase64 } = input;
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)
    || typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId)
    || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)
    || !Number.isSafeInteger(totalBytes) || totalBytes < 1) throw new SessionImageError('invalid');
  if (totalBytes > SESSION_IMAGE_MAX_BYTES) throw new SessionImageError('too_large');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= totalBytes || offset % SESSION_IMAGE_UNIT_BYTES !== 0
    || typeof dataBase64 !== 'string' || dataBase64.length > Math.ceil(SESSION_IMAGE_CHUNK_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) throw new SessionImageError('invalid');
  const bytes = Buffer.from(dataBase64, 'base64'), size = bytes.length;
  if (!size || dataBase64.length !== Math.ceil(size / 3) * 4 || offset + size > totalBytes || (size % SESSION_IMAGE_UNIT_BYTES !== 0 && offset + size !== totalBytes)) throw new SessionImageError('invalid');
  return bytes;
}

/** Receives pasted images in chunks and keeps them in the owning session's private folder, which goes with the session. */
export class SessionImages {
  private readonly uploads = new Map<string, Upload>();
  /** Cancelled uploads and when. */
  private readonly cancelled = new Map<string, number>();
  private readonly limits: SessionImageLimits;
  private readonly now: () => number;
  private sweptAt = -Infinity;
  private cleaning: Promise<void> = Promise.resolve();
  private cleanupWaits = false;

  constructor(private readonly store: Pick<SessionStore, 'sessionDir' | 'inSessionDir' | 'sessionIds'>,
    options: { limits?: Partial<SessionImageLimits>; now?: () => number } = {}) {
    this.limits = { ...LIMITS, ...options.limits };
    this.now = options.now ?? Date.now;
  }

  async upload(input: Omit<UploadSessionImagePayload, 'bridgeId'>): Promise<UploadSessionImageResult> {
    const bytes = parse(input);
    const upload = this.claim(input);
    if (!upload.finishing) {
      if (input.offset === 0 && !sessionImageType(bytes)) { this.drop(input.uploadId); throw new SessionImageError('unsupported_type'); }
      upload.idle.refresh();
      for (let from = 0; from < bytes.length; from += SESSION_IMAGE_UNIT_BYTES) {
        if (upload.units.has(input.offset + from)) continue;
        // A copy: a view would keep the whole piece in memory, also when most of it was there already.
        const unit = Buffer.from(bytes.subarray(from, from + SESSION_IMAGE_UNIT_BYTES));
        upload.units.set(input.offset + from, unit); upload.received += unit.length;
      }
      if (upload.received < upload.totalBytes) return { state: 'partial', received: upload.received };
      clearTimeout(upload.idle);
      upload.finishing = this.finish(upload);
      // A failed upload is forgotten, so the same image can be sent again.
      upload.finishing.catch(() => this.drop(input.uploadId));
    }
    return { state: 'complete', path: await upload.finishing };
  }

  /** Forgets the pieces of an upload, unless it is being stored already. No error for an unknown one. */
  cancel({ sessionId, uploadId }: { sessionId: string; uploadId: string }): void {
    if (typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId)) throw new SessionImageError('invalid');
    const upload = this.uploads.get(uploadId);
    if (upload && (upload.sessionId !== sessionId || upload.finishing)) return;
    this.drop(uploadId);
    this.cancelled.delete(uploadId); this.cancelled.set(uploadId, this.now());
    if (this.cancelled.size > MAX_CANCELLED) this.cancelled.delete(this.cancelled.keys().next().value!);
  }

  /** The files of finished uploads, or null when one of them is not a finished upload of this session. */
  finished(sessionId: string, uploadIds: readonly string[]): string[] | null {
    const paths = uploadIds.map(id => { const upload = this.uploads.get(id); return upload?.sessionId === sessionId ? upload.path : undefined; });
    return paths.every((path): path is string => path !== undefined) ? paths : null;
  }

  /** Deletes files past their age, and the oldest above the limit of the computer. Does nothing when the last pass was less than an hour ago. */
  async sweep(): Promise<void> {
    const now = this.now();
    if (now - this.sweptAt < SWEEP_EVERY_MS) return;
    this.sweptAt = now;
    this.cleanUp();
    await this.cleaning;
  }

  /** Settles when the cleanup that is running or waiting now has ended. */
  cleaned(): Promise<void> { return this.cleaning; }

  /** Runs in the background, one at a time: with many sessions it takes seconds. A cleanup that has not begun covers later pastes too. */
  private cleanUp(): void {
    if (this.cleanupWaits) return;
    this.cleanupWaits = true;
    this.cleaning = this.cleaning.then(() => { this.cleanupWaits = false; return this.makeRoom(this.now()); })
      .catch(error => { console.error('[Bridge] Could not delete old pasted images:', (error as NodeJS.ErrnoException).code ?? 'unknown'); });
  }

  private async makeRoom(now: number): Promise<void> {
    const kept: StoredImage[] = [];
    for (const sessionId of await this.store.sessionIds()) {
      for (const file of await this.files(join(this.store.sessionDir(sessionId), IMAGES_DIR))) {
        if (now - file.mtimeMs > this.limits.maxAgeMs) await rm(file.path, { force: true });
        else kept.push(file);
      }
    }
    let total = kept.reduce((sum, file) => sum + file.size, 0);
    for (const file of kept.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.limits.computerBytes || now - file.mtimeMs <= RECENT_MS) break;
      await rm(file.path, { force: true });
      total -= file.size;
    }
  }

  close(): void { for (const id of [...this.uploads.keys()]) this.drop(id); }

  private drop(uploadId: string): void {
    const upload = this.uploads.get(uploadId);
    if (upload) { clearTimeout(upload.idle); this.uploads.delete(uploadId); }
  }

  private claim({ sessionId, uploadId, sha256, totalBytes }: Omit<UploadSessionImagePayload, 'bridgeId'>): Upload {
    const known = this.uploads.get(uploadId);
    if (known) {
      if (known.sessionId !== sessionId || known.sha256 !== sha256 || known.totalBytes !== totalBytes) throw new SessionImageError('invalid');
      return known;
    }
    if (this.now() - (this.cancelled.get(uploadId) ?? -Infinity) <= CANCELLED_MS) throw new SessionImageError('invalid');
    for (const [id, upload] of this.uploads) if (upload.finishedAt !== undefined && this.now() - upload.finishedAt > FINISHED_MS) this.drop(id);
    const active = [...this.uploads.values()].filter(upload => upload.finishedAt === undefined);
    if (active.length >= this.limits.bridgeUploads
      || active.filter(upload => upload.sessionId === sessionId).length >= this.limits.sessionUploads) throw new SessionImageError('busy');
    const idle = setTimeout(() => this.drop(uploadId), this.limits.idleMs);
    idle.unref();
    const upload: Upload = { sessionId, sha256, totalBytes, received: 0, units: new Map(), idle };
    this.uploads.set(uploadId, upload);
    return upload;
  }

  private async finish(upload: Upload): Promise<string> {
    const bytes = Buffer.concat([...upload.units].sort(([a], [b]) => a - b).map(([, unit]) => unit));
    upload.units.clear();
    if (createHash('sha256').update(bytes).digest('hex') !== upload.sha256) throw new SessionImageError('corrupt');
    const type = sessionImageType(bytes);
    if (!type) throw new SessionImageError('unsupported_type');
    let path: string | null;
    try { path = await this.store.inSessionDir(upload.sessionId, dir => this.save(join(dir, IMAGES_DIR), type, bytes)); }
    catch (error) {
      console.error('[Bridge] Could not save a pasted image:', (error as NodeJS.ErrnoException).code ?? 'unknown');
      throw new SessionImageError('storage');
    }
    if (path === null) throw new SessionImageError('session_unavailable');
    upload.path = path; upload.finishedAt = this.now();
    this.cleanUp();
    return path;
  }

  private async save(dir: string, type: SessionImageType, bytes: Buffer): Promise<string> {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(dir)).isDirectory()) throw new Error('Not a folder');
    await chmod(dir, 0o700);
    const files = (await this.files(dir)).sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = files.reduce((sum, file) => sum + file.size, bytes.length);
    for (const file of files) {
      if (total <= this.limits.sessionBytes || this.now() - file.mtimeMs <= RECENT_MS) break;
      await rm(file.path, { force: true });
      total -= file.size;
    }
    const path = join(dir, `image-${randomBytes(8).toString('hex')}.${type}`);
    try { await writeFile(path, bytes, { mode: 0o600, flag: 'wx' }); }
    catch (error) { await rm(path, { force: true }).catch(() => {}); throw error; }
    return path;
  }

  private async files(dir: string): Promise<StoredImage[]> {
    let names: string[];
    try {
      // A link would lead to files that are not ours.
      if (!(await lstat(dir)).isDirectory()) return [];
      names = await readdir(dir);
    } catch { return []; }
    const found = await Promise.all(names.filter(name => name.startsWith('image-')).map(async name => {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      return info?.isFile() ? { path, size: info.size, mtimeMs: info.mtimeMs } : null;
    }));
    return found.filter(file => file !== null);
  }
}
