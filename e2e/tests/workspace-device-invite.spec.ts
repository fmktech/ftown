import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mapOf, openSecurity } from "../helpers/app";
import { test } from "../helpers/fixtures";
import { virtualAuthenticator, isolateClientSource } from "../helpers/passkey";
import { chooseFace, loginWorkspace, ownerCommand } from "../helpers/pq-workspace";

test.use({ trace: "off", screenshot: "off", video: "off" });

type Roster = { workspaceId: string; head: string; members: { id: string; role: string; label: string; account?: string }[] };

for (const face of ["classic", "map"] as const) test(`an authorized browser approves a scanned phone invitation and both devices appear in the signed access map (${face})`, async ({ page, browser }) => {
  test.setTimeout(180_000);
  const operator = "Laptop " + randomUUID();
  const phone = "Phone " + randomUUID();
  const snapshot = () => ownerCommand<Roster>("workspace", "status");
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await loginWorkspace(page, { face, browserLabel: operator });
    const device = (await snapshot()).members.find(m => m.role === "pq-browser" && m.label === operator)!;
    await openSecurity(page, face);
    await page.getByRole("button", { name: "Add device", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add a device" });
    const create = dialog.getByRole("button", { name: "Create invitation" });
    await create.click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.getByRole("img")).toHaveCount(0);

    await ownerCommand("workspace", "browser-devices", "grant-enrollment", device.id);
    await create.click();
    const qr = dialog.getByRole("img", { name: "Device invitation QR code" });
    await expect(qr).toBeVisible();
    const png = await qr.screenshot();

    await isolateClientSource(mobile);
    await mobile.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    const target = await mobile.newPage();
    const authenticator = await virtualAuthenticator(target);
    const [passkey] = await (await virtualAuthenticator(page)).credentials();
    await authenticator.addCredential(passkey);
    const entry = await target.goto("/");
    // A new phone has chosen nothing, and gets the map.
    if (face === "classic") await chooseFace(target, (await snapshot()).workspaceId, face);
    expect(entry?.headers()["permissions-policy"]).toBe("camera=(self), microphone=(), geolocation=()");
    const other = await target.request.get("/workspace/manifest.json");
    expect(other.headers()["permissions-policy"]).toBe("camera=(), microphone=(), geolocation=()");
    await target.getByLabel("Choose QR image").setInputFiles({ name: "invite.png", mimeType: "image/png", buffer: png });
    await expect(target.getByLabel("Device name")).toBeVisible();
    await target.getByRole("button", { name: "Close invitation" }).click();

    // Supply camera frames from the actual displayed QR, exercising browser video playback and decoding.
    await expect(target.getByRole("button", { name: "Scan QR code" })).toBeVisible();
    await target.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      // On the prototype: WebKit does not keep what is put on navigator.mediaDevices itself.
      Object.defineProperty(MediaDevices.prototype, "getUserMedia", { value: async () => {
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        const stream = canvas.captureStream(15);
        const draw = () => {
          if (!stream.active) return;
          context.drawImage(image, 0, 0);
          requestAnimationFrame(draw);
        };
        draw();
        return stream;
      } });
    }, png.toString("base64"));
    await target.getByRole("button", { name: "Scan QR code" }).click();
    await target.getByLabel("Device name").fill(phone);
    await target.getByRole("button", { name: "Prepare device" }).click();
    await target.getByRole("button", { name: "Use existing workspace passkey" }).click();
    await target.getByRole("button", { name: "Confirm with passkey" }).click();
    const code = target.getByLabel("Confirmation code");
    await expect(code).toHaveText(/^[A-F0-9]{10}$/);
    await expect(dialog.getByLabel("Device confirmation code")).toHaveText(await code.innerText());
    await expect(dialog.getByText(phone, { exact: true })).toBeVisible();
    // The mobile OS can reload the app while the user compares codes, then lose connectivity.
    const confirmedCode = await code.innerText();
    await target.reload();
    await expect(code).toHaveText(confirmedCode);
    await expect(target.getByText("Waiting for writer approval…", { exact: true })).toBeVisible();
    await mobile.setOffline(true);
    await expect(target.getByRole("button", { name: "Check approval" })).toBeVisible();
    await dialog.getByRole("button", { name: "Codes match · Approve" }).click();
    await expect(dialog.getByRole("status")).toContainText("Device approved");
    await dialog.getByRole("button", { name: "Close" }).click();
    const operatorMap = page.getByRole("region", { name: "Browser and computer access map" });
    await expect(operatorMap.getByText(phone, { exact: true })).toBeVisible({ timeout: 15_000 });
    await mobile.setOffline(false);
    await target.getByRole("button", { name: "Unlock with passkey" }).click();
    if (face === "map") await expect(mapOf(target)).toBeVisible({ timeout: 30_000 });
    await openSecurity(target, face, true);
    const map = target.getByRole("region", { name: "Browser and computer access map" });
    await expect(map.getByText(operator, { exact: true })).toBeVisible();
    await expect(map.getByText(phone, { exact: true })).toBeVisible();
    const joined = (await snapshot()).members.find(m => m.role === "pq-browser" && m.label === phone);
    expect(joined?.account).toBe(device.account);
    expect(joined?.id).not.toBe(device.id);
  } finally {
    await mobile.close();
    const roster = await snapshot();
    const joined = roster.members.find(m => m.role === "pq-browser" && m.label === phone);
    if (joined) await ownerCommand("workspace", "revoke", joined.id, "--head", roster.head);
  }
});
