import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { E2E_DIR } from "../helpers/config";
import { bridgeApiFetch, waitForSessionId } from "../helpers/bridge-api";
import { test } from "../helpers/fixtures";
import { terminalRoundTrip, withShells } from "../helpers/pq-transport";
import { loginWorkspace } from "../helpers/pq-workspace";
import { behindRouters } from "../helpers/router";

/** What the page saw, with its own clock. The tests judge by this, not by how fast the machine is. */
interface Seen {
  /** Just before the line is broken. */
  since: number;
  enteredAt?: number;
  /** Each new text about typed input. */
  said: { text: string; at: number }[];
  /** The terminal is on the relay for the first time. `closed`: a direct connection was closed by then. */
  relay?: { at: number; closed: boolean; longestPause: number; sockets: number };
}
type Watched = { peers: RTCPeerConnection[]; sockets: number; seen: Seen };

/** Input that was not sent goes by itself for so long (HOLD_MS of the page). */
const BY_ITSELF_MS = 10_000;
/** With a pause this long in the page the step to the relay is given up on purpose: the device may have slept. */
const PAUSE_MS = 500;
/** An idle connection is ended by its own heartbeat at the earliest, which comes every 30 s: before this time only the one in use can be closed. */
const IDLE_MS = 20_000;

/** Call before the page is opened. */
async function keepLines(page: Page) {
  await page.addInitScript(() => {
    const watched = window as unknown as Watched, Peer = window.RTCPeerConnection, Socket = window.WebSocket;
    watched.peers = []; watched.sockets = 0;
    window.RTCPeerConnection = class extends Peer { constructor(...args: ConstructorParameters<typeof Peer>) { super(...args); watched.peers.push(this); } };
    window.WebSocket = class extends Socket { constructor(...args: ConstructorParameters<typeof Socket>) { super(...args); watched.sockets++; } };
  });
}

const watch = (page: Page) => page.evaluate(() => {
  const watched = window as unknown as Watched, seen: Seen = watched.seen = { since: Date.now(), said: [] }, before = watched.sockets;
  const present = watched.peers.filter(peer => peer.connectionState === "connected");
  if (!present.length) throw new Error("No direct connection to watch");
  window.addEventListener("keydown", event => { if (event.key === "Enter") seen.enteredAt ??= Date.now(); }, true);
  let last = Date.now(), longestPause = 0;
  const pause = () => { longestPause = Math.max(longestPause, Date.now() - last); last = Date.now(); };
  setInterval(pause, 50);
  new MutationObserver(() => {
    const text = document.querySelector('[data-testid="held-input"] [role="status"]')?.textContent;
    if (text && seen.said.at(-1)?.text !== text) seen.said.push({ text, at: Date.now() });
    if (seen.relay || !document.querySelector('[data-testid="terminal-header"] button[aria-label="E2E Writer, Encrypted relay"]')) return;
    pause();
    seen.relay = { at: Date.now(), closed: present.some(peer => peer.signalingState === "closed"), longestPause, sockets: watched.sockets - before };
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["aria-label"] });
});
const seenBy = (page: Page) => page.evaluate(() => (window as unknown as Watched).seen);

/**
 * The direct connection passes nothing on any more, but the browser still calls it alive. The page has to find that out by what was
 * typed and gets no answer, and to go on over the relay without waiting for the end of that connection. The person is told meanwhile.
 * The line runs once. What did arrive is never offered. A single key that did not arrive goes by itself if the screen is the one it
 * was typed for and the key is not too old; otherwise it is the person's to send. So is the rest of a line whose beginning arrived.
 */
for (const { what, typedBefore, requestsLost, changes = false, offered } of [
  { what: "Enter is lost", typedBefore: true, requestsLost: true, offered: "when old" },
  { what: "Enter is lost while the screen changes", typedBefore: true, requestsLost: true, changes: true, offered: "always" },
  { what: "the answer to Enter is lost", typedBefore: true, requestsLost: false, offered: "never" },
  { what: "only the beginning of a line arrives", typedBefore: false, requestsLost: false, offered: "always" },
]) {
  test(`a direct connection dies unnoticed and ${what}: the page goes on over the relay, the line runs once`, async ({ page }) => {
    test.setTimeout(150_000);
    const id = randomUUID().slice(0, 8), name = `Still ${id}`, file = join(E2E_DIR, `.bridge-home/ran-${id}`);
    // What breaks the connection stops new ones as well, so the terminal stays on the relay.
    let broken = false;
    const routers = await behindRouters(page, () => broken);
    await keepLines(page);
    try {
      await loginWorkspace(page, { face: "classic", bridge: "writer" });
      await withShells([name], async () => {
        await page.getByRole("button", { name: /^Account: / }).click();
        await page.getByRole("button", { name: "Map view" }).click();
        await page.getByRole("button", { name: new RegExp(`^${name}, `) }).click();
        await terminalRoundTrip(page);
        const bar = page.getByTestId("terminal-header"), way = (text: string) => bar.getByRole("button", { name: `E2E Writer, ${text}` });
        await expect(way("Direct connection")).toBeVisible({ timeout: 45_000 });
        await terminalRoundTrip(page);
        const change = `${file}-change`;
        if (changes) {
          await page.keyboard.type(`( until [ -e '${change}' ]; do sleep 0.1; done; printf 'ANOTHER%s\\n' SCREEN ) &`);
          await page.keyboard.press("Enter");
          await terminalRoundTrip(page);
        }
        const line = `echo ran >> '${file}' #${id}`, rows = page.locator(".xterm:visible .xterm-rows");
        if (typedBefore) { await page.keyboard.type(line); await expect(rows).toContainText(`#${id}`); }
        await watch(page);
        broken = true;
        for (const router of routers) { router.answersLost = true; router.requestsLost = requestsLost; }
        if (changes) {
          // The computer has another screen before Enter is pressed, and the page cannot know.
          const session = await waitForSessionId(name);
          writeFileSync(change, "");
          await expect.poll(async () => JSON.stringify((await bridgeApiFetch("GET", `/api/sessions/${session}/screen`)).body)).toContain("ANOTHERSCREEN");
          await expect(rows).not.toContainText("ANOTHERSCREEN");
        }
        if (!typedBefore) await page.keyboard.type(line);
        await page.keyboard.press("Enter");
        await expect(way("Encrypted relay")).toBeVisible({ timeout: 45_000 });
        const send = page.getByRole("button", { name: "Send", exact: true }), ran = () => existsSync(file) && readFileSync(file, "utf8");
        await expect.poll(async () => !!ran() || await send.isVisible(), { timeout: 20_000 }).toBe(true);
        if (await send.isVisible()) await send.click();
        await expect.poll(ran, { timeout: 20_000 }).toBe("ran\n");
        await expect(send).toBeHidden();

        const { since, said, relay, enteredAt } = await seenBy(page), after = (at: number) => at - enteredAt!, unsent = said.find(({ text }) => / not sent(?! yet)/.test(text));
        const quick = relay!.longestPause < PAUSE_MS && !relay!.sockets && relay!.at - since < IDLE_MS;
        test.info().annotations.push({ type: "seen by the page", description: `relay ${after(relay!.at)} ms after Enter, ${unsent ? `Send after ${after(unsent.at)} ms` : "without Send"}; longest pause ${relay!.longestPause} ms, ${relay!.sockets} new relay connections: order ${quick ? "checked" : "NOT CHECKED"}` });
        console.log(test.info().annotations.at(-1)!.description);
        const meanwhile = said.filter(({ at }) => at <= relay!.at && at !== unsent?.at).map(({ text }) => text);
        expect(meanwhile.length, "the person is told before the relay carries the terminal").toBeGreaterThan(0);
        for (const text of meanwhile) expect(text).toMatch(/ not (confirmed|sent) yet$/);
        // Not after a standstill of the page, nor when the relay itself was silent and was replaced: then the old way is the right one.
        // The other computer has a direct connection too, which is idle and broken as well.
        if (quick) expect(relay!.closed, "a direct connection was closed before the relay took over").toBe(false);
        if (offered === "never") expect(unsent).toBeUndefined();
        else if (offered === "always") { if (after(relay!.at) > 0) expect(unsent).toBeDefined(); } // else the end of the line was typed over the relay
        else if (unsent) expect(after(unsent.at), "Send although the key was new").toBeGreaterThanOrEqual(BY_ITSELF_MS);
        else expect(after(relay!.at), "an old key went by itself").toBeLessThan(BY_ITSELF_MS);
        await terminalRoundTrip(page);
        expect(readFileSync(file, "utf8")).toBe("ran\n");
      });
    } finally { for (const router of routers) router.close(); }
  });
}
