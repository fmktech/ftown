# Shared environment for the e2e run (local + CI). CI-local only, nothing
# sensitive — but realistic: getRequiredSecret rejects the shipped placeholder
# values, so e2e must exercise a real-shaped secret.
# Usage: `set -a; source e2e/env.sh; set +a` from the repo root, with E2E_DIR set.
: "${E2E_DIR:=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"

# Never inherit a REAL bridge's or tmux server's coordinates, or the folders of a
# real harness configuration (e.g. when the run is started from inside an ftown
# session: FTOWN_*, TMUX, CLAUDE_CONFIG_DIR, CODEX_HOME...). HOME overrides do not
# change those. (Portable: bash and zsh.)
# Playwright itself still needs its browsers, which it finds through XDG_CACHE_HOME.
__e2e_browsers="${PLAYWRIGHT_BROWSERS_PATH:-}"
if [ -z "$__e2e_browsers" ] && [ -n "${XDG_CACHE_HOME:-}" ] && [ "$(uname -s)" = Linux ]; then
  __e2e_browsers="$XDG_CACHE_HOME/ms-playwright"
fi
. "$E2E_DIR/../scripts/test-env/real-config-env.sh"
drop_real_config_env || return 1
if [ -n "$__e2e_browsers" ]; then export PLAYWRIGHT_BROWSERS_PATH="$__e2e_browsers"; fi
unset __e2e_browsers
# `set -a` would export these to every child; start-services.sh sources them again.
unset -f drop_real_config_env run_isolated; unset __real_config_env_list

# Ports. The defaults are the CI values; override them locally when a port is
# taken (e.g. `E2E_UI_PORT=3001 E2E_PUBLIC_URL=http://localhost:3001`). Centrifugo
# only allows the origins listed in e2e/centrifugo.config.json
# (http://localhost:3000-3002 and https://localhost:8444), so pick the UI port /
# public URL among those.
export E2E_UI_PORT="${E2E_UI_PORT:-3000}"
export E2E_TLS_PORT="${E2E_TLS_PORT:-8444}"

export CENTRIFUGO_TOKEN_SECRET="e2e-centrifugo-token-secret-0123456789abcdef"
export CENTRIFUGO_API_KEY="e2e-centrifugo-api-key-0123456789abcdef"
# Signs short-lived credentials for the workspace rendezvous broker.
export AUTH_SECRET="e2e-workspace-broker-secret-not-for-production" # gitleaks:allow
export NEXT_PUBLIC_CENTRIFUGO_URL="ws://localhost:8000/connection/websocket"
# Test-only proxy mode lets Playwright contexts exercise independent rate-limit
# buckets when all browser traffic originates from one local machine.
export FTOWN_TRUSTED_PROXY="1"
# The UI fixture routes localhost Neon queries to the shim’s published HTTPS port.
export DATABASE_URL="postgresql://ftown:ftown@localhost/ftown" # gitleaks:allow
# Trust the shim's self-signed cert (honoured by Node global fetch / undici).
export NODE_EXTRA_CA_CERTS="${E2E_DIR}/certs/cert.pem"

# The ONE origin of the whole run: the browser loads it, the passkey (WebAuthn
# needs a secure context: https://… or http://localhost) is bound to it, the
# workspace authorizes this browser origin, and the bridges use it for the
# hosted rendezvous API.
# CI: the UI behind the isolated localhost TLS terminator. Local override:
# E2E_PUBLIC_URL=http://localhost:<E2E_UI_PORT>.
export FTOWN_PUBLIC_URL="${E2E_PUBLIC_URL:-https://localhost:${E2E_TLS_PORT}}"
# Build-time inlined into the browser bundle: must match FTOWN_PUBLIC_URL.
export NEXT_PUBLIC_FTOWN_PUBLIC_URL="$FTOWN_PUBLIC_URL"
export NEXT_PUBLIC_FTOWN_RP_ID="localhost"
export UI_BASE_URL="$FTOWN_PUBLIC_URL"
# The hosted page asks for each of its files with an ending, "?dpl=<deployment>", and the
# saved page finds them only with it. Next adds it when this is set while it builds.
export NEXT_DEPLOYMENT_ID="dpl_e2e"
export E2E_SECOND_BRIDGE_HOME="${E2E_SECOND_BRIDGE_HOME:-${E2E_DIR}/.bridge-home-2}"
# Only Playwright's browser child uses this HOME and its XDG descendants.
# The trust setup/config reject relative paths or any location except this one.
export E2E_BROWSER_HOME="${E2E_BROWSER_HOME:-${E2E_DIR}/.browser-home}"
