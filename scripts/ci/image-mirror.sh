#!/usr/bin/env bash
# A second source for the images of Docker Hub on a CI runner: Docker asks this copy first and Docker Hub when the copy does not answer.
# An image named with its digest is the same from both, and the others are named with their full version. Without the copy the work goes
# on as before.
set -euo pipefail
mirror=https://mirror.gcr.io file=/etc/docker/daemon.json
[[ ${CI:-} == true && $(uname -s) == Linux ]] || { echo "Only for a CI runner: it changes the settings of Docker" >&2; exit 2; }
use() {
  local now=
  if sudo test -e "$file"; then now=$(sudo cat "$file"); fi
  node -e '
    const settings = JSON.parse(process.argv[1] || "{}");
    settings["registry-mirrors"] = [...new Set([...(settings["registry-mirrors"] ?? []), process.argv[2]])];
    process.stdout.write(JSON.stringify(settings, null, 2));
  ' "$now" "$mirror" | sudo tee "$file.new" >/dev/null && sudo mv "$file.new" "$file" && sudo systemctl reload docker
}
use || echo "::warning::Docker has no second source for its images"
docker info --format 'Docker asks first: {{.RegistryConfig.Mirrors}}'
