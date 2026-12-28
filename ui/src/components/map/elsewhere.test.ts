import { expect, it } from "vitest";
import { elsewhere } from "./elsewhere";

type Known = Parameters<typeof elsewhere>[0];
const names = new Map(["birch", "wren", "moss", "heron"].map((id, index) => [id, { number: index + 1, name: id[0].toUpperCase() + id.slice(1) }]));
const known = (away: string[], missing: Array<[string, "failed" | "loading"]> = [], ready = ["birch", "wren", "heron"]): Known => ({ bridgeIdentities: names, offlineBridges: new Map(away.map(id => [id, {}])), missingLists: new Map(missing),
  readyBridges: ready.map(bridgeId => ({ bridgeId, clientId: bridgeId, hostname: bridgeId, connectedAt: "" })), workspaceComputers: undefined });

it("says nothing while every other computer is there", () => {
  expect(elsewhere(known([]), "birch")).toBeUndefined();
  expect(elsewhere(known(["birch"]), "birch")).toBeUndefined(); // The bar says that itself.
});
it("names a computer that is away", () => {
  expect(elsewhere(known(["moss"]), "birch")).toEqual({ text: "Offline: Moss", detail: "Moss is offline." });
  expect(elsewhere(known(["moss", "heron"]), "birch")).toEqual({ text: "2 computers offline", detail: "Moss and Heron are offline." });
});
it("names a computer whose agents are not known, also the one of this terminal", () => {
  expect(elsewhere(known([], [["heron", "failed"]]), "birch")).toEqual({ text: "List missing: Heron", detail: "The agents on Heron could not be loaded." });
  expect(elsewhere(known([], [["birch", "failed"], ["heron", "failed"]]), "birch")).toEqual({ text: "2 lists missing", detail: "The agents on Birch and Heron could not be loaded." });
});
it("does not speak of a list that is still on its way, nor of one from a computer that is not connected", () => {
  expect(elsewhere(known([], [["heron", "loading"]]), "birch")).toBeUndefined();
  expect(elsewhere(known(["moss"], [["moss", "failed"]]), "birch")).toEqual({ text: "Offline: Moss", detail: "Moss is offline." });
});
it("says both: the list first, because trying again helps", () => {
  expect(elsewhere(known(["moss"], [["heron", "failed"]]), "birch")).toEqual({ text: "List missing: Heron, 1 more", detail: "The agents on Heron could not be loaded. Moss is offline." });
});
it("knows a workspace computer that is away before any of its agents is known, but not one that is being connected", () => {
  const computer = (bridgeId: string, change: object) => ({ bridgeId, label: bridgeId, privateOnly: false, online: false, terminalGeneration: 0, ...change });
  const with_ = (change: object) => elsewhere({ ...known([]), workspaceComputers: [computer("birch", { online: true }), computer("moss", change)] as unknown as Known["workspaceComputers"] }, "birch");
  expect(with_({})?.text).toBe("Offline: Moss");
  for (const change of [{ online: true }, { connecting: true }, { path: "Reconnecting" }, { needsUnlock: true }]) expect(with_(change)).toBeUndefined();
});
