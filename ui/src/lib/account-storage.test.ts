// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, renderHook } from "@testing-library/react";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { belongsTo, clearAccount, clearShared } from "./account-storage";
import { DashboardEventPositions } from "./dashboard-event-feed";
import { forgetDevice, rememberDevice } from "./local-browser-client";
import { chooseMap } from "./map-loader";
import { queueSessionReply } from "./session-reply";
import { usePersistentState } from "./use-persistent-state";

const A = "a-_".repeat(14) + "A", B = "a-_".repeat(14) + "B";
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); });

/*
 * Every place that writes to the storage of the browser, with a key it writes for account A. "account": it goes with its account.
 * "shared": it serves every account of this browser and goes when the user says so. "stays": looks, the page itself, ways in with a button of their own.
 * A new place turns this test red: put the account's id into its key, or say here what it is.
 */
const WRITERS: Array<[place: string, kind: "account" | "shared" | "stays", key: string]> = [
  ["components/ProjectBoardPanel.tsx | storageKey", "account", JSON.stringify([`ftown:board:${A}:computer:board`, "project-board", "computer", "board"])],
  ["components/WorkspaceAccessMap.tsx | key", "account", `ftown.workspace.display-name.v1.${A}.endpoint`],
  ["components/WorkspaceNotifications.tsx | preference", "account", `ftown.workspace.notifications.v1.${A}`],
  ["components/map/index.tsx | `${store}:unfolded`", "account", `ftown:map2:${A}:unfolded`],
  ["components/map/index.tsx | `${store}:seen`", "account", `ftown:map2:${A}:seen`],
  ["components/map/index.tsx | `${store}:camera`", "account", `ftown:map2:${A}:camera`],
  ["components/map/useDigests.ts | `${store}:answers-read`", "account", `ftown:map2:${A}:answers-read`],
  ["components/map/useDigests.ts | `${store}:digests`", "account", `ftown:map2:${A}:digests`],
  ["components/map/useDigests.ts | `${store}:glance`", "account", `ftown:map2:${A}:glance`],
  ["components/map/useMapModel.ts | colorStore", "account", `ftown:map2:${A}:colors`],
  ["components/map/useReviews.tsx | `${store}:reviews`", "account", `ftown:map2:${A}:reviews`],
  ["hooks/dashboard/useDashboardController.ts | `ftown:projectBridges:${accountId ?? userId}`", "account", `ftown:projectBridges:${A}`],
  ["hooks/dashboard/useProjectGroups.ts | `${projectStorageKey}:order`", "account", `ftown:projects:${A}:order`],
  ["hooks/dashboard/useProjectGroups.ts | projectStorageKey", "account", `ftown:projects:${A}`],
  ["hooks/useBridgeIdentities.ts | key", "account", `ftown:computerNumbers:${A}`],
  ["hooks/useProjectDirectory.ts | key", "account", `ftown:project-directory:${A}`],
  ["hooks/useSessions.ts | key", "account", `${JSON.stringify([A, "endpoint"])}:${JSON.stringify(["computer", "key"])}`],
  ["lib/dashboard-event-feed.ts | this.key(owner)", "account", `ftown:dashboard-events:${JSON.stringify([A, "computer"])}`],
  ["lib/map-loader.ts | PREFIX + account", "account", `ftown:map2:${A}`],
  ["lib/pq/typed-notes.ts | key", "account", `ftown:typed-note:v1:${A}:writer`],
  ["lib/begun-replies.ts | key", "account", `ftown:begun:v1:${A}:${JSON.stringify(["endpoint", "computer", "key", "session", "question"])}`],
  ["lib/session-reply.ts | key", "account", `ftown:session-reply:${A}:0b1c`],
  ["components/EnvVarsEditor.tsx | STORAGE_KEY", "shared", "ftown:envVars"],
  ["components/NewSessionModal.tsx | AUTO_COMPACT_WINDOW_KEY", "shared", "ftown:autoCompactWindow"],
  ["components/NewSessionModal.tsx | FIREWORKS_MODELS_KEY", "shared", "ftown:fireworksModels"],
  ["components/NewSessionModal.tsx | ZAI_MODELS_KEY", "shared", "ftown:zaiModels"],
  ["components/NewSessionModal.tsx | `ftown:paths:${hostname}`", "shared", "ftown:paths:studio"],
  ["components/NewSessionModal.tsx | LAST_SESSION_DEFAULTS_KEY", "shared", "ftown:lastSessionDefaults"],
  ["components/SessionList.tsx | \"ftown:collapsedSessions\"", "shared", "ftown:collapsedSessions"],
  ["components/SessionList.tsx | \"ftown:seenParents\"", "shared", "ftown:seenParents"],
  ["hooks/dashboard/useDashboardController.ts | \"ftown:sessionOrder\"", "shared", "ftown:sessionOrder"],
  ["hooks/dashboard/useProjectGroups.ts | \"ftown:hiddenProjects\"", "shared", "ftown:hiddenProjects"],
  ["hooks/dashboard/useProjectGroups.ts | \"ftown:collapsedProjects\"", "shared", "ftown:collapsedProjects"],
  ["hooks/useBridges.ts | BRIDGE_NAMES_STORAGE_KEY", "shared", "ftown.bridgeNames.v1"],
  ["hooks/useBridges.ts | BRIDGE_LAST_SEEN_STORAGE_KEY", "shared", "ftown.bridgeLastSeen.v1"],
  ["hooks/usePrViewedFiles.ts | key", "shared", "ftown.prReview.viewed.v1:pr"],
  ["lib/direct-transport/hybrid-terminal-transport.ts | LOCAL_PORTS_STORAGE_KEY", "shared", "ftown.bridgeLocalPorts.v1"],
  ["lib/direct-transport/hybrid-terminal-transport.ts | DIRECT_ADDRESSES_STORAGE_KEY", "shared", "ftown.bridgeDirectAddresses.v1"],
  ["lib/ledger-client.ts | ATTEMPT_KEY + requestId", "shared", "ftown-pair-attempts:request"],
  ["lib/pq/local-dial.ts | LOCAL_WAYS_STORAGE_KEY", "shared", "ftown.workspaceLocalWays.v1"],
  ["lib/pq/seen-computers.ts | KEY", "shared", "ftown.workspaceSeen.v1"],
  ["lib/preview-dismissal.ts | PREVIEW_DISMISSAL_STORAGE_KEY", "shared", "ftown.previewDismissed.v1"],
  ["components/AppUpdateNotice.tsx | CHECKED_AT", "stays", "ftown:app-update-checked-at"],
  ["components/AppUpdateNotice.tsx | \"ftown:app-update-later\"", "stays", "ftown:app-update-later"],
  ["hooks/dashboard/useDashboardController.ts | \"ftown:overviewClosed\"", "stays", "ftown:overviewClosed"],
  ["components/SkillsPage.tsx | MANAGED_KEY", "stays", "ftown:skillsManaged"],
  ["components/TodaySidebar.tsx | \"ftown:sidebarCollapsed\"", "stays", "ftown:sidebarCollapsed"],
  ["components/TodaySidebar.tsx | \"ftown:sidebarWidth\"", "stays", "ftown:sidebarWidth"],
  ["components/pr-review/FilesView.tsx | PR_REVIEW_STORAGE.layout", "stays", "ftown.prReview.layout.v1"],
  ["hooks/useSessionClipboard.ts | \"ftown:terminalCopy\"", "stays", "ftown:terminalCopy"],
  ["lib/map-loader.ts | TOLD", "stays", "ftown:mapTold"],
  ["lib/workspace-offline.ts | enabledKey", "stays", "ftown.workspace.shell.enabled"],
  ["app/workspace/connect/WorkspaceConnect.tsx | key", "stays", "ftown.workspace.pair.v1.browser"],
  ["app/workspace/connect/WorkspaceConnect.tsx | pairStorageKey()", "stays", "ftown.workspace.pair.v1.browser"],
  ["app/workspace/connect/WorkspaceConnect.tsx | inviteKey", "stays", "ftown.workspace.invitation.v1"],
  ["app/workspace/connect/WorkspaceConnect.tsx | enrollmentKey", "stays", "ftown.workspace.pending.v1"],
  ["lib/local-browser-client.ts | key(device.port)", "stays", "ftown:local:device:40123"],
  ["lib/local-browser-client.ts | SELECTED", "stays", "ftown:local:port"],
  ["lib/solo-client.ts | SOLO_KEY_STORAGE", "stays", "ftown:soloKey"],
  ["lib/workspace-browser.ts | deviceKey", "stays", "ftown.workspace.browser.v1"],
];
/** Writes for others, which stand above. */
const FOR_OTHERS = ["lib/use-persistent-state.ts | key"];

const fill = () => { for (const [, , key] of WRITERS) { localStorage.setItem(key, "x"); localStorage.setItem(key.replaceAll(A, B), "x"); } };
const left = () => Object.keys(localStorage).sort();
const keys = (...kinds: string[]) => WRITERS.filter(([, kind]) => kinds.includes(kind)).map(([, , key]) => key);

it("knows every place that writes to the storage", () => {
  const root = join(__dirname, ".."), found = new Set<string>();
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    const look = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
        if (["setItem", "usePersistentState", "useHiddenSet"].includes(called)) found.add(`${file.replaceAll("\\", "/")} | ${node.arguments[0]?.getText()}`);
      }
      ts.forEachChild(node, look);
    };
    look(source);
  }
  expect([...found].sort()).toEqual([...WRITERS.map(([place]) => place), ...FOR_OTHERS].sort());
});

it("takes what belongs to the account, and nothing else", () => {
  fill(); const before = left();
  clearAccount(A);
  expect(left()).toEqual(before.filter(key => !keys("account").includes(key)));
  expect(left().filter(key => key.includes(B))).toHaveLength(keys("account").length);
});

it("takes what all accounts share, and leaves their own lists and the looks", () => {
  fill(); sessionStorage.setItem("ftown:envVars", "x"); const before = left();
  clearShared();
  expect(left()).toEqual(before.filter(key => !keys("shared").includes(key))); expect(sessionStorage.length).toBe(0);
});

it("does not call a storage cleared that is not", () => {
  fill();
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("blocked"); });
  expect(() => clearAccount(A)).toThrow("could not be cleared"); expect(clearShared).toThrow("could not be cleared");
});

it("finds an id only as a whole", () => {
  for (const key of ["x:abc", "x:abc:y", '["abc","z"]', "x.abc.y"]) expect(belongsTo(key, "abc"), key).toBe(true);
  for (const key of ["x:abc-d", "x:_abc", "x:abcd", "xabc", "ftown"]) expect(belongsTo(key, "abc"), key).toBe(false);
  expect(belongsTo("abcd:abc", "abc")).toBe(true); expect(belongsTo("ftown:x", "")).toBe(false);
});

it("on the page of this computer: the lists of all computers there go, the saved port of another one stays", () => {
  // Every computer opened there has the account "local".
  rememberDevice({ port: 40123, bridgeId: "one" }, true); rememberDevice({ port: 40124, bridgeId: "two" }, true);
  for (const id of ["one", "two"]) localStorage.setItem(JSON.stringify([`ftown:board:local:${id}:b`, "project-board", id, "b"]), "x");
  localStorage.setItem("ftown:projects:local", "[]");
  // Shared keys can hold the word too: a Mac is called studio.local.
  const shared = ["ftown.prReview.viewed.v1:local/repo#1", "ftown:envVars", "ftown:paths:studio.local"];
  for (const key of shared) localStorage.setItem(key, "[]");
  clearAccount("local"); forgetDevice(40123);
  expect(left()).toEqual([...shared, "ftown:local:device:40124", "ftown:local:port"].sort());
});

it("covers what the page really writes for two accounts", async () => {
  for (const account of [A, B]) {
    chooseMap(account, true);
    new DashboardEventPositions(account).save("computer", { epoch: "e", cursor: 1 });
    const order = renderHook(() => usePersistentState(`ftown:projects:${account}:order`, ["a"])); act(() => order.result.current[1](["b"])); order.unmount();
    const entry = { session: { bridgeId: "computer", id: "session" }, notice: { receivedAt: 1 } };
    await queueSessionReply(async command => ({ requestId: command.requestId, success: true }), account, entry, "yes").catch(() => undefined);
  }
  const others = () => JSON.stringify([localStorage, sessionStorage].map(store => Object.entries(store).filter(([key]) => key.includes(B)).sort()));
  const before = others();
  expect(JSON.parse(before).flat()).toHaveLength(4);
  clearAccount(A);
  expect(Object.keys(localStorage).concat(Object.keys(sessionStorage)).filter(key => key.includes(A))).toEqual([]);
  expect(others()).toBe(before);
});
