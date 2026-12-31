#!/bin/sh
set -eu
cd "$(dirname "$0")"

# Include the compiled server, web assets and runtime in the local image ID.
iidfile=$(mktemp)
trap 'rm -f "$iidfile"' EXIT
docker build --iidfile "$iidfile" .
image=$(cat "$iidfile")
tag=ivcr.server.ivsop.dev/multigram:${image#sha256:}
docker image tag "$image" "$tag"
printf '%s\n' "$tag"
