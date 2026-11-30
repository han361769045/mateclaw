#!/bin/sh
# Run on the Linux application host: sh deploy/release.sh REGISTRY_PROJECT COMMIT_SHA
set -eu
umask 077

die() { printf '%s\n' "$*" >&2; exit 1; }
root=$(CDPATH= cd "${MATECLAW_DEPLOY_ROOT:-/opt/mateclaw}" && pwd -P)
release=$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)
registry=${1:?Expected GitLab registry project path}
revision=${2:?Expected commit SHA}
[ -f "$root/.env" ] && [ -r "$root/.env" ] || die "Missing readable $root/.env"
[ ! -e "$root/current" ] || [ -L "$root/current" ] || die "$root/current is not a release symlink"
exec 9>"$root/.deploy.lock"
flock -x 9

export MATECLAW_IMAGE="$registry/server:$revision" SEARXNG_IMAGE="$registry/searxng:$revision"
project=${COMPOSE_PROJECT_NAME:-}
postgres_id=
compose() {
    if [ -n "$project" ]; then set -- -p "$project" "$@"; fi
    docker compose --project-directory "$root" --env-file "$root/.env" \
        -f "$release/compose.yml" -f "$release/deploy/compose.images.yml" "$@"
}

# container_name is fixed in compose.yml. Inspect stopped containers as well.
# Do not start a second project, switch named volumes to empty binds, or move data.
check_bind() {
    actual=$(docker inspect --format "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Type}}:{{.Source}}{{end}}{{end}}" "$1")
    [ "$actual" = "bind:$3" ] || die "$1 mount $2: expected bind:$3, found ${actual:-missing}. Deployment stopped."
}
for service in postgres searxng mateclaw-server; do
    case "$service" in mateclaw-server) name=$service ;; *) name=mateclaw-$service ;; esac
    id=$(docker container ls -a --filter "name=^/$name\$" --format '{{.ID}}')
    [ -n "$id" ] || continue
    owner=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$id")
    label=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$id")
    [ "$label" = "$service" ] && [ -n "$owner" ] && [ "$owner" != '<no value>' ] || die "Unrecognized container $name"
    [ -z "$project" ] || [ "$owner" = "$project" ] || die "$name belongs to Compose project $owner, expected $project"
    project=$owner
    case "$service" in
        postgres)
            postgres_id=$id
            check_bind "$id" /var/lib/postgresql/data "$root/volumes/postgres_data"
            check_bind "$id" /docker-entrypoint-initdb.d "$root/docker/postgres/init" ;;
        mateclaw-server) check_bind "$id" /app/data "$root/volumes/server_data" ;;
    esac
done

# Check the proposed configuration too, in case a future release changes mounts.
# The rendered model contains credentials. Only the validated project name leaves the pipe.
project=$(compose config --format json | python3 -c '
import json, os, sys
model = json.load(sys.stdin)
root = sys.argv[1]
for service, target, source in (
    ("postgres", "/var/lib/postgresql/data", "volumes/postgres_data"),
    ("postgres", "/docker-entrypoint-initdb.d", "docker/postgres/init"),
    ("mateclaw-server", "/app/data", "volumes/server_data"),
):
    mounts = model["services"][service].get("volumes", [])
    if not any(m["target"] == target and m["type"] == "bind"
               and m["source"] == os.path.join(root, source) for m in mounts):
        sys.exit(f"Refusing changed Compose mount {service}:{target}")
print(model["name"])
' "$root")

init_dir="$root/docker/postgres/init"
if [ ! -e "$init_dir/10-app-role.sh" ]; then
    # Postgres runs init scripts as its own UID, including on a fresh installation.
    mkdir -p "$init_dir"
    chmod a+rx "$init_dir"
    install -m 755 "$release/docker/postgres/init/10-app-role.sh" "$init_dir/10-app-role.sh"
fi

# Keep the read-only logo bind writable by the deployment account on the host.
mkdir -p "$root/branding"
compose pull searxng mateclaw-server
if [ -z "$postgres_id" ]; then
    compose up -d --no-deps --no-build --no-recreate --wait --wait-timeout 240 postgres
elif [ "$(docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$postgres_id")" != 'running healthy' ]; then
    compose up -d --no-deps --no-build --no-recreate --pull never --wait --wait-timeout 240 postgres
fi
compose up -d --no-deps --no-build --pull never --wait --wait-timeout 240 searxng
compose up -d --no-deps --no-build --pull never mateclaw-server

# This anonymous endpoint reads an application setting after startup and Flyway.
attempt=0
until curl -fsS --max-time 4 http://127.0.0.1:18080/api/v1/settings/language 2>/dev/null |
    python3 -c 'import json,sys; r=json.load(sys.stdin); sys.exit(r.get("code") != 200 or not isinstance(r.get("data"), str))' 2>/dev/null
do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 90 ] || die "Application readiness timed out. Check mateclaw-server logs."
    sleep 5
done

# Record the image IDs actually running, including the retained PostgreSQL image.
scratch=$(mktemp -d "$root/.release.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
for service in postgres searxng mateclaw-server; do
    id=$(compose ps -q "$service")
    [ -n "$id" ] || die "$service is not running"
    image=$(docker inspect --format '{{.Config.Image}} {{.Image}}' "$id")
    printf '%s %s\n' "$service" "$image" >> "$scratch/images.lock"
done
printf 'COMPOSE_PROJECT_NAME=%s\nMATECLAW_IMAGE=%s\nSEARXNG_IMAGE=%s\n' \
    "$project" "$MATECLAW_IMAGE" "$SEARXNG_IMAGE" > "$scratch/images.env"
mv -f "$scratch/images.lock" "$scratch/images.env" "$release/"
ln -s "$release" "$scratch/current"
mv -Tf "$scratch/current" "$root/current"
printf 'Ready: %s (%s)\n' "$revision" "$project"
