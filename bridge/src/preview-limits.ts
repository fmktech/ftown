import { PREVIEW_ASSET_LIMIT_BYTES, PREVIEW_PAGE_LIMIT_BYTES } from './session-preview-source.js';

const INSTEAD = 'Show a few pictures or a short animated WebP.';

/** What an asset is, for the person or agent who has to make it smaller. */
type AssetKind = { name: string; wayOut: string };

const kinds: Record<string, AssetKind> = {
  image: { name: 'picture', wayOut: 'Use a smaller or more compressed picture, or a shorter animation.' },
  // The page policy of the preview has no source for media, so a shorter film would not help.
  video: { name: 'video', wayOut: `Previews do not play video. ${INSTEAD}` },
  audio: { name: 'sound', wayOut: 'Previews do not play sound. Leave it out.' },
  font: { name: 'font', wayOut: 'Use WOFF2 with only the characters that the page needs.' },
};
/** Undefined for scripts, stylesheets and text: a built page may load a big library, so they count only for the size of the page. */
const limitedKind = (mime: string): AssetKind | undefined => kinds[mime.split('/', 1)[0].toLowerCase()];

/** Rounded up, so that a size just over a limit never reads like the limit itself. */
const megabytes = (bytes: number) => `${(Math.ceil(bytes / 1024 / 1024 * 10) / 10).toFixed(1)} MB`;
const limitText = (bytes: number) => `${bytes / 1024 / 1024} MB`;

export interface EmbeddedData { mime: string; bytes: number; offset: number }

const isBase64 = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 47 && code <= 57)
  || code === 43 || code === 45 || code === 95;
const isSpace = (code: number) => code === 32 || (code >= 9 && code <= 13);

/** The data: addresses in a text with their decoded size. Reads each character a bounded number of times, whatever the text holds. */
export function embeddedData(text: string): EmbeddedData[] {
  const found: EmbeddedData[] = [];
  const start = /data:([a-z]{1,20}\/[a-z0-9+.-]{1,80})?((?:;[^,;"'()<>\s]{0,100}){0,8}),/gi;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    const from = start.lastIndex;
    let end = from;
    let bytes: number;
    if (/;base64$/i.test(match[2])) {
      let characters = 0;
      for (; end < text.length; end++) {
        const code = text.charCodeAt(end);
        if (isBase64(code)) characters++;
        else if (!isSpace(code)) break;
      }
      bytes = Math.floor(characters * 3 / 4);
    } else {
      const quote = text[match.index - 1];
      if (quote === '"' || quote === "'" || quote === '`') {
        end = text.indexOf(quote, from);
        if (end < 0) end = text.length;
      } else while (end < text.length && !/[\s"'()<>]/.test(text[end])) end++;
      bytes = Buffer.byteLength(text.slice(from, end).replace(/%[0-9a-f]{2}/gi, '.'));
    }
    found.push({ mime: match[1] ?? 'text/plain', bytes, offset: match.index });
    start.lastIndex = end;
  }
  return found;
}

/** A film or sound: a file, or one inside a text. */
export interface MediaPlace { name: string; inside?: { text: string; offset: number } }

/** Media that would be registered and never play: said once, whatever its size. */
export function silentMediaNote(places: MediaPlace[]): string | undefined {
  if (!places.length) return undefined;
  // Only for the ones that are named: counting lines for each of thousands would hold up everything else here.
  const named = places.slice(0, 3).map(({ name, inside }) => inside ? `${name}, line ${lineOf(inside.text, inside.offset)}` : name);
  return `Previews do not play video or sound: ${named.join('; ')}${places.length > 3 ? ` and ${places.length - 3} more` : ''}. ${INSTEAD}`;
}

const lineOf = (text: string, offset: number) => text.slice(0, offset).split('\n').length;

/** Where a text has a film or sound embedded. */
export function embeddedMedia(name: string, text: string): MediaPlace[] {
  return embeddedData(text).filter(data => /^(video|audio)\//i.test(data.mime)).map(({ offset }) => ({ name, inside: { text, offset } }));
}
/** A film or sound beside a page. It is not among the files that are packed with it. */
export const isMediaFile = (name: string): boolean => /\.(mp4|m4v|mov|webm|mkv|avi|ogv|mp3|m4a|wav|ogg|oga|opus|flac|aac)$/i.test(name);

/** Why a file may not be registered, or null. */
export function assetFileRefusal(name: string, mime: string, bytes: number): string | null {
  const kind = limitedKind(mime);
  if (!kind || bytes <= PREVIEW_ASSET_LIMIT_BYTES) return null;
  return `${name}: ${kind.name} ${megabytes(bytes)}, at most ${limitText(PREVIEW_ASSET_LIMIT_BYTES)}. ${kind.wayOut}`;
}

/** Why a text with embedded data may not be registered, or null. Names the largest one. */
export function embeddedDataRefusal(name: string, text: string): string | null {
  let largest: EmbeddedData | undefined;
  for (const data of embeddedData(text)) if (limitedKind(data.mime) && data.bytes > (largest?.bytes ?? PREVIEW_ASSET_LIMIT_BYTES)) largest = data;
  const kind = largest && limitedKind(largest.mime);
  if (!largest || !kind) return null;
  return `${name}, line ${lineOf(text, largest.offset)}: embedded ${kind.name} ${megabytes(largest.bytes)}, at most ${limitText(PREVIEW_ASSET_LIMIT_BYTES)}. ${kind.wayOut}`;
}

/** Why a page may not be registered, or null. `bytes` is its size with everything it loads, or null when even packing it was too much. */
export function pageRefusal(name: string, bytes: number | null, packed: boolean): string | null {
  if (bytes !== null && bytes <= PREVIEW_PAGE_LIMIT_BYTES) return null;
  const size = bytes === null ? 'too large' : megabytes(bytes);
  return `${name}: ${size}${packed ? ' with the files it loads' : ''}, at most ${limitText(PREVIEW_PAGE_LIMIT_BYTES)}. Use smaller or fewer pictures and scripts, or spread them over several pages.`;
}
