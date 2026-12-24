#!/usr/bin/env bash
# Start the UI (production `next start`), the TLS terminator and the two shared
# test bridges, recording their PIDs so teardown kills ONLY those exact
# processes (never pkill/killall). Each bridge runs with HOME, data dir and tmux
# socket directory overridden to scratch paths, with every inherited FTOWN_* and
# TMUX* variable dropped, so it NEVER touches the real ~/.ftown or tmux server.
#
# The first bridge owns a temporary PQ workspace. The second bridge joins
# through native enrollment. Playwright enrolls browser installations through
# the production workspace UI, with explicit writer approval for each.
#
# Writes PID files: e2e/.ui.pid, .tls.pid, .bridge.pid, .bridge-2.pid
#        tmux dirs: e2e/.bridge.tmux, .bridge-2.tmux ; logs: e2e/ui.log, tls.log, bridge.log, bridge-2.log
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
E2E_DIR="$REPO/e2e"
export E2E_DIR
set -a; source "$E2E_DIR/env.sh"; set +a

BRIDGE_HOME="$E2E_DIR/.bridge-home"
export BRIDGE_HOME
# Validate resource ownership before removing homes, writing records or starting services.
node <<'JS'
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),net=require('node:net');
(async()=>{
  const dir=process.env.E2E_DIR;
  assert.equal(path.resolve(dir),fs.realpathSync(dir));
  const homes=[['BRIDGE_HOME','.bridge-home'],['E2E_SECOND_BRIDGE_HOME','.bridge-home-2']];
  for(const [key,name]of homes){const home=process.env[key];assert.equal(home,path.join(dir,name));if(fs.existsSync(home)){assert.ok(fs.lstatSync(home).isDirectory());assert.ok(!fs.lstatSync(home).isSymbolicLink());}}
  const db=new URL(process.env.DATABASE_URL);assert.ok(['postgres:','postgresql:'].includes(db.protocol));assert.ok(['localhost','127.0.0.1','[::1]'].includes(db.hostname));assert.equal(db.port||'5432','5432');assert.equal(db.pathname,'/ftown');assert.equal(db.username,'ftown');assert.equal(db.search,'');assert.equal(db.hash,'');
  for(const [key,value]of [['PGPORT','5432'],['PGDATABASE','ftown'],['PGUSER','ftown']])if(process.env[key]!==undefined)assert.equal(process.env[key],value);
  if(process.env.PGHOST!==undefined)assert.ok(['localhost','127.0.0.1','::1'].includes(process.env.PGHOST));
  for(const key of ['PGOPTIONS','PGSERVICE','PGSERVICEFILE'])assert.ok(!process.env[key]);
  const ui=Number(process.env.E2E_UI_PORT),tls=Number(process.env.E2E_TLS_PORT);
  assert.ok(Number.isInteger(ui)&&ui>1024&&Number.isInteger(tls)&&tls>1024&&ui!==tls);
  // The one public origin: the TLS terminator (CI) or the UI itself on loopback http.
  assert.ok([`https://localhost:${tls}`,`http://localhost:${ui}`].includes(process.env.FTOWN_PUBLIC_URL));
  assert.equal(process.env.NEXT_PUBLIC_FTOWN_PUBLIC_URL,process.env.FTOWN_PUBLIC_URL);
  assert.equal(process.env.NEXT_PUBLIC_CENTRIFUGO_URL,'ws://localhost:8000/connection/websocket');
  for(const name of ['ui','bridge','bridge-2','tls'])assert.ok(!fs.existsSync(path.join(dir,`.${name}.pid`)));
  await Promise.all([ui,tls].map(port=>new Promise((resolve,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(port,'127.0.0.1',()=>server.close(error=>error?reject(error):resolve()));})));
})().catch(()=>{console.error(`[start] preflight failed: verify exact test homes, DB selectors, public URL, PID ownership and ports ${process.env.E2E_UI_PORT}/${process.env.E2E_TLS_PORT}.`);process.exitCode=1;});
JS
# Resolve Docker's published port before creating processes or PID records.
shim_address="$(docker compose -f "$E2E_DIR/docker-compose.yml" port neon-http-shim 443)"
if [[ ! "$shim_address" =~ ^127[.]0[.]0[.]1:([0-9]+)$ ]]; then
  echo "[start] Expected a loopback port for the Neon HTTP shim" >&2
  exit 1
fi
shim_port="${BASH_REMATCH[1]}"

# TLS endpoint for the UI; all ports/processes belong to this run.
node "$E2E_DIR/scripts/tls-proxy.mjs" > "$E2E_DIR/tls.log" 2>&1 &
echo $! > "$E2E_DIR/.tls.pid"

# --- UI (next start, prod) ---
( cd "$REPO/ui" && NEON_SHIM_PORT="$shim_port" exec node --import "$E2E_DIR/scripts/route-neon-fetch.mjs" "$REPO/ui/node_modules/next/dist/bin/next" start -p "$E2E_UI_PORT" ) > "$E2E_DIR/ui.log" 2>&1 &
echo $! > "$E2E_DIR/.ui.pid"
echo "[start] ui pid $(cat "$E2E_DIR/.ui.pid") on :$E2E_UI_PORT (public origin $FTOWN_PUBLIC_URL)"

echo "[start] waiting for UI ..."
for i in $(seq 1 60); do
  if node -e "fetch(process.env.FTOWN_PUBLIC_URL+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    echo "[start] UI up"; break
  fi
  sleep 1
  [ "$i" = 60 ] && { echo "[start] UI failed to start"; tail -30 "$E2E_DIR/ui.log"; exit 1; }
done

# --- shared bridges: scratch HOME + data dir + private tmux socket dir, inherited FTOWN_*/TMUX* dropped ---
# Replaces the CURRENT shell with <cmd>: call it only in a subshell — `( run_isolated … )` in the
# foreground, or `run_isolated … &` (whose subshell becomes the command itself, so `$!` is its PID).
# OPENCODE_CONFIG_DIR and XDG_CONFIG_HOME are dropped with them. Hosted runners set
# XDG_CONFIG_HOME to the runner account's ~/.config, and that value does not follow the
# HOME override. OpenCode's skill link is resolved from those variables, so both scratch
# bridges would install the same symlink and the second setup would repoint it. The first
# bridge then fails its readiness check the next time it starts.
run_isolated() { # <home> <tmux dir> <cmd...>
  local home="$1" tmuxdir="$2"; shift 2
  for name in $(compgen -e); do
    case "$name" in FTOWN_*|TMUX|TMUX_PANE|TMUX_TMPDIR|OPENCODE_CONFIG_DIR|XDG_CONFIG_HOME) unset "$name" ;; esac
  done
  cd "$home"
  export HOME="$home" USERPROFILE="$home" FTOWN_DATA_DIR="$home/.ftown/data" TMUX_TMPDIR="$tmuxdir"
  exec "$@"
}
# Reserve distinct ephemeral ports before creating the signed LAN addresses.
# There is a brief handoff between releasing the sockets and starting the bridges.
workspace_ports=($(node --input-type=module <<'JS'
import { createServer } from 'node:net';
import { once } from 'node:events';
const servers = Array.from({ length: 6 }, () => createServer());
await Promise.all(servers.map(async server => {
  server.listen(0, '::');
  await once(server, 'listening');
}));
for (const server of servers) {
  console.log(server.address().port);
  server.close();
}
JS
))
[ "${#workspace_ports[@]}" = 6 ] || { echo "[start] could not allocate workspace ports"; exit 1; }
prepare_bridge() { # <home> <pid name> <lan port> <enrollment port> <native port>
  local home="$1" name="$2" tmuxdir
  case "$home" in "$E2E_DIR"/.bridge-home*) ;; *) echo "[start] bridge home must be inside this task's E2E directory"; exit 1 ;; esac
  rm -rf "$home"; mkdir -p "$home"
  # Sessions spawn `/bin/zsh -l` with HOME=$home. On Ubuntu the global
  # /etc/zsh/zshrc runs compinit unless skip_global_compinit is set, and runner
  # images ship group-writable completion dirs, so compinit would block on an
  # interactive "insecure directories" prompt and the terminal never reaches a
  # prompt. ~/.zshenv is sourced BEFORE /etc/zsh/zshrc, so the knob wins. The
  # ~/.zshrc suppresses zsh-newuser-install and keeps completion working without
  # the security audit (-u = allow insecure dirs). The bridge appends its PATH
  # export to .zshenv on startup — appending to this file is fine.
  printf 'skip_global_compinit=1\n' > "$home/.zshenv"
  printf 'autoload -Uz compinit\ncompinit -u\n' > "$home/.zshrc"
  # Short on purpose: tmux puts its socket at <dir>/tmux-<uid>/ftown and socket paths are length-limited.
  tmuxdir="$(mktemp -d /tmp/ftpk-XXXXXX)"
  echo "$tmuxdir" > "$E2E_DIR/.$name.tmux"
  printf '%s\n' "$3" "$4" "$5" > "$home/workspace-ports"
  run_bridge_cli "$home" "$name" setup > /dev/null
}
run_bridge_cli() { # <home> <pid name> <cli args...>
  local home="$1" name="$2"
  shift 2
  ( run_isolated "$home" "$(cat "$E2E_DIR/.$name.tmux")" node "$REPO/bridge/dist/ftown-cli.js" "$@" )
}
start_bridge() { # <home> <pid name>
  local home="$1" name="$2" tmuxdir lan enrollment native
  tmuxdir="$(cat "$E2E_DIR/.$name.tmux")"
  { read -r lan; read -r enrollment; read -r native; } < "$home/workspace-ports"
  run_isolated "$home" "$tmuxdir" env \
    FTOWN_PEER_LAN_PORT="$lan" FTOWN_WORKSPACE_ENROLLMENT_PORT="$enrollment" FTOWN_WORKSPACE_NATIVE_PORT="$native" \
    node "$REPO/bridge/dist/index.js" --api-url "$FTOWN_PUBLIC_URL" > "$E2E_DIR/$name.log" 2>&1 &
  # $! is the bridge itself (the background subshell exec'ed node): teardown/restart signal exactly this PID.
  echo $! > "$E2E_DIR/.$name.pid"
  echo "[start] $name pid $(cat "$E2E_DIR/.$name.pid") (HOME=$home)"
}
wait_bridge() {
  local name="$1" i
  for i in $(seq 1 40); do
    if grep -q 'Ready and listening for commands' "$E2E_DIR/$name.log"; then return; fi
    if ! kill -0 "$(cat "$E2E_DIR/.$name.pid")" 2>/dev/null; then break; fi
    sleep 1
  done
  echo "[start] $name did not become ready"
  tail -40 "$E2E_DIR/$name.log"
  return 1
}

umask 077
prepare_bridge "$BRIDGE_HOME" bridge "${workspace_ports[@]:0:3}"
prepare_bridge "$E2E_SECOND_BRIDGE_HOME" bridge-2 "${workspace_ports[@]:3:3}"

owner_cli() { run_bridge_cli "$BRIDGE_HOME" bridge "$@"; }
node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))' > "$BRIDGE_HOME/recovery-passphrase"
recovery=(--recovery-kit "$BRIDGE_HOME/recovery-kit" --passphrase-file "$BRIDGE_HOME/recovery-passphrase")
owner_cli init --name "E2E Writer" --lan "127.0.0.1:${workspace_ports[0]}" "${recovery[@]}" > /dev/null
owner_cli workspace browser-devices authorize --origin "$FTOWN_PUBLIC_URL" "${recovery[@]}" > /dev/null
start_bridge "$BRIDGE_HOME" bridge
wait_bridge bridge

# Parse the native invitation without printing its one-use secret.
owner_cli invite --role bridge --host 127.0.0.1 --port "${workspace_ports[1]}" > "$BRIDGE_HOME/member-invitation"
node - "$BRIDGE_HOME" <<'JS'
const fs = require('node:fs');
const home = process.argv[2];
const { inviteId, locator, secret } = JSON.parse(fs.readFileSync(home + '/member-invitation', 'utf8'));
fs.writeFileSync(home + '/member-secret', secret, { mode: 0o600 });
fs.writeFileSync(home + '/member-locator', inviteId + '\n' + locator + '\n', { mode: 0o600 });
fs.unlinkSync(home + '/member-invitation');
JS
{ read -r invite_id; read -r locator; } < "$BRIDGE_HOME/member-locator"
# The loop below reads this log before the background process may have created it.
: > "$BRIDGE_HOME/member-join.log"
run_isolated "$E2E_SECOND_BRIDGE_HOME" "$(cat "$E2E_DIR/.bridge-2.tmux")" \
  node "$REPO/bridge/dist/ftown-cli.js" join "$locator" \
  --name "E2E Member" --lan "127.0.0.1:${workspace_ports[3]}" --secret-file "$BRIDGE_HOME/member-secret" \
  > "$BRIDGE_HOME/member-join.log" 2>&1 &
joining_pid=$!
trap 'kill "$joining_pid" 2>/dev/null || true; wait "$joining_pid" 2>/dev/null || true' EXIT
for _ in $(seq 1 40); do
  comparison="$(sed -n "s/^Compare \([A-F0-9]\{10\}\) on both devices.*approve $invite_id \1[.]*$/\1/p" "$BRIDGE_HOME/member-join.log")"
  if [ -n "$comparison" ]; then break; fi
  if ! kill -0 "$joining_pid" 2>/dev/null; then break; fi
  sleep 1
done
[ -n "$comparison" ] || { echo "[start] member did not reach enrollment approval"; exit 1; }
owner_comparison="$(owner_cli workspace pending | node -e '
  const pending = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  console.log(pending.find(item => item.inviteId === process.argv[1])?.comparison ?? "");
' "$invite_id")"
[ "$owner_comparison" = "$comparison" ] || { echo "[start] member enrollment comparison differed"; exit 1; }
owner_cli approve "$invite_id" "$comparison" > /dev/null
wait "$joining_pid"
trap - EXIT
rm -f "$BRIDGE_HOME/member-secret" "$BRIDGE_HOME/member-locator" "$BRIDGE_HOME/member-join.log"
start_bridge "$E2E_SECOND_BRIDGE_HOME" bridge-2
wait_bridge bridge-2
echo "[start] PQ workspace and both bridges ready"
