# relay-tty-cc

Run **Claude Code in a Cloudflare Container** and use it from any phone or
desktop browser via [relay-tty](https://github.com/ddrscott/relay-tty). Close
the laptop, board the plane — the session keeps running in the cloud.

## Who this is for

**You have one laptop, and it travels with you.** No desktop at home running
24/7, no homelab, no VPS you babysit. When the laptop goes in the bag, every
Claude Code session dies with it.

That's the gap this fills. [relay-tty](https://github.com/ddrscott/relay-tty)
already solves *watching* your agents from your phone — but the sessions
still live on your machine. Your machine has to stay awake, online, and out
of the bag. Fine for a desktop; useless in seat 23C.

## The problem, concretely

You kick off a long refactor at the gate. Boarding starts. Your options today:

- **Leave the laptop open in the bag** — dies at the TSA-mandated sleep, or
  the battery does.
- **Tether and hope** — the session drops the moment the lid closes anyway.
- **Just lose the work** — kill the session, redo it on landing. Claude
  spends 40 minutes rediscovering context you already paid for.

None of these are real options. The session needs to live somewhere that
isn't your laptop — without you renting, patching, and securing a server to
get it.

## What this does

`relay-tty-cc` puts the session in a **Cloudflare Container**: a disposable
cloud machine that boots in seconds, exists only while a session is running,
and costs a few cents an hour *only while awake*.

- **Spawn from anywhere** — one `curl` from your phone boots a container,
  clones your repo, and starts Claude Code on a task.
- **Watch and steer from anywhere** — the container runs relay-tty's tunnel,
  so the session is a bookmarkable URL with a real interactive terminal.
  Approve a prompt from the plane wifi, type `y`, put the phone away.
- **It cleans up after itself** — when Claude finishes (or your lease
  expires), the container stops and the meter stops with it. Work leaves via
  `git push`; the machine is cattle, not a pet.
- **Your Claude subscription, not API billing** — the container authenticates
  with a `claude setup-token` credential, so sessions bill your existing
  Max/Pro plan.

The mental model: **your laptop becomes the remote control, not the host.**

```
Phone / Desktop browser
        │
        ▼
https://<slug>.relaytty.com        (relay-tty's existing edge)
        ▲  outbound WS tunnel
        │
┌───────┴──────────────────────────────┐
│ Cloudflare Container (Durable Object)│
│   relay server start --tunnel        │
│   relay --detach claude ...          │
│   relay --detach bash                │
└──────────────────────────────────────┘
        ▲
Worker control API: /spawn /stop /extend /status
```

The terminal traffic never touches this Worker — relay-tty's tunnel is
outbound-only, which is exactly the connectivity model containers have. The
Worker only manages lifecycle: boot a container, keep it alive while a
session is running, kill it when the lease expires.

**One deploy per person.** The container carries *your* Claude credential and
*your* git token, so this is personal infrastructure — each person deploys it
to their own (free-tier-friendly) Cloudflare account. It is not a hosted
multi-tenant service, on purpose.

## Setup

### 1. Secrets

```bash
cp .dev.vars.example .dev.vars     # fill in for local dev
npm install                        # also generates worker-configuration.d.ts

wrangler secret put CONTROL_TOKEN            # openssl rand -hex 32
wrangler secret put CLAUDE_CODE_OAUTH_TOKEN  # from: claude setup-token
wrangler secret put JWT_SECRET               # openssl rand -base64 32
# optional:
wrangler secret put RELAY_TUNNEL_JSON        # stable slug for "main" (see below)
wrangler secret put GIT_TOKEN                # private clones + pushes (see below)
wrangler secret put DISCORD_WEBHOOK          # boot announcements w/ sign-in link
```

**`GIT_TOKEN` — private repos:** create a GitHub fine-grained PAT
(Settings → Developer settings → Fine-grained tokens) scoped to only the
repos you'll spawn, with **Contents: Read and write** permission. The
entrypoint installs it as a `store` credential helper, so it covers the
boot-time clone *and* any `git clone`/`git push` you run interactively
inside a session. Without it, only public repos clone.

**`CLAUDE_CODE_OAUTH_TOKEN` is the billing guardrail.** `claude setup-token`
mints a long-lived token tied to a Claude subscription (Max/Pro) — the
container authenticates with that, not an API key. The entrypoint also
`unset ANTHROPIC_API_KEY` defensively; if that env var were present, Claude
Code would silently bill pay-per-token.

**Stable URL (optional but recommended):** run `relay server start --tunnel`
once on any machine, copy `~/.config/relay-tty/tunnel.json` as one line into
`RELAY_TUNNEL_JSON`. The instance named `main` then always comes back at the
same `https://<slug>.relaytty.com` — bookmark it once. A tunnel identity can
only live in one container at a time, so other named instances provision
fresh slugs and announce them via the Discord webhook (and container logs).

### 2. Deploy

```bash
npm run deploy     # needs local Docker running — builds + pushes the image
```

## Usage

**Web UI:** open `https://relay-tty-cc.<your-subdomain>.workers.dev/` and log
in with `CONTROL_TOKEN` — it's stored as an HttpOnly session cookie (log out
to clear it). Spawn/stop/extend instances, see live sessions and lease
timers, and grab a fresh tap-to-sign-in link for `main` anytime. The same
routes remain scriptable via curl (`GET /usage` for the cheatsheet):

```bash
export CC=https://relay-tty-cc.<your-subdomain>.workers.dev
export TOKEN=<CONTROL_TOKEN>

# Boot the main instance with a repo and a task
curl -X POST $CC/spawn -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"repo": "https://github.com/you/project", "task": "fix the failing tests"}'
# → { "url": "https://<slug>.relaytty.com", "authUrl": "…/api/auth/callback?token=…", … }

# Open authUrl on your phone once — it sets a 30-day cookie. Then just use
# the bookmarked URL: full session dashboard, tap into claude, type, done.

# The simplest road workflow: interactive Claude Code on a repo, with the
# connection URL delivered to Discord. With the DISCORD_WEBHOOK secret set,
# every boot posts the session URL + a tap-to-sign-in link to your channel —
# no need to capture the curl response:
curl -X POST $CC/spawn -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"repo": "https://github.com/ddrscott/relay-tty-cc"}'
# Discord:
#   relay-tty-cc up: https://<slug>.relaytty.com
#   Tap to sign in: https://<slug>.relaytty.com/api/auth/callback?token=…

# A second, ad-hoc instance (fresh slug, announced on Discord):
curl -X POST $CC/spawn -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name": "sidequest", "repo": "https://github.com/you/other", "task": "…"}'

curl "$CC/status?name=main" -H "Authorization: Bearer $TOKEN"
curl -X POST $CC/extend -H "Authorization: Bearer $TOKEN" -d '{"leaseHours": 12}'
curl -X POST $CC/stop   -H "Authorization: Bearer $TOKEN" -d '{"name": "sidequest"}'
```

Omit `task` for an interactive Claude session you drive entirely from the
browser. Every instance also gets a detached `zsh` session for poking around.

Claude Code starts straight at a working prompt — the entrypoint seeds the
onboarding markers, workspace trust, and a credential file derived from
`CLAUDE_CODE_OAUTH_TOKEN`, so the first-run flow (theme picker, login
screen, folder-trust prompt) never appears.

## Lifecycle & cost model

Awake time is the entire bill — about 4¢/hour idle on `standard-1`, 7¢ under
load, and free until the month's 25 GiB-hours of included memory run out
(6.25 hours at this instance size). [PRICING.md](PRICING.md) has the rates and
worked examples. So the container dies on its own — two conditions, both must
hold to stay up:

1. **Lease** — 8h by default (`leaseHours` on spawn, `/extend` to renew,
   48h max). Hard ceiling; an abandoned interactive shell can't run forever.
2. **Activity** — every 20 min of tunnel silence-from-the-Worker's-view, the
   Durable Object polls the relay server's `/api/sessions` (authenticated
   with a minted relay JWT). Any `running` session → stays alive. All
   exited → container stops.

Because a plain `bash` session always counts as `running`, the lease is what
actually ends an idle interactive instance. Task-style runs end sooner: when
claude exits, the next activity check finds nothing running and stops.

## The disk is ephemeral — but Claude's memory isn't

Code and files die with the container: work must leave via `git push`
before the lease ends — that's what `GIT_TOKEN` is for.

Claude Code's own state is the exception. `~/.claude` (session
transcripts, todos, file history) and `~/.claude.json` round-trip through
the Worker's `/state` route into R2: restored on boot, saved every five
minutes and again on shutdown. Run `claude --continue` in a fresh
instance and it picks up where the dead one left off. The container
authenticates these calls with a relay JWT minted from `JWT_SECRET` — it
never holds `CONTROL_TOKEN` or Cloudflare credentials.

## Security notes

- The tunnel URL is public; `JWT_SECRET` auth is **mandatory** here (unlike
  relay-tty on a laptop, there is no trusted-localhost user — every viewer
  is remote). Rotate `JWT_SECRET` to revoke all sessions/cookies.
- Claude runs with `--dangerously-skip-permissions` inside the container —
  that's the point (nobody's there to approve), and the blast radius is a
  disposable container with only the injected secrets in it. Scope
  `GIT_TOKEN` to the repos you actually spawn.
- The Worker control API is guarded by `CONTROL_TOKEN` (constant-time
  compare). Anyone with it can boot containers that hold your Claude token —
  treat it like a password.
- Claude Code refuses `--dangerously-skip-permissions` as root, so the image
  runs as user `dev`.

## Development

```bash
npm run check      # typecheck
npm run dev        # wrangler dev (containers need local Docker)
npx wrangler deploy --dry-run   # validate config + build image without deploying
```

Instance size is `standard-1` (½ vCPU, 4 GiB, 8 GB disk) in `wrangler.jsonc`;
bump to `standard-3` for heavy build workloads.
