#!/usr/bin/env bash
# Prepare this release alongside a running MateClaw 3.1.0 offline deployment.
set -euo pipefail
umask 077
release=$(cd "$(dirname "$0")" && pwd)
cd "$release"
sha256sum --check SHA256SUMS
test "$(uname -m)" = x86_64
base_image=$(docker inspect --format '{{.Config.Image}}' mateclaw-server)
test "$(docker image inspect --format '{{.Id}}' "$base_image")" = "$(docker inspect --format '{{.Image}}' mateclaw-server)"
scratch=$(mktemp -d "$release/stage-XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
docker cp mateclaw-server:/app/app.jar "$scratch/base.jar"
python3 jar_patch.py apply "$scratch/base.jar" mateclaw-rfq.patch "$scratch/app.jar"
digest=$(sha256sum "$scratch/app.jar" | cut -c1-12)
image="nervaxclaw/server:3.1.0-rfq-$digest"
mkdir "$scratch/image"
mv "$scratch/app.jar" "$scratch/image/app.jar"
chmod 0644 "$scratch/image/app.jar"
cat > "$scratch/image/Dockerfile" <<'DOCKERFILE'
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
COPY app.jar /app/app.jar
DOCKERFILE
docker build --network=none --pull=false --build-arg "BASE_IMAGE=$base_image" -t "$image" "$scratch/image"
tar -xzf gscm-rfq-runtime-0.5.1.tgz -C "$scratch"
test -s "$scratch/gscm-rfq/cli.mjs"
if [[ -d adapter ]]; then
    diff -qr "$scratch/gscm-rfq" adapter >/dev/null || { echo 'Existing adapter differs. Stage in a fresh release directory.' >&2; exit 1; }
else
    mv "$scratch/gscm-rfq" adapter
fi
printf '%s\n' "$image" > "$scratch/STAGED_IMAGE"
mv "$scratch/STAGED_IMAGE" STAGED_IMAGE
printf 'Staged image %s and adapter in %s/adapter. Current services were not restarted.\n' "$image" "$release"
