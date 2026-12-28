# ftown

A remote CLI agent orchestrator that lets you manage and stream **Claude Code, Cursor Agent, Codex, Grok, Muse Code, Antigravity, Pi, Oh My Pi (OMP), Kimi Code, opencode,** and shell sessions through a web dashboard. Each terminal connects to the bridge that owns its session. Open [ftown.ia.br](https://ftown.ia.br/) in an enrolled browser or installed PWA to access your workspace.

## Set up your first hosted workspace

These steps use the hosted dashboard at [ftown.ia.br](https://ftown.ia.br/). The first bridge is the **writer**. It records which computers and browser installations belong to your workspace. On that computer, use a [supported Node.js version](#prerequisites) and run:

```sh
npx ftown@latest setup
```

Open a new terminal so `ftown` is on your PATH. For a **new workspace**, run:

```sh
ftown init --recovery-kit "$HOME/ftown-recovery.json"
ftown workspace browser-devices authorize --origin https://ftown.ia.br --recovery-kit "$HOME/ftown-recovery.json"
ftown start --api-url https://ftown.ia.br
```

The first command asks you to create a recovery passphrase. The second asks for it again to authorize the dashboard. Keep the encrypted kit somewhere private and offline, with its passphrase stored separately. Leave the bridge running. For an existing legacy installation, see the [cutover guide](docs/runbooks/workspace-cutover.md).

### Pair the first browser

1. In a **second terminal on the writer**, run `ftown invite --role browser`. Open the private link in the browser profile you want to enroll. The invitation is valid for ten minutes.
2. **In the browser**, enter a device name and choose **Prepare device → Create workspace passkey → Confirm with passkey**. Keep the confirmation code on screen.
3. **On the writer**, run `ftown workspace pending`. Check the device name and match its code with the browser. Run `ftown approve <invite-id> <comparison>` using the matching request’s values.
4. **In the browser**, choose **Unlock with passkey** when prompted. Open **Security** to see the enrolled browser and bridges. On future visits, open the hosted dashboard in the same profile.

### Invite a phone from the paired browser

1. **On the paired browser**, open **Security → Add device → Create invitation**. The first time, the dialog shows a command beginning with `ftown workspace browser-devices grant-enrollment`. Run that exact command once **on the writer**, then select **Create invitation** again. Keep the dialog open.
2. **On the phone**, open FTown and tap **Scan QR code**. You can also choose a QR image or paste the private link. To enroll an iPhone Home Screen app, open FTown from its Home Screen icon and scan there. Name the phone, then choose **Prepare device → Use existing workspace passkey → Confirm with passkey**. The phone needs access to a passkey for the same workspace account.
3. **Back on the inviting browser**, compare the phone’s name and code, choose **Codes match · Approve**, and confirm with your passkey. **Device approved** confirms the writer has recorded it.
4. **Back on the phone**, keep the same app open to receive the approval and choose **Unlock with passkey**. If it shows **Check approval**, tap it with the writer online. For an expired invitation, [recover the approval in the same app](docs/runbooks/bridge-workspace.md#invite-a-phone-from-the-dashboard). Each browser profile or installed app has its own device key.

### Add another bridge

On the new computer, run `npx ftown@latest setup` and open a new terminal. On the writer, run `ftown invite`. On the new computer, run the printed `ftown join` command and paste its one-use secret at the prompt. On the writer, run `ftown workspace pending`, compare the codes, and approve the matching request with `ftown approve <invite-id> <comparison>`. On the new computer, run `ftown start --api-url https://ftown.ia.br`. The enrolled browser can now find both bridges under **Computers**. This flow uses a shared LAN or private VPN. For bridges on different networks, see [remote enrollment](docs/runbooks/bridge-workspace.md#enroll-a-native-device-across-networks).

## Demo

### Desktop
https://github.com/user-attachments/assets/c077e4a6-1f25-4d60-b213-cd905c86c6a3

### Mobile
https://github.com/user-attachments/assets/e9c1ce70-70b0-4ba0-81d8-080d4eeef445



## Architecture

The [workspace design](docs/workspace/security-design.md) describes the current browser and bridge protocols. The [communication map](docs/design/communications-map.md) documents the preceding account-based design.

The [design structure matrix](docs/design/design-structure-matrix.md) maps direct dependencies between the FTown subsystems and traces the runtime connections between services.

The browser and bridge share [wire contracts](bridge/src/protocol) for session previews, preview chat and direct transport. Browser code imports them through `@ftown/protocol/*`. The bridge compiles the same source into its npm package. Browser dashboard commands and ordinary bridge-to-bridge requests use the [shared request router](bridge/src/protocol/comms.ts). Each adapter supplies the routes allowed for that operation. All attempts draw on one deadline. Reads can switch routes after a lost reply. A write can switch routes only when the previous attempt was provably unsent. Keep bridge filesystem state and browser UI state in their respective implementations.

### Workspace traffic

The enrollment bridge signs the workspace roster. Other bridges verify that roster locally. Each browser installation proves possession of its device key and uses its account passkey to unlock. A signed lease lets a bridge continue serving approved devices when the enrollment bridge is offline.

```mermaid
flowchart LR
  Browser["Enrolled browser or PWA"]
  Broker["Workspace rendezvous and scoped relay"]
  Writer["Enrollment bridge"]
  Peer["Member bridge"]
  Browser <-->|"Pinned TLS over WebRTC or scoped relay"| Peer
  Browser <-->|"Discovery and encrypted relay traffic"| Broker
  Broker <--> Peer
  Writer <-->|"Signed roster updates over authenticated peer link"| Peer
```

Bridges own their sessions, project databases and files. The broker uses workspace-scoped credentials for discovery and forwarding. Routed application bytes remain encrypted between the browser and the destination bridge. The hosted origin serves the browser code and is part of the installation’s trust boundary. [Workspace architecture](docs/workspace/security-design.md)

## Features

### Solo mode — runs entirely on your network

```bash
npx ftown setup
npx ftown start --solo
```

Your code, terminals and agent output never leave your network. ftown Solo has no account, no cloud service and no telemetry; the only outbound traffic is two one-time downloads from GitHub, plus whatever your AI agents themselves send to their model providers.

Prints a local access link. Open it on trustworthy localhost, or configure an HTTPS tunnel for another device on your Wi-Fi before connecting; plain LAN HTTP cannot enable encrypted controls. No Centrifugo to install (a checksum-pinned hub binary is downloaded and managed for you), no UI hosting (the panel bundle is fetched from a GitHub release on first run), no account service.

- **Single port**: panel + bridge API + websocket hub behind one listener; the hub and panel themselves only bind loopback. Tunnels (Tailscale serve, cloudflared, ngrok) just point at the one port when you want off-LAN access
- **No telemetry**: panel analytics are compiled out of Solo builds — no script is ever requested
- **Key auth**: 256-bit key lives in the URL fragment (never sent to a server in a request path/query); only its SHA-256 hash is persisted; `--rotate-key` generates a new key that takes effect on the next start; `--port` overrides the default (`8040`)
- **Secure browser context required**: encrypted controls require HTTPS or trustworthy localhost. Put LAN access behind a TLS tunnel; plain `http://<LAN-IP>` shows setup guidance and never enables plaintext controls. Protect the Solo access credential with TLS as well.
- **Docker**: `cd docker/solo && docker compose up -d --build` — see [`docker/solo/README.md`](docker/solo/README.md)

Full guide: [docs/solo.md](docs/solo.md)

### Direct connections

Bridges prefer an available authenticated LAN or peer connection. Run `ftown bridges --probe` to see the network path and negotiated protection. For the hosted browser, each selected bridge has its own pinned TLS session. A reachable WebRTC path can take over from the scoped relay. In **Computers**, bridge names come from the signed workspace roster. Select **Connect** to open a bridge’s sessions.

A user-requested connection retries promptly. Within 10 seconds of a requested attempt, another request does not dial again and reports the same result. Opening a link clears that limit. A network change lets an automatic retry happen immediately, at most once a minute per peer, and keeps the accumulated delay. When a connection breaks during its setup although a path was found, the bridge dials once more at once. A probe may report `reachable, no direct path`; sharing a LAN or VPN can help the bridges connect. `reachable, connection broke` means that a path exists; try again. Introductions can use public STUN even without a broker; the broker is an optional signaling fallback.

When two bridges cannot reach each other (for example, one is on a phone hotspot), a third bridge of the workspace that both have a pinned link to can carry their traffic. The two ends run the same pinned ML-DSA TLS as on a LAN link, through that bridge. The carrying bridge sees which bridges talk, when and how much, but not the content.

- Forwarding starts 4 seconds after the direct attempt, or at once if that attempt fails or is waiting for its backoff. A request opens a forwarded link, and so does work that waits for that bridge: queued mail, ticket and discussion notices, a project move to finish, or a question for a manager there. Such work is retried without a user request and may keep the link open until it is done.
- Periodic refreshes, such as the instruction sync and the session list, open no forwarded link. Over one that is already open, each succeeds once and is then left alone, so an unused link still closes after 10 minutes. Until a forwarded peer has a direct link, its list of sessions may therefore be out of date.
- A question waiting for a manager on another bridge goes to you when that bridge reports the manager gone, when it was asked twice without success, or when it has not been reached for 3 minutes. The checks run every 30 seconds; one that is skipped because forwarding has just failed counts only toward the 3 minutes. While that bridge restarts, it does not report a manager gone until it has restored its sessions.
- After forwarding fails, requests and waiting work wait 1 minute before they try it again, doubling to at most 10 minutes. Any link to that peer or a network change ends the wait. A user-requested connection does not wait.
- LAN and direct attempts continue meanwhile. A direct link that opens later takes new requests; a folder transfer stays on the link it began on.
- If the peer refused the secure connection, no forwarded link to it is opened for 10 minutes, unless a later direct attempt ends differently. Having no way to attempt one does not count. A forwarded link that is already open stays open.
- Forwarding uses neither the broker nor STUN, so it also works with `--local-only`.
- `ftown bridges --probe` shows `via <label>`; its JSON has `network: "forwarded"` and the carrying bridge's id in `via`.
- `FTOWN_PEER_FORWARD=0` stops this bridge from carrying traffic for others. It can still use another bridge.

For a private-network deployment, `ftown start --local-only` disables public rendezvous and STUN and does not send connectivity checks to public addresses a peer offers. [Bridge-owned workspace setup](docs/runbooks/bridge-workspace.md)

### Live file previews

Open a static site beside a session's terminal by passing its output directory. HTML pages can share local images, JavaScript, and CSS.

```bash
ftown sessions preview ./dist
```

FTown opens the root `index.html` first when available. Use the preview selector or follow a page link to navigate. The open page refreshes when its HTML or a referenced asset changes. On narrow screens, switch between the Terminal and Preview tabs.

You can also choose individual files, including Markdown notes or an explicit set of page assets.

```bash
ftown sessions preview ./index.html ./app.js ./site.css ./logo.png
ftown sessions preview --add ./notes.md
ftown sessions preview --remove notes.md
```

A preview can contain up to 12 pages. Each packaged page travels over the session's encrypted connection and runs in an isolated iframe. Closing the pane keeps the registration. Use `ftown sessions preview --clear` to remove it. The [preview guide](docs/session-html-preview/usage.md) covers supported assets, size limits, and live updates.

### Copy and paste

Copy and paste use the clipboard of the computer you sit at, also when the session runs on another one. Paste a PNG, JPEG, GIF, or WebP image (up to 10 MB) into a session with Cmd+V on a Mac or Shift+Insert elsewhere. In a Claude Code session on a computer without a clipboard, such as a server, Ctrl+V does the same. FTown sends it encrypted to the session's computer and pastes the path of the stored file. On a slow connection you see how far it is and can cancel it. Images are deleted with their session, or after seven days. Each bridge keeps up to 1 GB of them; above that the oldest go first, but none from the last hour. Text that Claude Code copies reaches your clipboard while you are working in that terminal; otherwise the dashboard shows a **Copy** button. Choose automatic, always ask, or off under **Copy from terminal** in the account menu. To select text yourself while a program uses the mouse, hold Option on a Mac or Shift elsewhere.

### Everything else

- Ten coding-agent CLIs plus raw shells as full interactive sessions
- Parent/child agent trees, durable cross-session mail, and session reparenting
- Native resume support for Claude, Cursor, Codex, Pi, and OMP; workdir-based continuation for Kimi Code
- Live per-session token/model usage for harnesses with structured native session logs
- Hook forwarding to the dashboard (Claude/Codex settings, Cursor hooks, and ftown's bundled Pi and OMP extension)
- Native Pi and OMP tools for session discovery/control, project discussion replies, direct session mail, token usage, terminal inspection, and archives
- Multiple concurrent sessions with session management
- Multi-bridge support (connect multiple machines)
- Mobile-optimized responsive UI
- Per-installation browser enrollment and workspace passkey unlock
- Connection diagnostics overlay for troubleshooting

### Copy a folder between bridges

Both bridges must be paired to the same account and able to open a direct
connection. Bulk data travels over the encrypted direct link with one write
acknowledgment per batch of up to 16 MiB. The recipient reserves an unused destination and installs the
verified folder with a directory rename.

On the recipient, choose an unused destination under an existing directory.
On the sender, pass the ID printed by the recipient:

```sh
# Recipient
ftown transfer receive ~/snapshots/data --bridge my-mac

# Sender
ftown transfer send ./data --bridge my-linux --id <receive-id>
```

Run `ftown transfer list` or `ftown transfer status <receive-id>` locally on
either bridge. Cancel with `ftown transfer cancel <receive-id>`. An unused
invitation expires after 15 minutes. An incomplete copy is removed after two
minutes without a block.

A copy adapts to the speed of the link. It has about one second of data on the
way at a time, so it also finishes on a slow link, and sessions and forwarded
ports stay usable meanwhile. Beside a large upload on the same link it takes
turns and needs longer. When the link stops completely, the copy fails
within about two minutes and must be started again. This needs 0.30.137 or
newer on the sending computer.

The recipient checks the snapshot checksum, the file list, and each file's
contents before installing the directory atomically. Snapshots include ordinary
files and directories, including empty ones. Symlinks and privileged file modes
are rejected. Installed directories and files are private to the bridge user.
During extraction the recipient needs space for both the received snapshot and
the extracted tree.

If installation fails after the checksum passes, the recipient retains the
snapshot across restarts. Use `ftown transfer retry <receive-id>` on the
recipient after correcting the installation problem, or use
`ftown transfer discard <receive-id>` to remove the retained copy. The transfer
creates a one-time snapshot. Stop writes to the source while it is being read.

### Open a port of another bridge

Run this on the computer where you want to reach the port. The other computer
must be a bridge of the same workspace, and the server there must listen on
its own localhost.

```sh
ftown forward 3000 --bridge mac-studio.local
```

Then open http://localhost:3000 on this computer. If port 3000 is already in
use here, pick another local port:

```sh
ftown forward 3000 --bridge mac-studio.local --local-port 3001
```

The forward stays in place after the command ends and after a bridge restart.
When a connection arrives, the bridge connects to the other computer again.
Manage forwards with:

```sh
ftown forward list
ftown forward list --json
ftown forward stop <id>
```

The bridge listens on 127.0.0.1 and ::1 only. A forward works over the LAN, a
direct connection, or through a third bridge of the workspace. Traffic is
encrypted end to end. Forwards carry TCP only, so HTTP, WebSocket, SSH and
database connections work, but UDP does not. A bridge allows at most 32
forwards, 128 connections per link and 256 connections in total.

A server that answers and closes the connection while the client is still
uploading can cut its reply short when the reply is above about 128 KB.

If a computer can only be reached through a third bridge and was away,
connections to an existing forward can fail for a minute or more after it
returns. Running `ftown forward` for it again starts a new attempt at once. If
the first forward still exists, use another `--local-port`.

To refuse forwards on a computer, set `FTOWN_PORT_FORWARD=0` for its bridge.
A bridge always refuses to forward a port that it uses itself. Forwards are
not reachable from the hosted browser or from a phone.

## Prerequisites

- Bridge runtime with native ML-KEM support: Node.js 24.22.1 or later in the 24.x series, or Node.js 26.12.1 and later.
- For self-hosting the dashboard: a PostgreSQL database (e.g., [Neon](https://neon.tech))
- For self-hosting the dashboard: a [Centrifugo](https://centrifugal.dev) v6 server
- On bridge machines: install and authenticate whichever agent CLIs you plan to run. For Pi: `npm install -g @mariozechner/pi-coding-agent`, then run `pi` and `/login` (or provide a supported provider API key).

With Oh My Pi (`omp`) on the bridge PATH, select **Oh My Pi (omp)** in the dashboard or create a session with the CLI.

```sh
ftown sessions create --shell omp --project my-project --workdir "$PWD" --prompt "Review the current changes"
```

New tasks start a fresh OMP conversation. Reviving an archived session resumes its recorded OMP conversation when available. Use `--model` and `--effort` to override OMP’s defaults, and `ftown quota omp --json` to inspect available models and provider limits.

### Bridge platforms

The bridge supports macOS, Linux and WSL2. On Windows, run the bridge in WSL2.
Install a supported Node.js runtime, Git, tmux, Bash and a POSIX shell on the bridge machine,
then install and authenticate the agent CLIs you want to use. Git enables
worktrees and PR status; without tmux, sessions use the direct runtime. The
hooks do not require `jq` or `curl`. Setup currently checks both and may print
outdated warnings about them.

On Linux or WSL2, install the system tools with the appropriate command:

```sh
# Debian / Ubuntu
sudo apt-get update && sudo apt-get install -y git tmux bash
# Fedora / RHEL
sudo dnf install -y git tmux bash
# Arch
sudo pacman -S --noconfirm git tmux bash
# Alpine (as root)
apk add --no-cache git tmux bash
# openSUSE
sudo zypper install -y git tmux bash
```

Check `node --version` in the shell or service that launches FTown. Install a supported Node.js version separately if your distribution ships an older one.
On macOS, install the same bridge prerequisites (for example,
`brew install node git tmux`); Bash and a POSIX shell are included with macOS.

Sessions use a supported executable shell named by `$SHELL`, then the account
login shell, then `/bin/bash` or `/bin/sh`. Supported session shells are zsh, bash,
sh, dash and fish; they run as login shells. Setup adds `~/.ftown` to PATH in
`~/.zshenv`, an existing `~/.bashrc` or, if absent, an existing
`~/.bash_profile` or `~/.profile`, and fish's `~/.config/fish/conf.d/ftown.fish`.
Open a new shell after setup. If your bash login profile does not source an
existing `.bashrc`, add `export PATH="$HOME/.ftown:$PATH"` to that login profile.
Set `FTOWN_SKIP_PATH_SETUP=1` to manage PATH yourself.

For OpenCode and Muse, ftown honors `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and
`XDG_CACHE_HOME` where applicable; `OPENCODE_CONFIG_DIR` overrides the
OpenCode config directory. `CLAUDE_CONFIG_DIR` overrides Claude's config
directory when set to an absolute path; `CODEX_HOME` overrides Codex's home
directory for its configuration and data. On Linux,
Claude quota reads `~/.claude/.credentials.json`, or `.credentials.json` in
`CLAUDE_CONFIG_DIR`; sign in with Claude Code in the Linux environment first.
Grok quota refresh is available on Linux and WSL2 when Grok is installed, with
`script` (util-linux), `pgrep` and `ps` on PATH.

In WSL2, keep session working directories in the Linux filesystem instead of
under `/mnt/` for better filesystem performance. For Solo, open the printed
`localhost` URL in a Windows browser; see the [Solo guide](docs/solo.md) for
access from other devices.

## Quick Start

This section is for running the dashboard and its services yourself. To use the hosted dashboard, follow [Set up your first hosted workspace](#set-up-your-first-hosted-workspace).

### 1. Centrifugo

```bash
docker run -d --name centrifugo \
  -p 8000:8000 \
  -v $(pwd)/centrifugo/config.json:/centrifugo/config.json \
  centrifugo/centrifugo:v6.10.2
```

### 2. UI

```bash
cd ui
cp .env.local.example .env.local
# Edit .env.local with your Centrifugo secret, database URL, etc.
npm install
npm run dev
```

Create the database tables:

```sql
-- Run against your PostgreSQL database
\i schema.sql
```

### 3. Bridge

```bash
cd bridge
npm install
npm run build
```

Install FTown on the first bridge and initialize the workspace:

```bash
npx ftown setup
ftown init
ftown start --api-url http://localhost:3000
```

Authorize the local dashboard origin before issuing browser invitations. For remote access use your public HTTPS origin. [Browser enrollment commands](docs/runbooks/bridge-workspace.md#pair-a-browser-profile-or-installed-workspace-app)

Run setup from the package entrypoint before first start. For an upgrade, use
the exact new package version shown by the startup readiness hint:

```bash
npx ftown@<new-version> setup
```

This installs that version's CLI/runtime assets, hooks/plugins, ftown skill and
PATH entries. The skill is linked into `~/.agents/skills`, `~/.claude/skills`,
and the OpenCode skills directory (`$OPENCODE_CONFIG_DIR/skills`, otherwise
`$XDG_CONFIG_HOME/opencode/skills` or `~/.config/opencode/skills`). Start that
copied version with `ftown start`. It runs a workspace bridge in the background
and appends logs to `~/.ftown/logs/bridge.log`. Run `ftown stop` to stop it
gracefully, or use `ftown start --foreground` with a service manager or for
interactive logs. For a custom data directory, use the same `--data-dir` with
both commands. Its log is under that directory’s `logs/`.

`ftown restart` restarts the background bridge with the options and environment
it was started with. It runs the version that is now installed, so it also
completes a manual upgrade. If that version cannot start, for example because it
needs a newer Node, the running bridge says so and keeps running. Sessions in
tmux keep running and reattach, and forwarded ports return, but connections that
are open through them end. A restart would end direct sessions, so it needs
`--force` while any are running. You can run it inside an ftown session. To
change other options or environment variables, use `ftown stop`, then `ftown start`. Restart a foreground bridge from its
terminal or service manager. `ftown restart` does not support Windows. A bridge
from before 0.30.123 cannot restart itself: once, use `ftown stop`, then
`ftown start` with your options.

A bridge that was started through `npx` runs from the installed copy after a
restart. It can then update itself, so automatic updates become active unless you
started it with `--no-allow-updates` or add that option to `ftown restart`.

`ftown start --solo` and `ftown start --local` remain foreground commands unless
you pass `--background`. These modes can check npm at startup. Use `--no-update`
to skip that check, or set `FTOWN_NO_AUTO_UPDATE=1` to also skip periodic
automatic checks. The installed alias runs independently of the original npm
cache. CI and Docker Solo images do not automatically update. Ordinary bridge
starts only check readiness, including the OpenCode skill link, and write
runtime connection state. They do not create the link. Use installed
`ftown setup --repair` to recheck the current copied version, restore its
missing assets (including that link), or detect newly installed integrations.
If its runtime is incomplete, use the matching package entrypoint above with
`--repair`.
Setup keeps completed cleanup migration IDs across package upgrades; repair can
safely repeat them while preserving customized assets and saved data.

Setup provides:

- `ftown` — `setup`, `start`, `stop`, `restart`, `sessions`, `harness`, and `env` commands (existing launchers remain compatible)
- `~/.ftown/harness-agent.md` — short pointer to the authoritative installed ftown skill
- `~/.ftown/bridge.json` — port + token while bridge is running

```bash
ftown harness status
ftown harness here -n 20
ftown harness ls
```

### Hosted upgrade ordering

Pending approvals requires [`0008_pending_approvals.sql`](ui/migrations/0008_pending_approvals.sql).
Merge its prerequisite schema PR and verify that the production **migrate** job
succeeds **before merging or promoting the pending-approvals feature PR**. Keep the
feature rollout blocked if migration fails. The old app tolerates the additive
schema; the new app requires the pending table, including for legacy pairing.
Vercel deployment and the migration workflow run concurrently, so an automatic
app deployment does not wait for migration success.

## Configuration

### Environment Variables (UI)

| Variable | Description |
|----------|-------------|
| `AUTH_SECRET` | Independent secret for the workspace rendezvous broker (at least 32 characters) |
| `CENTRIFUGO_TOKEN_SECRET` | Shared HMAC secret (must match Centrifugo config) |
| `NEXT_PUBLIC_CENTRIFUGO_URL` | WebSocket URL for Centrifugo |
| `DATABASE_URL` | PostgreSQL connection string |

### Centrifugo

Development config is at `centrifugo/config.json`. For production, `centrifugo/config.prod.json` is a template with placeholders. It is part of the repository, so keep real secrets out of it: copy it to `.secrets/config.prod.json`, which Git ignores, and fill in the secrets and TLS settings there.

## Deployment

### Local Network

Run all three components on a single machine accessible to your LAN. If you just want a single-port, no-account LAN deployment with everything staying on your network, see [Solo mode](#solo-mode--runs-entirely-on-your-network) instead.

**1. Generate secrets:**

```bash
# Generate a strong HMAC secret for Centrifugo + UI
openssl rand -base64 64
```

**2. Start PostgreSQL** (or use a hosted service like Neon):

```bash
docker run -d --name ftown-db \
  -p 5432:5432 \
  -e POSTGRES_USER=ftown \
  -e POSTGRES_PASSWORD=changeme \
  -e POSTGRES_DB=ftown \
  -v ftown-pgdata:/var/lib/postgresql/data \
  postgres:16

# Create tables
psql postgresql://ftown:changeme@localhost:5432/ftown -f ui/schema.sql
```

**3. Start Centrifugo:**

Edit `centrifugo/config.json` — replace `client.token.hmac_secret_key` and `http_api.key` with your generated secrets. Update `client.allowed_origins` to include your LAN IP:

```json
"allowed_origins": ["http://192.168.1.100:3000"]
```

```bash
docker run -d --name centrifugo \
  -p 8000:8000 \
  -v $(pwd)/centrifugo/config.json:/centrifugo/config.json \
  centrifugo/centrifugo:v6.10.2
```

**4. Start the UI:**

```bash
cd ui
cp .env.local.example .env.local
```

Set `AUTH_SECRET` to a separate random value from `openssl rand -base64 48`. Edit `.env.local`:

```env
CENTRIFUGO_TOKEN_SECRET=<same secret as centrifugo config>
NEXT_PUBLIC_CENTRIFUGO_URL=ws://192.168.1.100:8000/connection/websocket
DATABASE_URL=postgresql://ftown:changeme@localhost:5432/ftown
```

```bash
npm install
npm run build
npm start  # Runs on port 3000
```

**5. Connect a bridge.** Initialize or join the workspace, then start the bridge with `--api-url` set to the dashboard’s HTTPS origin. For a browser on another computer, use HTTPS with a trusted certificate. [Workspace enrollment](docs/runbooks/bridge-workspace.md)

### Hosted production

The target production layout uses Fly.io for Centrifugo, Vercel for the UI,
and Neon for the database. See the hardened, rollback-safe
[Fly.io rollout runbook](docs/centrifugo-fly-rollout.md).

#### Centrifugo

Deploy the checked-in production relay configuration for your platform. Its workspace namespaces restrict subscriptions to the channels in the bridge-issued grants. Apply the relay deployment when retiring the old account installation so an outstanding account token can no longer use the old channels.

#### UI on Vercel

**1. Push to GitHub** and import the repo in [Vercel](https://vercel.com).

**2. Set root directory** to `ui` in project settings.

**3. Add environment variables** in Vercel dashboard:

| Variable | Value |
|----------|-------|
| `AUTH_SECRET` | Independent secret for the workspace rendezvous broker (at least 32 characters) |
| `CENTRIFUGO_TOKEN_SECRET` | Same secret as Centrifugo config |
| `NEXT_PUBLIC_CENTRIFUGO_URL` | `wss://centrifugo.yourdomain.com/connection/websocket` |
| `DATABASE_URL` | Your Neon connection string |

**4. Deploy.** Vercel auto-deploys on push to `main`.

#### Database on Neon

1. Create a project at [neon.tech](https://neon.tech)
2. Run `ui/schema.sql` against the database once for a fresh install (use the Neon SQL editor or `psql`)
3. Copy the connection string to Vercel env vars

##### Migrations (auto-applied on merge to main)

Incremental schema changes live in `ui/migrations/*.sql`. They are applied
**automatically** by the `.github/workflows/migrate.yml` GitHub Actions workflow
on every push to `main` (and via manual **workflow_dispatch**). Automation applies
the SQL, but schema-dependent features still require migration success before
feature merge or promotion; follow [hosted upgrade ordering](#hosted-upgrade-ordering).

One-time setup: add a repo secret **`MIGRATION_DATABASE_URL`** = a Neon **direct**
`postgresql://` connection string (the standard TCP host, **not** the
`@neondatabase/serverless` HTTP host the app uses). The runner
(`ui/scripts/migrate.mjs`) tracks applied files in a `schema_migrations` table,
runs each pending migration in a single transaction, and is idempotent (safe to
re-run, and safe even if a migration was already applied by hand). The workflow
runs concurrently with Vercel's deploy on the same push. Additive migrations keep
the existing app compatible with the expanded schema; they do not make a new
schema-dependent app compatible with the old schema. For pending approvals,
merge prerequisite migration0008 and verify its production migrate job succeeds
before the feature PR is merged or promoted, as described in
[hosted upgrade ordering](#hosted-upgrade-ordering).

#### Bridge

Initialize the first bridge or join an existing workspace, then run `ftown start --api-url https://your-domain.vercel.app`. Authorize that origin and issue a browser invitation on the enrollment bridge. [Setup commands](docs/runbooks/bridge-workspace.md)

## Upgrade notes

A bridge started with `ftown start` upgrades itself from the stable npm release
channel. Supported bridges check every 30 minutes. Run with
`--no-allow-updates` to disable automatic and dashboard upgrades. A workspace
bridge run with `--foreground` upgrades only with `--allow-updates`.

A bridge that a service manager such as systemd or launchd runs never upgrades
itself, whatever its options: the manager would end the update halfway or start a
second bridge. The same applies to a foreground bridge without a terminal, for
example one started with `nohup`. Computers shows when there is a new version.
Then run `npx ftown@<version> setup` and restart the service. Computers names both
commands when the bridge runs in a systemd unit of its own. A bridge started with `ftown start` in the
background needs no service manager and does upgrade itself.

You can also start an update from Computers. Running tmux sessions stay active while
the bridge restarts and reattaches. Updates wait for direct sessions to finish. Windows, Solo, development builds, custom
instances use their normal manager or manual setup
instructions. If the latest release requires a newer Node version, upgrade Node
on that computer before updating the bridge. If other users of that computer can
change `~/.ftown`, the bridge does not upgrade itself; Computers names the command
that corrects this: `chmod 700 ~/.ftown`.

Before the restart, an update waits for open requests to end and refuses new
changes for a moment. A refused change has not run: the dashboard sends it again
by itself for a while, and the CLI asks you to try again. If an automatic update
cannot start because a request stays open, a session is just starting or ending, or
npm cannot be reached, the bridge tries again after 2, 5 and 10 minutes, then every
half hour. Computers shows the reason, and `~/.ftown/logs/bridge.log` has the details.

ftown up to 0.30.136 often cannot start an update while omp or pi agents wait for mail.
If such a computer does not update by itself, run `npx ftown@<version> setup` there
once, then `ftown restart`. Sessions in tmux keep running.

`--allow-updates` and `--no-allow-updates` apply when a bridge starts. To change
this for a background bridge, run `ftown restart` with the option.

An update from 0.30.115 or later keeps the bridge's `FTOWN_` settings, its proxy
variables, `SSH_AUTH_SOCK`, `NODE_EXTRA_CA_CERTS` and the variables that move an
agent's files, such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME`.
Other shell variables, such as provider API keys, are not carried over. Store Z.ai,
Fireworks, Kimi and DeepSeek tokens with `ftown env set`. Anything else lasts only
until the next automatic update: if the bridge needs it, start the bridge with
`--no-allow-updates` from a shell that has the variable, and upgrade it yourself.

Before an automatic or dashboard upgrade, ftown saves the installed version in
`~/.ftown/cli-saved` (about 80 MB, one version). If the new version cannot be set
up or its bridge does not get ready, the version before comes back and starts
again. Computers shows what happened and where the log is, and automatic upgrades then wait for a newer
version. Your data is never set back. If the new version had already changed data
that the old one cannot read, ftown repairs the new version instead.

To go back yourself, without a network, run `ftown setup --previous` and then
`ftown restart`. If neither version starts, run
`npx ftown@<exact-version> setup --repair`, then start the bridge with its usual
options. The private operation receipt is `~/.ftown/updates/operation.json`. Application updates are
separate: reload the page only when ready to reconnect and lose any unsent input.

When a connection ends, ftown asks the computer on the next one how much of your typing its
terminal has taken, and goes on from there: nothing is typed twice, and nothing is dropped
without a word. One exception: if the session has just ended while you open another one, the
last keys can be gone without a note. Computers before 0.30.139 cannot tell. For them the terminal says that your
last input may not have arrived. "Taken" means handed to the terminal, not read by the
program in it.

What is lost is counted in one line, for example "284 characters were not sent, 300 more may not have arrived." When the
computer can tell, it becomes "544 characters did not arrive." The line stays until you close it with ×, or until it turns out
that everything arrived. What you type later does not remove it, and a second loss is added. If ftown could not count something, the line ends with
"More was typed and not sent."

If you reload the page while typing is still on its way, or the page is closed, the text itself is gone: ftown never saves it.
It saves only how many characters were open. The terminal then says, for example, "377 characters from 14:02 did not arrive."
The computer can tell this for 10 minutes. After that the line says "Up to 377 characters from 14:02 may not have
arrived." It goes with ×, or after a day. For computers before 0.30.139 only typing that never left the page is counted.

When you come back to the page, ftown first checks that the connection is still alive. If that takes
longer than half a second, the header says "Checking connection". You can type at once. For computers
before 0.30.139 text goes as soon as the answer is there. Ctrl-C and Esc go at once if nothing waits before them.

After a reconnect the old screen stays, dimmed, until the new one is there. If that takes longer than half a second, the
terminal says "Loading the screen". After ten seconds you can press **Load again**.

What the terminal has not taken, and what you type while its computer is not connected, is
held for up to 10 seconds. It is sent by itself when the terminal comes back with exactly
the same screen. Otherwise, and always when Ctrl-C, Ctrl-D, Ctrl-Z, Ctrl-\ or Esc was
pressed, it waits: the terminal shows how many characters were not sent, and you can show,
send, copy or discard them. Text for a session whose screen you have not seen yet always waits
like this; a key such as Enter or Ctrl-C alone is then not held. What you type while it waits is added to it, and once
the terminal works again, so is what you type on without pausing for more than a second. After a pause
you type in the terminal again, and text held after that is offered on its own. Held text stays
in the page's memory and is forgotten five minutes after the last key, when you leave the
terminal, or when the workspace locks. A session that was started again meanwhile is not
recognized as another one if its screen is exactly the same.

Factory and recurring interval/cron automation was retired in bridge 0.19.38.
Saved definitions, run histories and project files are preserved but inactive.
Read the [retirement and rollback notes](docs/automation-sunset.md) before upgrading
or downgrading bridges.

MCP removed (2026-11): the hosted MCP gateway and its OAuth grants are gone, and
migration `0010_drop_mcp.sql` drops its four tables. Use the `ftown sessions`
CLI commands for sessions, mail and human-input requests.

## Development

```bash
# Terminal 1: Centrifugo
docker run -p 8000:8000 -v $(pwd)/centrifugo/config.json:/centrifugo/config.json centrifugo/centrifugo:v6.10.2

# Terminal 2: UI
cd ui && npm run dev

# Terminal 3: Bridge
cd bridge && npm run dev -- --api-url http://localhost:3000
```

## License

[MIT](LICENSE)

chaos/qemu/patches is GPL-2.0-or-later (derived from QEMU); everything else is MIT.

Registering an account with `ftown accounts add` sets up its harness hooks and
skill link. Use `--no-setup` to defer this; if setup fails, the account remains
saved and `ftown setup` can retry.

### Shared agent instructions

Run `ftown setup` on each bridge. Setup adds two file references to the user-level Codex `AGENTS.md` and Claude `CLAUDE.md`, including registered accounts. Existing instructions stay in place. In **Computers**, choose **Instructions** on an online bridge to edit and save either Markdown file. You can also edit `~/.ftown/global.md` for guidance that applies everywhere and `~/.ftown/bridge.md` for machine-specific details. New agent sessions can read both files offline.

Each bridge keeps its own files. Paired bridges automatically sync `global.md` over a direct link, checking every 30 seconds. Edits made offline participate when the bridges reconnect. The latest edit wins on both machines. Sync preserves the last-edit timestamp across hops and breaks ties by comparing file contents. Accurate bridge clocks matter. Each file can hold up to 64 KiB of Markdown.

To sync immediately or inspect a peer’s machine-specific instructions:

```sh
ftown instructions sync global --bridge studio
ftown instructions show bridge --bridge studio
```

### Agent skills on every computer

`ftown skills list` shows the agent skills of this computer: where each one is, which harnesses and accounts read it, and whether something is wrong with it. In the dashboard, open **Computers → Skills** for the same list across computers. There you can also share a skill, choose the computers that sync it, and decide when it was changed on two of them.

```sh
ftown skills list                       # this computer, with the skills of the current project folder
ftown skills list --bridge studio       # another computer
ftown skills list --all-bridges         # one column per computer; "!" marks copies with different content
ftown skills list --harness codex --json

ftown skills diff release-notes         # compare the copies on this computer
ftown skills share release-notes        # one copy, linked for every installed harness and account
ftown skills unshare release-notes      # give every place its own copy back
ftown skills remove release-notes       # delete a skill, shared or not; the backup keeps it
ftown skills restore release-notes --backup <id>  # put one that was not shared back where it was

ftown skills share release-notes --all             # sync it with all your computers
ftown skills share release-notes --bridge studio   # or only with chosen ones
ftown skills share release-notes --bridge studio --account here:private --account studio:design   # accounts for each computer
ftown skills share release-notes --account here:private --move    # give it to that account and take it from the others
ftown skills diff release-notes --bridge studio    # compare the one here with the one there
ftown skills pick release-notes studio             # after changes on both: keep that one ("here" for this one)
ftown skills pick release-notes here --account here:private --account studio:design   # neither choice, but a new one
ftown skills unshare release-notes                 # this computer stops syncing it; --all: every computer does
ftown skills remove release-notes --all            # delete it on every computer that syncs it
ftown skills sync                                  # exchange changes now, not at the next round
```

Copies are compared by content, so equal skills match whatever their folder, date or computer. Files such as `.DS_Store` and `.git` are ignored. Skills from plugins and claude.ai are listed as managed there. A computer that is offline or has an older ftown (before 0.30.121) is named, not shown as having no skills. Project skills are listed only for a folder you name with `--project`, or for the current folder. A skill with more than 2,000 files or 64 MB, or with links to files outside its folder, is listed but not compared. Which folders Kimi Code reads is not known yet. Only names, descriptions, paths, sizes, dates and content hashes leave a computer for this list. Comparing shows file contents, so it needs the same permission as a change.

Sharing keeps one copy in `~/.ftown/shared-skills` and puts links to it into the folders the harnesses read. First you see the files, with scripts marked, and every place that changes. Copies that differ are never merged: pick one with `--from <folder>`. `--harness` and `--account` narrow the choice, though some harnesses also read Claude's folder; ftown names them. A harness or account you add later gets the skill with `ftown setup` or `ftown accounts add`. The same actions are in the opened skill in the dashboard. Without a terminal, every change needs `--yes`.

What a change replaces goes to `~/.ftown/skill-backups`. The Skills page lists these earlier versions below each skill, with **Compare** and **Use this version**, and skills that were removed at the end of the list. On the command line: `ftown skills backups [<name>]`, then `ftown skills diff <name> --backup <id>` or `ftown skills share <name> --backup <id>`. Using one again is an ordinary edit: it goes to the computers that sync the skill, and the version it replaces is kept in turn. ftown deletes these backups only when you ask for it (see below). If a change is interrupted, the next bridge start or skills change finishes or undoes it. ftown refuses skills of a project, a plugin, claude.ai or ftown itself, skills with a `.env` file or links to files outside their folder, and skills with more than 2,000 files or 20 MB.

Nothing leaves a computer until you share a skill with others. With `--all`, a computer you add later gets it too. After that, an edit made on any of these computers reaches the others by itself, **new and changed scripts included**, so a script changed on one computer can then run on all of them. An edit travels when it has been unchanged for about half a minute. `ftown skills list` shows who changed a skill last, which scripts that brought, and how each computer stands. To take back an edit, share again with `--from` and a folder from the backups.

**Clean up earlier versions.** Below the list, the Skills page says how much room they take on each computer, with a **Clean up…** button. Tick the computers and choose: older than 30 days, all but the newest version of each skill, or everything. Each computer first shows what would go, by name and size, and then deletes exactly that, or nothing if something changed since. **It cannot be undone.** On the command line:

```sh
ftown skills backups clean --older-than-30-days --dry-run   # or --keep-newest, or --all
ftown skills backups clean --all --last old-skill,other     # also the last copies of these deleted skills
ftown skills backups clean --all --last-copies --on studio  # everything, on another computer
```

The last copy of a skill that is not on that computer any more stays unless you tick it, and then every version of that skill goes there. A folder without a readable `SKILL.md` counts as such a last copy too; ftown cannot bring it back. These always stay: what an unfinished or undone change needs, versions of a skill where you still have to choose between two, and a version that a skill on the computer is a link into. Things in the folder that ftown did not put there are not touched. If a clean-up is interrupted, each version is there whole or gone, and the next clean-up frees the rest. The computer needs ftown 0.30.138.

**Accounts for each computer.** Computers can have different accounts, so you can choose them for each one: in the dashboard under **Share** or **Change sharing** with **Choose for each computer**, on the command line with `--account <computer>:<account>`. `here` is this computer, `others` stands for every computer you do not name, also ones added later; `all`, `none` and `claude/default` work as accounts. Before you say yes, the plan names the accounts of each computer, and who gets or loses the skill. An account you untick loses its link, the default account too. With `--move` (always so in the dashboard) a copy of its own in an account you did not choose goes to the backup as well, on the computer where you make the change; copies on other computers stay. A computer without a chosen account has the files but no link, and follows later edits. Two bridges that use one home folder count as one computer. Every computer on the list needs ftown 0.30.142; update an older one first or leave it out. If a computer cannot tell any more what was chosen, it changes no links and asks the others, then you.

In the window, **On which computers?** says where the skill goes, and **Who gets it?** which harnesses and accounts get it there. Open a computer to tick its accounts; one you do not touch keeps what it has. **Who gets it** below is the result for each computer: `+` gets the skill, `−` loses it. Nothing changes until you press the button.

A page can show fewer computers than the skill goes to, for example when one is paired only with another computer. The plan then has a line **Not on this page** with what happens there: a computer with its own choice keeps it. Where ftown cannot know what you would change there, it refuses, names the computer and lists what you can do. A computer that has the skill and that nobody here had heard of keeps it when you choose only for computers added later; ftown then asks you about it. If somebody changed the skill since you opened the window, nothing is done: the window shows how it is now, keeps what you had chosen marked as **Your choice**, and asks again.

On the command line nothing is hidden: what you name is chosen, and `others` is every computer you did not name. If ftown no longer knows who gets a skill, name every computer that the refusal lists, also one that is long gone. `--yes` shows the plan and carries it out without waiting, so run it once with `--dry-run` if you are not sure.

- **Changed on two computers while apart:** nothing is replaced. Both keep their version until you pick one; the other goes to the backup. The same applies when a computer already has another skill of that name, and when the chosen computers, harnesses or accounts were changed on both, also when it was for different computers. ftown never mixes two such choices: it shows both, with who gains and who loses the skill, and you use one of them or, in the dashboard, **Choose anew**. Until then everybody keeps what they have, and edits of the skill wait between these computers. An edit on one computer and a choice on another need no question.
- **After an update from an ftown before 0.30.142:** that one left the link of an account that you did not choose when a chosen one could not be found in its folder, and said so. The update and later edits take nothing away. A choice made on a computer that still has the older ftown is followed the way that one says it: what its plan takes goes on every computer, what it keeps stays. The details and `ftown skills list` say who still has the skill. **Take it away from …** there, or the same choice once more with `ftown skills share <name> --account …`, removes these links on every computer; the plan says it first. A link that a later ftown keeps, because the program of a chosen harness is not found, goes the same way, on that computer. If the new choice reaches a computer only through one with the older ftown, or the skill is changed on a computer before its update, the links can stay there; its details then say so, and saying the choice once more removes them.
- **Removed with `--all`:** a computer that was off removes its copy when it is back, with a backup. If the skill was edited there meanwhile, or shared again without knowing, you are asked. If you then delete it, a computer that is not on the list of the deleted skill keeps its copy as its own; the plan names it.
- **Taken off the list:** a computer you take off keeps its copy as its own and gets nothing more, until you put it on the list again. Its list says since when, and who shares the skill. A computer that was never on the list hears nothing of the skill.
- **Lost record:** if a computer loses `~/.ftown/shared-skills.json` or gets an old one back, its files are not replaced without a question. Share the skill again there and pick. If its copy equals the one of another computer, there is nothing to ask: it joins again, later edits arrive by themselves, and the copy before is in the backups. This also holds when you edit skills on the old copy before it reaches the others, when the whole disk was set back, and when two bridges use the home folder. Two limits: every computer involved needs ftown 0.30.137, and a computer that was away for more than 16 changes made on one computer after the restore can still take the newest one without a question. What it had is then in `~/.ftown/skill-backups`.
- **How it travels:** only between paired computers that may control each other, over their direct encrypted connection, never through the relay. The connection may run through another of your computers, which cannot read it. Both need ftown 0.30.129; an older one is named and skipped.
- **`--bridge` and `--on`:** with `share`, `--bridge` names the computers that get the skill of this one; with `diff`, the computer to compare with. In 0.30.125 both commands ran on that computer instead. To run a change there, use `--on studio`.
- **What stays:** `.git`, `node_modules` and other ignored files are not sent, and each computer keeps its own. Two computers that use one home folder, for example on a network disk, do not sync with each other.

### Project workspaces and placement

Use **Create project** at the bottom of the dashboard sidebar to keep an empty project, then **+** beside its name to launch a session. Open **… → Project settings** to rename or delete a project and choose which bridges the dashboard offers for new sessions. **All computers** includes newly paired computers. If every allowed bridge is offline, creation waits until you choose an available bridge or change the project settings. Choose a **Home computer** when creating a project. Its board and tickets live in a dedicated SQLite database at `<bridge-data-dir>/projects/<project-id>/board.sqlite`. Renaming the project preserves its ID. Paired bridges exchange a directory of project names, IDs, and home bridges, so empty hosted projects are discoverable. Placement preferences still belong to the browser.

Open **Board** beside a project to create tickets, change their stage, and link workers on any bridge. When the board refreshes, an unassigned child in the same project inherits its linked parent’s ticket, including across bridges. Each ticket supports up to 500 linked sessions. Explicit links and unlinks take precedence. Moving a parent to another ticket preserves its children’s existing assignments. For a pre-existing session group, **Board** first lets you choose a home. While the board has its Blocked column, workers needing attention appear there until the outstanding requests clear. The home bridge commits board edits. If it goes offline, a client that previously opened the board can read its last cached snapshot; workers keep running. Back up the home bridge to preserve its boards.

Click a ticket title to edit its description, assign it to yourself or a paired bridge, add comments, and create subtasks. Each subtask has its own stage, assignee and linked workers. Drag a card to a column or use its stage selector. Linked sessions show their last reported status. On the default board, running work advances a ticket from **Backlog** to **In progress**. Renaming those columns preserves that automation. Removing either column disables the transition. New tickets start in the first column.

If the connection ends while you save, the page looks up a new ticket, a subtask, a comment or a move as soon as the computer answers. It then shows **Saved**, or keeps your text and offers **Try again**. Trying again never creates a second copy. For other changes it says that it is not known whether they were saved, so look before you try again.

Open **Board settings** to add, rename, reorder or remove columns for that project. Choose a destination for tickets when removing an occupied column. Open a ticket to delete it. Deleting a board removes its tickets and comments and keeps the project and its sessions available. Open the project’s board again to create an empty board.

Assigning a ticket to a bridge or changing its stage while assigned sends a message to that bridge. The project home retries delivery when a bridge is offline. Run `ftown tickets inbox` on the assigned bridge, or `ftown tickets inbox --bridge <assigned-bridge>` from a paired bridge. Use `--json` for automation and pass the returned `nextCursor` to `--after` to read the next page.

Sessions can operate the same board with `ftown projects` and `ftown tickets`. For example, run `ftown tickets list --project App --json` to find a ticket, then `ftown tickets update <ticket-id> --project App --stage Review` to move it. The CLI resolves the project’s home bridge from the shared directory. See the [ftown skill](bridge/skills/ftown/SKILL.md) for creation, assignment, comments and subtasks.

Open **Discussion** in a project to share threads across its bridges. Every project starts with `#general`. Create more channels, mention a worker, follow a thread for reply notifications, or turn a thread into a linked ticket. To answer a notification in the shared thread, run the included `ftown discuss reply` command with your reply text. Archiving a channel preserves its posts and ticket links. Use `ftown discuss channels list --project App` to discover channels and `ftown discuss activity general --project App --after 0 --json` to read posts by cursor. The [ftown skill](bridge/skills/ftown/SKILL.md) includes commands for managing channels, threads, mentions and ticket links.



When the working directory is blank, the destination bridge creates and reuses a directory under `~/projects`. Set `FTOWN_PROJECT_DIR` in the bridge process environment to use another root, such as `/data/projects`. Simple names like `demo` map directly to `~/projects/demo`. Labels that require normalization get a readable slug and a short hash so distinct labels can use separate directories. An explicit working directory or Git worktree takes precedence.

Move a session to another project from its actions menu or by dropping it on the destination project header. Moving a parent moves its subtree. Moving a child separately makes it a root in the destination. Deleting a project returns its sessions to **No project**. These operations preserve working directories and files.
