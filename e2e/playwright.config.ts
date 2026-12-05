import { defineConfig, devices } from "@playwright/test";
import type { PlaywrightTestConfig } from "@playwright/test";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { E2E_DIR, UI_BASE_URL } from "./helpers/config";

// Defence in depth (env.sh already does this): specs spawn the ftown CLI with
// `{ ...process.env, HOME: <test bridge home> }`, so an inherited production
// bridge's FTOWN_* / tmux variables (a run started inside an ftown session) must
// never reach them. FTOWN_PUBLIC_URL / FTOWN_TRUSTED_PROXY are the harness's own
// settings and are kept.
for (const name of Object.keys(process.env)) {
  if ((name.startsWith("FTOWN_") && !["FTOWN_PUBLIC_URL", "FTOWN_TRUSTED_PROXY"].includes(name))
    || name === "TMUX" || name === "TMUX_PANE" || name === "TMUX_TMPDIR") delete process.env[name];
}

const expectedBrowserHome = resolve(E2E_DIR, ".browser-home");
const browserHome = process.env.E2E_BROWSER_HOME ?? expectedBrowserHome;
if (browserHome !== expectedBrowserHome) {
  throw new Error("E2E_BROWSER_HOME must be the canonical e2e/.browser-home path");
}

const linux = process.platform === "linux";
const https = UI_BASE_URL.startsWith("https:");
const certPath = resolve(E2E_DIR, "certs/cert.pem");

/**
 * Chromium must treat the public origin as a VALID secure context: WebAuthn is
 * refused on pages with certificate errors, so ignoreHTTPSErrors is not enough.
 * Linux (CI): the fixture certificate is trusted in an isolated NSS store under
 * E2E_BROWSER_HOME (scripts/setup-browser-trust.mjs). Elsewhere (local macOS)
 * the run either uses http://localhost (a secure context) or pins exactly the
 * fixture certificate's SPKI.
 */
function fixtureSpki(): string | null {
  if (linux || !https || !existsSync(certPath)) return null;
  const spki = new X509Certificate(readFileSync(certPath)).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("base64");
}
const spki = fixtureSpki();

const chromiumUse: NonNullable<PlaywrightTestConfig["use"]> = {
  ...devices["Desktop Chrome"],
  // Use bundled Chromium's new headless mode instead of the separate headless shell.
  channel: "chromium",
  launchOptions: {
    // Linux: trust only the fixture peer in the isolated browser NSS store.
    // Node keeps its own HOME, executable cache and artifact locations.
    env: linux
      ? {
          ...process.env,
          HOME: browserHome,
          XDG_DATA_HOME: resolve(browserHome, ".local/share"),
          XDG_CONFIG_HOME: resolve(browserHome, ".config"),
          XDG_CACHE_HOME: resolve(browserHome, ".cache"),
        }
      : { ...process.env },
    args: [
      // The bridge cannot resolve Chromium's mDNS host candidates. This lets
      // Test A exercise the direct WebRTC path without disabling TLS checks.
      "--disable-features=WebRtcHideLocalIpsWithMdns",
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      ...(spki ? [`--ignore-certificate-errors-spki-list=${spki}`] : []),
    ],
  },
};

// The external service script starts two bridges in one disposable workspace.
// Setup creates a shared passkey through PQ enrollment. Tests share the
// workspace but enroll independent browser installations, so run serially.
export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }], ["json", { outputFile: "test-results/results.json" }]],
  use: {
    // Bound blocked UI actions independently of long scenario timeouts.
    actionTimeout: 15_000,
    baseURL: UI_BASE_URL,
    trace: "retain-on-failure",
    video: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "setup",
      testMatch: /account\.setup\.ts$/,
      use: chromiumUse,
    },
    {
      name: "chromium",
      dependencies: ["setup"],
      use: chromiumUse,
    },
  ],
});
