import { createSocket, type Socket } from "node:dgram";
import type { Page } from "@playwright/test";

/**
 * Stands between the page and one computer on their direct connection, as a router does. After `newPort` the computer sees the page at
 * another port, and what it still sends to the old one is lost.
 */
export class Router {
  private outside!: Socket;
  private page?: { address: string; port: number };
  /** While true nothing passes in either direction. */
  silent = false;
  /** While true what the page sends arrives, and what the computer answers is lost. */
  answersLost = false;
  /** While true what the page sends is lost as well: only the checks of the connection pass, so the browser calls it alive. */
  requestsLost = false;
  /** Called instead of passing on the next data from the computer, which is lost. */
  onData?: () => void;
  private constructor(private readonly inside: Socket, private readonly address: string) {}

  static async open(address: string, port: number) {
    const router = new Router(await bound(address), address);
    router.outside = router.listen(await bound(address));
    router.inside.on("message", (packet, from) => { router.page = from; if (!router.silent && !(router.requestsLost && packet[0] > 3)) router.outside.send(packet, port, address); });
    return router;
  }
  private listen(socket: Socket) {
    return socket.on("message", packet => {
      if (this.silent) return;
      // The first byte tells data (DTLS) from the checks of the connection (STUN).
      const data = packet[0] > 3;
      if (data && this.answersLost) return;
      if (data && this.onData) { const lost = this.onData; this.onData = undefined; lost(); }
      else if (this.page) this.inside.send(packet, this.page.port, this.page.address);
    });
  }
  get port() { return this.inside.address().port; }
  async newPort() {
    const next = this.listen(await bound(this.address)), old = this.outside;
    this.outside = next;
    old.close();
  }
  close() { this.inside.close(); this.outside.close(); }
}
async function bound(address: string) {
  const socket = createSocket("udp4");
  await new Promise<void>(resolve => socket.bind(0, address, resolve));
  return socket;
}

/** Puts every direct connection of the page behind a router of its own. While `blocked` says so, a new one gets nothing through. */
export async function behindRouters(page: Page, blocked = () => false) {
  const routers: Router[] = [];
  await page.exposeFunction("openRouter", async (address: string, port: number) => {
    const router = await Router.open(address, port);
    router.silent = blocked();
    routers.push(router);
    return router.port;
  });
  await page.addInitScript(() => {
    const { openRouter } = window as unknown as { openRouter(address: string, port: number): Promise<number> };
    const connection = RTCPeerConnection.prototype, setRemote = connection.setRemoteDescription;
    const local = Object.getOwnPropertyDescriptor(connection, "localDescription")!;
    const candidates = /a=candidate:.*\r\n/g;
    // The computer does not learn the addresses of the page, so it cannot go around the router.
    Object.defineProperty(connection, "localDescription", { get(this: RTCPeerConnection) {
      const own = local.get!.call(this) as RTCSessionDescription | null;
      return own && { type: own.type, sdp: own.sdp.replace(candidates, "") };
    } });
    connection.setRemoteDescription = async function (this: RTCPeerConnection, answer: RTCSessionDescriptionInit) {
      const direct = answer.sdp!.match(candidates)?.find(line => / udp .* typ host/i.test(line) && /^\d+(\.\d+){3}$/.test(line.split(" ")[4]) && !line.split(" ")[4].startsWith("127."));
      if (!direct) throw new Error("No IPv4 address of the computer");
      const fields = direct.split(" ");
      fields[5] = String(await openRouter(fields[4], Number(fields[5])));
      return Reflect.apply(setRemote, this, [{ type: answer.type, sdp: answer.sdp!.replace(candidates, line => line === direct ? fields.join(" ") : "") }]);
    } as typeof setRemote;
  });
  return routers;
}
