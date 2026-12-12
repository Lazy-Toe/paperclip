#!/bin/bash
# Paste into Hetzner Console > Create Server > "Cloud config" (user data).
# Plain shell on purpose: YAML broke when indentation was lost on paste.
# Replace the two placeholders first, keeping the quotes:
#   TS_AUTHKEY_HERE    one-time Tailscale auth key (tskey-auth-...)
#   ANTHROPIC_KEY_HERE Claude API key (sk-ant-...)
# The server installs itself, joins your tailnet with Tailscale SSH and starts
# Paperclip at https://paperclip.<tailnet>.ts.net (about 15 minutes).
# Log: /var/log/paperclip-bootstrap.log
TS_KEY="TS_AUTHKEY_HERE"
API_KEY="ANTHROPIC_KEY_HERE"
case "$TS_KEY" in tskey-*) ;; *) TS_KEY="" ;; esac
case "$API_KEY" in sk-ant-*) ;; *) API_KEY="" ;; esac
echo 'DPkg::Lock::Timeout "600";' > /etc/apt/apt.conf.d/99paperclip-lock
apt-get update
apt-get install -y git
git clone --depth 1 https://github.com/Lazy-Toe/paperclip.git /root/paperclip-src
TS_AUTHKEY="$TS_KEY" ANTHROPIC_API_KEY="$API_KEY" AUTO_START=1 bash /root/paperclip-src/deploy/hetzner/bootstrap.sh > /var/log/paperclip-bootstrap.log 2>&1 < /dev/null
