import { posix } from 'node:path';
import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import { parse as parseCss, walk as walkCss } from 'css-tree';
import { parse as parseModule } from 'es-module-lexer/js';
import { parseSrcset, stringifySrcset } from 'srcset';
import { PREVIEW_MAX_BYTES } from './protocol/session-preview.js';

const mimeTypes = new Map(Object.entries({
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
}));

export function previewAssetMime(path: string): string | undefined {
  return mimeTypes.get(posix.extname(path).toLowerCase());
}

export class PreviewAssetLimitError extends Error {}
function checkSize(size: number): void {
  if (size > PREVIEW_MAX_BYTES) throw new PreviewAssetLimitError('Packaged preview exceeds the size limit');
}

/** Keep original source bytes everywhere except the actual URL tokens. */
class SourceEdits {
  private readonly edits: { start: number; end: number; text: string }[] = [];
  private size: number;
  constructor(private readonly input: string) {
    this.size = Buffer.byteLength(input);
    checkSize(this.size);
  }
  replace(start: number, end: number, text: string): void {
    this.size += Buffer.byteLength(text) - Buffer.byteLength(this.input.slice(start, end));
    checkSize(this.size);
    this.edits.push({ start, end, text });
  }
  finish(): string {
    if (!this.edits.length) return this.input;
    const pieces: string[] = [];
    let position = 0;
    for (const edit of this.edits.sort((a, b) => a.start - b.start)) {
      pieces.push(this.input.slice(position, edit.start), edit.text);
      position = edit.end;
    }
    pieces.push(this.input.slice(position));
    return pieces.join('');
  }
}

function dataUrl(mime: string, bytes: Buffer): string {
  const prefix = `data:${mime};base64,`;
  checkSize(prefix.length + 4 * Math.ceil(bytes.length / 3));
  return prefix + bytes.toString('base64');
}

function resolveAsset(reference: string, from: string): { path: string; hash: string } | undefined {
  const ref = reference.trim();
  if (!ref || /^[?#]|^[a-z][a-z\d+.-]*:|^\/\//i.test(ref) || ref.includes('\\')) return;
  const pathname = ref.split(/[?#]/, 1)[0];
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return; }
  const path = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(from), decoded));
  if (path === '..' || path.startsWith('../') || path.startsWith('/') || decoded.includes('\\')) return;
  const fragment = ref.indexOf('#');
  // Keep SVG symbol references safe in HTML, CSS and JavaScript string contexts.
  const hash = fragment < 0 ? '' : '#' + encodeURIComponent(ref.slice(fragment + 1));
  return { path, hash };
}

type Asset = { mime: string; bytes: Buffer };

/** Transform only registered in-memory assets. This layer never performs filesystem or network I/O. */
export function renderPreviewAssets(html: string, entryPath: string, assets: ReadonlyMap<string, Asset>): string {
  const document = new SourceEdits(html);
  if (!assets.size) return html;
  const moduleKeys = new Map<string, string>();
  const modules: Record<string, string> = {};
  const encoded = new Map<string, string>();
  const cssStack = new Set<string>();

  function moduleKey(path: string): string {
    let key = moduleKeys.get(path);
    if (!key) {
      key = `ftown-preview-module-${moduleKeys.size + 1}`;
      moduleKeys.set(path, key);
    }
    return key;
  }

  function rewriteModule(source: string, from: string): string {
    const edits = new SourceEdits(source);
    let imports: ReturnType<typeof parseModule>[0];
    try { [imports] = parseModule(source); } catch { return source; }
    for (const item of imports) {
      if (!item.specifier || !/^(?:\.{1,2}\/|\/)/.test(item.specifier) || (item.type === 'dynamic' && item.glob)) continue;
      const resolved = resolveAsset(item.specifier, from);
      if (!resolved || assets.get(resolved.path)?.mime !== 'text/javascript') continue;
      const key = moduleKey(resolved.path);
      edits.replace(item.start, item.end, item.type === 'dynamic' ? JSON.stringify(key) : key);
    }
    return edits.finish();
  }

  function rewriteCss(source: string, from: string, inline = false): string {
    const edits = new SourceEdits(source);
    const tree = parseCss(source, { context: inline ? 'declarationList' : 'stylesheet', positions: true, parseCustomProperty: true });
    walkCss(tree, function (node) {
      if (!node.loc) return;
      const isImport = this.atrule?.name.toLowerCase() === 'import' && this.atrulePrelude?.children.first === node;
      if (node.type !== 'Url' && !(isImport && node.type === 'String')) return;
      const url = embedded(node.value, from, isImport ? 'text/css' : 'resource');
      if (url) edits.replace(node.loc.start.offset, node.loc.end.offset, `url("${url}")`);
    });
    return edits.finish();
  }

  function embedded(ref: string, from: string, expected: string): string | undefined {
    const target = resolveAsset(ref, from);
    if (!target) return;
    const asset = assets.get(target.path);
    if (!asset) return;
    if (expected === 'resource' ? !/^(image|font)\//.test(asset.mime) : !asset.mime.startsWith(expected)) return;
    let url = encoded.get(target.path);
    if (!url) {
      let bytes = asset.bytes;
      if (asset.mime === 'text/css') {
        // Browsers also ignore an @import that leads back to the importing sheet.
        if (cssStack.has(target.path)) return 'data:text/css,';
        cssStack.add(target.path);
        try { bytes = Buffer.from(rewriteCss(bytes.toString('utf8'), target.path)); }
        finally { cssStack.delete(target.path); }
      }
      url = dataUrl(asset.mime, bytes);
      encoded.set(target.path, url);
    }
    return url + target.hash;
  }

  function rewriteSrcset(value: string): string | undefined {
    let size = 0;
    let changed = false;
    const candidates = parseSrcset(value).map(candidate => {
      const url = embedded(candidate.url, entryPath, 'image/');
      changed ||= url !== undefined;
      size += (url ?? candidate.url).length;
      checkSize(size);
      return { ...candidate, url: url ?? candidate.url };
    });
    if (changed) return stringifySrcset(candidates);
  }

  const nodes: DefaultTreeAdapterTypes.Node[] = [parseHtml(html, { sourceCodeLocationInfo: true })];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
    if (!('tagName' in node)) continue;
    if (node.tagName === 'template' && 'content' in node) nodes.push(node.content);
    const location = node.sourceCodeLocation;
    if (!location) continue;
    const tag = node.tagName;
    const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
    const moduleScript = tag === 'script' && attr('type')?.trim().toLowerCase() === 'module';
    for (const { name, value, prefix } of node.attrs) {
      const key = prefix ? `${prefix}:${name}` : name;
      const offsets = location.attrs?.[key];
      if (!offsets) continue;
      let replacement: string | undefined;
      if (name === 'style') replacement = rewriteCss(value, entryPath, true);
      if (name === 'href' && tag === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')) {
        replacement = embedded(value, entryPath, 'text/css');
      }
      if ((name === 'src' && (tag === 'img' || (tag === 'input' && attr('type')?.toLowerCase() === 'image')))
          || (name === 'href' && (tag === 'image' || tag === 'use')) || (name === 'poster' && tag === 'video')) {
        replacement = embedded(value, entryPath, 'image/');
      }
      if (name === 'srcset' && (tag === 'source' || tag === 'img')) replacement = rewriteSrcset(value);
      if (name === 'src' && tag === 'script') {
        if (moduleScript) {
          const ref = resolveAsset(value, entryPath);
          if (ref && assets.get(ref.path)?.mime === 'text/javascript') {
            replacement = dataUrl('text/javascript', Buffer.from(`import "${moduleKey(ref.path)}";`));
          }
        } else replacement = embedded(value, entryPath, 'text/javascript');
      }
      if (replacement !== undefined && replacement !== value) {
        const escaped = replacement.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
        document.replace(offsets.startOffset, offsets.endOffset, `${key}="${escaped}"`);
      }
    }
    if (location.startTag && (tag === 'style' || (moduleScript && attr('src') === undefined))) {
      const start = location.startTag.endOffset;
      const end = location.endTag?.startOffset ?? location.endOffset;
      const source = html.slice(start, end);
      const updated = tag === 'style' ? rewriteCss(source, entryPath) : rewriteModule(source, entryPath);
      if (updated !== source) document.replace(start, end, updated);
    }
  }

  // The growing map is a work queue. Each reachable module has one stable identity,
  // including shared dependencies and cycles; no file URL is exposed to the frame.
  if (moduleKeys.size) {
    let moduleBytes = 0;
    for (const [path, key] of moduleKeys) {
      const source = rewriteModule(assets.get(path)!.bytes.toString('utf8'), path);
      const url = dataUrl('text/javascript', Buffer.from(source));
      moduleBytes += url.length;
      checkSize(moduleBytes);
      modules[key] = url;
    }
    document.replace(0, 0, `<script type="importmap">${JSON.stringify({ imports: modules })}</script>`);
  }
  return document.finish();
}
