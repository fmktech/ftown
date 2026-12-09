// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { WorkspaceMember, WorkspaceSnapshot } from "../../../bridge/src/workspace/pq/ledger-core";
import { WorkspaceAccessMap, workspaceAccessNodes } from "./WorkspaceAccessMap";

afterEach(cleanup);
const member = (id: string, role: WorkspaceMember["role"], extra: Partial<WorkspaceMember> = {}) =>
  ({ id, role, label: id, publicKey: "k", endpoint: { id: `ep-${id}` }, ...extra }) as unknown as WorkspaceMember;
const roster = {
  workspaceId: "w", generation: 2, revision: 5, head: "h", policy: "standard", writerId: "b1", leaseUntil: 0,
  members: [member("b1", "bridge", { bridgeId: "one", rendezvousGrantDigest: "g" }), member("b2", "bridge", { bridgeId: "two" }),
    member("me", "pq-browser"), member("app", "client", { appContext: "standalone" }), member("gone", "browser")],
  revoked: ["gone"], delegationVersion: 4, accounts: [],
} as unknown as WorkspaceSnapshot;

it("draws live edges only for verified online routes and the current client", () => {
  const { bridges, browsers } = workspaceAccessNodes(roster, [
    { bridgeId: "one", label: "b1", privateOnly: false, online: true, path: "Direct connection", terminalGeneration: 1 },
    { bridgeId: "two", label: "b2", privateOnly: true, online: true, path: "Reconnecting", terminalGeneration: 0 },
  ], "ep-me");
  expect(bridges.map(b => [b.id, b.edge])).toEqual([["one", "current"], ["two", "historical"]]);
  expect(bridges[0].accessText).toMatch(/Roster writer/);
  expect(bridges[0].connectionText).toBe("Online · Direct connection");
  expect(browsers.map(b => [b.id, b.edge, b.current])).toEqual([["ep-me", "current", true], ["ep-app", "historical", false]]);
  expect(browsers[1].accessText).toMatch(/^Native app/);
});

it("shows no live edge when no bridge is online and renders device actions", () => {
  const { browsers } = workspaceAccessNodes(roster, [], "ep-me");
  expect(browsers.every(b => b.edge !== "current")).toBe(true);
  render(<WorkspaceAccessMap roster={roster} computers={[]} currentEndpointId="ep-me" deviceActions={<button>Add device</button>} />);
  expect(screen.getByRole("button", { name: "Add device" })).toBeTruthy();
  expect(screen.getByText("Workspace roster")).toBeTruthy();
  expect(document.querySelectorAll('[data-certainty="current"]').length).toBe(0);
});

it("keeps a renamed client’s display name across reloads without changing its signed label", () => {
  const map = <WorkspaceAccessMap roster={roster} computers={[]} currentEndpointId="ep-me" />;
  const view = render(map);
  fireEvent.click(screen.getByRole("button", { name: /Browser app:/ }));
  fireEvent.change(screen.getByRole("textbox", { name: "Display name on this device" }), { target: { value: "My phone" } });
  fireEvent.click(screen.getByRole("button", { name: "Save name" }));
  expect(screen.getByRole("button", { name: /Browser My phone:/ })).toBeTruthy();
  view.unmount();
  render(map);
  expect(screen.getByRole("button", { name: /Browser My phone:/ })).toBeTruthy();
  expect(roster.members.find(member => member.id === "app")?.label).toBe("app");
  localStorage.clear();
});
