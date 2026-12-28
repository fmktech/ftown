// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog";

beforeEach(() => { HTMLDialogElement.prototype.showModal = function () { this.open = true; }; HTMLDialogElement.prototype.close = function () { this.open = false; }; });
afterEach(cleanup);
const long = "linux-build-server-frankfurt-02.internal.example";

it("a long name of a computer does not make the window wider than the phone", () => {
  const props = { project: "Webshop", computers: [{ id: "a", label: long }], allowed: undefined, changeBridges: vi.fn(), changeName: vi.fn(), close: vi.fn(),
    storageHomes: [{ id: "p", home: "studio", available: true, destinations: [{ id: "a", label: long }], move: vi.fn() }] } as unknown as ComponentProps<typeof ProjectSettingsDialog>;
  const { container } = render(<ProjectSettingsDialog {...props} />);
  // A group of fields is as wide as its longest word unless it is told otherwise.
  const groups = [...document.querySelectorAll("fieldset")];
  expect(groups).toHaveLength(3); for (const group of groups) expect(group.classList.contains("min-w-0")).toBe(true);
  expect(screen.getAllByText(long)[0].className).toContain("[overflow-wrap:anywhere]");
  for (const button of container.ownerDocument.querySelectorAll("button")) expect(/touch-size|min-h-11 min-w-11/.test(button.className), button.textContent!).toBe(true);
});
