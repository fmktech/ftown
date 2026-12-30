import { constants, type BigIntStats } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PREVIEW_CHUNK_BYTES, PREVIEW_MAX_BYTES, PREVIEW_MAX_FILES } from './protocol/session-preview.js';
import { PREVIEW_MAX_ASSETS, PREVIEW_MAX_INPUTS, PREVIEW_MAX_CONCURRENT_READS, previewKindForPath } from './session-preview-source.js';
import type { PreviewUnavailableReason, SessionPreviewChunk, SessionPreviewDescriptor, SessionPreviewStatus } from './protocol/session-preview.js';
import type { SessionPreviewSource } from './session-preview-source.js';
import { renderPreviewAssets, previewAssetMime, PreviewAssetLimitError } from './preview-assets.js';
import { assetFileRefusal, embeddedDataRefusal, embeddedMedia, isMediaFile, pageRefusal, silentMediaNote, type MediaPlace } from './preview-limits.js';
import type { Session } from './types.js';

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const revisionPattern = /^[0-9a-f]{64}$/;
const safePath = (s: string) => s.length > 0 && Buffer.byteLength(s, 'utf8') <= 4096 && !s.includes('\0');
export const validPreviewId = (s: unknown): s is string => typeof s === 'string' && idPattern.test(s);
export const validFileId = (s: unknown): s is string => typeof s === 'string' && idPattern.test(s);
export const validRevision = (s: unknown): s is string => typeof s === 'string' && revisionPattern.test(s);

export class PreviewError extends Error {
  constructor(readonly reason: PreviewUnavailableReason, detail?: string) { super(detail ?? 'Preview unavailable'); }
}
function invalid(detail?: string): never { throw new PreviewError('invalid_file', detail); }
function tooLarge(refusal: string | null): void { if (refusal) throw new PreviewError('too_large', refusal); }
function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}
function validFileName(fileName: string): boolean {
  return fileName.length > 0 && Buffer.byteLength(fileName, 'utf8') <= 255 && !/[\u0000-\u001f\u007f-\u009f]/u.test(fileName);
}
async function validateRoot(workingDir: string | undefined, root: string): Promise<void> {
  if (!workingDir || !safePath(workingDir) || !safePath(root) || !isAbsolute(workingDir) || !isAbsolute(root)
    || resolve(root) !== root) invalid();
  const rootInfo = await lstat(workingDir);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(workingDir) !== root) invalid();
  const rootCanonical = await lstat(root);
  if (!rootCanonical.isDirectory() || rootCanonical.isSymbolicLink()) invalid();
}

async function validateEntry(root: string, filePath: string, directory = false): Promise<void> {
  if (!safePath(filePath) || !isAbsolute(filePath) || resolve(filePath) !== filePath
    || !contained(root, filePath)) invalid();
  const parts = relative(root, filePath).split(sep);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = resolve(current, parts[i]);
    const info = await lstat(current);
    if (info.isSymbolicLink() || (directory || i < parts.length - 1 ? !info.isDirectory() : !info.isFile())) invalid();
  }
  if (await realpath(filePath) !== filePath) invalid();
}

type SourceFile = SessionPreviewSource['files'][number];
type Bundle = NonNullable<SourceFile['bundle']>;
/** `note`: what the one who registers should know although it is registered. */
type PreparedPreview = { preview: SessionPreviewDescriptor; previewSource: SessionPreviewSource; note?: string };

const maxDirectoryEntries = 1024;

async function directoryEntries(root: string, bundleRoot: string) {
  const pages: string[] = [];
  const assets: string[] = [];
  const media: MediaPlace[] = [];
  const directories = [bundleRoot];
  let visited = 0;
  let assetBytes = 0;
  while (directories.length) {
    const dir = directories.pop()!;
    if (dir !== root) await validateEntry(root, dir, true);
    const entries = await opendir(dir);
    for await (const entry of entries) {
      if (++visited > maxDirectoryEntries) invalid(`Preview directory exceeds ${maxDirectoryEntries} entries`);
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = resolve(dir, entry.name);
      if (entry.isSymbolicLink()) invalid(`Preview directory contains a symlink: ${entry.name}`);
      if (entry.isDirectory()) { directories.push(path); continue; }
      const kind = previewKindForPath(entry.name);
      if (!kind && !previewAssetMime(entry.name)) {
        if (isMediaFile(entry.name)) media.push({ name: relative(bundleRoot, path).split(sep).join('/') });
        continue;
      }
      if (!validFileName(entry.name) || !entry.isFile()) invalid();
      await validateEntry(root, path);
      const size = (await lstat(path)).size;
      if (!kind) tooLarge(assetFileRefusal(relative(bundleRoot, path).split(sep).join('/'), previewAssetMime(entry.name)!, size));
      if (kind) {
        pages.push(path);
        if (pages.length > PREVIEW_MAX_FILES) invalid(`Preview file limit is ${PREVIEW_MAX_FILES} files`);
      } else {
        assets.push(relative(bundleRoot, path));
        if (assets.length > PREVIEW_MAX_ASSETS) invalid(`Preview directory exceeds ${PREVIEW_MAX_ASSETS} assets`);
        assetBytes += size;
        if (assetBytes > PREVIEW_MAX_BYTES) throw new PreviewError('too_large', 'Preview assets exceed 8 MiB');
      }
    }
  }
  if (!pages.length) invalid('Preview directory contains no HTML or Markdown pages');
  // A site's root index is the natural first page even if another name sorts first.
  const isIndex = (path: string) => /^index\.html?$/i.test(relative(bundleRoot, path));
  pages.sort((a, b) => Number(isIndex(b)) - Number(isIndex(a)) || (a < b ? -1 : a > b ? 1 : 0));
  return { pages, media, bundle: { root: bundleRoot, assets: assets.sort() } };
}

/** Larger pages are refused by the size of the file alone: naming what is embedded in them is not worth the memory. */
const maxCheckedPageBytes = 32 * 1024 * 1024;

/** Every page as it would be sent: each embedded asset and the whole within what may be registered. Returns where there is media that will not play. */
async function checkContents(root: string, preview: SessionPreviewDescriptor, source: SessionPreviewSource): Promise<MediaPlace[]> {
  const media: MediaPlace[] = [];
  const contents = new Map<string, Buffer>();
  const read = async (path: string) => {
    await validateEntry(root, path);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return await readBytes(handle, (await handle.stat()).size); } finally { await handle.close(); }
  };
  for (const [index, entry] of source.files.entries()) {
    const { fileName } = preview.files[index];
    const { size } = await lstat(entry.filePath);
    if (size > maxCheckedPageBytes) tooLarge(pageRefusal(fileName, size, false));
    const page = await read(entry.filePath);
    // Shown as "not valid UTF-8", which is not a question of size.
    const text = isUtf8(page) ? page.toString('utf8') : null;
    if (text !== null) { tooLarge(embeddedDataRefusal(fileName, text)); for (const place of embeddedMedia(fileName, text)) media.push(place); }
    tooLarge(pageRefusal(fileName, page.length, false));
    if (text === null || !entry.bundle?.assets.length) continue;
    const assets = new Map<string, { mime: string; bytes: Buffer }>();
    for (const asset of entry.bundle.assets) {
      const path = resolve(entry.bundle.root, asset);
      const name = asset.split(sep).join('/');
      const mime = previewAssetMime(name)!;
      let bytes = contents.get(path);
      if (!bytes) {
        contents.set(path, bytes = await read(path));
        if (/^text\/|svg/.test(mime)) {
          const content = bytes.toString('utf8');
          tooLarge(embeddedDataRefusal(name, content)); for (const place of embeddedMedia(name, content)) media.push(place);
        }
      }
      assets.set(name, { mime, bytes });
    }
    let packed: number | null;
    try { packed = Buffer.byteLength(renderPreviewAssets(text, relative(entry.bundle.root, entry.filePath).split(sep).join('/'), assets)); }
    catch (error) {
      // What cannot be packed at all is said when it is shown, as before.
      if (!(error instanceof PreviewAssetLimitError)) continue;
      packed = null;
    }
    tooLarge(pageRefusal(fileName, packed, true));
  }
  return media;
}

function reason(error: unknown): PreviewUnavailableReason {
  if (error instanceof PreviewError) return error.reason;
  if (error && typeof error === 'object' && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return 'missing';
  return 'unavailable';
}
function registration(session: Session, id: string): SessionPreviewSource | null {
  const source = session.previewSource;
  const descriptor = session.preview;
  if (!descriptor || !source || descriptor.id !== id || source.id !== id || source.version !== 2) return null;
  if (!Array.isArray(descriptor.files) || !Array.isArray(source.files)) return null;
  return source;
}
export async function preparePreview(session: Session, paths: unknown): Promise<PreparedPreview> {
  if (!Array.isArray(paths) || !paths.length || paths.length > PREVIEW_MAX_INPUTS || !session.workingDir) invalid();
  try {
    const root = await realpath(session.workingDir);
    await validateRoot(session.workingDir, root);
    const requestedRoot = resolve(session.workingDir);
    const id = randomUUID();
    const preview: SessionPreviewDescriptor = { id, files: [] };
    const previewSource: SessionPreviewSource = { version: 2, id, root, files: [] };
    const names = new Set<string>();
    function addPage(filePath: string, bundle?: Bundle) {
      const fileName = bundle ? relative(bundle.root, filePath).split(sep).join('/') : basename(filePath);
      const kind = previewKindForPath(fileName);
      const validName = bundle
        ? safePath(fileName) && !fileName.includes('\\') && fileName.split('/').every(validFileName)
        : validFileName(fileName);
      if (!kind || !validName) invalid();
      if (names.has(fileName)) invalid(`duplicate basename: ${fileName}`);
      names.add(fileName);
      const fileId = randomUUID();
      preview.files.push({ id: fileId, fileName, kind, ...(bundle && { bundled: true }) });
      previewSource.files.push({ id: fileId, filePath, ...(bundle && kind === 'html' && { bundle }) });
    }
    const pages: { filePath: string; bundle?: Bundle }[] = [];
    const assets = new Set<string>();
    const media: MediaPlace[] = [];
    let assetBytes = 0;
    for (const path of paths) {
      if (typeof path !== 'string' || !safePath(path) || !isAbsolute(path) || resolve(path) !== path
        || (path !== requestedRoot && !contained(requestedRoot, path))) invalid();
      const canonical = resolve(root, relative(requestedRoot, path));
      const info = await lstat(canonical);
      if (info.isDirectory()) {
        const directory = await directoryEntries(root, canonical);
        media.push(...directory.media);
        for (const filePath of directory.pages) pages.push({ filePath, bundle: directory.bundle });
      } else {
        await validateEntry(root, canonical);
        if (previewKindForPath(canonical)) {
          pages.push({ filePath: canonical });
        } else {
          if (!previewAssetMime(canonical)) invalid(`Unsupported preview file: ${basename(canonical)}`);
          tooLarge(assetFileRefusal(basename(canonical), previewAssetMime(canonical)!, info.size));
          if (assets.has(canonical)) invalid(`Duplicate preview asset: ${basename(canonical)}`);
          assets.add(canonical);
          assetBytes += info.size;
          if (assets.size > PREVIEW_MAX_ASSETS) invalid(`Preview exceeds ${PREVIEW_MAX_ASSETS} assets`);
          if (assetBytes > PREVIEW_MAX_BYTES) throw new PreviewError('too_large', 'Preview assets exceed 8 MiB');
        }
      }
      if (pages.length > PREVIEW_MAX_FILES) invalid(`Preview file limit is ${PREVIEW_MAX_FILES} files: ${pages.length} would be registered`);
    }

    let explicitBundle: Bundle | undefined;
    if (assets.size) {
      const explicit = pages.filter(page => !page.bundle).map(page => page.filePath);
      if (!explicit.some(page => previewKindForPath(page) === 'html')) invalid('List an HTML page alongside its assets');
      let common = dirname(explicit[0]);
      for (const path of [...explicit, ...assets]) {
        while (!contained(common, path)) common = dirname(common);
      }
      explicitBundle = { root: common, assets: [...assets].map(path => relative(common, path)).sort() };
    }
    for (const page of pages) addPage(page.filePath, page.bundle ?? explicitBundle);
    const note = silentMediaNote(media.concat(await checkContents(root, preview, previewSource)));
    return { preview, previewSource, ...(note && { note }) };
  } catch (error) {
    if (error instanceof PreviewError) throw error;
    throw new PreviewError(reason(error));
  }
}

type RevisionInfo = { revision: string; totalBytes: number; gzipBytes?: number };
type Snapshot = { bytes: Buffer; revision: string; compressed?: Buffer };
const gzipAsync = promisify(gzip);
const cacheByteLimit = 32 * 1024 * 1024;
const cacheEntryLimit = 16;
const cacheLifetimeMs = 60_000;
const revisionEntryLimit = 256;

/**
 * Two writes within one tick of the file system clock (up to 10 ms) leave the same times. Until a change is older than that with
 * room to spare, the same signature does not prove the same content, so nothing is kept or shared under it.
 */
const SETTLED_MS = 100;
const settled = (stat: BigIntStats, now: number) => Number(stat.ctimeNs / 1_000_000n) < now - SETTLED_MS;

function fileSignature(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function revisionInfo(snapshot: Snapshot | RevisionInfo): RevisionInfo {
  if ('totalBytes' in snapshot) return snapshot;
  return { revision: snapshot.revision, totalBytes: snapshot.bytes.length,
    ...(snapshot.compressed && { gzipBytes: snapshot.compressed.length }) };
}

async function readBytes(handle: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafeSlow(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (!bytesRead) throw new PreviewError('unavailable');
    offset += bytesRead;
  }
  return bytes;
}

async function snapshot(bytes: Buffer): Promise<Snapshot> {
  const revision = createHash('sha256').update(bytes).digest('hex');
  // The fixed gzip header and trailer alone cost 18 bytes.
  const compressed = bytes.length > 18 ? await gzipAsync(bytes, { level: 1 }) : undefined;
  return compressed && compressed.length < bytes.length ? { bytes, revision, compressed } : { bytes, revision };
}

/** File paths used for change detection come exclusively from the private registration. */
export function previewAssetPaths(source: SessionPreviewSource, entry: SourceFile): string[] {
  const bundle = entry.bundle;
  if (!bundle) return [];
  if ((bundle.root !== source.root && !contained(source.root, bundle.root))
    || !contained(bundle.root, entry.filePath) || !Array.isArray(bundle.assets) || bundle.assets.length > PREVIEW_MAX_ASSETS) invalid();
  return bundle.assets.map(name => {
    const path = resolve(bundle.root, name);
    if (relative(bundle.root, path) !== name || !contained(bundle.root, path) || !previewAssetMime(name)) invalid();
    return path;
  });
}

type AssetStat = { path: string; size: number; signature: string; settled: boolean } | { path: string; signature: null; settled: true };

async function assetStats(root: string, paths: string[]): Promise<AssetStat[]> {
  const now = Date.now();
  let total = 0;
  return Promise.all(paths.map(async path => {
    try {
      await validateEntry(root, path);
      const info = await lstat(path, { bigint: true });
      total += Number(info.size);
      if (total > PREVIEW_MAX_BYTES) throw new PreviewError('too_large');
      if (!info.isFile()) invalid();
      return { path, size: Number(info.size), signature: fileSignature(info), settled: settled(info, now) };
    } catch (error) {
      // A removed asset leaves a broken reference in its page. Other pages stay readable.
      if (reason(error) === 'missing') return { path, signature: null, settled: true };
      throw error;
    }
  }));
}

export class SessionPreviewReader {
  private active = 0;
  private readonly pending = new Map<string, Promise<Snapshot>>();
  private readonly cache = new Map<string, { snapshot: Snapshot; size: number; expiry: NodeJS.Timeout }>();
  // Keep only lengths and the digest for idle status polls after the payload buffers expire.
  private readonly revisions = new Map<string, RevisionInfo>();
  private cachedBytes = 0;
  protected openFile(path: string) { return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  protected initialStat(handle: FileHandle) { return handle.stat({ bigint: true }); }

  private evict(key: string): void {
    const cached = this.cache.get(key);
    if (cached) {
      clearTimeout(cached.expiry);
      this.cachedBytes -= cached.size;
      this.cache.delete(key);
    }
  }

  private remember(key: string, snapshot: Snapshot): void {
    if (!this.revisions.has(key) && this.revisions.size >= revisionEntryLimit) {
      this.revisions.delete(this.revisions.keys().next().value!);
    }
    this.revisions.set(key, revisionInfo(snapshot));
    if (this.cache.has(key)) return;
    const size = snapshot.bytes.buffer.byteLength + (snapshot.compressed?.buffer.byteLength ?? 0);
    if (size > cacheByteLimit) return;
    for (const oldest of this.cache.keys()) {
      if (this.cache.size < cacheEntryLimit && this.cachedBytes + size <= cacheByteLimit) break;
      this.evict(oldest);
    }
    const expiry = setTimeout(() => this.evict(key), cacheLifetimeMs).unref();
    this.cache.set(key, { snapshot, size, expiry });
    this.cachedBytes += size;
  }

  read(session: Session, source: SessionPreviewSource, fileId: string): Promise<Snapshot> {
    return this.load(session, source, fileId, 'content');
  }

  readStatus(session: Session, source: SessionPreviewSource, fileId: string): Promise<RevisionInfo> {
    return this.load(session, source, fileId, 'status');
  }

  private async render(handle: FileHandle, size: number, entry: SourceFile, assets: AssetStat[]): Promise<Snapshot> {
    const html = await readBytes(handle, size);
    if (!isUtf8(html)) throw new PreviewError('invalid_utf8');
    if (!entry.bundle || !assets.length) return snapshot(html);
    const contents = new Map<string, { mime: string; bytes: Buffer }>();
    for (const asset of assets) {
      if (asset.signature === null) continue;
      const file = await this.openFile(asset.path);
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || fileSignature(stat) !== asset.signature) throw new PreviewError('unavailable');
        const bytes = await readBytes(file, asset.size);
        const name = relative(entry.bundle.root, asset.path).split(sep).join('/');
        contents.set(name, { mime: previewAssetMime(name)!, bytes });
      } finally { await file.close(); }
    }
    const page = relative(entry.bundle.root, entry.filePath).split(sep).join('/');
    try {
      const rendered = renderPreviewAssets(html.toString('utf8'), page, contents);
      if (Buffer.byteLength(rendered) > PREVIEW_MAX_BYTES) throw new PreviewError('too_large');
      return snapshot(Buffer.from(rendered));
    } catch (error) {
      if (error instanceof PreviewAssetLimitError) throw new PreviewError('too_large');
      throw error;
    }
  }

  private load(session: Session, source: SessionPreviewSource, fileId: string, mode: 'content'): Promise<Snapshot>;
  private load(session: Session, source: SessionPreviewSource, fileId: string, mode: 'status'): Promise<RevisionInfo>;
  private async load(session: Session, source: SessionPreviewSource, fileId: string, mode: 'status' | 'content'): Promise<Snapshot | RevisionInfo> {
    if (this.active >= PREVIEW_MAX_CONCURRENT_READS) throw new PreviewError('unavailable');
    this.active++;
    try {
      const entry = source.files.find(file => file.id === fileId);
      if (!entry) throw new PreviewError('invalid_file');
      const filePath = entry.filePath;
      await validateRoot(session.workingDir, source.root);
      await validateEntry(source.root, filePath);
      const handle = await this.openFile(filePath);
      try {
        const now = Date.now();
        const before = await this.initialStat(handle);
        if (!before.isFile()) invalid();
        if (before.size > PREVIEW_MAX_BYTES) throw new PreviewError('too_large');
        const signature = fileSignature(before);
        const paths = previewAssetPaths(source, entry);
        const assets = await assetStats(source.root, paths);
        const key = JSON.stringify([session.id, source.id, fileId, filePath, signature, ...assets.map(asset => asset.signature)]);
        const reusable = settled(before, now) && assets.every(asset => asset.settled);
        const cached = !reusable ? undefined : (mode === 'status' ? this.revisions.get(key) : undefined) ?? this.cache.get(key)?.snapshot;
        let work = cached || !reusable ? undefined : this.pending.get(key);
        if (!cached && !work) {
          work = this.render(handle, Number(before.size), entry, assets);
          if (reusable) this.pending.set(key, work);
        }
        try {
          const loaded = cached ? undefined : await work!;
          const current = await lstat(filePath, { bigint: true });
          if (current.size > PREVIEW_MAX_BYTES) throw new PreviewError('too_large');
          if (!current.isFile() || fileSignature(current) !== signature) throw new PreviewError('unavailable');
          if (loaded) {
            if (assets.length) {
              const after = await assetStats(source.root, paths);
              if (assets.some((asset, i) => asset.signature !== after[i].signature)) throw new PreviewError('unavailable');
            }
            if (reusable) this.remember(key, loaded);
          }
          const result = cached ?? loaded!;
          return mode === 'status' ? revisionInfo(result) : result;
        } finally {
          if (work && this.pending.get(key) === work) this.pending.delete(key);
        }
      } finally { await handle.close(); }
    } catch (error) { throw new PreviewError(reason(error)); }
    finally { this.active--; }
  }
}
/**
 * Append/replace merge for addPreview: validates ONLY the incoming
 * command-line paths (root + those files) and carries existing entries over
 * verbatim without re-validation, so a deleted/swapped existing file never
 * blocks the add. Enforces within-batch duplicate basenames and the cap on
 * the resulting set. All-or-nothing: validates before returning the merge.
 */
export async function preparePreviewAdd(
  session: Session,
  existing: { preview: SessionPreviewDescriptor; previewSource: SessionPreviewSource },
  addedPaths: unknown,
): Promise<PreparedPreview> {
  const incoming = await preparePreview(session, addedPaths);
  const incomingByName = new Map(incoming.preview.files.map((file, i) => [file.fileName, {
    file, source: incoming.previewSource.files[i],
  }]));
  const sourceById = new Map(existing.previewSource.files.map(file => [file.id, file]));
  const files: SessionPreviewDescriptor['files'] = [];
  const sources: SourceFile[] = [];
  for (const file of existing.preview.files) {
    const replacement = incomingByName.get(file.fileName);
    const source = replacement?.source ?? sourceById.get(file.id);
    if (!source) invalid();
    files.push(replacement?.file ?? file);
    sources.push(source);
    incomingByName.delete(file.fileName);
  }
  for (const added of incomingByName.values()) {
    files.push(added.file);
    sources.push(added.source);
  }
  if (files.length > PREVIEW_MAX_FILES) invalid(`Preview file limit is ${PREVIEW_MAX_FILES} files: ${files.length} would be registered`);
  return {
    preview: { ...incoming.preview, files },
    previewSource: { ...incoming.previewSource, files: sources },
    ...(incoming.note && { note: incoming.note }),
  };
}

export function previewStatus(id: string, fileId: string, snapshot: Snapshot | RevisionInfo, knownRevision?: string): SessionPreviewStatus {
  const { revision, totalBytes, gzipBytes } = revisionInfo(snapshot);
  return { state: revision === knownRevision ? 'unchanged' : 'ready', previewId: id, fileId, revision, totalBytes, wait: true,
    ...(gzipBytes && revision !== knownRevision && { gzipBytes }) };
}
export function previewChunk(id: string, fileId: string, snapshot: Snapshot, revision: string, offset: number, encoding?: 'gzip'): SessionPreviewChunk {
  if (snapshot.revision !== revision) return { state: 'stale_revision' };
  const bytes = encoding === 'gzip' ? snapshot.compressed : snapshot.bytes;
  if (!bytes) throw new PreviewError('invalid_file');
  const totalBytes = bytes.length;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % PREVIEW_CHUNK_BYTES !== 0 || (totalBytes === 0 ? offset !== 0 : offset >= totalBytes)) throw new PreviewError('invalid_file');
  const chunk = bytes.subarray(offset, offset + PREVIEW_CHUNK_BYTES);
  return { state: 'chunk', previewId: id, fileId, revision, totalBytes, offset, dataBase64: chunk.toString('base64'), ...(encoding && { encoding }), done: offset + chunk.length === totalBytes };
}
export function currentPreview(session: Session, id: string): SessionPreviewSource | null { return registration(session, id); }
