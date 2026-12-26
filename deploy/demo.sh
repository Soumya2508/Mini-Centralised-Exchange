#!/bin/sh
# Run one demonstration in a throwaway container, from the deployed image.
#
#   sh deploy/demo.sh matching
#   sh deploy/demo.sh matching --scenario demos/scenarios/matching-wrong.json
#
# `npm run demo:*` rebuilds from source first, and the runtime image carries
# neither the sources nor the compiler, so the compiled demonstration is run
# directly. demos/ is mounted from this checkout, so edited scenarios are used
# without a rebuild. No volume and no network are attached: a demonstration
# cannot touch the running exchange or its data.
set -eu
cd "$(dirname "$0")/.."
image="${MCX_IMAGE:-mcx-exchange}"
name="${1:-}"
case "$name" in
  matching|concurrency|double-spend|idempotency|crash) shift ;;
  *) echo "usage: sh deploy/demo.sh matching|concurrency|double-spend|idempotency|crash [options]" >&2
     exit 2 ;;
esac
if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "image $image not found: run 'docker compose up -d --build' first" >&2
  exit 1
fi
exec docker run --rm --network none -v "$PWD/demos:/app/demos:ro" "$image" \
  node "build/demos/demo-$name.js" "$@"
