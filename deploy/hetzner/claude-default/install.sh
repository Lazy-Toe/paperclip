#!/usr/bin/env bash
# Make claude_local + engine=cli (Claude subscription on the CLI) the default for
# every new Claude agent. Run as root:
#   cd /root/paperclip-src && git pull && bash deploy/hetzner/claude-default/install.sh
# Installs a database trigger (see claude-default.sql); existing agents are not changed.
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR=/opt/paperclip

[ "$(id -u)" = 0 ] || { echo "Aja root-käyttäjänä."; exit 1; }
[ -f "${INSTALL_DIR}/.env" ] || { echo "${INSTALL_DIR}/.env puuttuu: Paperclipia ei ole asennettu."; exit 1; }

install -m 640 "${SRC_DIR}/claude-default.sql" "${INSTALL_DIR}/claude-default.sql"
cd "$INSTALL_DIR"
docker compose exec -T db psql -q -U paperclip -d paperclip -v ON_ERROR_STOP=1 < claude-default.sql
docker compose exec -T db psql -tA -U paperclip -d paperclip \
  -c "select 'OK: trigger ' || tgname || ' paalla' from pg_trigger where tgname = 'hetzner_claude_default'"
