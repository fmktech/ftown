import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Session } from './types.js';

export function existsAs(path: string, kind: 'file' | 'directory') {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) throw new Error(`Expected a regular ${kind} at ${path}`);
  return true;
}

export function privateDirectory(path: string) { mkdirSync(path, { recursive: true, mode: 0o700 }); }
export function privateFile(path: string, value: string) { writeFileSync(path, value, { mode: 0o600, flag: 'wx' }); }
export function childNames(path: string): string[] {
  return existsAs(path, 'directory') ? readdirSync(path).sort() : [];
}

const sessionId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const sessionFields = z.object({ id: sessionId, bridgeId: z.string(), status: z.enum(['running', 'pending', 'completed', 'error']) });

function readSession(text: string): Session {
  const record = JSON.parse(text);
  sessionFields.parse(record);
  return record;
}
function reassign(record: Session, from: string, to: string) {
  if (record.bridgeId === from) record.bridgeId = to;
  if (record.parentBridgeId === from) record.parentBridgeId = to;
  for (const item of record.plan?.items ?? []) if (item.sessionBridgeId === from) item.sessionBridgeId = to;
  return record;
}

function readArchive(path: string) {
  const text = existsAs(path, 'file') ? readFileSync(path, 'utf8') : '';
  const records: Session[] = [];
  let unreadable = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (!sessionId.safeParse(entry?.id).success || typeof entry.removedAt !== 'string') unreadable++;
      else records.push(entry);
    } catch { unreadable++; }
  }
  return { text, records, unreadable };
}

const registrySchema = z.object({
  byWorkspace: z.record(z.string(), z.string()).default({}),
  byConversation: z.record(z.string(), z.string()).default({}),
}).passthrough();

function readRegistry(home: string) {
  const path = join(home, 'session-registry.json');
  return registrySchema.parse(existsAs(path, 'file') ? JSON.parse(readFileSync(path, 'utf8')) : {});
}

export interface MigrationLocations {
  sourceDir: string; destinationDir: string; stageDir: string;
  sourceHome: string; destinationHome: string;
  sourceBridgeId: string; destinationBridgeId: string;
}

export function stageSessions(options: MigrationLocations) {
  const { sourceDir, destinationDir, sourceHome, destinationHome, stageDir, sourceBridgeId, destinationBridgeId } = options;
  const incoming = join(sourceDir, 'sessions');
  const existing = join(destinationDir, 'sessions');
  const currentIds = new Set(childNames(existing));
  const archive = readArchive(join(destinationDir, 'archive.jsonl'));
  const archivedIds = new Set(archive.records.map(record => record.id));
  const imported = new Set<string>();
  let skipped = 0;
  const ancillary = ['terminal.log', 'attention.json', 'preview-chat.json', 'tree-events.jsonl'];
  for (const id of childNames(incoming)) {
    if (!sessionId.safeParse(id).success) continue;
    const directory = join(incoming, id);
    if (!existsAs(directory, 'directory') || !existsAs(join(directory, 'session.json'), 'file')) continue;
    const record = readSession(readFileSync(join(directory, 'session.json'), 'utf8'));
    if (record.id !== id || record.bridgeId !== sourceBridgeId) throw new Error(`Unexpected session identity in ${directory}`);
    if (currentIds.has(id) || archivedIds.has(id)) { skipped++; continue; }
    const staging = join(stageDir, 'sessions', id);
    privateDirectory(staging);
    privateFile(join(staging, 'session.json'), JSON.stringify(reassign(record, sourceBridgeId, destinationBridgeId)));
    for (const name of ancillary) {
      if (!existsAs(join(directory, name), 'file')) continue;
      copyFileSync(join(directory, name), join(staging, name));
      chmodSync(join(staging, name), 0o600);
    }
    const inbox = join(directory, 'inbox.jsonl');
    if (existsAs(inbox, 'file')) {
      const lines = readFileSync(inbox, 'utf8').split('\n').filter(line => line.trim()).map(line => {
        let mail;
        try { mail = JSON.parse(line); } catch { return line; } // Retain damaged historical lines verbatim.
        if (mail?.discussion?.homeBridgeId !== sourceBridgeId) return line;
        mail.discussion.homeBridgeId = destinationBridgeId;
        return JSON.stringify(mail);
      });
      privateFile(join(staging, 'inbox.jsonl'), lines.length ? lines.join('\n') + '\n' : '');
    }
    imported.add(id);
  }
  const newArchive = [];
  const sourceArchive = readArchive(join(sourceDir, 'archive.jsonl'));
  for (const record of sourceArchive.records) {
    if (currentIds.has(record.id) || archivedIds.has(record.id)) continue;
    newArchive.push(JSON.stringify(reassign(record, sourceBridgeId, destinationBridgeId)));
  }
  if (newArchive.length) privateFile(join(stageDir, 'archive.jsonl'),
    [archive.text.trimEnd(), ...newArchive].filter(Boolean).join('\n') + '\n');

  const sourceRegistry = readRegistry(sourceHome);
  const registry = readRegistry(destinationHome);
  let changed = false;
  for (const group of ['byWorkspace', 'byConversation'] as const) {
    for (const [key, id] of Object.entries(sourceRegistry[group])) {
      if (!imported.has(id) || Object.hasOwn(registry[group], key)) continue;
      Object.defineProperty(registry[group], key, { value: id, enumerable: true, configurable: true });
      changed = true;
    }
  }
  if (changed) privateFile(join(stageDir, 'session-registry.json'), JSON.stringify(registry, null, 2) + '\n');
  return { sessions: imported.size, existingSessions: skipped, archivedSessions: newArchive.length, unreadableArchiveEntries: sourceArchive.unreadable };
}
