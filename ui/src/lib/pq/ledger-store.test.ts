import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadFtownTls } from "../../../wasm/ftown-tls/ftown-tls.node.mjs";
import { DEVICES, ROSTERS, deviceKey } from "./device-store";
import { acceptRosterUpdate, acceptStoredRoster, browserLedgerHooks, verifyRoster } from "./ledger-store";
import { ML_DSA_87_SPKI_PREFIX } from "../../../../bridge/src/workspace/pq/ledger-core";
import { concatBytes, toBase64Url } from "../../../../bridge/src/workspace/pq/bytes";
import { rosterFixtures, type RosterFixtures } from "./test-fixtures";
import type { FtownTls } from "./wasm";

/** The part of IndexedDB these functions use: a request answers in a later microtask, a transaction ends when none is left. */
const stores: Record<string, Map<string, unknown>> = { [DEVICES]: new Map<string, unknown>(), [ROSTERS]: new Map<string, unknown>() };
const puts = vi.fn();
function transaction() {
  let open = 0, ended = false;
  const tx = { oncomplete: undefined as (() => void) | undefined, onabort: undefined as (() => void) | undefined, onerror: undefined, error: null,
    abort() { ended = true; queueMicrotask(() => tx.onabort?.()); },
    objectStore(name: string) {
      const rows = stores[name];
      const request = (result: () => unknown) => {
        const r = { result: undefined as unknown, onsuccess: undefined as (() => void) | undefined };
        open++;
        queueMicrotask(() => { if (ended) return; r.result = result(); r.onsuccess?.(); if (--open === 0 && !ended) { ended = true; queueMicrotask(() => tx.oncomplete?.()); } });
        return r;
      };
      return { get: (key: string) => request(() => rows.get(key)), getKey: (key: string) => request(() => rows.has(key) ? key : undefined),
        put: (row: { key: string }) => { puts(row); return request(() => { rows.set(row.key, row); }); } };
    } };
  return tx;
}
vi.mock("./device-store", async actual => ({ ...await actual<typeof import("./device-store")>(), openDeviceDatabase: async () => ({ transaction, close() {} }) }));

vi.mock("./capabilities", async actual => ({ ...await actual<typeof import("./capabilities")>(), appContext: () => "browser" }));

let wasm: FtownTls, fixtures: RosterFixtures, key: string;
beforeAll(async () => {
  wasm = await loadFtownTls(await readFile(path.resolve(__dirname, "../../../wasm/ftown-tls/dist/ftown-tls.wasm")));
  fixtures = await rosterFixtures();
  key = deviceKey(fixtures.workspaceId, "browser");
});
beforeEach(async () => {
  for (const rows of Object.values(stores)) rows.clear();
  stores[DEVICES].set(key, { key });
  await acceptRosterUpdate(fixtures.workspaceId, fixtures.genesis, wasm);
  puts.mockClear();
});
afterEach(() => { vi.useRealTimers(); });
const viewOf = (bundle: unknown) => { const { generation, revision, head } = verifyRoster(bundle, fixtures.workspaceId, wasm); return { generation, revision, head }; };
const accept = (view: { generation: number; revision: number; head: string }) => acceptStoredRoster(fixtures.workspaceId, view, wasm);

it("takes the stored roster when the computer names the same one", async () => {
  const accepted = await accept(viewOf(fixtures.genesis));
  expect(accepted?.snapshot).toEqual(verifyRoster(fixtures.genesis, fixtures.workspaceId, wasm));
  expect(accepted?.changed).toBe(false);
  expect(puts).not.toHaveBeenCalled();
});

it("asks for a download when any part of the view differs, and changes nothing", async () => {
  const view = viewOf(fixtures.genesis);
  for (const other of [viewOf(fixtures.revoked), { ...view, generation: 2 }, { ...view, revision: 1 }, { ...view, head: "A".repeat(43) }])
    expect(await accept(other)).toBeNull();
  expect(puts).not.toHaveBeenCalled();
});

it("asks for a download when another tab has stored a newer roster meanwhile", async () => {
  const view = viewOf(fixtures.genesis);
  await acceptRosterUpdate(fixtures.workspaceId, fixtures.revoked, wasm);
  expect(await accept(view)).toBeNull();
});

it("asks for a download when the stored lease has ended, whatever the welcome says", async () => {
  const view = { ...viewOf(fixtures.genesis), leaseUntil: Date.now() + 86_400_000 };
  vi.useFakeTimers({ toFake: ["Date"], now: fixtures.genesis.lease.body.expiresAt });
  expect(await accept(view)).toBeNull();
});

it("asks for a download when no roster is stored", async () => {
  const view = viewOf(fixtures.genesis);
  stores[ROSTERS].clear();
  expect(await accept(view)).toBeNull();
});

it("refuses when another tab has quarantined the roster or removed this device", async () => {
  const view = viewOf(fixtures.genesis);
  await acceptRosterUpdate(fixtures.workspaceId, fixtures.revoked, wasm);
  await expect(acceptRosterUpdate(fixtures.workspaceId, fixtures.conflicting, wasm)).rejects.toThrow("quarantined");
  await expect(accept(view)).rejects.toThrow("quarantined");
  stores[DEVICES].clear();
  await expect(accept(view)).rejects.toThrow("No workspace device in this browser");
});

it("refuses a stored roster whose signature is wrong", async () => {
  const view = viewOf(fixtures.genesis);
  const record = structuredClone(stores[ROSTERS].get(key)) as { bundle: RosterFixtures["genesis"] };
  record.bundle.lease.body.expiresAt += 1;
  stores[ROSTERS].set(key, record);
  await expect(accept(view)).rejects.toThrow("Invalid workspace signature");
});

it("calculates each signature once, and answers the same three again without it", async () => {
  const view = viewOf(fixtures.genesis), calculate = vi.fn(wasm.mlDsa87.verify), counting = { ...wasm, sha256: wasm.sha256.bind(wasm), mlDsa87: { ...wasm.mlDsa87, verify: calculate } } as FtownTls;
  expect(verifyRoster(fixtures.genesis, fixtures.workspaceId, counting).head).toBe(verifyRoster(fixtures.genesis, fixtures.workspaceId, wasm).head);
  expect(calculate).not.toHaveBeenCalled();
  // Time still counts: the same signed lease ends.
  vi.useFakeTimers(); vi.setSystemTime(fixtures.genesis.lease.body.expiresAt + 1);
  expect(await acceptStoredRoster(fixtures.workspaceId, view, counting)).toBeNull();
});

it("a signature found right says nothing about another key, another message or another signature, and one found wrong is not kept", () => {
  const seed = (n: number) => new Uint8Array(32).fill(n), pub = (n: number) => wasm.mlDsa87.publicFromSeed(seed(n)), spki = (n: number) => toBase64Url(concatBytes(ML_DSA_87_SPKI_PREFIX, pub(n)));
  const message = new Uint8Array([1, 2, 3]), other = new Uint8Array([1, 2, 4]), signature = toBase64Url(wasm.mlDsa87.sign(seed(1), message));
  const calculate = vi.fn(wasm.mlDsa87.verify), hooks = browserLedgerHooks({ ...wasm, sha256: wasm.sha256.bind(wasm), mlDsa87: { ...wasm.mlDsa87, verify: calculate } } as FtownTls);
  const wrong = "Invalid workspace signature", bent = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
  expect(() => hooks.verify(spki(1), other, signature)).toThrow(wrong); // before the right one
  hooks.verify(spki(1), message, signature); hooks.verify(spki(1), message, signature); expect(calculate).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 2; i++) {
    expect(() => hooks.verify(spki(2), message, signature)).toThrow(wrong);
    expect(() => hooks.verify(spki(1), other, signature)).toThrow(wrong);
    expect(() => hooks.verify(spki(1), message, bent)).toThrow(wrong);
  }
  expect(calculate).toHaveBeenCalledTimes(8); // the wrong ones are calculated each time
});
