#!/bin/sh
set -eu

target=root@172.16.4.101
socket=~/.ssh/mateclaw-101-deploy
forward=127.0.0.1:15900:127.0.0.1:15900

if ! ssh -S "$socket" -O check "$target" >/dev/null 2>&1; then
  ssh -fN -o ControlMaster=yes -o ControlPersist=30m -S "$socket" "$target"
fi

ssh -S "$socket" -O forward -L "$forward" "$target"
cleanup() {
  ssh -S "$socket" -O cancel -L "$forward" "$target" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ssh -S "$socket" -T "$target" 'docker exec -i gscm-pilot-gscm-adapter-1 sh -s' <<'REMOTE'
set -eu
umask 077
password_file=$(mktemp /tmp/gscm-vnc-password.XXXXXXXX)
trap 'unlink "$password_file"' EXIT
password=$(node -p 'require("node:crypto").randomBytes(6).toString("base64")')
x11vnc -storepasswd "$password" "$password_file" >/dev/null 2>&1
printf '在另一个 Mac 终端运行 open vnc://127.0.0.1:15900\n'
printf '临时屏幕共享密码：%s\n' "$password"
unset password
x11vnc -display :99 -auth /tmp/gscm-xauthority -rfbport 5900 -once -timeout 300 \
  -rfbauth "$password_file" -o /tmp/gscm-vnc.log
REMOTE
