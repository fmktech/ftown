import { expect, it } from "vitest";
import { nameComputer } from "./computer-name";

it("puts the computer's name into a message, also at the start and more than once", () => {
  expect(nameComputer("Update ftown on the selected computer to choose registered accounts.", "studio")).toBe("Update ftown on studio to choose registered accounts.");
  expect(nameComputer("The computer that runs this session is off. Start the computer that runs this session.", "$& mini")).toBe("$& mini is off. Start $& mini.");
  expect(nameComputer("Reconnect the selected computer.", undefined)).toBe("Reconnect the selected computer.");
});
