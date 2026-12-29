// @vitest-environment jsdom
/** A window whose code comes later: what the person sees until it is there. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Later } from "./Later";

const net = vi.hoisted(() => ({ here: undefined as unknown, asked: [] as { come: (parts: unknown) => void; fail: () => void }[] }));
vi.mock("@/lib/management-loader", () => ({ managementHere: () => net.here, loadManagement: () => new Promise((come, no) => { net.asked.push({ come, fail: () => no(new Error("offline")) }); }) }));
const parts = { SkillsPage: () => <p>All skills</p> };
beforeEach(() => {
  net.here = undefined; net.asked = [];
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); this.querySelector("button")?.focus(); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
});
afterEach(() => { cleanup(); document.body.replaceChildren(); });
const close = vi.fn(), show = () => render(<Later name="Skills" close={close}>{({ SkillsPage }) => <SkillsPage computers={[]} send={vi.fn()} close={close} />}</Later>);

it("is the window itself at once when the code is here", () => {
  net.here = parts; show();
  expect(screen.getByText("All skills")).toBeTruthy(); expect(screen.queryByRole("dialog")).toBeNull(); expect(net.asked).toEqual([]);
});

it("says that it loads, then is the window, with the keyboard back where it was", async () => {
  const opener = document.body.appendChild(document.createElement("button")); opener.focus(); show();
  expect(screen.getByRole("dialog", { name: "Skills" })).toBeTruthy(); expect(screen.getByRole("status").textContent).toBe("Loading…");
  await act(async () => net.asked[0].come(parts));
  expect(screen.getByText("All skills")).toBeTruthy(); expect(screen.queryByRole("dialog")).toBeNull(); expect(document.activeElement).toBe(opener);
});

it.each<[string, () => void]>([
  ["with the button", () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); }],
  ["by itself when the net is back", () => { fireEvent(window, new Event("online")); }],
])("says when it could not be loaded, and tries again %s", async (_, again) => {
  show(); await act(async () => net.asked[0].fail());
  expect(screen.getByRole("status").textContent).toBe("This could not be loaded. Check the connection."); expect(net.asked).toHaveLength(1);
  act(again); expect(screen.getByRole("status").textContent).toBe("Loading…");
  await act(async () => net.asked[1].come(parts)); expect(screen.getByText("All skills")).toBeTruthy();
});

it("closes while it loads, by button and by Escape, and nothing opens later", async () => {
  const { unmount } = show(); close.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Close" })); fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(close).toHaveBeenCalledTimes(2); unmount();
  await act(async () => net.asked[0].come(parts)); expect(screen.queryByText("All skills")).toBeNull();
});
