import { expect, it } from "vitest";
import { jumpKey, jumpKeyLabel } from "./jump-keys";

const press = (key: string, held: Partial<Record<"metaKey" | "ctrlKey" | "shiftKey" | "altKey", boolean>>, code = "") =>
  ({ key, code, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...held });

it("uses Cmd+K and Cmd+J on a Mac and leaves Ctrl+K and Ctrl+J to the shell", () => {
  expect(jumpKey(press("k", { metaKey: true }), true)).toBe("search");
  expect(jumpKey(press("j", { metaKey: true }), true)).toBe("next");
  for (const key of ["k", "j"]) {
    expect(jumpKey(press(key, { ctrlKey: true }), true)).toBeNull();
    expect(jumpKey(press(key, { metaKey: true, shiftKey: true }), true)).toBeNull();
    expect(jumpKey(press(key, { metaKey: true, altKey: true }), true)).toBeNull();
    expect(jumpKey(press(key, {}), true)).toBeNull();
  }
});
it("uses Ctrl+Shift+K and Ctrl+Shift+J elsewhere and leaves the shell's keys alone", () => {
  expect(jumpKey(press("K", { ctrlKey: true, shiftKey: true }), false)).toBe("search");
  expect(jumpKey(press("J", { ctrlKey: true, shiftKey: true }), false)).toBe("next");
  for (const key of ["k", "j"]) {
    expect(jumpKey(press(key, { ctrlKey: true }), false)).toBeNull();
    expect(jumpKey(press(key, { altKey: true }), false)).toBeNull();
    expect(jumpKey(press(key, { metaKey: true }), false)).toBeNull();
    // AltGr reports Ctrl+Alt on Windows.
    expect(jumpKey(press(key, { ctrlKey: true, shiftKey: true, altKey: true }), false)).toBeNull();
  }
});
it("follows the letter on the key, and its position only when the layout has no Latin letters", () => {
  expect(jumpKey(press("k", { metaKey: true }, "KeyV"), true)).toBe("search");
  expect(jumpKey(press("t", { metaKey: true }, "KeyK"), true)).toBeNull();
  expect(jumpKey(press("л", { metaKey: true }, "KeyK"), true)).toBe("search");
  expect(jumpKey({ ...press("k", { metaKey: true }), isComposing: true }, true)).toBeNull();
});
it("names the keys of the platform", () => {
  expect([jumpKeyLabel("search", true), jumpKeyLabel("next", true)]).toEqual(["⌘K", "⌘J"]);
  expect([jumpKeyLabel("search", false), jumpKeyLabel("next", false)]).toEqual(["Ctrl+Shift+K", "Ctrl+Shift+J"]);
});
