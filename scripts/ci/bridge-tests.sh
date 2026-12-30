#!/usr/bin/env bash
# bridge-tests.sh <job>: all tests of the bridge, and then the comparison of the skipped ones with scripts/ci/skipped/<job>.txt.
# Both always run, so that a red test does not hide a missing program.
set -euo pipefail
job=${1:?job}
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
seen=$(mktemp)
trap 'rm -f -- "$seen"' EXIT
status=0
(cd "$root/bridge" && npm run test:file -- \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter="$root/scripts/ci/skipped-tests.mjs" --test-reporter-destination="$seen" \
  "src/**/*.test.ts") || status=$?
node "$root/scripts/ci/skipped-tests.mjs" "$job" "$seen" || { [ "$status" != 0 ] || status=1; }
exit "$status"
