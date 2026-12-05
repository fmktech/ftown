import { fromBase64Url } from "../../../../bridge/src/workspace/pq/bytes";
import {
  ML_DSA_87_SIGNATURE_BYTES, ML_DSA_87_SPKI_PREFIX, advanceWorkspaceView, bundleSchema, mlDsa87Spki, mlKem1024Spki, verifyWorkspaceState,
  type LedgerHooks, type WorkspaceBundle, type WorkspaceSnapshot,
} from "../../../../bridge/src/workspace/pq/ledger-core";
import { appContext, type AppContext } from "./capabilities";
import { DEVICES, ROSTERS, deviceKey, openDeviceDatabase, requestResult, transactionDone } from "./device-store";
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
}

export class RosterQuarantinedError extends Error {
  constructor(readonly reason: string) {
    super(`This workspace roster is quarantined (${reason}); remove this device and pair again`);
    this.name = "RosterQuarantinedError";
  }
}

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
      let ok = false;
      try { ok = wasm.mlDsa87.verify(raw, message, sig); } catch { ok = false; }
      if (!ok) throw new Error(INVALID_SIGNATURE);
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

/**
 * Verifies `next` and stores it when it advances the stored view. Divergent history or a dropped revocation
 * quarantines the roster until the device is deleted. Runs inside one transaction: verification is synchronous.
 */
export async function acceptRosterUpdate(workspaceId: string, next: unknown, wasm: FtownTls): Promise<{ snapshot: WorkspaceSnapshot; changed: boolean }> {
  const context = appContext();
  const key = deviceKey(workspaceId, context);
  const hooks = browserLedgerHooks(wasm);
  const db = await openDeviceDatabase();
  try {
    const transaction = db.transaction([DEVICES, ROSTERS], "readwrite");
    const done = transactionDone(transaction);
    const rosters = transaction.objectStore(ROSTERS);
    let outcome: { snapshot: WorkspaceSnapshot; changed: boolean } | undefined;
    let failure: unknown;
    const fail = (error: unknown) => { failure = error; try { transaction.abort(); } catch { /* already finished */ } };
    const device = transaction.objectStore(DEVICES).getKey(key);
    device.onsuccess = () => {
      if (device.result === undefined) return fail(new Error("No workspace device in this browser"));
      const stored = rosters.get(key);
      stored.onsuccess = () => {
        try {
          let previous: WorkspaceBundle | null = null;
          if (stored.result !== undefined) {
            const record = validRecord(stored.result, key, workspaceId, context);
            if (record.bundle !== null) {
              // Re-verify what is stored, including signatures, before it decides what may replace it.
              verifyWorkspaceState(record.bundle, workspaceId, hooks);
              previous = bundleSchema.parse(record.bundle);
            }
          }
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
          if (result.changed) rosters.put({ key, workspaceId, appContext: context, bundle: result.bundle } satisfies RosterRecord);
          outcome = { snapshot: result.state, changed: result.changed };
        } catch (error) { fail(error); }
      };
    };
    try { await done; } catch (error) { throw failure ?? error; }
    if (failure) throw failure;
    if (!outcome) throw new Error("Workspace roster could not be stored");
    return outcome;
  } finally { db.close(); }
}

/** The stored roster's snapshot after full re-verification, or null when none is stored. */
export async function loadRoster(workspaceId: string, wasm: FtownTls): Promise<WorkspaceSnapshot | null> {
  const context = appContext();
  const key = deviceKey(workspaceId, context);
  const db = await openDeviceDatabase();
  let value: unknown;
  try { value = await requestResult(db.transaction(ROSTERS).objectStore(ROSTERS).get(key)); } finally { db.close(); }
  if (value === undefined) return null;
  const record = validRecord(value, key, workspaceId, context);
  if (record.bundle === null) return null;
  return verifyRoster(record.bundle, workspaceId, wasm);
}
