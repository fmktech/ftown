# ftown

A remote CLI agent orchestrator that lets you manage and stream **Claude Code, Cursor Agent, Codex, Grok, Muse Code, Antigravity, Pi, Oh My Pi (OMP), Kimi Code, opencode,** and shell sessions through a web dashboard. Account terminals connect directly to the computer running the session, using a local WebSocket on the same machine or WebRTC across machines.

## Demo

### Desktop
https://github.com/user-attachments/assets/c077e4a6-1f25-4d60-b213-cd905c86c6a3

### Mobile
https://github.com/user-attachments/assets/e9c1ce70-70b0-4ba0-81d8-080d4eeef445



## Architecture

The [communication map](docs/design/communications-map.md) traces browser, CLI and bridge traffic, lists every Centrifugo channel, and shows which operations still work during an outage.

The [design structure matrix](docs/design/design-structure-matrix.md) maps direct dependencies between the FTown subsystems and traces the runtime connections between services.

The browser and bridge share [wire contracts](bridge/src/protocol) for session previews, preview chat and direct transport. Browser code imports them through `@ftown/protocol/*`. The bridge compiles the same source into its npm package. Browser dashboard commands and ordinary bridge-to-bridge requests use the [shared request router](bridge/src/protocol/comms.ts). Each adapter supplies the routes allowed for that operation. All attempts draw on one deadline. Reads can switch routes after a lost reply. A write can switch routes only when the previous attempt was provably unsent. Keep bridge filesystem state and browser UI state in their respective implementations.

Account bridges exchange session data over loopback or authenticated WebRTC. The dashboard can forward supported commands through one directly connected bridge to an owner on another bridge. The destination authenticates the browser and confirms delivery. Centrifugo provides presence, trust updates and signaling. A bridge can appear online while it has no data connection. An already authenticated local or WebRTC connection stays usable during a relay outage. When Centrifugo returns, the dashboard resumes discovery and skips the relay handshake for owners it still reaches directly.

The dashboard shares one presence snapshot across the Computers list, connection setup and ledger discovery. Join and leave events update it immediately. A visible dashboard reconciles it once a minute and refreshes it on return to the tab. Ledger agreement requests a fresh snapshot.

```mermaid
flowchart TB
  Browser["Browser / PWA<br/>Separate non-extractable HPKE + ECDSA keys<br/>Pinned signed account history"]
  Relay["Centrifugo relay<br/>Presence, trust and WebRTC setup"]
  Bridge["Bridge: trusted plaintext endpoint<br/>Local identity + approved-device policy<br/>Sessions, terminal history and mail"]
  Account["Account login / approval<br/>Pending requests + signed public roster<br/>Service orders and delivers updates"]
  Push["Push provider<br/>Generic notice + opaque routing references"]
  Agent["Local agents, tools and files"]
  Provider["External model providers"]
  Browser <-->|"Presence, trust and connection setup"| Relay
  Relay <-->|"Presence, trust and connection setup"| Bridge
  Browser <-->|"Same application encryption over local HTTP/WS or WebRTC"| Bridge
  Browser <-->|"HTTPS: account/approval metadata"| Account
  Bridge <-->|"HTTPS: pending requests + signed public history"| Account
  Bridge -->|"Generic notification only"| Push
  Push --> Browser
  Bridge <-->|"Decrypted local dispatch; local hooks are plaintext"| Agent
  Agent <-->|"Provider's own protocol/trust boundary"| Provider
```

- **UI** (`/ui`) connects to account bridges over loopback or WebRTC for terminal I/O, commands and live session events.
- **Bridge** (`/bridge`) owns the PTYs and session state. Bridges signal through the relay to open peer links for remote operations, file copies and project moves.
- **Centrifugo** (`/centrifugo`) introduces endpoints and distributes account trust updates. The separate Solo deployment can carry application traffic through its own LAN hub.

## Encryption and device trust

Application content is encrypted between approved Browser/PWA and bridge
endpoints using HPKE Auth (P-256, HKDF-SHA256, AES-256-GCM). Commands,
terminal I/O and history, session names and paths, mail, prompts/results,
attention text, PR details, and WebRTC SDP/ICE use authenticated encryption on
every transport. Direct transport failure can select another encrypted route;
it cannot enable plaintext fallback. Older clients and bridges require upgrade
and explicit pairing.

Your account is rooted in a passkey (for example in iCloud Keychain) and a
signed account ledger: the list of your passkeys, browsers and computers. Only
your passkey can change that list, and each change asks for Touch ID or your
device's other unlock prompt. The ftown server stores and relays the ledger but
cannot add or remove anything: every browser and computer checks it from its
first entry.

**Create the account.** On the ftown site, open **Create an account**, enter an
account name, create the passkey and name this browser. Then add a second
passkey: the passkey is the only key to the account. A server can hold many
accounts; the operator controls creation with `REGISTRATION_ENABLED`.

**Sign in on another browser.** Choose **Sign in with passkey**; the passkey
adds that browser to the ledger. A browser that is already in the ledger signs
in with its own key, without a prompt.

**Pair a computer.**

1. Run `ftown start` on the computer. It prints a private `/pair` link and a
   6-digit code. The link works once and expires after 10 minutes.
2. Open the link on a signed-in device that has your passkey, type the 6-digit
   code shown in the computer's terminal (the page never shows it), and approve
   with your passkey. A wrong code blocks the approval.
3. The computer checks the ledger, then prints the account fingerprint and the
   name of the passkey that approved it. Restarts reuse this pairing.

If the link expires or is not approved, run `ftown start` again. A computer
still holding account data from an earlier ftown version clears it once and
pairs again.

**Remove a browser or computer** in **Security**; each removal asks for your
passkey. A removed computer loses access at once, keeps its tmux sessions,
resets its own identity and prints a new pairing link.
`ftown start --new-identity` does the same by hand. A computer that cannot reach
the server for 24 hours pauses access from your browsers until it reconnects.

**Lost passkey.** Add a second passkey in **Security** so one loss is not
final. If every passkey is lost, the account cannot be recovered: create a new
account, then run `ftown start --new-identity` on each computer to pair it with
the new account.

Each browser keeps its keys in its own storage (IndexedDB); clearing site data
means signing in with the passkey again. `--local` and `--solo` bridges never
use an account: they pair browsers with `ftown security invite` links instead.

Routing metadata remains visible: account/bridge/session identifiers, hostname,
online state, endpoint keys, sizes and timing. Login, public-key
directory and device metadata use HTTPS. Push notifications contain only a
generic notice and opaque routing references. Minimal health/discovery and
local hook ingestion are explicit plaintext exceptions. The bridge decrypts
before dispatching local tools; this protocol does not encrypt their files or
replace their provider security. Endpoint software and same-origin browser code
remain trusted. No anonymity, forward secrecy, or hardware-backed key protection
is claimed. See [operational setup](docs/e2ee-operations.md).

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

- A terminal attaches through a same-machine loopback WebSocket or a WebRTC data channel. When neither connects, the dashboard shows the connection state and retries. A direct terminal link to the owner is required.
- Dashboard commands can also reach the owner through one paired bridge. A missing data path leaves cached state visible. If a submitted change loses its confirmation, refresh the owner’s state before trying it again. For structured attention questions, the dashboard checks the answer recorded by the owner and keeps the draft if it cannot confirm delivery.
- Account-mode peers use Centrifugo for discovery, signaling and trust. Terminal frames, commands, previews, project data and session events travel directly. Solo can still use its own LAN hub.
- Loopback access requires an approved endpoint and authenticated pair binding. An approved bridge can also tell the browser its loopback port through a gateway. When the owner authenticates on that local socket, the browser switches to it automatically.

### Post-quantum protection for bridge links

Updated account bridges carry commands and binary transfers over TLS 1.3 with hybrid key exchange inside their ordered WebRTC channel. Run `ftown bridges --json` on a bridge to see how it reaches each peer.

| Active link protection | Key establishment | Authentication |
| --- | --- | --- |
| `pinned-pq-tls` | P-384 plus ML-KEM-1024 | Both bridges prove possession of an ML-DSA-87 certificate pinned by the operator |
| `hybrid-tls` | X25519 plus ML-KEM-768 | Classical device identities authenticate the certificate fingerprints during signaling |
| `classical` | Existing WebRTC transport | Existing device identities |
| `null` | No open data link | |

**Pair two bridges independently.** On each machine, run `ftown security pq init` in a trusted local terminal. Verify the full bridge ID, endpoint ID and certificate fingerprint from that physical machine through an independent channel. Enter those three public values on the opposite machine with `ftown security pq trust <bridge-id> <endpoint-id> <fingerprint>`. Restart both bridges and check for `pinned-pq-tls`. Back up each local identity and pin database using your trusted backup process. `init` is idempotent.

Set `FTOWN_PEER_HYBRID_TLS=pinned` on startup to accept only independently pinned peers. A pin on one side requires the other side to be provisioned before it can connect. List local pins with `ftown security pq list`. To block a pinned endpoint, run `ftown security pq revoke <endpoint-id>` and restart that bridge.

**Rotate a peer’s credentials.** Collect its current binding with `ftown security pq list` on the trusting bridge. Verify the replacement bridge ID, endpoint ID and full certificate fingerprint through your independent channel. Run `ftown security pq rotate <bridge-id> <old-endpoint-id> <old-fingerprint> <new-endpoint-id> <new-fingerprint>` on each trusting bridge, then restart it. A certificate or endpoint can change independently. A revoked peer needs a new endpoint and certificate. Each bridge remembers the retired values.

If this machine’s classical account endpoint changes while its PQ identity survives, keep the original data directory. Confirm the original PQ fingerprint against your independent pairing record and run `ftown security pq rebind-local <old-local-endpoint-id> <verified-local-fingerprint>`. This moves existing pins, revocations and retirement history to the new local endpoint. Rotate this machine’s endpoint binding on every peer.

If a local certificate expires or its private key is lost, stop the bridge and make an offline backup of its data directory, including the existing `security/peer-pq-identity.json` if present and the pin database. Restore a still-valid original identity from a trusted backup if available. To replace it, move the old identity file to private offline storage, keep the pin database in place and run `ftown security pq init`. Verify the new fingerprint independently and rotate this bridge’s binding on its peers before restarting.

During a rolling upgrade the default `prefer` policy permits first contact with older bridges and remembers the minimum after a successful hybrid connection. `FTOWN_PEER_HYBRID_TLS=required` requires hybrid key exchange on first contact and still permits classical authentication for unpinned peers. Independently verified pins take precedence in every mode. ML-DSA certificate authentication requires runtime support for the [IETF ML-DSA TLS profile](https://datatracker.ietf.org/doc/draft-ietf-tls-mldsa/).

After `ftown security pq init`, an account bridge with pin support listens for private peer connections on TCP 47641 and uses UDP multicast on port 47643 for LAN discovery. It accepts data connections only from independently pinned peers on private addresses. Allow these ports on your trusted LAN or VPN. Set `FTOWN_PEER_LAN_PORT` to change the TCP port.

These modes protect the bridge-to-bridge hop. Browser envelopes, account enrollment and recovery, passkeys and release verification have their own trust paths.

### Bridge-owned workspaces

Create the first workspace with `ftown init`, start its bridge, and use `ftown invite` to enroll another computer. Peers on a LAN or VPN can reconnect without the hosted relay. Run `ftown start --local-only` to disable public rendezvous and STUN. Strict workspaces use independently enrolled post-quantum device credentials. Standard workspaces can also accept a WebAuthn browser through a private gateway. See [setup, browser pairing and recovery](docs/runbooks/bridge-workspace.md).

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

### Everything else

- Ten coding-agent CLIs plus raw shells as full interactive sessions
- Parent/child agent trees, durable cross-session mail, and session reparenting
- Native resume support for Claude, Cursor, Codex, Pi, and OMP; workdir-based continuation for Kimi Code
- Live per-session token/model usage for harnesses with structured native session logs
- Hook forwarding to the dashboard (Claude/Codex settings, Cursor hooks, and ftown's bundled Pi and OMP extension)
- Native Pi and OMP tools for session discovery/control, project discussion replies, direct session mail, token usage, terminal inspection, and archives
- Optional [Web Push notifications](docs/push-notifications.md) for agent questions and the first observed idle transition per agent on hosted deployments
- Multiple concurrent sessions with session management
- Multi-bridge support (connect multiple machines)
- Mobile-optimized responsive UI
- Authentication via NextAuth with rate-limited login
- Auto-refreshing bridge tokens (30-day refresh tokens)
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

## Prerequisites

- Node.js 22+
- PostgreSQL database (e.g., [Neon](https://neon.tech))
- [Centrifugo](https://centrifugal.dev) v5 server
- On bridge machines: install and authenticate whichever agent CLIs you plan to run. For Pi: `npm install -g @mariozechner/pi-coding-agent`, then run `pi` and `/login` (or provide a supported provider API key).

With Oh My Pi (`omp`) on the bridge PATH, select **Oh My Pi (omp)** in the dashboard or create a session with the CLI.

```sh
ftown sessions create --shell omp --project my-project --workdir "$PWD" --prompt "Review the current changes"
```

New tasks start a fresh OMP conversation. Reviving an archived session resumes its recorded OMP conversation when available. Use `--model` and `--effort` to override OMP’s defaults, and `ftown quota omp --json` to inspect available models and provider limits.

### Bridge platforms

The bridge supports macOS, Linux and WSL2. On Windows, run the bridge in WSL2.
Install Node.js 22+, Git, tmux, Bash and a POSIX shell on the bridge machine,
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

Install Node.js 22 or newer separately if your distribution's package is older.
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

### 1. Centrifugo

```bash
docker run -d --name centrifugo \
  -p 8000:8000 \
  -v $(pwd)/centrifugo/config.json:/centrifugo/config.json \
  centrifugo/centrifugo:v5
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

Start a new computer and pair it with your passkey:

```bash
npx ftown setup
npx ftown start --api-url http://localhost:3000
```

Open the printed `/pair` link on a signed-in device that has your passkey, type
the 6-digit code from the terminal and approve. Use HTTPS or trustworthy
localhost for the browser: passkeys need a secure context.

Pairing stores only the computer's own keys and its copy of the signed account
ledger under the bridge data directory (`~/.ftown/data/security/`, `0600`).
Each hour the bridge proves its key to obtain a one-hour relay token; there is
no refresh token or bootstrap token.

Run setup from the package entrypoint before first start. For an upgrade, use
the exact new package version shown by the startup readiness hint:

```bash
npx ftown@<new-version> setup
```

This installs that version's CLI/runtime assets, hooks/plugins, ftown skill and
PATH entries. The skill is linked into `~/.agents/skills`, `~/.claude/skills`,
and the OpenCode skills directory (`$OPENCODE_CONFIG_DIR/skills`, otherwise
`$XDG_CONFIG_HOME/opencode/skills` or `~/.config/opencode/skills`). Start that
copied version with `ftown start`, or use `ftown start --solo` for Solo.
`npx ftown start` accepts the same options. The installed alias runs
independently of the original npm cache. Before startup, it checks npm for a newer
version and installs it with setup; use `ftown start --no-update` or
`FTOWN_NO_AUTO_UPDATE=1` to skip this check. Offline checks are skipped. CI and
Docker Solo images do not automatically update. Ordinary bridge
starts only check readiness, including the OpenCode skill link, and write
runtime connection state. They do not create the link. Use installed
`ftown setup --repair` to recheck the current copied version, restore its
missing assets (including that link), or detect newly installed integrations.
If its runtime is incomplete, use the matching package entrypoint above with
`--repair`.
Setup keeps completed cleanup migration IDs across package upgrades; repair can
safely repeat them while preserving customized assets and saved data.

Setup provides:

- `ftown` — `setup`, `start`, `sessions`, `harness`, and `env` commands (existing launchers remain compatible)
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
| `CENTRIFUGO_TOKEN_SECRET` | Shared HMAC secret (must match Centrifugo config) |
| `NEXT_PUBLIC_CENTRIFUGO_URL` | WebSocket URL for Centrifugo |
| `AUTH_SECRET` | NextAuth.js secret (`npx auth secret`) |
| `DATABASE_URL` | PostgreSQL connection string |

### Centrifugo

Development config is at `centrifugo/config.json`. For production, create a `config.prod.json` (gitignored) with real secrets and TLS settings.

## Deployment

### Local Network

Run all three components on a single machine accessible to your LAN. If you just want a single-port, no-account LAN deployment with everything staying on your network, see [Solo mode](#solo-mode--runs-entirely-on-your-network) instead.

**1. Generate secrets:**

```bash
# Generate a strong HMAC secret for Centrifugo + UI
openssl rand -base64 64
# Generate an auth secret for NextAuth
npx auth secret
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

Edit `centrifugo/config.json` — replace `token_hmac_secret_key` and `api_key` with your generated secrets. Update `allowed_origins` to include your LAN IP:

```json
"allowed_origins": ["http://192.168.1.100:3000"]
```

```bash
docker run -d --name centrifugo \
  -p 8000:8000 \
  -v $(pwd)/centrifugo/config.json:/centrifugo/config.json \
  centrifugo/centrifugo:v5
```

**4. Start the UI:**

```bash
cd ui
cp .env.local.example .env.local
```

Edit `.env.local`:

```env
CENTRIFUGO_TOKEN_SECRET=<same secret as centrifugo config>
NEXT_PUBLIC_CENTRIFUGO_URL=ws://192.168.1.100:8000/connection/websocket
AUTH_SECRET=<your nextauth secret>
DATABASE_URL=postgresql://ftown:changeme@localhost:5432/ftown
```

```bash
npm install
npm run build
npm start  # Runs on port 3000
```

**5. Connect a bridge** from any machine on the LAN:

```bash
npx ftown setup
npx ftown start --api-url http://192.168.1.100:3000
```

Open the printed `/pair` link on a device that has your passkey and type the
6-digit code from the terminal (see Quick Start above).

---

### Hosted production

The target production layout uses Fly.io for Centrifugo, Vercel for the UI,
and Neon for the database. See the hardened, rollback-safe
[Fly.io rollout runbook](docs/centrifugo-fly-rollout.md).

#### Legacy Centrifugo on EC2

The EC2 instructions below are retained for rollback and self-hosting. New
hosted deployments should use the Fly.io runbook above.

**1. Launch an EC2 instance** (t3.micro is sufficient):

- Amazon Linux 2023 or Ubuntu 22.04
- Security group: allow inbound TCP 80, 443 from `0.0.0.0/0`
- Attach an Elastic IP for a stable address

**2. Install Docker and start Centrifugo:**

```bash
sudo yum install -y docker  # Amazon Linux
sudo systemctl enable --now docker

# Create config directory
sudo mkdir -p /opt/centrifugo
```

**3. Create production config** at `/opt/centrifugo/config.json`:

```json
{
  "token_hmac_secret_key": "<your-secret>",
  "api_key": "<your-api-key>",
  "admin": false,
  "token_audience": "ftown:centrifugo",
  "allowed_origins": ["https://your-domain.vercel.app"],
  "allow_anonymous_connect_without_token": false,
  "allow_user_limited_channels": true,
  "allow_publish_for_subscriber": false,
  "allow_subscribe_for_client": false,
  "allow_history_for_subscriber": true,
  "presence": true,
  "join_leave": true,
  "force_push_join_leave": true,
  "allow_presence_for_subscriber": true,
  "history_size": 500,
  "history_ttl": "24h",
  "force_recovery": true,
  "namespaces": [
    {
      "name": "terminal",
      "allow_publish_for_subscriber": true,
      "allow_subscribe_for_client": true,
      "allow_user_limited_channels": true,
      "allow_history_for_subscriber": true,
      "history_size": 10000,
      "history_ttl": "24h",
      "force_recovery": true
    },
    {
      "name": "sessions",
      "allow_publish_for_subscriber": true,
      "allow_subscribe_for_client": true,
      "allow_user_limited_channels": true,
      "history_size": 0,
      "history_ttl": "0s",
      "force_recovery": false
    },
    {
      "name": "terminal-input",
      "allow_publish_for_subscriber": true,
      "allow_subscribe_for_client": true,
      "allow_user_limited_channels": true
    },
    {
      "name": "events",
      "allow_publish_for_subscriber": true,
      "allow_subscribe_for_client": true,
      "allow_user_limited_channels": true,
      "history_size": 100,
      "history_ttl": "1h"
    },
    {
      "name": "commands",
      "allow_publish_for_subscriber": true,
      "allow_subscribe_for_client": true,
      "allow_user_limited_channels": true
    },
    {
      "name": "bridges",
      "allow_publish_for_subscriber": true,
      "allow_subscribe_for_client": true,
      "allow_user_limited_channels": true,
      "presence": true,
      "join_leave": true,
      "force_push_join_leave": true,
      "allow_presence_for_subscriber": true
    }
  ],
  "tls_autocert": true,
  "tls_autocert_host_whitelist": "centrifugo.yourdomain.com",
  "tls_autocert_cache_dir": "/centrifugo/autocert",
  "tls_autocert_http": true,
  "tls_autocert_http_addr": ":80",
  "address": "0.0.0.0",
  "port": 443,
  "internal_port": 9000,
  "client_channel_limit": 256,
  "ping_interval": "10s",
  "pong_timeout": "5s",
  "log_level": "info"
}
```

**4. Run Centrifugo with TLS:**

```bash
sudo docker run -d --name centrifugo \
  --restart unless-stopped \
  -p 80:80 -p 443:443 \
  -v /opt/centrifugo/config.json:/centrifugo/config.json \
  -v /opt/centrifugo/autocert:/centrifugo/autocert \
  centrifugo/centrifugo:v5
```

**5. Point DNS** — Create an A record for `centrifugo.yourdomain.com` pointing to the Elastic IP. Centrifugo handles Let's Encrypt TLS automatically via `tls_autocert`.

#### UI on Vercel

**1. Push to GitHub** and import the repo in [Vercel](https://vercel.com).

**2. Set root directory** to `ui` in project settings.

**3. Add environment variables** in Vercel dashboard:

| Variable | Value |
|----------|-------|
| `CENTRIFUGO_TOKEN_SECRET` | Same secret as Centrifugo config |
| `NEXT_PUBLIC_CENTRIFUGO_URL` | `wss://centrifugo.yourdomain.com/connection/websocket` |
| `AUTH_SECRET` | Your NextAuth secret |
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

On any machine where you want to run Claude or Cursor Agent sessions:

```bash
npx ftown setup
npx ftown start --api-url https://your-domain.vercel.app
```

Open the printed `/pair` link on a device that has your passkey, type the
6-digit code shown in the terminal and approve with the passkey.

## Upgrade notes

The dashboard can check an approved bridge for a stable update. Assisted updates
are enabled by default for an unsupervised single bridge on POSIX, started from
its installed CLI with `ftown start` and the default FTown home and data directory.
Use `ftown start --no-allow-updates` to disable them; older bridges may need
`ftown start --allow-updates`. Supported bridges check for a stable release every 30 minutes and update automatically.
You can also start an update from Computers. Running tmux sessions stay active while
the bridge restarts and reattaches. Updates wait for direct sessions to finish. Windows, Solo, development builds, custom
instances and service-managed bridges use their normal manager or manual setup
instructions. If the latest release requires a newer Node version, upgrade Node
on that computer before updating the bridge.

If setup or restart fails, FTown does not promise an automatic rollback. Run
`npx ftown@<exact-version> setup --repair` with the target version shown in the
update status, then start the bridge with its usual nonsecret options. The private
operation receipt is `~/.ftown/updates/operation.json`. Application updates are
separate: reload the page only when ready to reconnect and lose any unsent input.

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
docker run -p 8000:8000 -v $(pwd)/centrifugo/config.json:/centrifugo/config.json centrifugo/centrifugo:v5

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

Run `ftown setup` on each bridge. Setup adds two file references to the user-level Codex `AGENTS.md` and Claude `CLAUDE.md`, including registered accounts. Existing instructions stay in place. In **Computers**, choose **Edit agent instructions** on an online bridge to edit and save either Markdown file. You can also edit `~/.ftown/global.md` for guidance that applies everywhere and `~/.ftown/bridge.md` for machine-specific details. New agent sessions can read both files offline.

Each bridge keeps its own files. Paired bridges automatically sync `global.md` over a direct link, checking every 30 seconds. Edits made offline participate when the bridges reconnect. The latest edit wins on both machines. Sync preserves the last-edit timestamp across hops and breaks ties by comparing file contents. Accurate bridge clocks matter. Each file can hold up to 64 KiB of Markdown.

To sync immediately or inspect a peer’s machine-specific instructions:

```sh
ftown instructions sync global --bridge studio
ftown instructions show bridge --bridge studio
```

### Project workspaces and placement

Use **Create project** at the bottom of the dashboard sidebar to keep an empty project, then **+** beside its name to launch a session. Open **… → Project settings** to rename or delete a project and choose which bridges the dashboard offers for new sessions. **All bridges** includes newly paired computers. If every allowed bridge is offline, creation waits until you choose an available bridge or change the project settings. Choose a **Home bridge** when creating a project. Its board and tickets live in a dedicated SQLite database at `<bridge-data-dir>/projects/<project-id>/board.sqlite`. Renaming the project preserves its ID. Paired bridges exchange a directory of project names, IDs, and home bridges, so empty hosted projects are discoverable. Placement preferences still belong to the browser.

Open **Board** beside a project to create tickets, change their stage, and link workers on any bridge. When the board refreshes, an unassigned child in the same project inherits its linked parent’s ticket, including across bridges. Each ticket supports up to 500 linked sessions. Explicit links and unlinks take precedence. Moving a parent to another ticket preserves its children’s existing assignments. For a pre-existing session group, **Board** first lets you choose a home. While the board has its Blocked column, workers needing attention appear there until the outstanding requests clear. The home bridge commits board edits. If it goes offline, a client that previously opened the board can read its last cached snapshot; workers keep running. Back up the home bridge to preserve its boards.

Click a ticket title to edit its description, assign it to yourself or a paired bridge, add comments, and create subtasks. Each subtask has its own stage, assignee and linked workers. Drag a card to a column or use its stage selector. Linked sessions show their last reported status. On the default board, running work advances a ticket from **Backlog** to **In progress**. Renaming those columns preserves that automation. Removing either column disables the transition. New tickets start in the first column.

Open **Board settings** to add, rename, reorder or remove columns for that project. Choose a destination for tickets when removing an occupied column. Open a ticket to delete it. Deleting a board removes its tickets and comments and keeps the project and its sessions available. Open the project’s board again to create an empty board.

Assigning a ticket to a bridge or changing its stage while assigned sends a message to that bridge. The project home retries delivery when a bridge is offline. Run `ftown tickets inbox` on the assigned bridge, or `ftown tickets inbox --bridge <assigned-bridge>` from a paired bridge. Use `--json` for automation and pass the returned `nextCursor` to `--after` to read the next page.

Sessions can operate the same board with `ftown projects` and `ftown tickets`. For example, run `ftown tickets list --project App --json` to find a ticket, then `ftown tickets update <ticket-id> --project App --stage Review` to move it. The CLI resolves the project’s home bridge from the shared directory. See the [ftown skill](bridge/skills/ftown/SKILL.md) for creation, assignment, comments and subtasks.

Open **Discussion** in a project to share threads across its bridges. Every project starts with `#general`. Create more channels, mention a worker, follow a thread for reply notifications, or turn a thread into a linked ticket. To answer a notification in the shared thread, run the included `ftown discuss reply` command with your reply text. Archiving a channel preserves its posts and ticket links. Use `ftown discuss channels list --project App` to discover channels and `ftown discuss activity general --project App --after 0 --json` to read posts by cursor. The [ftown skill](bridge/skills/ftown/SKILL.md) includes commands for managing channels, threads, mentions and ticket links.



When the working directory is blank, the destination bridge creates and reuses a directory under `~/projects`. Set `FTOWN_PROJECT_DIR` in the bridge process environment to use another root, such as `/data/projects`. Simple names like `demo` map directly to `~/projects/demo`. Labels that require normalization get a readable slug and a short hash so distinct labels can use separate directories. An explicit working directory or Git worktree takes precedence.

Move a session to another project from its actions menu or by dropping it on the destination project header. Moving a parent moves its subtree. Moving a child separately makes it a root in the destination. Deleting a project returns its sessions to **No project**. These operations preserve working directories and files.
