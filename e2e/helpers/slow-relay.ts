import type { Page } from "@playwright/test";
import { relaySocket } from "./pq-transport";

/** Makes this page's relay slower by `oneWay` ms in each direction. Messages keep their order; the bridge's own connection stays fast. */
export async function slowRelay(page: Page, oneWay: number) {
  await page.routeWebSocket(relaySocket, client => {
    const server = client.connectToServer();
    let open = true;
    const later = (run: () => void) => { setTimeout(() => { if (open) run(); }, oneWay); };
    client.onMessage(message => later(() => server.send(message)));
    server.onMessage(message => later(() => client.send(message)));
    client.onClose(() => { open = false; void server.close(); });
    server.onClose(() => { open = false; void client.close(); });
  });
}
