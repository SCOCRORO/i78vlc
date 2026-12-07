#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN_TESTS=0
if [[ "${1:-}" == "--test" ]]; then
    RUN_TESTS=1
fi

docker run --rm \
    -v "$ROOT:/w" \
    -w /w \
    -e RUN_TESTS="$RUN_TESTS" \
    -e HOST_UID="$(id -u)" \
    -e HOST_GID="$(id -g)" \
    ubuntu:18.04 \
    bash /w/tools/build_engine_inner.sh
