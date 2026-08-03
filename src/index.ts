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
  }> {
    const state = await this.getState();
    const leaseUntil = (await this.ctx.storage.get<number>("leaseUntil")) ?? null;
    let sessions: RelaySession[] | null = null;
    if (state.status === "running" || state.status === "healthy") {
      sessions = await this.listSessions();
    }
    return {
      state: state.status,
      leaseUntil: leaseUntil ? new Date(leaseUntil).toISOString() : null,
      sessions,
    };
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

All routes require:  Authorization: Bearer $CONTROL_TOKEN

POST /spawn   {"name?": "main", "repo?": "https://…", "task?": "…", "leaseHours?": 8}
POST /stop    {"name?": "main"}
POST /extend  {"name?": "main", "leaseHours": 8}
GET  /status?name=main
`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(USAGE, { headers: { "content-type": "text/plain" } });
    }

    const auth = request.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!env.CONTROL_TOKEN || !token || !safeEqual(token, env.CONTROL_TOKEN)) {
      return json({ error: "unauthorized" }, 401);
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
        const result = await container.launch({
          repo: typeof body.repo === "string" ? body.repo : undefined,
          task: typeof body.task === "string" ? body.task : undefined,
          leaseHours: typeof body.leaseHours === "number" ? body.leaseHours : undefined,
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
