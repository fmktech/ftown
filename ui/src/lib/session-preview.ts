import { gunzipBounded } from '../../../bridge/src/gzip';
import { PREVIEW_SCROLL_CHANNEL, PREVIEW_SCROLL_MAX, PREVIEW_SCROLL_REPORT_MS, PREVIEW_SCROLL_RESTORE_MS, PREVIEW_LINK_CHANNEL } from './preview-scroll-protocol';
import { PREVIEW_CHUNK_BYTES, PREVIEW_MAX_BYTES, PREVIEW_MAX_FILES, type SessionPreviewDescriptor, type PreviewUnavailableReason, type SessionPreviewStatus } from '../../../bridge/src/preview-protocol';
import { previewZoomMarkup } from './preview-zoom';
import { markdownDocument } from './session-preview-markdown';

const revisionPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reasons: PreviewUnavailableReason[] = ['missing', 'too_large', 'invalid_utf8', 'invalid_file', 'unavailable'];
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const size = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= PREVIEW_MAX_BYTES;

export { PREVIEW_MAX_FILES } from '../../../bridge/src/preview-protocol';
export type { SessionPreviewKind, SessionPreviewFile, SessionPreviewDescriptor } from '../../../bridge/src/preview-protocol';

function isBaseName(fileName: string): boolean {
  return fileName.length > 0 && new TextEncoder().encode(fileName).length <= 255 && !/[\x00-\x1f\x7f-\x9f/\\]/.test(fileName) && fileName !== '.' && fileName !== '..';
}

export function isPreviewDescriptor(value: unknown): value is SessionPreviewDescriptor {
  // Old bridge shape ({ id, fileName } with no files array) is not a preview.
  if (!record(value) || typeof value.id !== 'string' || !uuidPattern.test(value.id) || !Array.isArray(value.files)) return false;
  const files = value.files as unknown[];
  if (files.length < 1 || files.length > PREVIEW_MAX_FILES) return false;
  const seen = new Set<string>();
  for (const file of files) {
    if (!record(file) || typeof file.id !== 'string' || !uuidPattern.test(file.id) || typeof file.fileName !== 'string' || (file.kind !== 'html' && file.kind !== 'markdown')) return false;
    if (file.bundled !== undefined && file.bundled !== true) return false;
    const parts = file.bundled ? file.fileName.split('/') : [file.fileName];
    if (new TextEncoder().encode(file.fileName).length > 4096 || !parts.every(isBaseName) || seen.has(file.fileName)) return false;
    seen.add(file.fileName);
  }
  return true;
}

export function parseStatus(value: unknown, previewId: string, fileId: string): SessionPreviewStatus {
  if (!record(value)) throw new Error('Invalid preview response');
  if (value.state === 'unregistered') return { state: 'unregistered' };
  if (value.previewId !== previewId || value.fileId !== fileId) throw new Error('Invalid preview response');
  if (value.state === 'unavailable' && typeof value.reason === 'string' && reasons.includes(value.reason as PreviewUnavailableReason)) return { state: 'unavailable', previewId, fileId, reason: value.reason as PreviewUnavailableReason };
  if ((value.state === 'ready' || value.state === 'unchanged') && typeof value.revision === 'string' && revisionPattern.test(value.revision) && size(value.totalBytes)) {
    const gzipBytes = value.gzipBytes;
    if (gzipBytes !== undefined && (!size(gzipBytes) || gzipBytes === 0 || gzipBytes >= value.totalBytes)) throw new Error('Invalid gzip preview size');
    return { state: value.state, previewId, fileId, revision: value.revision, totalBytes: value.totalBytes,
      ...(gzipBytes !== undefined && { gzipBytes }), ...(value.wait === true && { wait: true as const }) };
  }
  throw new Error('Invalid preview response');
}

export function parseChunk(value: unknown, previewId: string, fileId: string, revision: string, totalBytes: number, offset: number, encoding?: 'gzip'): { state: 'stale_revision'; fileId: string } | { state: 'unavailable'; fileId: string; reason: PreviewUnavailableReason } | { state: 'chunk'; fileId: string; bytes: Uint8Array; done: boolean } {
  if (!record(value)) throw new Error('Invalid preview chunk');
  if (value.state === 'stale_revision') return { state: 'stale_revision', fileId };
  if (value.previewId !== previewId || value.fileId !== fileId) throw new Error('Invalid preview chunk');
  if (value.state === 'unavailable' && typeof value.reason === 'string' && reasons.includes(value.reason as PreviewUnavailableReason)) return { state: 'unavailable', fileId, reason: value.reason as PreviewUnavailableReason };
  if (value.state !== 'chunk' || value.encoding !== encoding || value.revision !== revision || value.totalBytes !== totalBytes || value.offset !== offset || typeof value.dataBase64 !== 'string' || typeof value.done !== 'boolean' || value.dataBase64.length > Math.ceil(PREVIEW_CHUNK_BYTES / 3) * 4) throw new Error('Invalid preview chunk');
  let decoded: string;
  try { decoded = atob(value.dataBase64); } catch { throw new Error('Invalid preview chunk'); }
  if (btoa(decoded) !== value.dataBase64) throw new Error('Invalid preview chunk');
  const bytes = Uint8Array.from(decoded, c => c.charCodeAt(0));
  const expected = Math.min(PREVIEW_CHUNK_BYTES, totalBytes - offset);
  if (bytes.length !== expected || value.done !== (offset + bytes.length === totalBytes)) throw new Error('Invalid preview chunk');
  return { state: 'chunk', fileId, bytes, done: value.done };
}

export async function verifyPreview(bytes: Uint8Array<ArrayBuffer>, revision: string, gzipDecodedBytes?: number): Promise<string> {
  if (gzipDecodedBytes !== undefined) {
    bytes = await gunzipBounded(bytes, gzipDecodedBytes);
    if (bytes.length !== gzipDecodedBytes) throw new Error('Invalid decompressed preview size');
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== revision) throw new Error('Invalid preview digest');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function previewPolicy(bundled: boolean): string {
  const localAsset = bundled ? ' data:' : '';
  return `default-src 'none'; script-src 'unsafe-inline'${localAsset}; style-src 'unsafe-inline'${localAsset}; img-src data:; font-src ${bundled ? 'data:' : "'none'"}; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
}
export const PREVIEW_CSP = previewPolicy(false);
const bundledPreviewCsp = previewPolicy(true);

// Runs inside the opaque sandbox before any user markup or script.
function previewLinkScript(fileNames?: readonly string[], bundledPage?: string): string {
  const baseUrl = bundledPage && 'https://preview.invalid/' + bundledPage.split('/').map(encodeURIComponent).join('/');
  const files = JSON.stringify([...(fileNames ?? [])]).replace(/</g, '\\u003c').replace(/\$/g, () => '\\$').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return String.raw`<script>(() => {
  const apply = Reflect.apply;
  const closest = Element.prototype.closest;
  const getAttribute = Element.prototype.getAttribute;
  const path = Event.prototype.composedPath;
  const prevent = Event.prototype.preventDefault;
  const stop = Event.prototype.stopImmediatePropagation;
  const button = Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'button').get;
  const trim = String.prototype.trim;
  const startsWith = String.prototype.startsWith;
  const indexOf = String.prototype.indexOf;
  const lastIndexOf = String.prototype.lastIndexOf;
  const slice = String.prototype.slice;
  const regexTest = RegExp.prototype.test;
  const includes = Array.prototype.includes;
  const maxValue = Math.max;
  const absolute = /^https?:\/\//i;
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
  const NativeURL = URL;
  const protocol = Object.getOwnPropertyDescriptor(URL.prototype, 'protocol').get;
  const href = Object.getOwnPropertyDescriptor(URL.prototype, 'href').get;
  const pathname = Object.getOwnPropertyDescriptor(URL.prototype, 'pathname').get;
  const origin = Object.getOwnPropertyDescriptor(URL.prototype, 'origin').get;
  const endsWith = String.prototype.endsWith;
  const baseUrl = ${JSON.stringify(baseUrl || null)};
  const decode = decodeURIComponent;
  // External links cannot be opened inside the sandbox (no allow-popups). The
  // target is forwarded to the parent, which shows a user confirmation before
  // opening anything — a message from untrusted preview code is not proof of a
  // trusted click, so the parent must never open the URL directly.
  const channel = ${JSON.stringify(PREVIEW_LINK_CHANNEL)};
  const files = ${files};
  const parent = window.parent;
  const post = window.parent.postMessage;
  const location = window.location;
  document.addEventListener('click', event => {
    let link = null;
    const nodes = apply(path, event, []);
    for (let index = 0; index < nodes.length; index++) {
      try { link = apply(closest, nodes[index], ['a[href],area[href]']); } catch { continue; }
      if (link) break;
    }
    if (!link) return;
    const value = apply(getAttribute, link, ['href']);
    if (typeof value !== 'string') return;
    const raw = apply(trim, value, []);
    apply(prevent, event, []);
    apply(stop, event, []);
    if (!event.isTrusted || apply(button, event, []) !== 0) return;
    if (apply(startsWith, raw, ['#'])) { location.hash = raw; return; }
    if (apply(regexTest, absolute, [raw])) {
      try {
        const url = new NativeURL(raw);
        const linkScheme = apply(protocol, url, []);
        if (linkScheme === 'http:' || linkScheme === 'https:') apply(post, parent, [{ channel, kind: 'open-link', url: apply(href, url, []) }, '*']);
      } catch { /* Invalid URLs do not navigate. */ }
      return;
    }
    // Relative links between registered files switch the parent selector.
    // Anything else (protocol-relative, schemes like javascript:/data:/file:) never navigates.
    if (apply(startsWith, raw, ['//'])) return;
    let end = raw.length;
    const query = apply(indexOf, raw, ['?']);
    const fragment = apply(indexOf, raw, ['#']);
    if (query !== -1) end = Math.min(end, query);
    if (fragment !== -1) end = Math.min(end, fragment);
    const withoutQuery = apply(slice, raw, [0, end]);
    if (apply(regexTest, scheme, [withoutQuery])) return;
    if (baseUrl) {
      try {
        const target = new NativeURL(raw, baseUrl);
        if (apply(origin, target, []) !== 'https://preview.invalid') return;
        const name = decode(apply(slice, apply(pathname, target, []), [1]));
        const prefix = !name || apply(endsWith, name, ['/']) ? name : name + '/';
        const selected = apply(includes, files, [name]) ? name :
          apply(includes, files, [prefix + 'index.html']) ? prefix + 'index.html' :
          apply(includes, files, [prefix + 'index.htm']) ? prefix + 'index.htm' : null;
        if (selected) apply(post, parent, [{ channel, kind: 'switch-file', fileName: selected }, '*']);
      } catch { /* Malformed links do not navigate. */ }
      return;
    }
    const cut = apply(maxValue, null, [apply(lastIndexOf, withoutQuery, ['/']), apply(lastIndexOf, withoutQuery, ['\\'])]);
    const base = cut === -1 ? withoutQuery : apply(slice, withoutQuery, [cut + 1]);
    if (base.length === 0) return;
    if (apply(includes, files, [base])) { apply(post, parent, [{ channel, kind: 'switch-file', fileName: base }, '*']); return; }
    try {
      const decoded = apply(decode, null, [base]);
      if (typeof decoded === 'string' && apply(includes, files, [decoded])) apply(post, parent, [{ channel, kind: 'switch-file', fileName: decoded }, '*']);
    } catch { /* Malformed percent escapes do not navigate. */ }
  }, true);
})();</script>`;
}
function previewScrollScript(documentId: string): string {
  return `<script>(() => {
    const channel = ${JSON.stringify(PREVIEW_SCROLL_CHANNEL)}, id = ${JSON.stringify(documentId)}, max = ${PREVIEW_SCROLL_MAX};
    const apply = Reflect.apply, keys = Object.keys, finite = Number.isFinite, isArray = Array.isArray;
    const min = Math.min, maxValue = Math.max, every = Array.prototype.every, includes = Array.prototype.includes;
    const timeout = window.setTimeout.bind(window), interval = window.setInterval.bind(window), clear = window.clearInterval.bind(window);
    const sourceGetter = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'source').get;
    const dataGetter = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data').get;
    const parent = window.parent, post = parent.postMessage, scrollTo = window.scrollTo;
    const descriptor = name => Object.getOwnPropertyDescriptor(window, name) || Object.getOwnPropertyDescriptor(Window.prototype, name);
    const xGetter = descriptor('scrollX')?.get, yGetter = descriptor('scrollY')?.get;
    const widthGetter = descriptor('innerWidth')?.get, heightGetter = descriptor('innerHeight')?.get;
    const getPosition = () => ({ x: maxValue(0, min(max, xGetter ? apply(xGetter, window, []) : 0)), y: maxValue(0, min(max, yGetter ? apply(yGetter, window, []) : 0)) });
    // The sandboxed frame renders out of process and can load before its embedder has given it a size.
    const sized = () => !widthGetter || !heightGetter || (apply(widthGetter, window, []) > 0 && apply(heightGetter, window, []) > 0);
    const send = value => apply(post, parent, [value, '*']);
    let restored = false, requested = false, loaded = document.readyState === 'complete', userMoved = false, queued = false, desired = null, awaitingSize = false;
    const report = kind => send({ channel, documentId: id, kind, ...getPosition() });
    const finish = force => {
      if (restored || !requested) return;
      // Scrolling a 0x0 viewport clamps to the top and would report (and so lose) the restored position:
      // wait for the first real size, bounded by the restore deadline.
      if (force !== true && !userMoved && desired && !sized()) {
        if (!awaitingSize) { awaitingSize = true; window.addEventListener('resize', event => { if (event.isTrusted) finish(); }, { passive: true }); timeout(() => finish(true), ${PREVIEW_SCROLL_RESTORE_MS}); }
        return;
      }
      if (!userMoved && desired) apply(scrollTo, window, [{ left: desired.x, top: desired.y, behavior: 'instant' }]);
      restored = true; report('restored');
    };
    const ready = () => { if (!restored) send({ channel, documentId: id, kind: 'ready' }); };
    document.addEventListener('DOMContentLoaded', ready, { once: true });
    window.addEventListener('load', () => { loaded = true; ready(); finish(); }, { once: true });
    const readyTimer = interval(ready, ${PREVIEW_SCROLL_REPORT_MS});
    timeout(() => clear(readyTimer), ${PREVIEW_SCROLL_RESTORE_MS});
    for (const kind of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.addEventListener(kind, event => { if (!restored && event.isTrusted) { userMoved = true; finish(); } }, { capture: true, passive: true });
    window.addEventListener('scroll', () => {
      if (!restored || queued) return;
      queued = true; timeout(() => { queued = false; report('position'); }, ${PREVIEW_SCROLL_REPORT_MS});
    }, { passive: true });
    window.addEventListener('message', event => {
      const source = apply(sourceGetter, event, []), data = apply(dataGetter, event, []);
      if (source !== parent || !data || typeof data !== 'object' || isArray(data)) return;
      const names = keys(data);
      if (data.channel !== channel || data.documentId !== id) return;
      if (data.kind === 'snapshot-request' && names.length === 4 && typeof data.requestId === 'string' && data.requestId.length <= 64 && apply(every, names, [name => apply(includes, ['channel','documentId','kind','requestId'], [name])])) {
        send({ channel, documentId: id, kind: 'snapshot', requestId: data.requestId, ...getPosition() });
      } else if (data.kind === 'restore' && !requested && names.length === 5 && apply(every, names, [name => apply(includes, ['channel','documentId','kind','x','y'], [name])]) && typeof data.x === 'number' && typeof data.y === 'number' && finite(data.x) && finite(data.y) && data.x >= 0 && data.y >= 0 && data.x <= max && data.y <= max) {
        requested = true; desired = { x: data.x, y: data.y };
        if (loaded) finish(); else timeout(finish, ${PREVIEW_SCROLL_RESTORE_MS});
      }
    });
  })();</script>`;
}
export function previewDocument(html: string, documentId?: string, fileNames?: readonly string[], bundledPage?: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${bundledPage ? bundledPreviewCsp : PREVIEW_CSP}"><meta name="referrer" content="no-referrer">${previewLinkScript(fileNames, bundledPage)}${previewZoomMarkup}${documentId ? previewScrollScript(documentId) : ""}</head><body>${html}</body></html>`;
}
/**
 * Markdown branch of previewDocument: the converted document goes through the
 * exact same wrapping (CSP, referrer, link-forwarding, scroll) as HTML.
 */
export function markdownPreviewDocument(source: string, fileName: string, documentId?: string, fileNames?: readonly string[], bundledPage?: string): string {
  return previewDocument(markdownDocument(source, fileName), documentId, fileNames, bundledPage);
}
export function previewRatioBounds(width: number): [number, number] {
  const usable = Math.max(1, width - 8);
  return [Math.max(30, 240 / usable * 100), Math.min(70, 100 - 240 / usable * 100)];
}
export function clampPreviewRatio(ratio: number, width: number): number {
  const [min, max] = previewRatioBounds(width);
  return Math.max(min, Math.min(max, ratio));
}
