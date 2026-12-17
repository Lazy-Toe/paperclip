#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 server for Paperclip.
#
# Run as root on the new server, from a checkout of this directory:
#   sudo ./bootstrap.sh
#
# What it does (idempotent, safe to re-run):
#   1. Security updates + unattended-upgrades, 4 GB swap
#   2. Firewall: only SSH open (the app is never exposed publicly)
#   3. SSH: key-only login
#   4. Docker Engine + compose plugin (official apt repo)
#   5. Tailscale, then `tailscale up` (uses $TS_AUTHKEY when set, otherwise
#      prints a login URL you open once)
#   6. Installs this directory to /opt/paperclip and a nightly backup timer
#
# It does NOT start Paperclip: fill /opt/paperclip/.env first (see README.md).
set -euo pipefail

INSTALL_DIR=/opt/paperclip
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root (sudo ./bootstrap.sh)" >&2
  exit 1
fi

log() { printf '\n==> %s\n' "$*"; }

log "System updates"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get upgrade -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg ufw unattended-upgrades openssl jq
dpkg-reconfigure -f noninteractive unattended-upgrades

log "Swap (4 GB) for small servers"
if ! swapon --show=NAME --noheadings | grep -q .; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
echo 'vm.swappiness=10' > /etc/sysctl.d/90-paperclip-swap.conf
sysctl -q -p /etc/sysctl.d/90-paperclip-swap.conf

log "Firewall: allow SSH only"
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw --force enable

log "SSH: disable password login"
install -d -m 755 /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/10-paperclip-hardening.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
systemctl reload ssh || systemctl reload sshd || true

log "Docker Engine"
if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

log "Tailscale"
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if ! tailscale status >/dev/null 2>&1; then
  if [ -n "${TS_AUTHKEY:-}" ]; then
    tailscale up --hostname=paperclip --ssh --authkey="${TS_AUTHKEY}"
  elif [ -t 0 ]; then
    echo "Open the URL below in your browser to add this server to your tailnet:"
    tailscale up --hostname=paperclip --ssh
  else
    echo "No TTY and no TS_AUTHKEY: skipping login. Run 'sudo tailscale up --hostname=paperclip --ssh' from the console."
  fi
fi

log "Install files to ${INSTALL_DIR}"
install -d -m 750 "${INSTALL_DIR}" "${INSTALL_DIR}/backups"
for f in compose.yml backup.sh update.sh README.md .env.example; do
  install -m 640 "${SRC_DIR}/${f}" "${INSTALL_DIR}/${f}"
done
# New Claude agents default to claude_local + engine=cli (see claude-default/).
install -m 640 "${SRC_DIR}/claude-default/claude-default.sql" "${INSTALL_DIR}/claude-default.sql"
chmod 750 "${INSTALL_DIR}/backup.sh" "${INSTALL_DIR}/update.sh"
# Optional DCC MCP server (compose profile "dcc"): source only, secrets stay in dcc-mcp.env.
install -d -m 750 "${INSTALL_DIR}/dcc-mcp"
for f in Dockerfile .dockerignore package.json package-lock.json lib.mjs server.mjs dcc-mcp.env.example; do
  install -m 640 "${SRC_DIR}/dcc-mcp/${f}" "${INSTALL_DIR}/dcc-mcp/${f}"
done

if [ ! -f "${INSTALL_DIR}/.env" ]; then
  # Pre-fill generated secrets; the operator adds the remaining values.
  sed \
    -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" \
    -e "s|^BETTER_AUTH_SECRET=.*|BETTER_AUTH_SECRET=$(openssl rand -hex 32)|" \
    -e "s|^PAPERCLIP_TOOL_ACTION_SIGNING_SECRET=.*|PAPERCLIP_TOOL_ACTION_SIGNING_SECRET=$(openssl rand -hex 32)|" \
    "${SRC_DIR}/.env.example" > "${INSTALL_DIR}/.env"
  chmod 600 "${INSTALL_DIR}/.env"
  echo "Created ${INSTALL_DIR}/.env with generated secrets."
fi

log "Nightly backup timer (03:30)"
cat > /etc/systemd/system/paperclip-backup.service <<EOF
[Unit]
Description=Paperclip database and secrets backup
After=docker.service

[Service]
Type=oneshot
WorkingDirectory=${INSTALL_DIR}
ExecStart=${INSTALL_DIR}/backup.sh
EOF
cat > /etc/systemd/system/paperclip-backup.timer <<'EOF'
[Unit]
Description=Nightly Paperclip backup

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now paperclip-backup.timer

TS_NAME="$(tailscale status --json 2>/dev/null | jq -r '.Self.DNSName // empty' | sed 's/\.$//' || true)"
ENV_FILE="${INSTALL_DIR}/.env"

# Fill values passed in by cloud-init, without overwriting what is already set.
if [ -n "$TS_NAME" ] && grep -q '^PAPERCLIP_PUBLIC_URL=$' "$ENV_FILE"; then
  sed -i "s|^PAPERCLIP_PUBLIC_URL=$|PAPERCLIP_PUBLIC_URL=https://${TS_NAME}|" "$ENV_FILE"
fi
if [ -n "${ANTHROPIC_API_KEY:-}" ] && grep -q '^ANTHROPIC_API_KEY=$' "$ENV_FILE"; then
  # '|' cannot occur in an Anthropic key, so it is a safe sed delimiter.
  sed -i "s|^ANTHROPIC_API_KEY=$|ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}|" "$ENV_FILE"
fi

if [ "${AUTO_START:-0}" = "1" ] \
  && ! grep -q '^PAPERCLIP_PUBLIC_URL=$' "$ENV_FILE" \
  && ! grep -q '^ANTHROPIC_API_KEY=$' "$ENV_FILE"; then
  log "Starting Paperclip"
  (cd "$INSTALL_DIR" && docker compose up -d)
  for _ in $(seq 1 60); do
    curl -fsS http://127.0.0.1:3100/api/health >/dev/null 2>&1 && break
    sleep 5
  done
  (cd "$INSTALL_DIR" && docker compose exec -T db psql -q -U paperclip -d paperclip -v ON_ERROR_STOP=1 < claude-default.sql) \
    || echo "Could not install the Claude default trigger; run deploy/hetzner/claude-default/install.sh later."
  tailscale serve --bg --https=443 http://127.0.0.1:3100
  echo "Paperclip is up: https://${TS_NAME}"
  echo "Open it from a Tailscale device, create your account and choose \"Claim this instance\"."
  exit 0
fi

cat <<EOF

Bootstrap done. Next steps:
  1. Edit ${ENV_FILE}:
       PAPERCLIP_PUBLIC_URL=https://${TS_NAME:-<this-host>.<tailnet>.ts.net}
       ANTHROPIC_API_KEY=sk-ant-...
  2. cd ${INSTALL_DIR} && docker compose up -d
  3. tailscale serve --bg --https=443 http://127.0.0.1:3100
  4. Open the URL above, create your account, choose "Claim this instance".
EOF
