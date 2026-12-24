# ftown e2e

Playwright drives the hosted workspace UI against real bridge processes, PostgreSQL and Centrifugo. The shared fixture starts a workspace writer and member with isolated homes and tmux sockets. Each enrolled browser uses a Chromium virtual authenticator and an invitation approved by the writer. The multi-bridge scenario also runs against an independent workspace.

Coverage includes the public homepage and bookmarks, enrollment, workspace relay grants, both bridges’ terminals, attention, previews, mail, account retirement and project operations.

## Run locally

All ports and the public origin come from `env.sh`; the defaults are the CI
values (UI :3000 behind the TLS terminator :8444, origin `https://localhost:8444`).
WebAuthn needs a secure context (`https://…` trusted by the browser, or
`http://localhost`), and the passkey, the server's proof audience
(`FTOWN_PUBLIC_URL`), the browser bundle (`NEXT_PUBLIC_FTOWN_PUBLIC_URL`, build
time!) and the bridges' `--api-url` must all use the same origin. On a machine
where :3000 is taken, or without Linux NSS trust for the fixture certificate:

```bash
cd e2e
export E2E_DIR="$PWD" E2E_UI_PORT=3001 E2E_PUBLIC_URL=http://localhost:3001
export COMPOSE_PROJECT_NAME=ftown-e2e-local          # optional: isolate from other checkouts
set -a; source env.sh; set +a                        # also drops inherited FTOWN_*, TMUX*, CLAUDE_CONFIG_DIR...
npm ci
npm run infra:up                                     # needs :8000 :5432 free
node scripts/setup-db.mjs --reset
( cd ../ui && npm ci && npm run build )              # NEXT_PUBLIC_* are inlined: rebuild after changing the origin
( cd ../bridge && npm ci && npm run build )
npx playwright install chromium
bash scripts/start-services.sh
npx playwright test
```

Centrifugo only allows the origins in `centrifugo.config.json`
(`http://localhost:3000-3002`, `https://localhost:8444`): pick the UI port from
those. With an `https://` origin on a non-Linux host the Playwright config pins
the fixture certificate's SPKI (`--ignore-certificate-errors-spki-list`) so the
page is a valid secure context; on Linux (CI) the browser trusts it through the
isolated NSS store set up by `scripts/setup-browser-trust.mjs` (needs
`libnss3-tools`; `E2E_BROWSER_HOME` must be exactly `$E2E_DIR/.browser-home`).

Every test bridge (shared or test-owned) runs with a scratch HOME and data dir, a
private tmux socket directory (`/tmp/ftpk-XXXXXX`, recorded next to its PID) and
none of the caller's variables in `scripts/test-env/real-config-env.txt`
(`FTOWN_*`, `TMUX*`, `CLAUDE_*`, `CODEX_*`, `XDG_*_HOME` and others); the real
`~/.ftown`, harness settings and tmux server are never used, and teardown kills
only recorded PIDs and private tmux sockets. In a spec, start CLI children with
`isolatedEnv(home, { NAME: value })`, never with `...process.env`.

## Cleanup

```bash
bash scripts/stop-services.sh   # removes sessions through each owned bridge, then exact recorded PIDs + private tmux servers
npm run infra:down              # docker compose down -v (drops the throwaway Postgres database)
rm -rf certs *.log
```

Teardown also removes the scratch homes, `.isolated-bridges/` and
`.run-account.json`. A failed PID identity check preserves the homes and returns
failure for inspection.
