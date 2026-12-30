#!/usr/bin/env bash
set -euo pipefail
umask 022
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$root"
job=${1:-}
case "$job" in e2e|unit|release-artifacts|gitleaks|bridge-version|centrifugo) ;; *) echo "Invalid CI job" >&2; exit 2;; esac
source scripts/ci/setup-runtime.sh
# Before everything that fetches from outside.
again=(bash "$root/scripts/ci/again.sh")
case "$job" in
  release-artifacts)
    case ${NPM_VERSION:-} in 11|latest) ;; *) echo "Invalid npm version" >&2; exit 2;; esac
    "${again[@]}" npm install -g "npm@$NPM_VERSION"
    ( cd bridge; "${again[@]}" npm ci; npm run build; node --test ../scripts/release/*.test.mjs )
    ;;
  gitleaks)
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    "${again[@]}" curl --fail --location --connect-timeout 15 --max-time 180 https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz -o "$tmp/gitleaks.tar.gz"
    # From gitleaks_8.30.1_checksums.txt of the same release; change it together with the version.
    echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  $tmp/gitleaks.tar.gz" | sha256sum --check --quiet -
    tar -xzf "$tmp/gitleaks.tar.gz" -C "$tmp" gitleaks
    "$tmp/gitleaks" git --redact -v
    ;;
  bridge-version)
    [[ ${BASE:-} =~ ^[0-9a-f]{40}$ && ${HEAD:-} =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid base or head SHA" >&2; exit 2; }
    changes=$(node scripts/release/package-changes.mjs "$BASE" "$HEAD")
    echo "$changes"
    if [[ $(printf '%s' "$changes" | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>process.stdout.write(String(JSON.parse(s).packageChanged)))') == true ]]; then
      # The version must be higher than that of main, not of the base: in a stack the layer below may have the bump already.
      # Both main as it is now and main as this work started from it count, so neither a newer main nor an older branch slips through.
      # For a PR on main the second one is the base itself. The workflow fetches all branches; without main nothing can be said.
      main=refs/remotes/origin/main
      start=$(git merge-base "$main" "$BASE") || { echo "::error::Cannot find origin/main or its common commit with the base" >&2; exit 1; }
      version_at() { git show "$1:bridge/package.json" | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8")).version'; }
      main_version=$(version_at "$main")
      start_version=$(version_at "$start")
      head_version=$(node -p 'require("./bridge/package.json").version')
      lock_version=$(node -p 'require("./bridge/package-lock.json").packages[""].version')
      echo "main bridge version: $main_version (where this work started: $start_version)"; echo "head bridge version: $head_version"
      node -e '
        const [head, ...before] = process.argv.slice(1).map(version => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)?.slice(1).map(BigInt));
        const higher = (a, b) => { const i = a.findIndex((part, index) => part !== b[index]); return i >= 0 && a[i] > b[i]; };
        process.exit(head && before.every(version => version && higher(head, version)) ? 0 : 1);
      ' -- "$head_version" "$main_version" "$start_version" || { echo "::error::This PR changes bridge package/build inputs, but its version $head_version of bridge/package.json is not a plain number higher than $main_version on main (where this work started: $start_version). Bump it here or in a layer below." >&2; exit 1; }
      [[ "$head_version" == "$lock_version" ]] || { echo "::error::bridge/package-lock.json root version does not match bridge/package.json" >&2; exit 1; }
      "${again[@]}" node scripts/release/publish-packages.mjs check-version
    fi
    ;;
  centrifugo) bash scripts/ci/validate-centrifugo.sh ;;
  unit)
    # P0.5: shell scripts and hook assets stay LF, including on a Windows
    # checkout with core.autocrlf=true.
    bash scripts/ci/check-eol.sh
    node --test scripts/ci/check-eol.test.mjs scripts/ci/reuse-e2e.test.mjs scripts/ci/rerun-macos.test.mjs scripts/ci/macos-stack.test.mjs scripts/ci/workflow-runs.test.mjs scripts/ci/file-names.test.mjs scripts/ci/skipped-tests.test.mjs
    # The opencode child-launch proof starts the resolved login shell inside
    # tmux. A hosted runner without tmux never runs that regression.
    # The last words of a program are tested with zsh and fish as the login shell.
    "${again[@]}" sudo sh -c 'apt-get update && apt-get install -y zsh fish tmux'
    # Runner images ship group-writable completion dirs. compaudit then blocks a login zsh.
    zsh -c 'autoload -Uz compaudit; compaudit' 2>/dev/null | xargs -r sudo chmod -R g-w,o-w || true
    zsh -c 'autoload -Uz compaudit; compaudit' || true
    node --test scripts/ci/bridge-version.test.mjs
    node --test scripts/ci/again.test.mjs
    node --test e2e/scripts/setup-browser-trust.test.mjs
    (cd e2e && "${again[@]}" npm ci)
    (cd ui && "${again[@]}" npm ci && npm test && node --test ../e2e/scripts/ci-fixtures.test.mjs)
    # The relay isolation and browser-relay integration tests skip without a
    # real Centrifugo. Extract the binary from the same digest-pinned image the
    # centrifugo job validates, so they run on every PR.
    centrifugo_dir=$(mktemp -d)
    centrifugo_image=centrifugo/centrifugo:v6.10.2@sha256:34b84f823515927266ce3abfb840fd9e0acabb58805e7e896f5de731217a627d
    bash scripts/ci/image-mirror.sh
    "${again[@]}" docker pull --quiet "$centrifugo_image"
    centrifugo_container=$(docker create "$centrifugo_image")
    docker cp "$centrifugo_container:/usr/local/bin/centrifugo" "$centrifugo_dir/centrifugo"
    docker rm "$centrifugo_container" >/dev/null
    "$centrifugo_dir/centrifugo" version
    export FTOWN_TEST_CENTRIFUGO_BIN="$centrifugo_dir/centrifugo"
    (cd bridge && "${again[@]}" npm ci && npm run build)
    # The suite runs with a marked fake HOME and configuration folders. A test
    # that writes there would change the real ones of a person who runs it.
    marked=$(mktemp -d)
    fake=$(node scripts/test-env/marked-config.mjs prepare "$marked")
    mapfile -t fake <<<"$fake"
    env "${fake[@]}" HOME="$marked/marked" npm_config_cache="$HOME/.npm" bash scripts/ci/bridge-tests.sh linux
    node scripts/test-env/marked-config.mjs verify "$marked"
    (cd bridge && node --test ../scripts/release/*.test.mjs)
    npm --prefix e2e run test:workspace-local
    node bridge/scripts/structured-launch-smoke.mjs
    ;;
  e2e)
    # A shard runs one slice of the Playwright suite on its own stack.
    shard=${E2E_SHARD:-}
    if [[ -n $shard ]]; then
      [[ $shard =~ ^([1-9])/([1-9])$ ]] && (( BASH_REMATCH[1] <= BASH_REMATCH[2] )) || { echo "Invalid E2E shard" >&2; exit 2; }
    fi
    # Reject all inherited endpoint, credential and test-selector overrides before sourcing fixtures.
    for name in DATABASE_URL MIGRATION_DATABASE_URL PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD PGOPTIONS PGSERVICE PGSERVICEFILE FTOWN_PUBLIC_URL NEXT_PUBLIC_CENTRIFUGO_URL FTOWN_DATA_DIR REGISTRATION_ENABLED FTOWN_ACCOUNT_CREATE_PER_IP_HOUR FTOWN_ACCOUNT_CREATE_GLOBAL_DAY FTOWN_ACCOUNT_WRITES_PER_10MIN FTOWN_MAX_ACCOUNTS E2E_DIR E2E_BROWSER_HOME E2E_SECOND_BRIDGE_HOME E2E_PUBLIC_URL E2E_UI_PORT E2E_TLS_PORT NODE_EXTRA_CA_CERTS AUTH_SECRET CENTRIFUGO_API_KEY CENTRIFUGO_TOKEN_SECRET; do
      if printenv "$name" >/dev/null; then echo "Inherited override $name rejected" >&2; exit 1; fi
    done
    export E2E_DIR="$root/e2e"
    set -a; source "$E2E_DIR/env.sh"; set +a
    [[ $DATABASE_URL == postgresql://ftown:ftown@localhost/ftown && $FTOWN_PUBLIC_URL == https://localhost:8444 && $NEXT_PUBLIC_CENTRIFUGO_URL == ws://localhost:8000/connection/websocket ]] || { echo "Unsafe test endpoint" >&2; exit 1; }
    node <<'JS'
const fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const dir = process.env.E2E_DIR;
if (path.resolve(dir) !== fs.realpathSync(dir)) throw Error('Noncanonical e2e directory');
for (const [key, leaf] of [['E2E_BROWSER_HOME','.browser-home'], ['E2E_SECOND_BRIDGE_HOME','.bridge-home-2']]) {
  if (process.env[key] !== path.join(dir, leaf)) throw Error('Invalid scratch home');
}
for (const leaf of ['.bridge-home','.bridge-home-2','.browser-home']) {
  const p = path.join(dir, leaf);
  if (fs.existsSync(p) && (!fs.lstatSync(p).isDirectory() || fs.lstatSync(p).isSymbolicLink())) throw Error('Unsafe scratch home');
}
for (const name of ['ui','bridge','bridge-2','tls']) {
  if (fs.existsSync(path.join(dir, `.${name}.pid`))) throw Error('Existing PID record');
}
Promise.all([5432,8000,3000,8444].map(port => new Promise((ok, fail) => {
  const server = net.createServer();
  server.once('error', error => { console.error(`CI port ${port} bind failed: ${error.code || 'unknown'}`); fail(error); });
  server.listen(port, '127.0.0.1', () => server.close(error => error ? fail(error) : ok()));
}))).catch(() => { process.exitCode = 1; });
JS
    # The services and specs inherit marked fake configuration folders, which
    # must be unchanged after the services stop.
    marked=$(mktemp -d)
    fake=$(node scripts/test-env/marked-config.mjs prepare "$marked")
    mapfile -t fake <<<"$fake"
    export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
    infra_started=0; trust_started=0; services_started=0
    cleanup() {
      status=$?; trap - EXIT
      if (( status != 0 && infra_started )); then
        { docker compose -f "$E2E_DIR/docker-compose.yml" ps -a || true; docker inspect --format '{{json .State.Health}}' e2e-centrifugo-1 || true; docker compose -f "$E2E_DIR/docker-compose.yml" logs centrifugo neon-http-shim postgres || true; } > "$E2E_DIR/ci-infra.log" 2>&1
      fi
      if (( services_started )); then
        env "${fake[@]}" bash "$E2E_DIR/scripts/stop-services.sh" || { ((status != 0)) || status=1; }
        node scripts/test-env/marked-config.mjs verify "$marked" || { ((status != 0)) || status=1; }
      elif (( trust_started )); then node "$E2E_DIR/scripts/setup-browser-trust.mjs" --cleanup || { ((status != 0)) || status=1; }; fi
      if (( infra_started )); then (cd "$E2E_DIR" && docker compose down -v) || { ((status != 0)) || status=1; }; fi
      exit "$status"
    }
    trap cleanup EXIT
    "${again[@]}" sudo sh -c 'apt-get update && apt-get install -y zsh tmux libnss3-tools'
    zsh -c 'autoload -Uz compaudit; compaudit' 2>/dev/null | xargs -r sudo chmod -R g-w,o-w || true
    zsh -c 'autoload -Uz compaudit; compaudit' || true
    bash "$E2E_DIR/scripts/gen-certs.sh"
    trust_started=1; node "$E2E_DIR/scripts/setup-browser-trust.mjs"
    bash scripts/ci/image-mirror.sh
    infra_started=1; (cd "$E2E_DIR" && bash scripts/infra-up.sh && docker compose ps)
    (cd "$E2E_DIR" && "${again[@]}" npm ci && node scripts/setup-db.mjs)
    # The host keeps the build's cache. A function would take along what lies there before the build, so CI has something there too.
    mkdir -p ui/.next/cache/webpack && echo kept > ui/.next/cache/webpack/of-an-older-build
    (cd ui && "${again[@]}" npm ci && npm run build && node scripts/check-page-size.mjs && node scripts/page-weight.mjs && node scripts/function-size.mjs)
    (cd bridge && "${again[@]}" npm ci && npm run build)
    MIGRATION_DATABASE_URL="$DATABASE_URL" timeout 120s node e2e/scripts/rate-limit-db.ts
    timeout 120s node bridge/scripts/centrifugo-security-smoke.mjs
    (cd "$E2E_DIR" && "${again[@]}" npx playwright install --with-deps --no-shell chromium)
    services_started=1; env "${fake[@]}" bash "$E2E_DIR/scripts/start-services.sh"
    (cd "$E2E_DIR" && env "${fake[@]}" npx playwright test ${shard:+--shard="$shard"})
    ;;
esac
