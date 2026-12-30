import { PREVIEW_MAX_FILES, type SessionPreviewKind } from './protocol/session-preview.js';

export const PREVIEW_MAX_ASSETS = 64;
export const PREVIEW_MAX_INPUTS = PREVIEW_MAX_FILES + PREVIEW_MAX_ASSETS;

/**
 * What may be registered. Reading and showing go up to PREVIEW_MAX_BYTES: a preview from before these limits, or one that has
 * grown since, goes on working.
 */
export const PREVIEW_ASSET_LIMIT_BYTES = 1024 * 1024;
export const PREVIEW_PAGE_LIMIT_BYTES = 3 * 1024 * 1024;

export const PREVIEW_MAX_CONCURRENT_READS = 4;

/** How often a held request looks at the file: a local stat, never a read or a network round trip. */
export const PREVIEW_WAIT_CHECK_MS = 250;
/** Held requests per bridge. Beyond this a request is answered at once, as if it had not asked to wait. */
export const PREVIEW_MAX_WAITERS = 16;

/** Private persistence only; strip this entire field at every session egress. */
export interface SessionPreviewSource {
  version: 2;
  id: string;
  root: string;
  files: {
    id: string;
    filePath: string;
    /** Private list of relative asset paths selected at registration. */
    bundle?: { root: string; assets: string[] };
  }[];
}

export function previewKindForPath(nameOrPath: string): SessionPreviewKind | null {
  const slash = Math.max(nameOrPath.lastIndexOf('/'), nameOrPath.lastIndexOf('\\'));
  const base = nameOrPath.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  return null;
}
