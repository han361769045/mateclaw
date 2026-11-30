#!/usr/bin/env bash
# Activate an already staged release on the offline Docker installation.
set -euo pipefail
umask 077
release=$(cd "$(dirname "$0")" && pwd)
root=${MATECLAW_DEPLOY_ROOT:-/opt/mateclaw}
ws=${1:-}
[[ "$ws" =~ ^[1-9][0-9]*$ ]] || { echo 'Usage: gscm-rfq-activate.sh <approved workspace id>' >&2; exit 2; }
cd "$release"
exec 9>"$root/.deploy.lock"
flock -n 9 || { echo 'Another release operation is active.' >&2; exit 1; }
image=$(cat STAGED_IMAGE)
[[ "$image" =~ ^nervaxclaw/server:3\.1\.0-rfq-[0-9a-f]{12}$ ]]
docker image inspect "$image" >/dev/null
active=$(readlink -f "$root/current")
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' mateclaw-server)
test -n "$project"
actual_mount=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}' mateclaw-server)
test "$actual_mount" = "$root/volumes/server_data"
test "$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}' mateclaw-postgres)" = "$root/volumes/postgres_data"
test -s "$active/images.env" && test -s "$root/.env"
live_workspace=$(docker exec mateclaw-postgres sh -c 'exec psql -Aqt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$POSTGRES_DB" -c "$1"' -- "SELECT COUNT(*) FROM mateclaw.mate_workspace WHERE id=$ws AND deleted=0")
test "$live_workspace" = 1 || { echo 'Workspace does not exist.' >&2; exit 1; }

# Never replace user-managed keys. This private env file persists across app restarts.
secrets="$root/gscm-private"
mkdir -p -m 0700 "$secrets"
if [[ ! -e "$secrets/server.env" ]]; then
    tmp=$(mktemp "$secrets/env-XXXXXXXX")
    { printf 'GSCM_WORKFLOW_WORKSPACE_ID=%s\n' "$ws"; printf 'GSCM_WORKFLOW_INGEST_KEY='; openssl rand -hex 32; } > "$tmp"
    mv "$tmp" "$secrets/server.env"
fi
test "$(sed -n 's/^GSCM_WORKFLOW_WORKSPACE_ID=//p' "$secrets/server.env")" = "$ws"
grep -Eq '^GSCM_WORKFLOW_INGEST_KEY=.{32,}$' "$secrets/server.env"

next=$(mktemp -d "$root/releases/active-rfq-XXXXXXXX")
mkdir "$next/deploy"
# Preserve the two-file offline layout and use Docker's native env_file support.
python3 - "$active" "$next" "$secrets/server.env" <<'PYTHON'
from pathlib import Path
import sys
active, new, private_env = map(Path, sys.argv[1:])
for name in ('compose.yml', 'deploy/compose.images.yml'):
    text = (active/name).read_text()
    marker = '  mateclaw-server:\n'
    if text.count(marker) != 1:
        raise SystemExit('Unrecognized offline Compose layout')
    before, body = text.split(marker,1)
    import re
    end = re.search(r'^(?:  [\w.-]+:|[\w.-]+:)',body,re.MULTILINE)
    stop = end.start() if end else len(body)
    section, after = body[:stop], body[stop:]
    # Only the two intake settings are managed by the deployment. Keep all
    # existing mail and other service settings from the business installation.
    section = re.sub(r'^      GSCM_WORKFLOW_(?:WORKSPACE_ID|INGEST_KEY):[^\n]*\n','',section,flags=re.MULTILINE)
    if name.startswith('deploy/'):
        if '    env_file:' not in section:
            section='    env_file:\n      - '+str(private_env)+'\n'+section
        elif str(private_env) not in section:
            raise SystemExit('Review existing env_file before enabling RFQ')
    text=before+marker+section+after
    (new/name).write_text(text)
PYTHON
sed "s|^MATECLAW_IMAGE=.*$|MATECLAW_IMAGE=$image|" "$active/images.env" > "$next/images.env"
compose=(docker compose -p "$project" --project-directory "$root" --env-file "$root/.env" --env-file "$next/images.env" -f "$next/compose.yml" -f "$next/deploy/compose.images.yml")
# Validate the effective configuration without logging any credentials.
docker inspect --format '{{json .Mounts}}' mateclaw-server > "$next/original-app-mounts.json"
"${compose[@]}" config --format json | python3 -c '
import json,sys
from pathlib import Path
image,ws,protected,mounts = sys.argv[1:]
app=json.load(sys.stdin)["services"]["mateclaw-server"]
env=app.get("environment", {})
key=next((s.split("=",1)[1] for s in Path(protected).read_text().splitlines() if s.startswith("GSCM_WORKFLOW_INGEST_KEY=")),None)
if app.get("image") != image or str(env.get("GSCM_WORKFLOW_WORKSPACE_ID","")) != ws or not key or env.get("GSCM_WORKFLOW_INGEST_KEY") != key:
    sys.exit("Effective image or workflow settings differ; check environment overrides")
planned={v["target"]:(v["type"],v["source"],not v.get("read_only",False)) for v in app["volumes"]}
live={v["Destination"]:(v["Type"],v["Source"],v["RW"]) for v in json.loads(Path(mounts).read_text())}
if planned != live: sys.exit("Effective application mounts differ from the installed service")
' "$image" "$ws" "$secrets/server.env" "$next/original-app-mounts.json"
backup=$(mktemp -d "$root/releases/before-rfq-XXXXXXXX")
cp -p "$root/.env" "$backup/deployment.env"
printf '%s\n' "$active" > "$backup/previous-release"
docker exec mateclaw-postgres sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$backup/mateclaw.dump"
docker exec -i mateclaw-postgres pg_restore --list < "$backup/mateclaw.dump" > "$backup/database-toc"
test -s "$backup/database-toc"
docker exec -i mateclaw-postgres pg_restore --file=/dev/null < "$backup/mateclaw.dump"
tar -czf "$backup/server-data.tar.gz" -C "$root" volumes/server_data branding
gzip -t "$backup/server-data.tar.gz"
echo "Backup completed at $backup"
"${compose[@]}" up -d --no-deps --no-build --pull never mateclaw-server
test "$(docker inspect --format '{{.Image}}' mateclaw-server)" = "$(docker image inspect --format '{{.Id}}' "$image")"
for ((attempt=0; attempt<90; attempt++)); do
    if curl -fsS --max-time 4 http://127.0.0.1:18080/api/v1/settings/language 2>/dev/null | python3 -c 'import sys,json;sys.exit(json.load(sys.stdin).get("code")!=200)' 2>/dev/null; then
        installed=$(docker exec mateclaw-postgres sh -c 'exec psql -Aqt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$POSTGRES_DB" -c "$1"' -- "SELECT COUNT(DISTINCT tags) FROM mateclaw.mate_agent WHERE workspace_id=$ws AND deleted=0 AND tags IN ('gscm,rfq,sales','gscm,rfq,buyer')")
        if [[ "$installed" = 2 ]] && docker exec mateclaw-postgres sh -c 'exec psql -Aqt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" "$POSTGRES_DB" -c "SELECT count(*) FROM mateclaw.mate_rfq_routing"' >/dev/null; then
            for service in postgres searxng mateclaw-server; do
                cid=$("${compose[@]}" ps -q "$service")
                printf '%s %s\n' "$service" "$(docker inspect --format '{{.Config.Image}} {{.Image}}' "$cid")" >> "$next/images.lock"
            done
            ln -s "$next" "$next/current-link"
            mv -Tf "$next/current-link" "$root/current"
            echo "Healthy release $next, two RFQ employees in workspace $ws."
            exit 0
        fi
    fi
    sleep 3
done
echo "Readiness or employee check failed. Preserve backup $backup. Previous release: $active" >&2
exit 1
