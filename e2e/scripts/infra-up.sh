#!/usr/bin/env bash
# Starts the database, its HTTP shim and the relay. What comes from outside is fetched first, and again after an outage.
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
again=../scripts/ci/again.sh
bash "$again" docker compose pull --quiet --ignore-buildable
bash "$again" docker compose build
docker compose up -d --wait
