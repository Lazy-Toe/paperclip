#!/usr/bin/env bash
# Update Paperclip to a new upstream image, pinned by digest.
#
#   ./update.sh            # resolve the current digest of the "latest" tag
#   ./update.sh beta       # or another upstream channel tag
#
# Takes a backup first, pins PAPERCLIP_IMAGE in .env to the resolved digest,
# pulls and restarts. Migrations apply on start. To roll back, put the old
# PAPERCLIP_IMAGE line back in .env and run `docker compose up -d`
# (restore the DB dump too if a migration ran).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
REPO=ghcr.io/paperclipai/paperclip
TAG="${1:-latest}"

echo "==> Backup before update"
./backup.sh

echo "==> Resolving ${REPO}:${TAG}"
docker pull --quiet "${REPO}:${TAG}" >/dev/null
DIGEST="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${REPO}:${TAG}" \
  | sed -n "s|^${REPO}@||p" | head -n1)"
if [ -z "$DIGEST" ]; then
  echo "Could not resolve digest for ${REPO}:${TAG}" >&2
  exit 1
fi
NEW_IMAGE="${REPO}:${TAG}@${DIGEST}"
OLD_IMAGE="$(sed -n 's/^PAPERCLIP_IMAGE=//p' .env)"

if [ "$NEW_IMAGE" = "$OLD_IMAGE" ]; then
  echo "Already on ${NEW_IMAGE}"
  exit 0
fi

echo "==> ${OLD_IMAGE}"
echo "    -> ${NEW_IMAGE}"
cp .env ".env.bak-$(date -u +%Y%m%dT%H%M%SZ)"
sed -i "s|^PAPERCLIP_IMAGE=.*|PAPERCLIP_IMAGE=${NEW_IMAGE}|" .env

docker compose pull server
docker compose up -d
echo "==> Waiting for health"
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:3100/api/health >/dev/null 2>&1; then
    echo "Healthy on ${NEW_IMAGE}"
    if [ -f claude-default.sql ]; then
      # Re-apply the new-Claude-agent default (idempotent) in case an update dropped it.
      docker compose exec -T db psql -q -U paperclip -d paperclip -v ON_ERROR_STOP=1 < claude-default.sql \
        || echo "Warning: could not re-apply claude-default.sql" >&2
    fi
    exit 0
  fi
  sleep 5
done
echo "Server did not become healthy in 5 minutes; check: docker compose logs server" >&2
exit 1
