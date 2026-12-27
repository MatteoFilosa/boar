#!/usr/bin/env bash
# Tries the rpm in dist/ on a clean Fedora: dnf installs it with only what the
# package asks for, Boar starts and passes the smoke test, and removing it
# leaves nothing behind. Runs as root in a container, with docker or podman:
#   podman run --rm --shm-size=1g -v "$PWD:/boar:ro" fedora:latest bash /boar/scripts/test-rpm.sh
set -Eeuo pipefail

app=/opt/Boar
log=$(mktemp)
exec 3>&1 > >(tee "$log") 2>&1
# GitHub shows this on the page of the run: what failed and the last lines before it.
report() {
  sleep 1
  echo "::error title=rpm test::$1%0A$(grep -v OpenH264 "$log" | tail -n 25 | cut -c1-300 | sed 's/%/%25/g' | awk '{ printf "%s%%0A", $0 }')" >&3
}
trap 'report "line $LINENO: $BASH_COMMAND"' ERR
fail() {
  report "$1"
  exit 1
}

quiet_dnf() { dnf -y -q --setopt=install_weak_deps=False "$@"; }

quiet_dnf install "$(dirname "$0")"/../dist/Boar-*-x86_64.rpm
rpm -q boar
# Not the modes: where user namespaces are off, as in docker, the install script
# makes chrome-sandbox setuid.
rpm -V --nomode boar

# Before anything else is installed: what is missing here is missing from "depends".
if ldd "$app/boar" "$app/resources/whisper/whisper-cli" | grep 'not found'; then
  fail 'The rpm does not ask for these libraries: add them to "depends" in electron-builder.yml'
fi
# The updater reads it to download an rpm and not a deb.
grep -qx rpm "$app/resources/package-type"

quiet_dnf install xorg-x11-server-Xvfb
useradd tester
cd /home/tester
as_tester() { runuser -u tester -- env HOME=/home/tester "$@"; }
# xvfb-run does not check that the display is up: the default 3 seconds can be
# too few for the first start on a CI machine.
as_tester xvfb-run -a --wait=10 boar --no-sandbox --smoke
# The MCP bridge runs with the app's own executable in Node mode.
reply=$(echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' |
  as_tester env BOAR_MCP_CONFIG=missing.json ELECTRON_RUN_AS_NODE=1 boar "$app/resources/boar-mcp.mjs")
echo "$reply"
grep -q '"serverInfo"' <<< "$reply"

quiet_dnf remove boar
for left in "$app" /usr/bin/boar /usr/share/applications/boar.desktop; do
  if [ -e "$left" ] || [ -L "$left" ]; then
    fail "Still there after removing Boar: $left"
  fi
done
echo 'rpm: installed, started and removed'
