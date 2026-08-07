import { Container } from "@cloudflare/containers";

// Secrets (wrangler secret put …): CONTROL_TOKEN, CLAUDE_CODE_OAUTH_TOKEN,
// JWT_SECRET, and optionally RELAY_TUNNEL_JSON, GIT_TOKEN, DISCORD_WEBHOOK.
// Required ones are typed via the generated worker-configuration.d.ts; the
// optional ones are commented out in .dev.vars.example so they're merged in
// here instead.
declare global {
  interface Env {
    RELAY_TUNNEL_JSON?: string;
    GIT_TOKEN?: string;
    DISCORD_WEBHOOK?: string;
  }
}

const PORT = 7680;
const DEFAULT_LEASE_HOURS = 8;
const MAX_LEASE_HOURS = 48;

interface LaunchOpts {
  repo?: string;
  task?: string;
  leaseHours?: number;
  // Worker origin, so the container can call /state for persistence.
  origin?: string;
}

interface RelaySession {
  id: string;
  command: string;
  status: string;
}

/**
 * Mint a relay-tty owner JWT (HS256, iss: "relay-tty") — the exact shape
 * relay-tty's server/auth.ts verifies. Used for the keepalive poll and for
 * tap-to-sign-in auth URLs.
 */
async function mintRelayJwt(secret: string, ttlSeconds: number): Promise<string> {
  const b64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const enc = (obj: unknown) => b64url(new TextEncoder().encode(JSON.stringify(obj)));
  const header = enc({ alg: "HS256", typ: "JWT" });
  const now = Math.floor(Date.now() / 1000);
  const payload = enc({ iss: "relay-tty", iat: now, exp: now + ttlSeconds });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

export class RelayCC extends Container<Env> {
  defaultPort = PORT;
  // The tunnel is outbound — no traffic flows through this DO, so the
  // activity timer never resets on its own. onActivityExpired below decides
  // whether real work is still running before letting the container die.
  sleepAfter = "20m";

  constructor(ctx: RelayCC["ctx"], env: Env) {
    super(ctx, env);
    // Static env for any start path (including restarts that bypass
    // launch()). Per-launch dynamic vars are restored from storage.
    this.ctx.blockConcurrencyWhile(async () => {
      const saved = (await this.ctx.storage.get<LaunchOpts>("launchOpts")) ?? {};
      this.envVars = this.buildEnvVars(saved);
    });
  }

  private buildEnvVars(opts: LaunchOpts): Record<string, string> {
    const vars: Record<string, string> = {
      JWT_SECRET: this.env.JWT_SECRET,
    };
    // Absent until the operator runs `claude setup-token` — the bash session
    // and relay UI work without it; only the claude session needs it.
    if (this.env.CLAUDE_CODE_OAUTH_TOKEN) {
      vars.CLAUDE_CODE_OAUTH_TOKEN = this.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
    // The stable tunnel slug can only live in ONE container at a time —
    // only the instance named "main" gets it. Others provision fresh slugs
    // (announced via Discord/logs).
    if (this.env.RELAY_TUNNEL_JSON && this.ctx.id.name === "main") {
      vars.RELAY_TUNNEL_JSON = this.env.RELAY_TUNNEL_JSON;
    }
    if (this.env.GIT_TOKEN) vars.GIT_TOKEN = this.env.GIT_TOKEN;
    if (this.env.DISCORD_WEBHOOK) vars.DISCORD_WEBHOOK = this.env.DISCORD_WEBHOOK;
    if (opts.repo) vars.GIT_REPO = opts.repo;
    if (opts.task) vars.CLAUDE_TASK = opts.task;
    if (opts.origin) vars.CONTROL_ORIGIN = opts.origin;
    vars.INSTANCE_NAME = this.ctx.id.name ?? "main";
    return vars;
  }

  async launch(opts: LaunchOpts): Promise<{ url: string | null; authUrl: string | null; leaseUntil: string }> {
    const leaseHours = Math.min(opts.leaseHours ?? DEFAULT_LEASE_HOURS, MAX_LEASE_HOURS);
    const leaseUntil = Date.now() + leaseHours * 3600_000;
    await this.ctx.storage.put({ leaseUntil, launchOpts: { repo: opts.repo, task: opts.task } });
    this.envVars = this.buildEnvVars(opts);

    await this.startAndWaitForPorts({
      ports: [PORT],
      startOptions: { envVars: this.envVars },
      cancellationOptions: { portReadyTimeoutMS: 60_000 },
    });

    // We only know the URL up front for the stable-slug instance; ad-hoc
    // slugs are announced by the container itself (Discord webhook / logs).
    let url: string | null = null;
    let authUrl: string | null = null;
    if (this.envVars.RELAY_TUNNEL_JSON) {
      try {
        url = (JSON.parse(this.envVars.RELAY_TUNNEL_JSON) as { url?: string }).url ?? null;
      } catch {
        url = null;
      }
      if (url) {
        const token = await mintRelayJwt(this.env.JWT_SECRET, 86_400);
        authUrl = `${url}/api/auth/callback?token=${token}`;
      }
    }
    return { url, authUrl, leaseUntil: new Date(leaseUntil).toISOString() };
  }

  async extend(leaseHours: number): Promise<{ leaseUntil: string }> {
    const hours = Math.min(leaseHours, MAX_LEASE_HOURS);
    const leaseUntil = Date.now() + hours * 3600_000;
    await this.ctx.storage.put("leaseUntil", leaseUntil);
    return { leaseUntil: new Date(leaseUntil).toISOString() };
  }

  async shutdown(): Promise<{ stopped: boolean }> {
    await this.ctx.storage.delete("leaseUntil");
    try {
      await this.stop();
      return { stopped: true };
    } catch {
      return { stopped: false };
    }
  }

  async statusReport(): Promise<{
    state: string;
    leaseUntil: string | null;
    sessions: RelaySession[] | null;
    url: string | null;
    authUrl: string | null;
  }> {
    const state = await this.getState();
    const leaseUntil = (await this.ctx.storage.get<number>("leaseUntil")) ?? null;
    let sessions: RelaySession[] | null = null;
    if (state.status === "running" || state.status === "healthy") {
      sessions = await this.listSessions();
    }
    // The stable-slug URL is only knowable for "main"; ad-hoc instances
    // announce theirs via Discord.
    let url: string | null = null;
    let authUrl: string | null = null;
    if (this.env.RELAY_TUNNEL_JSON && this.ctx.id.name === "main") {
      try {
        url = (JSON.parse(this.env.RELAY_TUNNEL_JSON) as { url?: string }).url ?? null;
      } catch {
        url = null;
      }
      if (url) {
        const token = await mintRelayJwt(this.env.JWT_SECRET, 86_400);
        authUrl = `${url}/api/auth/callback?token=${token}`;
      }
    }
    return {
      state: state.status,
      leaseUntil: leaseUntil ? new Date(leaseUntil).toISOString() : null,
      sessions,
      url,
      authUrl,
    };
  }

  // ---- Instance registry -------------------------------------------------
  // The DO namespace can't be enumerated, so a reserved instance (named
  // "-registry", unreachable via NAME_RE) keeps the list of names ever
  // spawned. These methods never start a container.

  async registryList(): Promise<string[]> {
    return (await this.ctx.storage.get<string[]>("names")) ?? [];
  }

  async registryAdd(name: string): Promise<void> {
    const names = (await this.ctx.storage.get<string[]>("names")) ?? [];
    if (!names.includes(name)) {
      names.push(name);
      await this.ctx.storage.put("names", names);
    }
  }

  async registryForget(name: string): Promise<void> {
    const names = (await this.ctx.storage.get<string[]>("names")) ?? [];
    await this.ctx.storage.put("names", names.filter((n) => n !== name));
  }

  /**
   * Ask the relay server inside the container for its session list,
   * authenticated with a short-lived owner JWT (the DO→container hop is not
   * localhost from the server's point of view).
   */
  private async listSessions(): Promise<RelaySession[] | null> {
    try {
      const token = await mintRelayJwt(this.env.JWT_SECRET, 300);
      const res = await this.containerFetch(
        `http://container:${PORT}/api/sessions`,
        { headers: { cookie: `session=${token}` } },
        PORT,
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { sessions?: RelaySession[] };
      return body.sessions ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Called when sleepAfter expires. Stop on positive evidence only: an
   * expired lease, or a session list that came back and shows nothing
   * running. A failed poll is NOT evidence of idleness — fail open and let
   * the next cycle retry; the lease is the hard backstop on cost.
   */
  override async onActivityExpired(): Promise<void> {
    const leaseUntil = (await this.ctx.storage.get<number>("leaseUntil").catch(() => 0)) ?? 0;
    if (Date.now() >= leaseUntil) {
      console.log("activity check: lease expired, stopping");
      await this.stop();
      return;
    }
    const sessions = await this.listSessions();
    if (sessions === null) {
      console.log("activity check: session poll failed, failing open");
      this.renewActivityTimeout();
      return;
    }
    if (sessions.some((s) => s.status === "running")) {
      this.renewActivityTimeout();
      return;
    }
    console.log("activity check: no running sessions, stopping");
    await this.stop();
  }
}

/**
 * Verify an HS256 relay-tty JWT (the counterpart of mintRelayJwt). Lets the
 * container authenticate to /state with the JWT_SECRET it already holds —
 * no CONTROL_TOKEN inside the container.
 */
async function verifyRelayJwt(secret: string, token: string): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const b64ToBytes = (s: string) =>
    Uint8Array.from(
      atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)),
      (c) => c.charCodeAt(0),
    );
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      b64ToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64ToBytes(parts[1]))) as { exp?: number };
    return typeof payload.exp === "number" && payload.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json" },
  });
}

const USAGE = `relay-tty-cc — Claude Code sessions in Cloudflare Containers

Web UI:  GET /  (login with CONTROL_TOKEN)

API routes require:  Authorization: Bearer $CONTROL_TOKEN  (or the login cookie)

POST /spawn   {"name?": "main", "repo?": "https://…", "task?": "…", "leaseHours?": 8}
POST /stop    {"name?": "main"}
POST /extend  {"name?": "main", "leaseHours": 8}
POST /forget  {"name": "…"}      remove a stopped instance from the UI list
GET  /status?name=main
GET  /instances
`;

// Single-file control panel. Terminal aesthetic: dark, square, Signal
// Orange accents, JetBrains Mono for data. No frameworks, no build step.
const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>relay-tty-cc</title>
<style>
  /* Early Macintosh (System 6) look: 1-bit black & white, Chicago type,
     striped title bars, dithered desktop. ChicagoFLF is the public-domain
     Chicago clone. */
  @font-face {
    font-family: "ChicagoFLF";
    src: url("https://cdn.jsdelivr.net/npm/@sakun/system.css@0.1.11/fonts/ChicagoFLF.woff2") format("woff2");
    font-display: swap;
  }
  :root { --ink: #000; --paper: #fff; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: "ChicagoFLF", Chicago, Geneva, Verdana, sans-serif;
    font-size: 14px; color: var(--ink); background: var(--paper);
    background-image: repeating-conic-gradient(var(--ink) 0% 25%, var(--paper) 0% 50%);
    background-size: 2px 2px;
    min-height: 100vh; padding: 44px 12px 64px;
  }
  .menubar {
    position: fixed; top: 0; left: 0; right: 0; height: 22px;
    background: var(--paper); border-bottom: 1px solid var(--ink);
    display: flex; align-items: center; gap: 18px; padding: 0 12px; z-index: 10;
  }
  .menubar .spacer { flex: 1; }
  #logout {
    border: none; background: none; font: inherit; cursor: pointer; padding: 2px 8px;
  }
  #logout:active { background: var(--ink); color: var(--paper); }
  .desk { max-width: 680px; margin: 0 auto; }
  .window {
    background: var(--paper); border: 1px solid var(--ink);
    box-shadow: 2px 2px 0 0 var(--ink); margin-bottom: 24px;
  }
  .menubar, .titlebar, label, button, .state, .hint, .closebox {
    user-select: none; -webkit-user-select: none;
  }
  .titlebar {
    position: relative; height: 19px; border-bottom: 1px solid var(--ink);
    display: flex; align-items: center; justify-content: center;
    cursor: default; touch-action: none;
  }
  .titlebar::before {
    content: ""; position: absolute; left: 2px; right: 2px; top: 3px; bottom: 3px;
    background: repeating-linear-gradient(180deg, var(--ink) 0 1px, var(--paper) 1px 3px);
  }
  .titlebar .title { position: relative; background: var(--paper); padding: 0 10px; line-height: 19px; }
  .titlebar .closebox {
    position: absolute; left: 8px; top: 3px; width: 13px; height: 13px;
    background: var(--paper); border: 1px solid var(--ink); z-index: 1;
  }
  .pane { padding: 14px 16px; }
  .card { border: 1px solid var(--ink); padding: 10px 12px; margin-bottom: 12px; }
  .card:last-child { margin-bottom: 0; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
  .name { font-size: 16px; }
  .state { font-size: 12px; padding: 1px 8px; border: 1px solid var(--ink); }
  .state.up { background: var(--ink); color: var(--paper); }
  .state.down { color: var(--ink); }
  .state.wait { border-style: dashed; }
  .meta { font-size: 12px; margin-top: 6px; font-family: Monaco, Geneva, monospace; }
  .sessions { margin-top: 8px; font-family: Monaco, monospace; font-size: 12px; }
  .sessions .cmd::before { content: "\\25AA "; }
  a { color: var(--ink); text-decoration: underline; word-break: break-all; }
  button {
    font: inherit; font-size: 13px; background: var(--paper); color: var(--ink);
    border: 1px solid var(--ink); border-radius: 7px; padding: 3px 16px; cursor: pointer;
  }
  button:active { background: var(--ink); color: var(--paper); }
  button.primary { box-shadow: 0 0 0 2px var(--paper), 0 0 0 3.5px var(--ink); margin: 4px; }
  .actions { display: flex; gap: 12px; margin-top: 10px; flex-wrap: wrap; }
  form.grid { display: grid; grid-template-columns: 110px 1fr; gap: 10px 12px; align-items: center; }
  label { font-size: 12px; }
  input {
    width: 100%; background: var(--paper); border: 1px solid var(--ink); color: var(--ink);
    padding: 5px 8px; font-size: 13px; font-family: Monaco, Geneva, monospace; border-radius: 0;
  }
  input:focus { outline: none; box-shadow: inset 0 0 0 1px var(--ink); }
  .hint { font-size: 11px; margin-top: 12px; }
  .err { font-size: 12px; margin-top: 10px; }
  .err::before { content: "\\26A0 "; }
  /* !important so .hidden always beats later display rules (.modal's flex
     is a single-class selector too, and source order would win). */
  .hidden { display: none !important; }
  .modal {
    position: fixed; inset: 0; z-index: 20;
    display: flex; align-items: center; justify-content: center;
  }
  .modal .window { max-width: 360px; margin: 0 16px; }
  .modal .pane p { margin-bottom: 14px; }
  .modal .actions { justify-content: flex-end; }
  #toast {
    position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
    background: var(--paper); border: 2px solid var(--ink);
    box-shadow: 2px 2px 0 0 var(--ink); padding: 10px 18px; font-size: 13px;
  }
</style>
</head>
<body>
<div class="menubar">
  <span>relay-tty-cc</span>
  <span class="spacer"></span>
  <button id="logout" class="hidden">Log Out</button>
</div>
<div class="desk">

<div id="login" class="hidden">
  <div class="window">
    <div class="titlebar"><span class="closebox"></span><span class="title">Sign In</span></div>
    <div class="pane">
      <form id="login-form" class="grid">
        <label for="token">Control Token</label>
        <input id="token" type="password" autocomplete="off" autofocus>
        <span></span>
        <div><button type="submit" class="primary">OK</button></div>
      </form>
      <div class="err hidden" id="login-err">The token was not recognized.</div>
      <div class="hint">Stored as a session cookie. Gone when the browser closes, or on Log Out.</div>
    </div>
  </div>
</div>

<div id="app" class="hidden">
  <div class="window">
    <div class="titlebar"><span class="closebox"></span><span class="title">Instances</span></div>
    <div class="pane" id="instances"></div>
  </div>

  <div class="window">
    <div class="titlebar"><span class="closebox"></span><span class="title">Spawn</span></div>
    <div class="pane">
      <form id="spawn-form" class="grid">
        <label for="s-name">Name</label><input id="s-name" placeholder="main">
        <label for="s-repo">Repo</label><input id="s-repo" placeholder="https://github.com/you/project (optional)">
        <label for="s-task">Task</label><input id="s-task" placeholder="fix the failing tests (optional — omit for interactive)">
        <label for="s-lease">Lease Hours</label><input id="s-lease" placeholder="8" inputmode="numeric">
        <span></span>
        <div><button type="submit" class="primary">Spawn</button></div>
      </form>
      <div class="hint">Named instances other than main get a fresh URL, announced on Discord.</div>
    </div>
  </div>
</div>

</div>

<div id="modal" class="modal hidden">
  <div class="window">
    <div class="titlebar"><span class="closebox"></span><span class="title">Reset Memory</span></div>
    <div class="pane">
      <p id="modal-text"></p>
      <div class="actions">
        <button id="modal-erase">Erase</button>
        <button id="modal-cancel" class="primary">Cancel</button>
      </div>
    </div>
  </div>
</div>

<div id="toast" class="hidden"></div>

<script>
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };

  function api(path, opts) {
    opts = opts || {};
    opts.headers = { "Content-Type": "application/json" };
    return fetch(path, opts).then(function (r) {
      if (r.status === 401) { show("login"); throw new Error("unauthorized"); }
      return r.json();
    });
  }

  function show(view) {
    $("login").classList.toggle("hidden", view !== "login");
    $("app").classList.toggle("hidden", view !== "app");
    $("logout").classList.toggle("hidden", view !== "app");
  }

  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    setTimeout(function () { t.classList.add("hidden"); }, 4000);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function stateClass(s) {
    if (s === "running" || s === "healthy") return "up";
    if (s === "stopped" || s === "stopping") return "down";
    return "wait";
  }

  function card(name, st) {
    var lease = st.leaseUntil
      ? "lease until " + new Date(st.leaseUntil).toLocaleString()
      : "no lease";
    var html = '<div class="card" data-name="' + esc(name) + '">';
    html += '<div class="row"><span class="name">' + esc(name) + "</span>";
    html += '<span class="state ' + stateClass(st.state) + '">' + esc(st.state) + "</span></div>";
    html += '<div class="meta">' + esc(lease) + "</div>";
    if (st.url) {
      html += '<div class="meta">url: <a href="' + esc(st.url) + '" target="_blank" rel="noopener">' + esc(st.url) + "</a></div>";
      if (st.authUrl) {
        html += '<div class="meta">sign in: <a href="' + esc(st.authUrl) + '" target="_blank" rel="noopener">tap-to-sign-in link</a></div>';
      }
    } else if (st.state === "running" || st.state === "healthy") {
      html += '<div class="meta">url announced on Discord</div>';
    }
    if (st.sessions && st.sessions.length) {
      html += '<div class="sessions">';
      st.sessions.forEach(function (s) {
        html += '<div><span class="cmd">' + esc(s.command) + "</span> — " + esc(s.status) + "</div>";
      });
      html += "</div>";
    }
    html += '<div class="actions">';
    if (st.state === "running" || st.state === "healthy") {
      html += '<button data-act="extend">Extend +8h</button>';
      html += '<button data-act="stop">Stop</button>';
    } else {
      html += '<button data-act="respawn" class="primary">Spawn</button>';
      html += '<button data-act="reset">Reset Memory</button>';
      if (name !== "main") html += '<button data-act="forget">Forget</button>';
    }
    html += "</div></div>";
    return html;
  }

  function refresh() {
    api("/instances").then(function (data) {
      return Promise.all(
        data.names.map(function (name) {
          return api("/status?name=" + encodeURIComponent(name)).then(function (st) {
            return { name: name, st: st };
          });
        })
      );
    }).then(function (all) {
      $("instances").innerHTML = all.map(function (x) { return card(x.name, x.st); }).join("") ||
        '<div class="hint">no instances yet</div>';
      show("app");
    }).catch(function () {});
  }

  $("login-form").addEventListener("submit", function (e) {
    e.preventDefault();
    fetch("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: $("token").value }),
    }).then(function (r) {
      if (r.ok) { $("token").value = ""; $("login-err").classList.add("hidden"); refresh(); }
      else { $("login-err").classList.remove("hidden"); }
    });
  });

  $("logout").addEventListener("click", function () {
    fetch("/logout", { method: "POST" }).then(function () { show("login"); });
  });

  $("spawn-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var body = { name: $("s-name").value.trim() || "main" };
    if ($("s-repo").value.trim()) body.repo = $("s-repo").value.trim();
    if ($("s-task").value.trim()) body.task = $("s-task").value.trim();
    var lease = parseFloat($("s-lease").value);
    if (!isNaN(lease)) body.leaseHours = lease;
    toast("spawning " + body.name + "…");
    api("/spawn", { method: "POST", body: JSON.stringify(body) }).then(function (r) {
      toast(r.error ? "error: " + r.error : (r.url ? "up: " + r.url : "spawned — URL arrives on Discord"));
      refresh();
    });
  });

  $("instances").addEventListener("click", function (e) {
    var btn = e.target.closest("button[data-act]");
    if (!btn) return;
    var name = btn.closest(".card").getAttribute("data-name");
    var act = btn.getAttribute("data-act");
    if (act === "stop") {
      api("/stop", { method: "POST", body: JSON.stringify({ name: name }) }).then(refresh);
    } else if (act === "extend") {
      api("/extend", { method: "POST", body: JSON.stringify({ name: name, leaseHours: 8 }) }).then(function () {
        toast(name + " extended"); refresh();
      });
    } else if (act === "respawn") {
      toast("spawning " + name + "…");
      api("/spawn", { method: "POST", body: JSON.stringify({ name: name }) }).then(refresh);
    } else if (act === "forget") {
      api("/forget", { method: "POST", body: JSON.stringify({ name: name }) }).then(refresh);
    } else if (act === "reset") {
      resetTarget = name;
      $("modal-text").textContent =
        'Erase the saved Claude memory for “' + name + '”? ' +
        "Session history will not survive the next spawn. This cannot be undone.";
      $("modal").classList.remove("hidden");
    }
  });

  var resetTarget = null;
  function closeModal() { $("modal").classList.add("hidden"); resetTarget = null; }
  $("modal-cancel").addEventListener("click", closeModal);
  $("modal-erase").addEventListener("click", function () {
    if (!resetTarget) return closeModal();
    var name = resetTarget;
    api("/state?name=" + encodeURIComponent(name), { method: "DELETE" }).then(function () {
      toast("memory erased for " + name);
      closeModal();
    });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" || e.key === "Enter") {
      if (!$("modal").classList.contains("hidden")) { e.preventDefault(); closeModal(); }
    }
  });

  // Draggable windows via their title bars — System 6 manners: windows
  // move, they do not resize, and they slide under the menu bar.
  var topZ = 1;
  document.querySelectorAll(".window").forEach(function (win) {
    var bar = win.querySelector(".titlebar");
    if (!bar) return;
    var x = 0, y = 0;
    bar.addEventListener("pointerdown", function (e) {
      if (e.button) return;
      win.style.position = "relative";
      win.style.zIndex = String(++topZ);
      var sx = e.clientX - x, sy = e.clientY - y;
      function move(ev) {
        x = ev.clientX - sx; y = ev.clientY - sy;
        win.style.transform = "translate(" + x + "px," + y + "px)";
      }
      function up() {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
      }
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
      e.preventDefault();
    });
  });

  // Try the cookie first; the 401 handler flips to the login view.
  refresh();
  setInterval(function () {
    if (!$("app").classList.contains("hidden")) refresh();
  }, 15000);
})();
</script>
</body>
</html>`;

const COOKIE = "control";

function cookieToken(request: Request): string {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
  return "";
}

function authorized(request: Request, env: Env): boolean {
  if (!env.CONTROL_TOKEN) return false;
  const auth = request.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const candidate = bearer || cookieToken(request);
  return !!candidate && safeEqual(candidate, env.CONTROL_TOKEN);
}

const SET_COOKIE = (value: string, expire = false) =>
  `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Strict${expire ? "; Max-Age=0" : ""}`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(UI_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/usage" && request.method === "GET") {
      return new Response(USAGE, { headers: { "content-type": "text/plain" } });
    }
    if (url.pathname === "/login" && request.method === "POST") {
      let token = "";
      try {
        token = String(((await request.json()) as { token?: string }).token ?? "");
      } catch {
        token = "";
      }
      if (!env.CONTROL_TOKEN || !token || !safeEqual(token, env.CONTROL_TOKEN)) {
        return json({ error: "invalid token" }, 401);
      }
      return new Response(JSON.stringify({ ok: true }) + "\n", {
        headers: { "content-type": "application/json", "set-cookie": SET_COOKIE(token) },
      });
    }
    if (url.pathname === "/logout" && request.method === "POST") {
      return new Response(JSON.stringify({ ok: true }) + "\n", {
        headers: { "content-type": "application/json", "set-cookie": SET_COOKIE("", true) },
      });
    }

    // /state — persisted ~/.claude tarballs. The container authenticates
    // with a relay JWT (it holds JWT_SECRET, never CONTROL_TOKEN); the
    // control token also works for manual inspection.
    if (url.pathname === "/state") {
      const auth = request.headers.get("authorization") ?? "";
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const ok = authorized(request, env) || (await verifyRelayJwt(env.JWT_SECRET, bearer));
      if (!ok) return json({ error: "unauthorized" }, 401);
      const stateName = url.searchParams.get("name") ?? "main";
      if (!NAME_RE.test(stateName)) {
        return json({ error: "name must match [a-z0-9][a-z0-9-]{0,31}" }, 400);
      }
      const key = `state/${stateName}.tgz`;
      if (request.method === "GET") {
        const obj = await env.STATE.get(key);
        if (!obj) return json({ error: "no saved state" }, 404);
        return new Response(obj.body, {
          headers: { "content-type": "application/gzip" },
        });
      }
      if (request.method === "PUT") {
        await env.STATE.put(key, request.body);
        return json({ ok: true });
      }
      if (request.method === "DELETE") {
        await env.STATE.delete(key);
        return json({ ok: true });
      }
      return json({ error: "method not allowed" }, 405);
    }

    if (!authorized(request, env)) {
      return json({ error: "unauthorized" }, 401);
    }

    const registry = env.RELAY_CC.getByName("-registry");
    if (url.pathname === "/instances" && request.method === "GET") {
      const names = await registry.registryList();
      if (!names.includes("main")) names.unshift("main");
      return json({ names });
    }
    if (url.pathname === "/forget" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { name?: string };
      const name = String(body.name ?? "");
      if (name && name !== "main") await registry.registryForget(name);
      return json({ ok: true });
    }

    let body: Record<string, unknown> = {};
    if (request.method === "POST") {
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const name = String(body.name ?? url.searchParams.get("name") ?? "main");
    if (!NAME_RE.test(name)) {
      return json({ error: "name must match [a-z0-9][a-z0-9-]{0,31}" }, 400);
    }
    const container = env.RELAY_CC.getByName(name);

    try {
      if (request.method === "POST" && url.pathname === "/spawn") {
        await registry.registryAdd(name);
        const result = await container.launch({
          repo: typeof body.repo === "string" ? body.repo : undefined,
          task: typeof body.task === "string" ? body.task : undefined,
          leaseHours: typeof body.leaseHours === "number" ? body.leaseHours : undefined,
          origin: url.origin,
        });
        return json({ name, ...result });
      }
      if (request.method === "POST" && url.pathname === "/stop") {
        return json({ name, ...(await container.shutdown()) });
      }
      if (request.method === "POST" && url.pathname === "/extend") {
        const hours = typeof body.leaseHours === "number" ? body.leaseHours : DEFAULT_LEASE_HOURS;
        return json({ name, ...(await container.extend(hours)) });
      }
      if (request.method === "GET" && url.pathname === "/status") {
        return json({ name, ...(await container.statusReport()) });
      }
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
    return json({ error: "not found", usage: "GET /" }, 404);
  },
} satisfies ExportedHandler<Env>;
