#!/usr/bin/env bash
# One-command install of the DCC MCP server on the Paperclip host.
# Run as root:  cd /root/paperclip-src && git pull && bash deploy/hetzner/dcc-mcp/install.sh
#
# Copies the source to /opt/paperclip/dcc-mcp, creates /opt/paperclip/dcc-mcp.env
# (asks for the DCC values, keeps existing ones on re-run), enables the compose
# profile "dcc", starts the container and runs a live test against DCC.
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR=/opt/paperclip
ENV_FILE="${INSTALL_DIR}/dcc-mcp.env"

[ "$(id -u)" = 0 ] || { echo "Aja root-käyttäjänä."; exit 1; }
[ -f "${INSTALL_DIR}/.env" ] || { echo "${INSTALL_DIR}/.env puuttuu: Paperclipia ei ole asennettu."; exit 1; }

echo "== Kopioidaan tiedostot"
install -d -m 750 "${INSTALL_DIR}/dcc-mcp"
for f in Dockerfile .dockerignore package.json package-lock.json lib.mjs rubric.mjs server.mjs; do
  install -m 640 "${SRC_DIR}/${f}" "${INSTALL_DIR}/dcc-mcp/${f}"
done
if ! cmp -s "${SRC_DIR}/../compose.yml" "${INSTALL_DIR}/compose.yml"; then
  cp "${INSTALL_DIR}/compose.yml" "${INSTALL_DIR}/compose.yml.bak-$(date -u +%Y%m%dT%H%M%SZ)"
  install -m 640 "${SRC_DIR}/../compose.yml" "${INSTALL_DIR}/compose.yml"
fi

[ -f "$ENV_FILE" ] || install -m 600 "${SRC_DIR}/dcc-mcp.env.example" "$ENV_FILE"
chmod 600 "$ENV_FILE"

# Values are written single-quoted so compose takes them literally ($, #, \ are safe).
get() { grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- | sed -E "s/^'(.*)'$/\1/"; }
put() {
  local key="$1" tmp
  tmp="$(mktemp)"
  K="$key" V="'$2'" awk 'BEGIN{done=0; k=ENVIRON["K"]; v=ENVIRON["V"]} index($0, k"=")==1 {print k"="v; done=1; next} {print} END{if(!done) print k"="v}' "$ENV_FILE" > "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
}
ask() {
  local key="$1" prompt="$2" secret="${3:-}" cur val
  cur="$(get "$key")"
  if [ -n "$cur" ]; then
    echo "$key on jo asetettu (paina Enter pitääksesi sen)."
  fi
  while :; do
    if [ -n "$secret" ]; then read -r -s -p "$prompt: " val; echo; else read -r -p "$prompt: " val; fi
    val="$(printf '%s' "$val" | tr -d '[:space:]')"
    [ -z "$val" ] && [ -n "$cur" ] && return 0
    case "$val" in *"'"*) echo "Heittomerkki (') ei ole sallittu. Vaihda arvo."; continue ;; esac
    [ -n "$val" ] && { put "$key" "$val"; return 0; }
  done
}

echo "== DCC:n tiedot"
ask DCC_SUPABASE_ANON_KEY "Publishable key (alkaa sb_publishable_)"
ask DCC_AGENT_EMAIL "Agenttikäyttäjän sähköposti"
ask DCC_AGENT_PASSWORD "Agenttikäyttäjän salasana (ei näy kirjoittaessa)" secret
if [ -z "$(get DCC_MCP_TOKEN)" ]; then
  # Readable token (4 x 6 chars) so it can be typed by hand into Paperclip.
  # openssl, not tr|head: under pipefail the SIGPIPE from head aborted the script.
  tok="$(openssl rand -hex 12 | sed -E 's/(.{6})/\1-/g; s/-$//')"
  put DCC_MCP_TOKEN "$tok"
fi

grep -q '^COMPOSE_PROFILES=.*dcc' "${INSTALL_DIR}/.env" || echo 'COMPOSE_PROFILES=dcc' >> "${INSTALL_DIR}/.env"

echo "== Käynnistetään (ensimmäinen kerta vie noin minuutin)"
cd "$INSTALL_DIR"
docker compose up -d --build dcc-mcp
sleep 3

echo "== Testi: putken yhteenveto DCC:stä"
TOKEN="$(get DCC_MCP_TOKEN)"
OUT="$(docker compose exec -T server curl -s --max-time 30 http://dcc-mcp:8080/mcp \
  -H "authorization: Bearer ${TOKEN}" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2025-06-18' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"dcc_pipeline_summary","arguments":{}}}' || true)"

if printf '%s' "$OUT" | grep -q 'dealCount'; then
  COUNT="$(printf '%s' "$OUT" | grep -oE 'dealCount[^0-9]*[0-9]+' | grep -oE '[0-9]+$' | head -1)"
  echo "OK: agentti näkee ${COUNT} avointa diiliä."
  [ "${COUNT:-0}" = 0 ] && echo "Huom: 0 diiliä. Tarkista, että agentin rooli DCC:ssä on viewer."
elif printf '%s' "$OUT" | grep -qi 'Invalid login credentials'; then
  echo "VIRHE: sähköposti tai salasana on väärin. Aja tämä skripti uudelleen ja anna oikeat."
  exit 1
else
  echo "VIRHE: testi epäonnistui. Vastaus:"
  printf '%s\n' "$OUT" | head -c 600; echo
  docker compose logs --tail 20 dcc-mcp
  exit 1
fi

cat <<EOF

Valmis. Lisää työkalu Paperclipissa:
  Apps > Connect your own MCP server
  MCP server URL:  http://dcc-mcp:8080/mcp
  Key or token:    ${TOKEN}
EOF
