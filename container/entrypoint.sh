#!/bin/sh
# Container entrypoint: start a relay-tty server with a public tunnel, then
# spawn a Claude Code session (and a bash session) inside it.
#
# Env contract (injected by the Worker per start — see src/index.ts):
#   JWT_SECRET               required; relay auth + the Worker's keepalive JWTs
#   CLAUDE_CODE_OAUTH_TOKEN  required; Claude Max subscription auth (claude setup-token)
#   RELAY_TUNNEL_JSON        optional; ~/.config/relay-tty/tunnel.json content
#                            for a stable <slug>.relaytty.com URL
#   GIT_REPO                 optional; https URL to clone into the workspace
#   GIT_TOKEN                optional; access token spliced into the clone URL
#   CLAUDE_TASK              optional; initial prompt for the claude session
#   DISCORD_WEBHOOK          optional; where to post the tap-to-sign-in link
set -u

# Guardrail: subscription auth only. If an API key ever leaks into this
# environment, Claude Code would silently bill pay-per-token.
unset ANTHROPIC_API_KEY

CONFIG_DIR="$HOME/.config/relay-tty"
mkdir -p "$CONFIG_DIR"

# Restore the stable tunnel identity (slug survives container restarts).
if [ -n "${RELAY_TUNNEL_JSON:-}" ]; then
  printf '%s' "$RELAY_TUNNEL_JSON" > "$CONFIG_DIR/tunnel.json"
fi

# Workspace: clone the target repo if given. Disk is ephemeral — work must
# leave via `git push` before the container sleeps.
WORKDIR="$HOME/work"
mkdir -p "$WORKDIR"
if [ -n "${GIT_REPO:-}" ]; then
  clone_url="$GIT_REPO"
  if [ -n "${GIT_TOKEN:-}" ]; then
    clone_url=$(printf '%s' "$GIT_REPO" | sed "s#^https://#https://x-access-token:${GIT_TOKEN}@#")
  fi
  if git clone --depth 1 "$clone_url" "$WORKDIR/repo"; then
    WORKDIR="$WORKDIR/repo"
    # Keep the token usable for pushes but out of `git remote -v` casual view.
    ( cd "$WORKDIR" && git config user.email "relay-tty-cc@container" && git config user.name "relay-tty-cc" )
  else
    echo "[entrypoint] git clone failed — continuing with empty workspace" >&2
  fi
fi

# Background: once the server is up, spawn the sessions and announce the URL.
(
  i=0
  until curl -sf http://127.0.0.1:7680/api/sessions >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -gt 60 ] && { echo "[entrypoint] relay server never came up" >&2; exit 1; }
    sleep 1
  done

  cd "$WORKDIR"
  if [ -n "${CLAUDE_TASK:-}" ]; then
    relay --detach claude --dangerously-skip-permissions "$CLAUDE_TASK"
  else
    relay --detach claude --dangerously-skip-permissions
  fi
  relay --detach bash

  # Announce: tunnel URL + a tap-to-sign-in link (sets the session cookie).
  if [ -n "${DISCORD_WEBHOOK:-}" ]; then
    j=0
    while [ ! -f "$CONFIG_DIR/tunnel.json" ] && [ "$j" -lt 60 ]; do
      j=$((j + 1))
      sleep 1
    done
    if [ -f "$CONFIG_DIR/tunnel.json" ]; then
      URL=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$CONFIG_DIR/tunnel.json','utf8')).url||'')")
      TOKEN=$(node -e "
        const c = require('crypto');
        const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const h = b({ alg: 'HS256', typ: 'JWT' });
        const now = Math.floor(Date.now() / 1000);
        const p = b({ iss: 'relay-tty', iat: now, exp: now + 86400 });
        const s = c.createHmac('sha256', process.env.JWT_SECRET || '').update(h + '.' + p).digest('base64url');
        console.log(h + '.' + p + '.' + s);
      ")
      curl -sf -X POST -H 'Content-Type: application/json' \
        -d "{\"content\":\"relay-tty-cc up: ${URL}\\nTap to sign in: ${URL}/api/auth/callback?token=${TOKEN}\"}" \
        "$DISCORD_WEBHOOK" >/dev/null || true
    fi
  fi
) &

cd "$WORKDIR"
exec relay server start --tunnel -p 7680
