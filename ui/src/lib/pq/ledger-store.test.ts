import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadFtownTls } from "../../../wasm/ftown-tls/ftown-tls.node.mjs";
import { DEVICES, ROSTERS, deviceKey } from "./device-store";
import { acceptRosterUpdate, acceptStoredRoster, verifyRoster } from "./ledger-store";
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
