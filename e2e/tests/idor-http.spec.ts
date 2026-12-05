import { expect } from "@playwright/test";
import { test } from "../helpers/fixtures";
import { bridgeApiFetch, readBridgePointer } from "../helpers/bridge-api";
import { UI_BASE_URL } from "../helpers/config";

test.describe("GROUP 1 — bridge loopback API guards", () => {
  test("wrong Host ⇒ 421 (Misdirected Request)", async () => {
    const res = await bridgeApiFetch("GET", "/api/sessions", { host: "evil.example.com" });
    expect(res.status, "spoofed Host must be rejected with 421").toBe(421);
  });

  test("hostile Origin is rejected by security discovery and envelope routes", async () => {
    for (const [method, path] of [["GET", "/api/security/info"], ["POST", "/api/security/envelope"]]) {
      const res = await bridgeApiFetch(method, path, { origin: "http://evil.example.com", body: method === "POST" ? {} : undefined });
      expect(res.status, `${method} ${path} must reject a hostile Origin`).toBe(403);
    }
    const allowed = await bridgeApiFetch("GET", "/api/security/info", { origin: UI_BASE_URL });
    expect(allowed.status, "security discovery accepts the configured browser origin").toBe(200);
  });

  test("plaintext business API without a bearer requires encryption", async () => {
    const res = await bridgeApiFetch("GET", "/api/sessions", { bearer: null });
    expect(res.status).toBe(426);
    expect(res.body).toEqual({ error: "upgrade_required", code: "upgrade_required" });
  });

  test("plaintext business API with wrong or valid hook bearer still requires encryption", async () => {
    for (const bearer of ["wrong-token-xxxx", readBridgePointer().token]) {
      const res = await bridgeApiFetch("GET", "/api/sessions", { bearer });
      expect(res.status).toBe(426);
      expect(res.body).toEqual({ error: "upgrade_required", code: "upgrade_required" });
    }
    const hostileOrigin = await bridgeApiFetch("GET", "/api/sessions", { origin: "http://evil.example.com" });
    expect(hostileOrigin.status, "plaintext business routes cannot bypass encryption through Origin headers").toBe(426);
  });

  test("positive control: approved encrypted loopback request ⇒ 200", async () => {
    const res = await bridgeApiFetch("GET", "/api/sessions", {});
    expect(res.status, "approved encrypted endpoints must retain business API access").toBe(200);
  });
});
