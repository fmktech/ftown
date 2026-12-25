// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { InboxEntry } from "./SessionInbox";
import { WorkspaceNotifications } from "./WorkspaceNotifications";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

it("notifies once for a new human attention item in a background workspace after opting in", async () => {
  const display = vi.fn();
  class BrowserNotification {
    static permission: NotificationPermission = "default";
    static async requestPermission() { return this.permission = "granted"; }
    constructor(title: string, options?: NotificationOptions) { display(title, options); }
  }
  vi.stubGlobal("Notification", BrowserNotification);
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const openInbox = vi.fn();
  const entry = (id: string, receivedAt: number, route?: "parent") => ({
    session: { id }, notice: { attentionId: id, receivedAt, route },
  }) as InboxEntry;
  const props = { workspaceId: "workspace", openInbox };
  const view = render(<WorkspaceNotifications {...props} entries={[]} waitingCount={0} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Enable desktop notifications" })); });
  const history = [entry("old", Date.now() - 60_000), entry("parent", Date.now() + 1, "parent")];
  view.rerender(<WorkspaceNotifications {...props} entries={history} waitingCount={1} />);
  expect(display).not.toHaveBeenCalled();
  const entries = [entry("human", Date.now() + 1), ...history];
  await act(async () => { view.rerender(<WorkspaceNotifications {...props} entries={entries} waitingCount={2} />); });
  await act(async () => { view.rerender(<WorkspaceNotifications {...props} entries={[...entries]} waitingCount={2} />); });
  expect(display).toHaveBeenCalledExactlyOnceWith("FTown attention", expect.objectContaining({ icon: "/workspace/icon-192.png" }));
});
