// @vitest-environment jsdom
/** The board of a project comes after the first terminal: what the person sees until it is here, and who has the keyboard then. */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { OpenBoard } from "./OpenBoard";

const net = vi.hoisted(() => ({ here: undefined as unknown, asked: [] as { come: () => void; fail: () => void }[], parts: {} as Record<string, unknown> }));
vi.mock("@/lib/management-loader", () => ({
  managementHere: () => net.here,
  loadManagement: () => new Promise((come, no) => { net.asked.push({ come: () => { net.here = net.parts; come(net.parts); }, fail: () => no(new Error("offline")) }); }),
}));
beforeAll(async () => { net.parts = { ProjectBoardPanel: (await import("./ProjectBoardPanel")).ProjectBoardPanel }; }, 60_000);
beforeEach(() => { net.here = undefined; net.asked = []; });
afterEach(() => { cleanup(); localStorage.clear(); });

const close = vi.fn(), board = () => screen.getByRole("region", { name: /^Harbor ?board$/ });
const page = <><input aria-label="Filter" /><OpenBoard project={{ id: "p", name: "Harbor", bridgeId: "birch" }} online={false} send={vi.fn()} sessions={[]} attentionIds={new Set()} cacheKey="a" close={close} /></>;
const isHere = () => screen.queryByRole("button", { name: "Back to workspace" }) !== null;

it("is the board at once, with the keyboard, when the code is here", () => {
  net.here = net.parts; render(page);
  expect(isHere()).toBe(true); expect(net.asked).toHaveLength(0); expect(document.activeElement).toBe(board());
});

it("names the project and says that it loads, then is the board, and the keyboard goes along", async () => {
  render(page);
  expect(isHere()).toBe(false); expect(screen.getByRole("status").textContent).toBe("Loading…"); expect(document.activeElement).toBe(board());
  await act(async () => net.asked[0].come());
  expect(isHere()).toBe(true); expect(document.activeElement).toBe(board());
});

it("does not take the keyboard from who types at another place by then", async () => {
  render(page); const filter = screen.getByLabelText("Filter"), taken = vi.fn(); filter.focus(); filter.addEventListener("blur", taken);
  await act(async () => net.asked[0].come());
  expect(isHere()).toBe(true); expect(document.activeElement).toBe(filter); expect(taken).not.toHaveBeenCalled();
});

it("can be tried again or left when it could not be loaded", async () => {
  render(page); await act(async () => net.asked[0].fail());
  expect(screen.getByRole("status").textContent).toBe("This could not be loaded. Check the connection.");
  fireEvent.click(screen.getByRole("button", { name: "Close" })); expect(close).toHaveBeenCalledOnce();
  const again = screen.getByRole("button", { name: "Try again" }); again.focus(); fireEvent.click(again);
  await act(async () => net.asked[1].come());
  expect(isHere()).toBe(true); expect(document.activeElement).toBe(board());
});
