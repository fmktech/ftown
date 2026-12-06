#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
bridge_package="${FTOWN_WORKSPACE_E2E_BRIDGE:-$script_dir/../../bridge}"
node_binary="$(command -v node)"

if [[ ! -f "$bridge_package/dist/ftown-cli.js" ]]; then
  echo "Build the bridge package before running the workspace acceptance test." >&2
  exit 1
fi

# Only network setup runs with namespace administration privileges. A hosted
# fallback drops to the invoking account before running any fixture code.
inside_namespace='
  set -euo pipefail
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  # Keep dynamic listeners and outbound connections outside the fixed fixture ports.
  sysctl -qw net.ipv4.ip_local_port_range="32768 60999"
  ip link set lo up
  ip address add 10.197.42.1/24 dev lo
  ip address add 10.197.42.2/24 dev lo
  ip address add 10.197.42.3/24 dev lo
  test -z "$(ip -4 route show default)"
  test -z "$(ip -6 route show default)"
  test "$(ip -o link show | wc -l)" -eq 1
  runner=(env -i PATH="$(dirname "$1"):/usr/local/bin:/usr/bin:/bin" LANG=C.UTF-8
    FTOWN_WORKSPACE_E2E_BRIDGE="$3" "$1" --test "$2")
  if [[ -n "$4" ]]; then
    runner=(setpriv --reuid "$4" --regid "$5" --init-groups --no-new-privs "${runner[@]}")
  fi
  exec "${runner[@]}"
'
test_args=("$node_binary" "$script_dir/workspace-local.test.mjs" "$bridge_package")

if unshare --user --map-root-user --net -- /bin/true 2>/dev/null; then
  exec unshare --user --map-root-user --net -- /bin/bash -c "$inside_namespace" workspace-e2e "${test_args[@]}" '' ''
fi

# Ubuntu's AppArmor can deny unprivileged user namespaces on hosted runners.
# Probe isolation before running tests so a test failure never triggers a retry.
if [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $(id -u) != 0 ]]; then
  exec sudo -n /usr/bin/unshare --net -- /bin/bash -c "$inside_namespace" workspace-e2e "${test_args[@]}" "$(id -u)" "$(id -g)"
fi

echo "Workspace acceptance requires a private Linux network namespace. Unprivileged unshare is unavailable." >&2
exit 1
