# Legacy AWS Centrifugo config deployment

## Required runtime upgrade before config deployment

The committed template uses Centrifugo **6.10.2** configuration. The remote
helper rejects old, prerelease or unparseable binary versions before backing up,
installing configuration or restarting anything. It does not install binaries
or recreate Docker containers. An operator must first prepare a matching patched
binary/image and v6 config together on the intended host; the current v5 service
is not remediated merely by merging this PR. Do not start the patched image with
an old v5 config or feed the v6 template to a v5 binary.

The four existing GitHub secret names/placeholders are unchanged. Rendering now
checks `client.token.hmac_secret_key`, `http_api.key`, `admin.password` and
`admin.secret`; ACME settings live under `http_server.tls_autocert`. This retains
legacy TLS/admin/API policy rather than expanding the hardened Fly surface.

Validate with the pinned binary and reject unknown-key warnings before any
cutover. Rollback pairs the previous binary/image with its matching previous
configuration. Restart loses in-memory channel history, as before; no persistent
schema migration is introduced.


> This is the legacy AWS/EC2 runbook. New deployments use the hardened Fly.io
> package and cutover procedure in
> [`centrifugo-fly-rollout.md`](./centrifugo-fly-rollout.md). Keep this runbook
> until the Fly migration has passed its rollback window.

This is a **manual fallback deployment**, not an automatic production sync.
Merging configuration or deploy-script changes never contacts the AWS host.
The Fly workflow automatically validates the committed configurations without
production secrets; actual Fly deployment also requires a separate manual action.

The older AWS endpoint remains available as a documented fallback procedure, but
its current health and role must be verified before use. Network timeouts do not
prove it has been decommissioned. This workflow does not change DNS or choose the
broker used by browsers or bridges. See the [Fly rollout runbook](centrifugo-fly-rollout.md)
for the observed routing and cutover prerequisites.

The template remains the source of truth for an explicitly requested config sync.
It retains the namespace set needed by the application; successful validation or
a merge alone does not prove the remote host is running that configuration.

---

## Components

| Path | Role |
| --- | --- |
| `centrifugo/config.prod.json` | Committed **template**. The four secret fields are explicit `__CENTRIFUGO_*__` placeholders; CI renders them from GitHub secrets. |
| `centrifugo/config.json` | Local dev config (docker-compose). Obviously-dev placeholder values, never used in prod. |
| `.github/workflows/deploy-centrifugo.yml` | Explicit manual AWS deployment on `main` (render → validate → deploy → health → rollback). |
| `scripts/deploy/centrifugo-remote.sh` | Runs **on the host**; self-detects layout, swaps config, restarts, rolls back. |
| GitHub Actions **secrets** | The four Centrifugo secret values + the SSH private key. |
| GitHub Actions **variables** | The intended host, SSH user and required trusted host-key pin (non-secret). |

The template is deliberately un-ignored in `.gitignore`
(`!centrifugo/config.prod.json`) so it is tracked and CI can check it out. Every
other `config.prod.json` and all of `.secrets/` stay ignored.

---

## How the pipeline works

Trigger: manual `workflow_dispatch` only, on branch **`main`**, with the boolean
**`deploy_legacy_aws` explicitly enabled**. Its default is `false`: a default
manual run skips the entire deployment job and reads no deployment secrets or
contacts the host. The job also rejects non-`main` refs. There are no `push`,
`pull_request`, `pull_request_target` or `workflow_run` deployment triggers.

Pushes and pull requests touching the legacy config, workflow or deploy scripts
instead trigger the existing **Validate Centrifugo for Fly** validation
job. That validation uses placeholder data and no production credentials; it
neither deploys Fly nor contacts AWS. A concurrency group still serializes
explicit AWS deploys, with `permissions: contents: read`.

1. **Checkout** the repo.
2. **Render** — a small Python step reads `centrifugo/config.prod.json` and
   replaces each `__CENTRIFUGO_*__` placeholder with the matching GitHub secret.
   It **fails** if any secret is empty or if any `__` placeholder survives, and
   it **never prints** the rendered file (only field/env names). Output is
   written mode `0600` outside the checkout.
3. **Validate** — `jq empty` on the rendered JSON, then `centrifugo checkconfig`
   inside the pinned `centrifugo/centrifugo:v6.10.2` image. `checkconfig` is a purely **structural**
   check, so it runs against the committed **placeholder template** — the
   real-secret render is never mounted into the third-party image.
4. **Install SSH key** — the `CENTRIFUGO_SSH_KEY` secret is written to a `600`
   keyfile in the runner temp dir.
5. **Deploy** — create a `700` per-run scratch dir on the host, `scp` the
   rendered config into it and `chmod 600`, `scp` `centrifugo-remote.sh`, then
   `ssh` runs the remote script against the uploaded config path.
6. **Health + rollback** happen inside the remote script (see below). The remote
   script also self-deletes the uploaded secret config on exit.
7. **Cleanup** (`if: always()`) removes the host scratch dir (best-effort) and
   deletes the local SSH keyfile.

Any error fails the job loudly.

**SSH host-key verification.** The workflow requires the repo variable
`CENTRIFUGO_KNOWN_HOSTS` (host public keys are not secret):

- The key is pinned and the handshake uses `StrictHostKeyChecking=yes` to
  authenticate the host before uploading rendered secrets.
- Obtain the correct host public key from a trusted, previously verified
  `known_hosts` entry or an authenticated administrative channel. Verify its
  fingerprint independently against the intended AWS host. A fresh unauthenticated
  `ssh-keyscan` result is not sufficient evidence of identity.
- Store only that verified entry, including the correct host name/address:

  ```sh
  ssh-keygen -lf path/to/verified-centrifugo-known-hosts
  gh variable set CENTRIFUGO_KNOWN_HOSTS < path/to/verified-centrifugo-known-hosts
  ```

If this variable is absent or empty, the workflow fails before SSH/upload.
There is no trust-on-first-use fallback. Do not bypass this failure to make a
workflow green; provision a verified pin before requesting a real deployment.

### The remote script (`centrifugo-remote.sh`)

Because CI cannot know the host layout ahead of time, the script
**self-detects** it at deploy time rather than assuming:

1. **docker** — a running container whose image matches `centrifugo`. It reads
   the container's `-c`/`--config` arg (resolving a **relative** arg such as
   `-c config.json` against the container `WorkingDir`) and maps it to the host
   path via the container `Mounts`, backs it up (`.bak.<timestamp>`), atomically
   swaps in the new config, and `docker restart`s the container.
2. **systemd** — a service unit matching `centrifugo`. It reads the config path
   from the unit's `ExecStart -c` flag (default `/etc/centrifugo/config.json`),
   backs up + replaces with `sudo`, and `sudo systemctl restart`s.
3. **neither** — exits `1` printing exactly what was checked.

**Health check:** up to ~30 attempts, every 2s. Healthy = the process/container
is up **and** an HTTP probe answers on `/health` (`internal_port`), falling back
to the public websocket endpoint where **any** HTTP status (e.g. `400`) proves
Centrifugo is answering. For the **docker** layout the probe runs **inside the
container** (`docker exec … wget/curl`) so it is correct whether or not the host
publishes centrifugo's ports; a bridged container without published ports no
longer causes a spurious rollback. For a **systemd** layout the host loopback is
authoritative. When no HTTP client is available at all, it degrades to
process/container-running state rather than rolling back a config it cannot
disprove.

**Rollback:** on health failure the script restores the timestamped backup
(atomically, via a temp file + `mv`), restarts again, and exits `1`. The script
never prints the config (it only reads the numeric port fields).

### Hardening follow-up: `allowed_origins`

`centrifugo/config.prod.json` currently ships `allowed_origins: ["*"]` while the
admin UI (`admin: true`) is served on the public `443` port. Connections still
require a token (`allow_anonymous_connect_without_token: false`), so the main
residual surface is cross-origin/CSRF against the admin interface. This was left
as `*` **on purpose**: tightening it needs the real production UI origin(s) (the
Vercel app domain), which is not committed anywhere in this repo, and guessing
wrong would break live browser websocket connections. When the app origin is
known, restrict it to that origin plus the WSS hosts
(`https://centrifugo.webcraw.ai`, `https://wss.ftown.ia.br`) and re-deploy.

---

## Explicit fallback deployment

1. Confirm the intended AWS host is reachable and is still the correct fallback
   target. Verify its trusted host-key pin and all required secrets/variables;
   their presence is not assumed.
2. Prepare a matching Centrifugo **6.10.2 or newer** binary/image and v6 config.
   The remote script rejects an old/unknown runtime before modifying live state;
   this workflow does not perform the binary upgrade.
3. GitHub → **Actions** → **Deploy centrifugo config** → **Run workflow** →
   branch **`main`** → explicitly check **`deploy_legacy_aws`**.
   Leaving it unchecked skips deployment. Merging a PR never starts AWS deployment.
4. Watch `render OK` → `checkconfig` → verified runtime → detected layout →
   backup/restart → `deploy OK`. Verify the intended application's realtime
   behavior after success; configuration validation alone is not a live check.

The hosted relay uses the `wsr` namespace. Workspace rendezvous issues one
subscription grant per peer pair. Deploy the same workspace-only channel
configuration to every public relay serving this hostname.

---

## GitHub secrets & variables

Verify these exact names before requesting deployment; configuration is not
assumed to be complete. The commands below read values from files or stdin so
**nothing is echoed** to your terminal or shell history. Requires the
GitHub CLI (`gh auth login` first) run from inside the repo.

**Secrets** (values are secret):

| Name | Value source |
| --- | --- |
| `CENTRIFUGO_SSH_KEY` | `.secrets/centrifugo.pem` (the deploy SSH private key). |
| `CENTRIFUGO_TOKEN_HMAC_SECRET_KEY` | Centrifugo JWT HMAC secret. |
| `CENTRIFUGO_API_KEY` | Centrifugo server HTTP API key. |
| `CENTRIFUGO_ADMIN_PASSWORD` | Centrifugo admin web UI password. |
| `CENTRIFUGO_ADMIN_SECRET` | Centrifugo admin web UI secret. |

**Variables** (non-secret):

| Name | Value |
| --- | --- |
| `CENTRIFUGO_HOST` | `ec2-56-124-107-237.sa-east-1.compute.amazonaws.com` |
| `CENTRIFUGO_SSH_USER` | `ec2-user` |
| `CENTRIFUGO_KNOWN_HOSTS` | **Required** verified host public-key entry for the intended host. Empty/missing values fail before SSH; no TOFU or fresh-keyscan fallback. |

```sh
# SSH private key (straight from the gitignored keyfile):
gh secret set CENTRIFUGO_SSH_KEY < .secrets/centrifugo.pem

# The four Centrifugo secret values (pipe each in from a file so it never prints):
gh secret set CENTRIFUGO_TOKEN_HMAC_SECRET_KEY < path/to/token_hmac_secret_key
gh secret set CENTRIFUGO_API_KEY               < path/to/api_key
gh secret set CENTRIFUGO_ADMIN_PASSWORD        < path/to/admin_password
gh secret set CENTRIFUGO_ADMIN_SECRET          < path/to/admin_secret

# Non-secret variables:
gh variable set CENTRIFUGO_HOST     --body 'ec2-56-124-107-237.sa-east-1.compute.amazonaws.com'
gh variable set CENTRIFUGO_SSH_USER --body 'ec2-user'

# Required host-key pin from the independently verified file described above:
gh variable set CENTRIFUGO_KNOWN_HOSTS < path/to/verified-centrifugo-known-hosts

# Verify (names only, never values):
gh secret list
gh variable list
```

---

## Reconnecting after a config change

Applying the relay config restarts Centrifugo and closes its WebSockets.
Enrolled bridges and browsers can reconnect with their current grants and
request fresh relay tokens through `/api/workspace/rendezvous`. Direct bridge
connections can continue while the relay restarts.

## Rotating the relay signing key

Coordinate the relay's `client.token.hmac_secret_key` with the web deployment's
`CENTRIFUGO_TOKEN_SECRET`. During the switch, the relay rejects tokens signed
with the previous key. Workspace enrollment is held in the bridge ledger and
remains valid. Verify an enrolled browser can obtain a fresh pair grant and
open a terminal through the updated relay.
