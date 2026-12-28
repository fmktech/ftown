import { concatBytes, fromBase64Url, toBase64Url } from "../../../../bridge/src/workspace/pq/bytes";
import {
  ML_DSA_87_SIGNATURE_BYTES, ML_DSA_87_SPKI_PREFIX, advanceWorkspaceView, bundleSchema, mlDsa87Spki, mlKem1024Spki, verifyWorkspaceState,
  type LedgerHooks, type WorkspaceBundle, type WorkspaceSnapshot,
} from "../../../../bridge/src/workspace/pq/ledger-core";
import { isWorkspaceUnlockReceipt, receiptUsesLegacyLifetime, type WorkspaceUnlockReceipt } from "../../../../bridge/src/workspace/pq/session-protocol";
import { appContext, type AppContext } from "./capabilities";
import { DEVICES, ROSTERS, deviceKey, openDeviceDatabase, requestResult, transactionDone, type StoredDevice } from "./device-store";
import { answered } from "../storage-wait";
import type { FtownTls } from "./wasm";

const INVALID_SIGNATURE = "Invalid workspace signature";
/** Rejections that mean the source contradicts what this browser already verified. */
const QUARANTINE_REASONS = ["Conflicting workspace history", "Recovery omitted known revocation"];

export interface RosterRecord {
  key: string;
  workspaceId: string;
  appContext: AppContext;
  bundle: WorkspaceBundle | null;
  quarantined?: { reason: string; at: number };
  unlockReceipt?: WorkspaceUnlockReceipt;
  legacyUnlockReceipt?: WorkspaceUnlockReceipt;
}

export class RosterQuarantinedError extends Error {
  constructor(readonly reason: string) {
    super(`This workspace roster is quarantined (${reason}); remove this device and pair again`);
    this.name = "RosterQuarantinedError";
  }
}

/**
 * Signatures this page has found right, by the hash of key, signature and message. The same list is verified several times at each opening,
 * and it grows with every change of the workspace. Only the calculation is spared: the same three always give the same answer. What was
 * found wrong is never kept, nothing is stored, and all other checks (order, content, lease) are made each time.
 */
const verified = new Set<string>();
/** More than any list has entries. Then it begins anew. */
export const VERIFIED_KEPT = 20_000;

/** Ledger hooks that verify every ML-DSA-87 signature inline with the bundled implementation. */
export function browserLedgerHooks(wasm: FtownTls): LedgerHooks {
  return {
    sha256: bytes => wasm.sha256(bytes),
    signingKey: spki => { mlDsa87Spki(spki); },
    kemKey: spki => { mlKem1024Spki(spki); },
    verify(publicKey, message, signature) {
      let raw: Uint8Array, sig: Uint8Array;
      try {
        raw = mlDsa87Spki(publicKey).subarray(ML_DSA_87_SPKI_PREFIX.length);
        sig = fromBase64Url(signature, ML_DSA_87_SIGNATURE_BYTES);
      } catch { throw new Error(INVALID_SIGNATURE); }
      // Key and signature have a fixed length, so nothing can move from one part into another.
      const seen = toBase64Url(wasm.sha256(concatBytes(raw, sig, message)));
      if (verified.has(seen)) return;
      let ok = false;
      try { ok = wasm.mlDsa87.verify(raw, message, sig); } catch { ok = false; }
      if (!ok) throw new Error(INVALID_SIGNATURE);
      if (verified.size >= VERIFIED_KEPT) verified.clear();
      verified.add(seen);
    },
    now: () => Date.now(),
  };
}

export function verifyRoster(bundle: unknown, workspaceId: string, wasm: FtownTls): WorkspaceSnapshot {
  return verifyWorkspaceState(bundle, workspaceId, browserLedgerHooks(wasm));
}

function validRecord(value: unknown, key: string, workspaceId: string, context: AppContext): RosterRecord {
  const record = value as RosterRecord;
  if (!record || typeof record !== "object" || record.key !== key || record.workspaceId !== workspaceId || record.appContext !== context)
    throw new Error("Stored workspace roster is invalid; remove this device and pair again");
  if (record.quarantined !== undefined) throw new RosterQuarantinedError(typeof record.quarantined?.reason === "string" ? record.quarantined.reason : "invalid marker");
  return record;
}

function activeUnlockReceipt(value: unknown, snapshot: WorkspaceSnapshot): WorkspaceUnlockReceipt | undefined {
  if (!isWorkspaceUnlockReceipt(value)) return;
  const { workspace, generation, member, issuer, account, credentialId, expiresAt } = value.body;
  const owner = snapshot.accounts.find(a => a.id === account);
  if (expiresAt > Date.now() && workspace === snapshot.workspaceId && generation === snapshot.generation &&
      snapshot.members.some(m => m.role === "bridge" && m.id === issuer) &&
      snapshot.members.some(m => m.role === "pq-browser" && m.id === member && m.account === account) &&
      owner?.credentials.some(c => c.credentialId === credentialId) && !owner.revokedCredentials.includes(credentialId)) return value;
}

/** The browser record and its receipt share one lifetime, including removal and quarantine. */
export async function saveWorkspaceUnlock(device: StoredDevice, receipt: WorkspaceUnlockReceipt, snapshot: WorkspaceSnapshot,
  legacyReceipt?: WorkspaceUnlockReceipt) {
  if (device.appContext !== appContext() || receipt.body.member !== device.endpoint.endpoint.id ||
      receipt.body.account !== device.account?.id || !activeUnlockReceipt(receipt, snapshot)) return;
  const db = await openDeviceDatabase();
  try {
    const transaction = db.transaction([DEVICES, ROSTERS], "readwrite");
    const done = transactionDone(transaction);
    const enrollment = transaction.objectStore(DEVICES).get(device.key);
    enrollment.onsuccess = () => {
      const current = enrollment.result as StoredDevice | undefined;
      if (current?.state !== "enrolled" || current.endpoint.endpoint.id !== receipt.body.member || current.account?.id !== receipt.body.account) return;
      const store = transaction.objectStore(ROSTERS);
      const request = store.get(device.key);
      request.onsuccess = () => {
        const record = request.result as RosterRecord | undefined;
        if (record?.workspaceId !== device.workspaceId || record.appContext !== device.appContext || record.quarantined) return;
        let unlockReceipt = activeUnlockReceipt(record.unlockReceipt, snapshot);
        let legacyUnlockReceipt = activeUnlockReceipt(record.legacyUnlockReceipt, snapshot);
        if (unlockReceipt && receiptUsesLegacyLifetime(unlockReceipt)) {
          if (!legacyUnlockReceipt || legacyUnlockReceipt.body.expiresAt < unlockReceipt.body.expiresAt) legacyUnlockReceipt = unlockReceipt;
          unlockReceipt = undefined;
        }
        for (const candidate of [receipt, legacyReceipt]) {
          if (!candidate || candidate.body.member !== receipt.body.member || candidate.body.account !== receipt.body.account ||
              !activeUnlockReceipt(candidate, snapshot)) continue;
          if (receiptUsesLegacyLifetime(candidate)) {
            if (!legacyUnlockReceipt || candidate.body.expiresAt > legacyUnlockReceipt.body.expiresAt) legacyUnlockReceipt = candidate;
          } else if (!unlockReceipt || candidate.body.expiresAt > unlockReceipt.body.expiresAt) {
            unlockReceipt = candidate;
          }
        }
        store.put({ ...record, unlockReceipt: unlockReceipt ?? legacyUnlockReceipt,
          legacyUnlockReceipt: unlockReceipt ? legacyUnlockReceipt : undefined } satisfies RosterRecord);
      };
    };
    await done;
  } finally { db.close(); }
}

type AcceptedRoster = { snapshot: WorkspaceSnapshot; changed: boolean; unlockReceipt?: WorkspaceUnlockReceipt; legacyUnlockReceipt?: WorkspaceUnlockReceipt };

/**
 * Verifies `next` and stores it when it advances the stored view. Divergent history or a dropped revocation
 * quarantines the roster until the device is deleted. Runs inside one transaction: verification is synchronous.
 */
export async function acceptRosterUpdate(workspaceId: string, next: unknown, wasm: FtownTls): Promise<AcceptedRoster> {
  const accepted = await updateRoster(workspaceId, () => next, wasm);
  if (!accepted) throw new Error("Workspace roster could not be stored");
  return accepted;
}

/**
 * The stored roster in place of a download, when it is exactly the one the computer named in its authenticated welcome.
 * Everything is read and verified again as for a downloaded one, because another tab may have stored something meanwhile.
 * Null when it must be downloaded: it differs, or its lease has ended. The lease is the stored, signed one, never the welcome's.
 */
export function acceptStoredRoster(workspaceId: string, view: Pick<WorkspaceSnapshot, "generation" | "revision" | "head">, wasm: FtownTls): Promise<AcceptedRoster | null> {
  return updateRoster(workspaceId, (bundle, state) => state && state.generation === view.generation && state.revision === view.revision &&
    state.head === view.head && state.leaseUntil > Date.now() ? bundle : null, wasm);
}

/** `choose` gets the stored bundle, verified, and returns the one to accept. Null: nothing is changed. */
async function updateRoster(workspaceId: string, choose: (stored: WorkspaceBundle | null, state: WorkspaceSnapshot | null) => unknown,
  wasm: FtownTls): Promise<AcceptedRoster | null> {
  const context = appContext();
  const key = deviceKey(workspaceId, context);
  const hooks = browserLedgerHooks(wasm);
  const db = await openDeviceDatabase();
  try {
    const transaction = db.transaction([DEVICES, ROSTERS], "readwrite");
    const done = transactionDone(transaction);
    const rosters = transaction.objectStore(ROSTERS);
    let outcome: AcceptedRoster | null | undefined;
    let failure: unknown;
    const fail = (error: unknown) => { failure = error; try { transaction.abort(); } catch { /* already finished */ } };
    const device = transaction.objectStore(DEVICES).getKey(key);
    device.onsuccess = () => {
      if (device.result === undefined) return fail(new Error("No workspace device in this browser"));
      const stored = rosters.get(key);
      stored.onsuccess = () => {
        try {
          let previous: WorkspaceBundle | null = null;
          let state: WorkspaceSnapshot | null = null;
          let cachedReceipt: unknown;
          let cachedLegacyReceipt: unknown;
          if (stored.result !== undefined) {
            const record = validRecord(stored.result, key, workspaceId, context);
            cachedReceipt = record.unlockReceipt;
            cachedLegacyReceipt = record.legacyUnlockReceipt;
            if (record.bundle !== null) {
              // Re-verify what is stored, including signatures, before it decides what may replace it.
              state = verifyWorkspaceState(record.bundle, workspaceId, hooks);
              previous = bundleSchema.parse(record.bundle);
            }
          }
          const next = choose(previous, state);
          if (next === null) { outcome = null; return; }
          let result;
          try {
            result = advanceWorkspaceView(previous, next, workspaceId, hooks);
          } catch (error) {
            const reason = error instanceof Error ? error.message : "";
            if (previous && QUARANTINE_REASONS.includes(reason)) {
              const marker: RosterRecord = { key, workspaceId, appContext: context, bundle: previous, quarantined: { reason, at: Date.now() } };
              rosters.put(marker);
              failure = new RosterQuarantinedError(reason);
              return;
            }
            throw error;
          }
          const unlockReceipt = activeUnlockReceipt(cachedReceipt, result.state);
          const legacyUnlockReceipt = activeUnlockReceipt(cachedLegacyReceipt, result.state);
          if (result.changed || (cachedReceipt !== undefined && !unlockReceipt) || (cachedLegacyReceipt !== undefined && !legacyUnlockReceipt)) {
            rosters.put({ key, workspaceId, appContext: context, bundle: result.bundle, unlockReceipt, legacyUnlockReceipt } satisfies RosterRecord);
          }
          outcome = { snapshot: result.state, changed: result.changed, unlockReceipt, legacyUnlockReceipt };
        } catch (error) { fail(error); }
      };
    };
    try { await done; } catch (error) { throw failure ?? error; }
    if (failure) throw failure;
    if (outcome === undefined) throw new Error("Workspace roster could not be stored");
    return outcome;
  } finally { db.close(); }
}

/** The stored roster's snapshot after full re-verification, or null when none is stored. */
export async function loadRoster(workspaceId: string, wasm: FtownTls): Promise<WorkspaceSnapshot | null> {
  const context = appContext();
  const key = deviceKey(workspaceId, context);
  const db = await openDeviceDatabase();
  let value: unknown;
  try { value = await answered(requestResult(db.transaction(ROSTERS).objectStore(ROSTERS).get(key))); } finally { db.close(); }
  if (value === undefined) return null;
  const record = validRecord(value, key, workspaceId, context);
  if (record.bundle === null) return null;
  return verifyRoster(record.bundle, workspaceId, wasm);
}
