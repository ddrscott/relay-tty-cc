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

# Git auth: a credential helper instead of splicing the token into the clone
# URL — every git operation (the boot clone below, but also interactive
# clones and pushes from any session) picks it up, and the token stays out
# of `git remote -v`.
git config --global user.email "relay-tty-cc@container"
git config --global user.name "relay-tty-cc"
if [ -n "${GIT_TOKEN:-}" ]; then
  printf 'https://x-access-token:%s@github.com\n' "$GIT_TOKEN" > "$HOME/.git-credentials"
  chmod 600 "$HOME/.git-credentials"
  git config --global credential.helper store
  # gh CLI authenticates with the same token.
  export GH_TOKEN="$GIT_TOKEN"
fi

# Workspace: clone the target repo if given. Disk is ephemeral — work must
# leave via `git push` before the container sleeps.
WORKDIR="$HOME/work"
mkdir -p "$WORKDIR"
if [ -n "${GIT_REPO:-}" ]; then
  if git clone "$GIT_REPO" "$WORKDIR/repo"; then
    WORKDIR="$WORKDIR/repo"
  else
    echo "[entrypoint] git clone failed — continuing with empty workspace" >&2
  fi
fi

# Make the interactive Claude Code TUI start straight at a working prompt.
# The env token alone authenticates headless (-p) runs, but the TUI's
# first-run flow on a fresh $HOME walks theme -> login -> folder trust
# regardless — so pre-seed everything /login and onboarding would write.
# MERGE rather than guard-on-existence: the native installer pre-creates
# ~/.claude.json at image build time, so "file exists" proves nothing.
# Theme is seeded in both files (moved to settings.json in 2.1.223).
if command -v claude >/dev/null 2>&1; then
  CLAUDE_VERSION=$(claude --version 2>/dev/null | awk '{print $1}')
  WORKDIR="$WORKDIR" CLAUDE_VERSION="$CLAUDE_VERSION" node -e '
    const fs = require("fs");
    const { HOME, WORKDIR, CLAUDE_VERSION, CLAUDE_CODE_OAUTH_TOKEN } = process.env;
    const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return {}; } };
    const base = readJson(HOME + "/.claude.json");
    fs.writeFileSync(HOME + "/.claude.json", JSON.stringify({
      ...base,
      hasCompletedOnboarding: true,
      theme: "dark",
      lastOnboardingVersion: CLAUDE_VERSION || "2.0.0",
      projects: {
        ...(base.projects || {}),
        [WORKDIR]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
      },
    }) + "\n");
    fs.mkdirSync(HOME + "/.claude", { recursive: true });
    // skipDangerousModePermissionPrompt suppresses the folder-trust +
    // bypass-permissions dialogs, which would otherwise block unattended
    // task-mode spawns (the bypass prompt defaults to No/exit).
    const settings = readJson(HOME + "/.claude/settings.json");
    fs.writeFileSync(HOME + "/.claude/settings.json", JSON.stringify({
      ...settings,
      theme: "dark",
      skipDangerousModePermissionPrompt: true,
    }) + "\n");
    if (CLAUDE_CODE_OAUTH_TOKEN) {
      fs.writeFileSync(HOME + "/.claude/.credentials.json", JSON.stringify({
        claudeAiOauth: {
          accessToken: CLAUDE_CODE_OAUTH_TOKEN,
          refreshToken: null,
          expiresAt: Date.now() + 300 * 86400000,
          scopes: ["user:inference", "user:profile"],
          subscriptionType: "max",
        },
      }) + "\n", { mode: 0o600 });
    }
  '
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
