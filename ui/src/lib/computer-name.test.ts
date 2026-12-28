import { expect, it } from "vitest";
import { computerName, nameComputer } from "./computer-name";

it("puts the computer's name into a message, also at the start and more than once", () => {
  expect(nameComputer("Update ftown on the selected computer to choose registered accounts.", "studio")).toBe("Update ftown on studio to choose registered accounts.");
  expect(nameComputer("The computer that runs this session is off. Start the computer that runs this session.", "$& mini")).toBe("$& mini is off. Start $& mini.");
  expect(nameComputer("Reconnect the selected computer.", undefined)).toBe("Reconnect the selected computer.");
});

it("calls a computer by the name it had, else by its hostname, else by its id", () => {
  const present = [{ bridgeId: "a", hostname: "alpha" }, { bridgeId: "u", hostname: "unknown" }];
  const known = new Map([["a", { name: "Studio" }], ["gone", { name: "attic" }], ["bare", { name: "bare" }]]);
  expect(computerName("a", known, present)).toBe("Studio");
  expect(computerName("gone", known, present)).toBe("attic");
  expect(computerName("a", new Map([["a", { name: "a" }]]), present)).toBe("alpha"); // only the id was known
  expect(computerName("a", new Map(), present)).toBe("alpha");
  expect(["u", "bare", "new"].map(id => computerName(id, known, present))).toEqual(["u", "bare", "new"]);
});
